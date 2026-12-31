import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyExternalNoticeZeroLeakage } from '@cotejo/core';
import {
  assertRuntimeRole,
  createMcpApiKey,
  createPool,
  evaluateAndPersistCession,
  ingestObligation,
  recordCessionEvidence,
  recordSourceSnapshot,
  upsertTenantMembership,
  type TenantScope,
} from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { createCotejoAuth } from '../src/auth.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const ORIGIN = 'http://localhost:5173';
const AUTH_SECRET = 'mc-e2e-better-auth-secret-32bytes-minimum!!';
const DRAFT_SECRET = 'mc-e2e-draft-signing-secret-32bytes-min!!';

function computeRutDv(digits: string): string {
  let sum = 0;
  let mul = 2;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    sum += Number(digits[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const rem = 11 - (sum % 11);
  if (rem === 11) return '0';
  if (rem === 10) return 'K';
  return String(rem);
}

function makeUniqueRut(seedNum: number): string {
  const digits = String(71_000_000 + (seedNum % 24_000_000));
  return `${digits}-${computeRutDv(digits)}`;
}

class CookieAgent {
  private cookies = new Map<string, string>();
  constructor(private readonly app: ReturnType<typeof createCotejoApp>) {}

  private absorbSetCookies(res: Response) {
    const rawList =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie')!]
          : [];
    for (const raw of rawList) {
      const pair = raw.split(';', 1)[0] ?? '';
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (raw.includes('Max-Age=0') || v === '') {
        this.cookies.delete(k);
      } else {
        this.cookies.set(k, v);
      }
    }
  }

  private cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async req(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      origin: ORIGIN,
      ...(extraHeaders ?? {}),
    };
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const res = await this.app.request(`http://localhost:4100${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    this.absorbSetCookies(res);
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  }
}

describe('Issue #22 Server & MCP E2E: Multi-company RUT isolation, roles, templates, notices & mid-review revocation', () => {
  const adminPool = createPool(ADMIN_URL);
  const runtimePool = createPool(RUNTIME_URL);
  const authPool = createPool(AUTH_URL);

  const auth = createCotejoAuth({
    authPool,
    secret: AUTH_SECRET,
    baseURL: 'http://localhost:4100',
    trustedOrigins: [ORIGIN, 'http://localhost:4100'],
  });

  const app = createCotejoApp({
    pool: runtimePool,
    auth,
    authPool,
    allowedOrigins: [ORIGIN, 'http://localhost:4100'],
    webBaseUrl: ORIGIN,
    draftSigningSecret: DRAFT_SECRET,
  });

  const salt = Number.parseInt(crypto.randomBytes(3).toString('hex'), 16);
  const tenantFirm1 = crypto.randomUUID();
  const tenantFirm2 = crypto.randomUUID();
  const entity1 = crypto.randomUUID();
  const entity2 = crypto.randomUUID();
  const entity3 = crypto.randomUUID();

  const rut1 = makeUniqueRut(salt + 11);
  const rut2 = makeUniqueRut(salt + 22);
  const rut3 = makeUniqueRut(salt + 33);
  const supplierRut = makeUniqueRut(salt + 44);
  const factoringRut = makeUniqueRut(salt + 55);

  const scope1: TenantScope = { tenantId: tenantFirm1, legalEntityId: entity1 };
  const scope2: TenantScope = { tenantId: tenantFirm1, legalEntityId: entity2 };
  const scope3: TenantScope = { tenantId: tenantFirm2, legalEntityId: entity3 };

  const password = 'CotejoMcPassword2026!';
  const suffix = crypto.randomBytes(4).toString('hex');
  const owner1Email = `owner1-${suffix}@estudio-norte.test`;
  const verifier1Email = `verifier1-${suffix}@estudio-norte.test`;
  const restrictedCtrlEmail = `ctrl-ro-${suffix}@estudio-norte.test`;
  const reviewer1Email = `rev1-${suffix}@estudio-norte.test`;
  const contributor1Email = `contrib1-${suffix}@estudio-norte.test`;
  const viewer2Email = `viewer2-${suffix}@estudio-sur.test`;

  let owner1Id = '';
  let verifier1Id = '';
  let restrictedCtrlId = '';
  let reviewer1Id = '';
  let contributor1Id = '';
  let viewer2Id = '';
  let obl1ReadyId = '';
  let obl1ReadyAssessId = '';
  let obl1CededId = '';
  let obl3Id = '';
  let mcpKeyEntity1 = '';

  async function signUpAndSignIn(email: string, name: string): Promise<{ agent: CookieAgent; userId: string }> {
    const agent = new CookieAgent(app);
    const up = await agent.req('POST', '/api/auth/sign-up/email', {
      email,
      password,
      name,
    });
    expect(up.status).toBe(200);
    const userId = (up.json.user as { id: string }).id;
    return { agent, userId };
  }

  beforeAll(async () => {
    await assertRuntimeRole(runtimePool, 'app_runtime');
    await assertRuntimeRole(authPool, 'auth_runtime');

    // 2 accounting firms (tenants), 3 legal entities (RUTs)
    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Estudio Norte E2E'), ($2, 'Estudio Sur E2E')`,
      [tenantFirm1, tenantFirm2],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Comercial Lago Uno SpA', 'CL'),
         ($1, $3, 'Transportes Cordillera Dos Ltda', 'CL'),
         ($4, $5, 'Pesquera Austral Tres SpA', 'CL')`,
      [tenantFirm1, entity1, entity2, tenantFirm2, entity3],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES
         ($1, $2, $3, 'CL_RUT', $4),
         ($1, $5, $6, 'CL_RUT', $7),
         ($8, $9, $10, 'CL_RUT', $11)`,
      [
        tenantFirm1,
        entity1,
        crypto.randomUUID(),
        rut1,
        entity2,
        crypto.randomUUID(),
        rut2,
        tenantFirm2,
        entity3,
        crypto.randomUUID(),
        rut3,
      ],
    );

    // Seed synthetic obligations in Entity 1 (1 clean ready + 1 ceded), Entity 2 (1 pending), Entity 3 (1 pending)
    const now = new Date();
    const validUntil = new Date(now.getTime() + 18 * 60 * 60 * 1000);
    const issuedOld = new Date(now.getTime() - 12 * 24 * 60 * 60 * 1000);

    // Entity 1 complete RCV + RPETC + Bank snapshots
    await recordSourceSnapshot(runtimePool, scope1, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: now,
      validUntil,
      payloadSha256: `rcv-e1-${suffix}`,
    });
    const rpetcSnap1 = await recordSourceSnapshot(runtimePool, scope1, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      validUntil,
      payloadSha256: `rpetc-e1-${suffix}`,
      windowStart: new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000),
      windowEnd: validUntil,
    });
    await recordSourceSnapshot(runtimePool, scope1, {
      source: 'bank_feed',
      status: 'complete',
      effectiveAt: now,
      validUntil,
      payloadSha256: `bank-e1-${suffix}`,
    });

    const ing1Ready = await ingestObligation(runtimePool, scope1, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor Limpio Uno SpA',
      folio: '9101',
      documentType: 'dte_33',
      amountClp: 1_450_000,
      issuedAt: issuedOld,
      effectiveAt: issuedOld,
      source: 'sii_rcv_csv',
      rawHash: `hash-9101-${suffix}`,
    });
    obl1ReadyId = ing1Ready.obligationId;
    const eval1Ready = await evaluateAndPersistCession(runtimePool, scope1, obl1ReadyId);
    obl1ReadyAssessId = eval1Ready.id;

    const ing1Ceded = await ingestObligation(runtimePool, scope1, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor Cedido Uno SpA',
      // Use an 8-digit synthetic DTE folio so canary matching cannot randomly collide
      // with 4-hex-char substrings inside generated UUIDs (noticeId / correlationId).
      folio: '91028877',
      documentType: 'dte_33',
      amountClp: 2_890_000,
      issuedAt: issuedOld,
      effectiveAt: issuedOld,
      source: 'sii_rcv_csv',
      rawHash: `hash-91028877-${suffix}`,
    });
    obl1CededId = ing1Ceded.obligationId;
    await recordCessionEvidence(runtimePool, scope1, {
      obligationId: obl1CededId,
      sourceSnapshotId: rpetcSnap1.id,
      cessionaireRut: factoringRut,
      cessionaireName: 'Factoring Sintético Uno S.A.',
      effectiveAt: now,
    });
    await evaluateAndPersistCession(runtimePool, scope1, obl1CededId);

    // Entity 2 obligation
    await ingestObligation(runtimePool, scope2, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor Dos SpA',
      folio: '9201',
      documentType: 'dte_33',
      amountClp: 775_000,
      issuedAt: issuedOld,
      effectiveAt: issuedOld,
      source: 'sii_rcv_csv',
      rawHash: `hash-9201-${suffix}`,
    });

    // Entity 3 obligation (Firm 2)
    const ing3 = await ingestObligation(runtimePool, scope3, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor Privado Tres SpA',
      folio: '9301',
      documentType: 'dte_33',
      amountClp: 5_320_000,
      issuedAt: issuedOld,
      effectiveAt: issuedOld,
      source: 'sii_rcv_csv',
      rawHash: `hash-9301-${suffix}`,
    });
    obl3Id = ing3.obligationId;
  });

  afterAll(async () => {
    await runtimePool.end();
    await authPool.end();
    await adminPool.end();
  });

  it('enforces role separation, active-entity confusion guards (API & MCP), zero-data template replication, zero-leakage external notices, and immediate mid-review revocation', async () => {
    const owner1 = await signUpAndSignIn(owner1Email, 'Dueño Lago Uno');
    owner1Id = owner1.userId;
    const verifier1 = await signUpAndSignIn(verifier1Email, 'Contralor Verificador Uno');
    verifier1Id = verifier1.userId;
    const restrictedCtrl = await signUpAndSignIn(restrictedCtrlEmail, 'Controller Solo Lectura');
    restrictedCtrlId = restrictedCtrl.userId;
    const reviewer1 = await signUpAndSignIn(reviewer1Email, 'Revisora Estudio Norte');
    reviewer1Id = reviewer1.userId;
    const contributor1 = await signUpAndSignIn(contributor1Email, 'Aportante Estudio Norte');
    contributor1Id = contributor1.userId;
    const viewer2 = await signUpAndSignIn(viewer2Email, 'Lectura Estudio Sur');
    viewer2Id = viewer2.userId;

    // Assign Owner 1 & independent Verifier 1 to Entity 1; Owner 1 to Entity 2; Viewer 2 to Entity 3 (Firm 2)
    await upsertTenantMembership(authPool, {
      userId: owner1Id,
      tenantId: tenantFirm1,
      legalEntityId: entity1,
      role: 'owner',
    });
    await upsertTenantMembership(authPool, {
      userId: verifier1Id,
      tenantId: tenantFirm1,
      legalEntityId: entity1,
      role: 'controller',
    });
    await upsertTenantMembership(authPool, {
      userId: owner1Id,
      tenantId: tenantFirm1,
      legalEntityId: entity2,
      role: 'owner',
    });
    await upsertTenantMembership(authPool, {
      userId: viewer2Id,
      tenantId: tenantFirm2,
      legalEntityId: entity3,
      role: 'viewer',
    });

    // Owner 1 invites Reviewer 1 (analyst) and Contributor 1 (document_contributor) separately to Entity 1,
    // and Reviewer 1 separately to Entity 2.
    const validFrom = new Date(Date.now() - 60_000).toISOString();
    const validUntil = new Date(Date.now() + 86_400_000).toISOString();

    expect(
      (await owner1.agent.req('POST', '/api/session/active-entity', scope1)).status,
    ).toBe(200);

    const invRev1E1 = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: reviewer1Id,
      inviteeEmail: reviewer1Email,
      role: 'analyst',
      capabilities: ['read', 'review'],
      allowedMobileFields: [
        'status',
        'urgency',
        'responsible',
        'validity',
        'coverage',
        'last_sync',
        'amounts',
        'supplier_name',
        'folio',
      ],
      validFrom,
      validUntil,
    });
    expect(invRev1E1.status).toBe(201);
    const invRev1E1Id = (invRev1E1.json.invitation as { id: string }).id;

    // Spoofing wrong RUT on invitation creation fails closed (403 CLIENT_RUT_UNTRUSTED_MISMATCH)
    const spoofedInv = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: contributor1Id,
      inviteeEmail: contributor1Email,
      role: 'document_contributor',
      validFrom,
      validUntil,
      claimedEntityRut: rut3,
    });
    expect(spoofedInv.status).toBe(403);
    expect(spoofedInv.json.error).toBe('CLIENT_RUT_UNTRUSTED_MISMATCH');

    const invContrib1E1 = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: contributor1Id,
      inviteeEmail: contributor1Email,
      role: 'document_contributor',
      capabilities: ['read', 'contribute_documents'],
      allowedMobileFields: ['status', 'urgency', 'responsible', 'validity', 'coverage', 'last_sync'],
      validFrom,
      validUntil,
    });
    expect(invContrib1E1.status).toBe(201);

    // Regression #1 (P1): Invite a `controller` with restricted `capabilities: ['read']` ONLY.
    // Must NEVER bypass capability restrictions on uploads, drafts, invitations, decisions, step-up, or MCP drafts!
    const invRestrictedCtrl = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: restrictedCtrlId,
      inviteeEmail: restrictedCtrlEmail,
      role: 'controller',
      capabilities: ['read'],
      allowedMobileFields: ['status', 'urgency', 'responsible', 'validity', 'coverage', 'last_sync'],
      validFrom,
      validUntil,
    });
    expect(invRestrictedCtrl.status).toBe(201);

    // Separately invite Reviewer 1 to Entity 2
    expect(
      (await owner1.agent.req('POST', '/api/session/active-entity', scope2)).status,
    ).toBe(200);
    const invRev1E2 = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: reviewer1Id,
      inviteeEmail: reviewer1Email,
      role: 'analyst',
      capabilities: ['read', 'review'],
      validFrom,
      validUntil,
    });
    expect(invRev1E2.status).toBe(201);

    // Switch Owner 1 back to Entity 1
    expect(
      (await owner1.agent.req('POST', '/api/session/active-entity', scope1)).status,
    ).toBe(200);

    // Regression #1 (P1): `controller` invited with `capabilities: ['read']` can read,
    // but is blocked with `403 CAPABILITY_NOT_GRANTED` across ALL mutating operations and has `mcp:draft` stripped.
    expect((await restrictedCtrl.agent.req('GET', '/api/multicompany/mobile-summary')).status).toBe(
      200,
    );
    const ctrlUpload = await restrictedCtrl.agent.req('POST', '/api/uploads/preview', {
      filename: 'blocked.csv',
      contentBase64: Buffer.from('x', 'utf8').toString('base64'),
    });
    expect(ctrlUpload.status).toBe(403);
    expect(ctrlUpload.json.error).toBe('CAPABILITY_NOT_GRANTED');

    const ctrlDraft = await restrictedCtrl.agent.req('POST', '/api/drafts', {
      obligationId: obl1ReadyId,
      expectedAssessmentId: obl1ReadyAssessId,
      proposedAction: 'approve_for_payment',
      rationale: 'No debe poder crear borrador',
    });
    expect(ctrlDraft.status).toBe(403);
    expect(ctrlDraft.json.error).toBe('CAPABILITY_NOT_GRANTED');

    const ctrlInvite = await restrictedCtrl.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: viewer2Id,
      inviteeEmail: viewer2Email,
      role: 'viewer',
      validFrom,
      validUntil,
    });
    expect(ctrlInvite.status).toBe(403);
    expect(ctrlInvite.json.error).toBe('FORBIDDEN_ROLE');

    // Regression (Codex P1): controller (even unrestricted) cannot self-invite or escalate to owner!
    expect(
      (await verifier1.agent.req('POST', '/api/session/active-entity', scope1)).status,
    ).toBe(200);
    const controllerSelfEscalate = await verifier1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: verifier1Id,
      inviteeEmail: verifier1Email,
      role: 'owner',
      validFrom,
      validUntil,
    });
    expect(controllerSelfEscalate.status).toBe(403);
    expect(controllerSelfEscalate.json.error).toBe('FORBIDDEN_ROLE');

    // Owner cannot self-invite either (`403 SELF_INVITATION_FORBIDDEN`)
    const ownerSelfInvite = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: owner1Id,
      inviteeEmail: owner1Email,
      role: 'owner',
      validFrom,
      validUntil,
    });
    expect(ownerSelfInvite.status).toBe(403);
    expect(ownerSelfInvite.json.error).toBe('SELF_INVITATION_FORBIDDEN');

    const ctrlDecision = await restrictedCtrl.agent.req('POST', '/api/decisions', {
      obligationId: obl1ReadyId,
      expectedAssessmentId: obl1ReadyAssessId,
      action: 'hold_payment',
      idempotencyKey: `ctrl-ro-forbid-${suffix}`,
      rationale: 'No debe poder decidir',
    });
    expect(ctrlDecision.status).toBe(403);
    expect(ctrlDecision.json.error).toBe('CAPABILITY_NOT_GRANTED');

    const ctrlPreview = await restrictedCtrl.agent.req('POST', '/api/approvals/preview', {
      obligationId: obl1ReadyId,
    });
    expect(ctrlPreview.status).toBe(200);
    expect(ctrlPreview.json.canConfirm).toBe(false);

    const ctrlMcpTools = await restrictedCtrl.agent.req(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} },
      { accept: 'application/json, text/event-stream' },
    );
    expect(ctrlMcpTools.status).toBe(200);
    const ctrlToolNames = (
      (ctrlMcpTools.json.result as { tools: Array<{ name: string }> }).tools
    ).map((t) => t.name);
    expect(ctrlToolNames).not.toContain('propose_decision_draft');
    expect(ctrlToolNames).toHaveLength(11);

    // -----------------------------------------------------------------------
    // 1. Role separation verification (viewer vs document_contributor vs analyst vs owner)
    // -----------------------------------------------------------------------
    // Contributor 1 can upload/preview documents, CANNOT create review drafts or approve!
    const contribPreview = await contributor1.agent.req('POST', '/api/uploads/preview', {
      filename: 'empty.csv',
      contentBase64: Buffer.from('Tipo Doc;RUT Proveedor;Folio\n', 'utf8').toString('base64'),
    });
    expect(contribPreview.status).toBe(200);

    const contribDraft = await contributor1.agent.req('POST', '/api/drafts', {
      obligationId: obl1ReadyId,
      expectedAssessmentId: obl1ReadyAssessId,
      proposedAction: 'approve_for_payment',
      rationale: 'Aportante no debe poder proponer revisión',
    });
    expect(contribDraft.status).toBe(403);
    expect(contribDraft.json.error).toBe('FORBIDDEN_ROLE');

    const contribApprove = await contributor1.agent.req('POST', '/api/decisions', {
      obligationId: obl1ReadyId,
      expectedAssessmentId: obl1ReadyAssessId,
      action: 'approve_for_payment',
      idempotencyKey: `contrib-forbid-${suffix}`,
      rationale: 'Aportante no puede aprobar',
    });
    expect(contribApprove.status).toBe(403);

    // Contributor 1's mobile summary redacts unauthorized fields (amounts, supplier, folio)
    const contribMobile = await contributor1.agent.req('GET', '/api/multicompany/mobile-summary');
    expect(contribMobile.status).toBe(200);
    expect((contribMobile.json.totals as { amountsRedacted: boolean }).amountsRedacted).toBe(true);
    const contribItems = contribMobile.json.items as Array<{
      folio: string | null;
      amountClp: number | null;
      supplierName: string | null;
      confirmationCircuit: { canConfirm: boolean; blockedReason: string };
    }>;
    expect(contribItems.length).toBe(2);
    expect(contribItems.every((i) => i.folio === null && i.amountClp === null && i.supplierName === null)).toBe(
      true,
    );
    expect(contribItems.every((i) => !i.confirmationCircuit.canConfirm)).toBe(true);

    // Reviewer 1 (analyst) can create review drafts, CANNOT upload documents or approve!
    expect(
      (await reviewer1.agent.req('POST', '/api/session/active-entity', scope1)).status,
    ).toBe(200);
    expect(
      (
        await reviewer1.agent.req('POST', '/api/uploads/preview', {
          filename: 'nope.csv',
          contentBase64: Buffer.from('x', 'utf8').toString('base64'),
        })
      ).status,
    ).toBe(403);

    const revDraft = await reviewer1.agent.req('POST', '/api/drafts', {
      obligationId: obl1ReadyId,
      expectedAssessmentId: obl1ReadyAssessId,
      proposedAction: 'approve_for_payment',
      rationale: 'Revisora prepara borrador para aprobación local del dueño',
    });
    expect(revDraft, JSON.stringify(revDraft.json)).toMatchObject({ status: 201 });

    expect(
      (
        await reviewer1.agent.req('POST', '/api/decisions', {
          obligationId: obl1ReadyId,
          expectedAssessmentId: obl1ReadyAssessId,
          action: 'approve_for_payment',
          idempotencyKey: `rev-forbid-${suffix}`,
          rationale: 'Revisora no puede aprobar',
        })
      ).status,
    ).toBe(403);

    // Viewer 2 (Firm 2 / Entity 3) sees ONLY Entity 3 with minimal redacted fields, ZERO Entity 1/2 data!
    const viewer2Portfolio = await viewer2.agent.req('GET', '/api/multicompany/portfolio');
    expect(viewer2Portfolio.status).toBe(200);
    expect(viewer2Portfolio.json.count).toBe(1);
    const v2Entities = viewer2Portfolio.json.entities as Array<{ legalEntityId: string }>;
    expect(v2Entities.map((e) => e.legalEntityId)).toEqual([entity3]);

    const viewer2Summary = await viewer2.agent.req('GET', '/api/multicompany/mobile-summary');
    expect(viewer2Summary.status).toBe(200);
    expect(JSON.stringify(viewer2Summary.json)).not.toContain('9101');
    expect(JSON.stringify(viewer2Summary.json)).not.toContain('9201');
    expect(JSON.stringify(viewer2Summary.json)).not.toContain('5320000'); // redacted for viewer!
    expect((viewer2Summary.json.totals as { amountsRedacted: boolean }).amountsRedacted).toBe(true);

    // -----------------------------------------------------------------------
    // 2. Active-company confusion protection (API headers + MCP tool & header)
    // -----------------------------------------------------------------------
    const confusedHeaderRes = await reviewer1.agent.req(
      'GET',
      '/api/multicompany/mobile-summary',
      undefined,
      { 'x-cotejo-expected-entity': `${tenantFirm1}:${entity2}` },
    );
    expect(confusedHeaderRes.status).toBe(409);
    expect(confusedHeaderRes.json.error).toBe('ACTIVE_ENTITY_MISMATCH');

    const confusedRutHeaderRes = await reviewer1.agent.req(
      'GET',
      '/api/queue',
      undefined,
      { 'x-cotejo-expected-rut': rut2 },
    );
    expect(confusedRutHeaderRes.status).toBe(409);
    expect(confusedRutHeaderRes.json.error).toBe('ACTIVE_ENTITY_MISMATCH');

    // MCP active-entity confusion protection via Bearer API key bound to Entity 1
    const createdKey = await createMcpApiKey(authPool, {
      tenantId: tenantFirm1,
      legalEntityId: entity1,
      createdByUserId: owner1Id,
      label: `mc-e2e-key-${suffix}`,
      scopes: ['mcp:read', 'mcp:draft'],
    });
    mcpKeyEntity1 = createdKey.rawKey;

    // 2a. HTTP header mismatch on /mcp fails closed with 409 ACTIVE_ENTITY_MISMATCH
    const mcpHeaderMismatch = await app.request('http://localhost:4100/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mcpKeyEntity1}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-cotejo-expected-rut': rut2,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_exception_queue', arguments: {} },
      }),
    });
    expect(mcpHeaderMismatch.status).toBe(409);
    expect(((await mcpHeaderMismatch.json()) as { error: string }).error).toBe(
      'ACTIVE_ENTITY_MISMATCH',
    );

    // 2b. Tool argument `expectedEntityRut` mismatch returns isError + ACTIVE_ENTITY_RUT_MISMATCH and ZERO rows
    const mcpToolMismatch = await app.request('http://localhost:4100/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mcpKeyEntity1}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'get_exception_queue',
          arguments: { expectedEntityRut: rut2 },
        },
      }),
    });
    expect(mcpToolMismatch.status).toBe(200);
    const mcpMismatchJson = (await mcpToolMismatch.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(mcpMismatchJson.result.isError).toBe(true);
    expect(mcpMismatchJson.result.content[0]!.text).toContain('ACTIVE_ENTITY_RUT_MISMATCH');
    expect(mcpMismatchJson.result.content[0]!.text).not.toContain('91028877');

    // 2c. Matching `expectedEntityRut` returns activeEntity + Entity 1's own exception (91028877), NEVER Entity 2/3
    const mcpToolMatch = await app.request('http://localhost:4100/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mcpKeyEntity1}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'get_exception_queue',
          arguments: { expectedEntityRut: rut1 },
        },
      }),
    });
    expect(mcpToolMatch.status).toBe(200);
    const mcpMatchPayload = JSON.parse(
      ((await mcpToolMatch.json()) as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text,
    ) as { activeEntity: { entityRut: string }; items: Array<{ folio: string }> };
    expect(mcpMatchPayload.activeEntity.entityRut).toBe(rut1);
    expect(mcpMatchPayload.items.map((i) => i.folio)).toEqual(['91028877']);

    // -----------------------------------------------------------------------
    // 3. Sorting, pagination totals, #12 approval revision binding, device_offline & external notice
    // -----------------------------------------------------------------------
    const summaryUrgency = await reviewer1.agent.req(
      'GET',
      '/api/multicompany/mobile-summary?sort=urgency',
    );
    expect(summaryUrgency.status).toBe(200);
    const urgencyFolios = (summaryUrgency.json.items as Array<{ folio: string }>).map((i) => i.folio);
    expect(urgencyFolios).toEqual(['91028877', '9101']);

    // Regression #3 (P2): pagination slices items AFTER computing whole-entity totals over ALL items
    const paged0 = await reviewer1.agent.req(
      'GET',
      '/api/multicompany/mobile-summary?sort=urgency&limit=1&offset=0',
    );
    expect(paged0.status).toBe(200);
    expect((paged0.json.items as Array<{ folio: string }>).map((i) => i.folio)).toEqual(['91028877']);
    expect(paged0.json.totals).toMatchObject({
      totalPendingCount: 2,
      blockedClp: 2_890_000,
      verifiedReadyClp: 1_450_000,
    });
    expect(paged0.json.pagination).toEqual({
      limit: 1,
      offset: 0,
      totalPendingCount: 2,
      returnedCount: 1,
      hasMore: true,
    });

    const paged1 = await reviewer1.agent.req(
      'GET',
      '/api/multicompany/mobile-summary?sort=urgency&limit=1&offset=1',
    );
    expect(paged1.status).toBe(200);
    expect((paged1.json.items as Array<{ folio: string }>).map((i) => i.folio)).toEqual(['9101']);
    expect(paged1.json.totals).toMatchObject({
      totalPendingCount: 2,
      blockedClp: 2_890_000,
      verifiedReadyClp: 1_450_000,
    });
    expect(paged1.json.pagination).toEqual({
      limit: 1,
      offset: 1,
      totalPendingCount: 2,
      returnedCount: 1,
      hasMore: false,
    });

    // Regression #2 (P2): mobile confirmationCircuit binds step-up challenges to the exact per-obligation
    // approval preview revision (#12), NOT the whole-entity Semáforo revision!
    const regPayee = await owner1.agent.req('POST', '/api/payees', {
      issuerRut: supplierRut,
      legalName: 'Proveedor Limpio Uno SpA',
      provenanceSource: 'supplier_onboarding',
      provenanceRef: `onboard-${suffix}`,
    });
    expect(regPayee.status).toBe(201);
    const payeeId = (regPayee.json as { payeeId: string }).payeeId;

    const propAcc = await owner1.agent.req('POST', `/api/payees/${payeeId}/accounts`, {
      bankCode: '001',
      accountType: 'checking',
      accountNumber: '001234567890',
      provenanceSource: 'bank_confirmation',
      provenanceRef: `cert-${suffix}`,
    });
    expect(propAcc.status).toBe(201);
    const accountId = (propAcc.json as { account: { accountId: string } }).account.accountId;

    // Independent verifier verifies the payee account (dual-control #12)
    expect(
      (await verifier1.agent.req('POST', '/api/session/active-entity', scope1)).status,
    ).toBe(200);
    const verAcc = await verifier1.agent.req(
      'POST',
      `/api/payees/${payeeId}/accounts/${accountId}/verify`,
      {
        verificationChannel: 'known_callback',
        verificationRef: `cb-${suffix}`,
        validUntil: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      },
    );
    expect(verAcc.status).toBe(200);

    const ownerSummaryOnline = await owner1.agent.req('GET', '/api/multicompany/mobile-summary');
    expect(ownerSummaryOnline.status).toBe(200);
    const entityRevision = (
      ownerSummaryOnline.json.changesSinceLastReview as {
        hasChanges: boolean;
        changedCount: number | null;
        currentRevisionId: string;
      }
    ).currentRevisionId;

    // Passing a different previousRevisionId reports hasChanges=true with changedCount=null
    // (honest: never fabricates a count from currently blocked/stale obligations).
    const changedRevSummary = await owner1.agent.req(
      'GET',
      `/api/multicompany/mobile-summary?previousRevisionId=rev_prior_different`,
    );
    expect(changedRevSummary.status).toBe(200);
    const revDelta = changedRevSummary.json.changesSinceLastReview as {
      hasChanges: boolean;
      changedCount: number | null;
      summaryEs: string;
    };
    expect(revDelta.hasChanges).toBe(true);
    expect(revDelta.changedCount).toBeNull();
    expect(revDelta.summaryEs).toContain('Se detectaron cambios');

    // Passing the same currentRevisionId reports hasChanges=false and changedCount=0
    const sameRevSummary = await owner1.agent.req(
      'GET',
      `/api/multicompany/mobile-summary?previousRevisionId=${encodeURIComponent(entityRevision)}`,
    );
    expect(sameRevSummary.status).toBe(200);
    expect(
      (sameRevSummary.json.changesSinceLastReview as { hasChanges: boolean; changedCount: number | null }),
    ).toMatchObject({ hasChanges: false, changedCount: 0 });
    const mobile9101 = (
      ownerSummaryOnline.json.items as Array<{
        folio: string;
        confirmationCircuit: {
          canConfirm: boolean;
          requiredRevisionId: string | null;
          previewEndpoint: string;
        };
      }>
    ).find((i) => i.folio === '9101')!;
    expect(mobile9101.confirmationCircuit.canConfirm).toBe(true);
    expect(mobile9101.confirmationCircuit.previewEndpoint).toBe('/api/approvals/preview');
    expect(mobile9101.confirmationCircuit.requiredRevisionId).toBeTruthy();
    expect(mobile9101.confirmationCircuit.requiredRevisionId).not.toBe(entityRevision);

    // Step-up issued against mobile9101.confirmationCircuit.requiredRevisionId authorizes /api/approvals/confirm!
    const stepUpRes = await owner1.agent.req('POST', '/api/approvals/step-up', {
      revisionId: mobile9101.confirmationCircuit.requiredRevisionId,
      authMethod: 'reauth_password',
      reauthProof: password,
    });
    expect(stepUpRes.status).toBe(201);
    const challengeId = (stepUpRes.json as { challengeId: string }).challengeId;

    const confirmRes = await owner1.agent.req('POST', '/api/approvals/confirm', {
      obligationId: obl1ReadyId,
      expectedAssessmentId: obl1ReadyAssessId,
      expectedRevisionId: mobile9101.confirmationCircuit.requiredRevisionId,
      stepUpChallengeId: challengeId,
      idempotencyKey: `mobile-confirm-9101-${suffix}`,
      rationale: 'Aprobación local vinculada a la revisión exacta desde el resumen móvil',
    });
    expect(confirmRes.status).toBe(201);

    const summaryResp = await reviewer1.agent.req(
      'GET',
      '/api/multicompany/mobile-summary?sort=responsible',
    );
    expect(summaryResp.status).toBe(200);
    const respFolios = (summaryResp.json.items as Array<{ folio: string }>).map((i) => i.folio);
    expect(respFolios).toEqual(['91028877', '9101']);

    // Report device_offline heartbeat -> mobile summary surfaces equipo apagado & blocks confirmation
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/device-heartbeat', {
          deviceId: 'pc-oficina-lago',
          deviceState: 'device_offline',
          lastSyncAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        })
      ).status,
    ).toBe(201);

    const offlineSummary = await owner1.agent.req('GET', '/api/multicompany/mobile-summary');
    expect(offlineSummary.status).toBe(200);
    expect(
      (offlineSummary.json.syncStatus as { deviceState: string; isStale: boolean }).deviceState,
    ).toBe('device_offline');
    expect(
      (offlineSummary.json.syncStatus as { deviceState: string; isStale: boolean }).isStale,
    ).toBe(true);
    expect((offlineSummary.json.totals as { verifiedReadyClp: number }).verifiedReadyClp).toBe(0);

    // Zero-leakage external notice check against full synthetic canary set
    const noticeRes = await reviewer1.agent.req('POST', '/api/multicompany/external-notices/preview', {
      eventCategory: 'sync_offline',
      urgency: 'high',
    });
    expect(noticeRes.status).toBe(201);
    const notice = noticeRes.json.notice as Parameters<typeof verifyExternalNoticeZeroLeakage>[0];
    const canaries: Record<string, string> = {
      companyRut: rut1,
      companyName: 'Comercial Lago Uno SpA',
      invoiceFolio: '91028877',
      amountClp: '2890000',
      bankAccount: '00-999-888777-00',
      siiPassword: 'ClaveSinteticaNoFiltrar',
      sessionToken: mcpKeyEntity1,
      contactEmail: owner1Email,
      rawXmlSnippet: `<RUT>${supplierRut}</RUT>`,
    };
    expect(verifyExternalNoticeZeroLeakage(notice, canaries)).toEqual({
      leaked: false,
      leakedKeys: [],
    });
    expect(
      verifyExternalNoticeZeroLeakage(
        { ...notice, messageEs: `${notice.messageEs} folio 91028877` },
        canaries,
      ),
    ).toEqual({
      leaked: true,
      leakedKeys: ['invoiceFolio'],
    });
    expect(notice.requiresAuthentication).toBe(true);
    expect(notice.containsAuthorityToken).toBe(false);
    expect(notice.authenticatedEntryUrl).toBe(`${ORIGIN}/?view=multicompany`);

    // -----------------------------------------------------------------------
    // 4. Template replication (definitions ONLY, 0 data) + cross-firm refusal
    // -----------------------------------------------------------------------
    const createdTpl = await reviewer1.agent.req('POST', '/api/multicompany/templates', {
      templateKey: 'rutina-viernes-e2e',
      name: 'Rutina de control de viernes',
      description: 'Verifica RCV, RPETC y cartola sin arrastrar datos.',
      scheduleCadence: 'weekly',
      requiredSources: ['sii_rcv', 'sii_rpetc', 'bank_feed'],
      ruleSpecs: [],
    });
    expect(createdTpl.status).toBe(201);

    // Replicating into Firm 2's Entity 3 MUST fail closed (403)
    const crossFirmReplicate = await reviewer1.agent.req(
      'POST',
      '/api/multicompany/templates/rutina-viernes-e2e/replicate',
      {
        targetTenantId: tenantFirm2,
        targetLegalEntityId: entity3,
      },
    );
    expect(crossFirmReplicate.status).toBe(403);
    expect(crossFirmReplicate.json.error).toBe('FORBIDDEN_TARGET_ENTITY_SCOPE');

    // Replicating into authorized Entity 2 copies ONLY the definition
    const replicated = await reviewer1.agent.req(
      'POST',
      '/api/multicompany/templates/rutina-viernes-e2e/replicate',
      {
        targetTenantId: tenantFirm1,
        targetLegalEntityId: entity2,
      },
    );
    expect(replicated.status).toBe(201);
    expect(replicated.json).toMatchObject({
      copiedDossiers: 0,
      copiedCredentials: 0,
      copiedPermissions: 0,
    });

    // Verify Entity 2 has the template and STILL only its own Folio 9201 (zero dossiers from Entity 1)
    expect(
      (await reviewer1.agent.req('POST', '/api/session/active-entity', scope2)).status,
    ).toBe(200);
    const e2Templates = await reviewer1.agent.req('GET', '/api/multicompany/templates');
    expect(e2Templates.status).toBe(200);
    expect(
      (e2Templates.json.templates as Array<{ templateKey: string }>).map((t) => t.templateKey),
    ).toContain('rutina-viernes-e2e');
    const e2Queue = await reviewer1.agent.req('GET', '/api/queue');
    expect(e2Queue.status).toBe(200);
    expect((e2Queue.json.items as Array<{ folio: string }>).map((i) => i.folio)).toEqual(['9201']);

    // -----------------------------------------------------------------------
    // 5. Mid-review revocation & removal: zero subsequent data for Reviewer 1,
    //    Entity 2 & Entity 3 unaffected, audit preserved for Owner 1!
    // -----------------------------------------------------------------------
    // Reviewer 1 switches back to Entity 1 (actively mid-review)
    expect(
      (await reviewer1.agent.req('POST', '/api/session/active-entity', scope1)).status,
    ).toBe(200);
    expect((await reviewer1.agent.req('GET', '/api/multicompany/mobile-summary')).status).toBe(200);

    // Regression #4 (P2): create a Bearer MCP key for Reviewer 1 on Entity 1,
    // verify bearer access to /api/receipt-keys works BEFORE revocation and fails closed AFTER revocation!
    const rev1McpKey = await createMcpApiKey(authPool, {
      tenantId: tenantFirm1,
      legalEntityId: entity1,
      createdByUserId: reviewer1Id,
      label: `rev1-receipt-key-${suffix}`,
      scopes: ['mcp:read'],
    });
    const receiptBeforeRevoke = await app.request('http://localhost:4100/api/receipt-keys', {
      method: 'GET',
      headers: { authorization: `Bearer ${rev1McpKey.rawKey}` },
    });
    // Auth passed and reached receipt route (503 because test app has no Ed25519 keyring configured)
    expect(receiptBeforeRevoke.status).toBe(503);

    // Owner 1 revokes Reviewer 1's invitation on Entity 1 mid-review
    const revoked = await owner1.agent.req(
      'POST',
      `/api/multicompany/invitations/${invRev1E1Id}/revoke`,
      { reasonCode: 'MID_REVIEW_REVOCATION_E2E', mode: 'revoked' },
    );
    expect(revoked.status).toBe(200);
    expect(revoked.json.membershipRemoved).toBe(true);
    expect(revoked.json.mcpKeysRevoked).toBe(1);

    // Bearer receipt request with Reviewer 1's revoked key fails closed immediately
    const receiptAfterRevoke = await app.request('http://localhost:4100/api/receipt-keys', {
      method: 'GET',
      headers: { authorization: `Bearer ${rev1McpKey.rawKey}` },
    });
    expect(receiptAfterRevoke.status).toBe(401);

    // Even if a Bearer key itself is NOT revoked in mcp_api_keys (e.g. invitation expired without key revocation),
    // verifyActiveEntityGuard inside isBearerReadReceiptEndpoint STILL rejects it with 403 INVITATION_REVOKED!
    const unrevokedKeyAfterInviteRevoked = await createMcpApiKey(authPool, {
      tenantId: tenantFirm1,
      legalEntityId: entity1,
      createdByUserId: reviewer1Id,
      label: `rev1-post-key-${suffix}`,
      scopes: ['mcp:read'],
    });
    const receiptBlockedByGuard = await app.request('http://localhost:4100/api/receipt-keys', {
      method: 'GET',
      headers: { authorization: `Bearer ${unrevokedKeyAfterInviteRevoked.rawKey}` },
    });
    expect(receiptBlockedByGuard.status).toBe(403);
    expect(((await receiptBlockedByGuard.json()) as { error: string }).error).toBe(
      'INVITATION_REVOKED',
    );

    // Reviewer 1's VERY NEXT requests on Entity 1 fail closed immediately with ZERO data!
    for (const blockedPath of [
      '/api/multicompany/mobile-summary',
      '/api/queue',
      '/api/semaforo',
      `/api/obligations/${obl1CededId}/audit`,
      '/api/digest/summary',
    ]) {
      const blocked = await reviewer1.agent.req('GET', blockedPath);
      expect(blocked.status).toBe(403);
      expect(JSON.stringify(blocked.json)).not.toContain('9101');
      expect(JSON.stringify(blocked.json)).not.toContain('91028877');
    }

    // Reviewer 1's /api/session no longer lists Entity 1 (activeScope = null, only Entity 2 remains)
    const rev1SessionAfter = await reviewer1.agent.req('GET', '/api/session');
    expect(rev1SessionAfter.status).toBe(200);
    expect(rev1SessionAfter.json.activeScope).toBeNull();
    expect(
      (rev1SessionAfter.json.memberships as Array<{ legalEntityId: string }>).map(
        (m) => m.legalEntityId,
      ),
    ).toEqual([entity2]);

    // Reviewer 1 switches to Entity 2 -> Entity 2 is completely unaffected & Entity 1 is absent from portfolio!
    expect(
      (await reviewer1.agent.req('POST', '/api/session/active-entity', scope2)).status,
    ).toBe(200);
    const rev1PortfolioAfter = await reviewer1.agent.req('GET', '/api/multicompany/portfolio');
    expect(rev1PortfolioAfter.status).toBe(200);
    expect(
      (rev1PortfolioAfter.json.entities as Array<{ legalEntityId: string }>).map(
        (e) => e.legalEntityId,
      ),
    ).toEqual([entity2]);

    // Entity 3 (Firm 2) is completely unaffected
    expect((await viewer2.agent.req('GET', `/api/obligations/${obl3Id}/audit`)).status).toBe(200);

    // Entity 1's Owner 1 STILL retains full immutable audit trail (obligations + revocation event)
    const owner1Invitations = await owner1.agent.req('GET', '/api/multicompany/invitations');
    expect(owner1Invitations.status).toBe(200);
    const auditTrail = owner1Invitations.json.auditTrail as Array<{
      invitationId: string;
      eventType: string;
    }>;
    expect(
      auditTrail.some((e) => e.invitationId === invRev1E1Id && e.eventType === 'revoked'),
    ).toBe(true);
    expect((await owner1.agent.req('GET', `/api/obligations/${obl1CededId}/audit`)).status).toBe(
      200,
    );

    // Regression (PR Lens #2 + Codex P2): dual-firm invitations with DIFFERENT roles!
    // contributor1 already holds active 'document_contributor' from 'firm-norte'.
    // Adding a lower-privilege 'viewer' invitation from 'firm-alpha' must NOT downgrade
    // membership, and removing 'firm-alpha' must preserve 'document_contributor' capability
    // (uploads still succeed!), until 'firm-norte' is also removed.
    const dualFirmAlpha = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-alpha',
      firmName: 'Estudio Alpha',
      inviteeUserId: contributor1Id,
      inviteeEmail: contributor1Email,
      role: 'viewer',
      capabilities: ['read'],
      validFrom,
      validUntil,
    });
    expect(dualFirmAlpha.status).toBe(201);

    const removeAlphaOnly = await owner1.agent.req('POST', '/api/multicompany/entities/remove', {
      targetUserId: contributor1Id,
      firmId: 'firm-alpha',
      reasonCode: 'REMOVE_ALPHA_KEEP_NORTE',
    });
    expect(removeAlphaOnly.status).toBe(200);
    // contributor1 still holds active 'document_contributor' invitation from 'firm-norte'!
    expect(removeAlphaOnly.json.membershipRemoved).toBe(false);
    expect(removeAlphaOnly.json.reconciledRole).toBe('document_contributor');
    expect((await contributor1.agent.req('GET', '/api/multicompany/mobile-summary')).status).toBe(
      200,
    );
    expect(
      (
        await contributor1.agent.req('POST', '/api/uploads/preview', {
          filename: 'still-allowed.csv',
          contentBase64: Buffer.from('Tipo Doc;RUT Proveedor;Folio\n', 'utf8').toString('base64'),
        })
      ).status,
    ).toBe(200);

    // Removing the remaining firm ('firm-norte') removes membership immediately!
    const removeNorte = await owner1.agent.req('POST', '/api/multicompany/entities/remove', {
      targetUserId: contributor1Id,
      firmId: 'firm-norte',
      reasonCode: 'REMOVE_LAST_FIRM',
    });
    expect(removeNorte.status).toBe(200);
    expect(removeNorte.json.membershipRemoved).toBe(true);
    expect(removeNorte.json.reconciledRole).toBeNull();
    expect((await contributor1.agent.req('GET', '/api/multicompany/mobile-summary')).status).toBe(
      403,
    );

    // Regression (Codex round 3):
    // (A) Simultaneous incomparable roles (document_contributor + analyst) preserve BOTH upload & review capabilities!
    const dualContrib = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-docs',
      firmName: 'Estudio Documental',
      inviteeUserId: contributor1Id,
      inviteeEmail: contributor1Email,
      role: 'document_contributor',
      capabilities: ['read', 'contribute_documents'],
      validFrom,
      validUntil,
    });
    expect(dualContrib.status).toBe(201);
    const dualAnalyst = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-review',
      firmName: 'Estudio Revisión',
      inviteeUserId: contributor1Id,
      inviteeEmail: contributor1Email,
      role: 'analyst',
      capabilities: ['read', 'review'],
      validFrom,
      validUntil,
    });
    expect(dualAnalyst.status).toBe(201);

    // Contributor+Analyst can BOTH upload documents AND create review templates/notices, but CANNOT approve!
    expect(
      (
        await contributor1.agent.req('POST', '/api/uploads/preview', {
          filename: 'both-roles.csv',
          contentBase64: Buffer.from('Tipo Doc;RUT Proveedor;Folio\n', 'utf8').toString('base64'),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await contributor1.agent.req('POST', '/api/multicompany/external-notices/preview', {
          eventCategory: 'pending_review',
          urgency: 'medium',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await contributor1.agent.req('POST', '/api/decisions', {
          obligationId: obl1ReadyId,
          expectedAssessmentId: obl1ReadyAssessId,
          action: 'hold_payment',
          idempotencyKey: `dual-no-approve-${suffix}`,
          rationale: 'No debe aprobar',
        })
      ).status,
    ).toBe(403);

    // (B) Expired short-lived admin invitation + active controller invitation immediately recomputes
    // live role to `controller`, blocking `INVITATION_ADMIN_ROLES` on `/api/multicompany/invitations`!
    const expAdminUser = await signUpAndSignIn(`exp-admin-${suffix}@norte.test`, 'Temp Admin');
    const pastFrom = new Date(Date.now() - 120_000).toISOString();
    const pastUntil = new Date(Date.now() - 60_000).toISOString();
    // Seed an already-expired admin invitation + a currently valid controller invitation,
    // and set membership to stale 'admin' to prove request-time recomputation blocks stale admin authority.
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-temp-admin',
          firmName: 'Estudio Admin Temporal',
          inviteeUserId: expAdminUser.userId,
          inviteeEmail: `exp-admin-${suffix}@norte.test`,
          role: 'admin',
          validFrom: pastFrom,
          validUntil: pastUntil,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-long-ctrl',
          firmName: 'Estudio Controller',
          inviteeUserId: expAdminUser.userId,
          inviteeEmail: `exp-admin-${suffix}@norte.test`,
          role: 'controller',
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    // Simulate stale 'admin' left in tenant_memberships after the admin invitation expired
    await upsertTenantMembership(authPool, {
      userId: expAdminUser.userId,
      tenantId: tenantFirm1,
      legalEntityId: entity1,
      role: 'admin',
    });
    // Live role recomputation drops expired 'admin' to 'controller': mobile summary works, invitation admin returns 403!
    expect((await expAdminUser.agent.req('GET', '/api/multicompany/mobile-summary')).status).toBe(
      200,
    );
    const staleAdminAttempt = await expAdminUser.agent.req('GET', '/api/multicompany/invitations');
    expect(staleAdminAttempt.status).toBe(403);
    expect(staleAdminAttempt.json.error).toBe('FORBIDDEN_ROLE');

    // (C) Future-dated invitation preserves membership for automatic activation at validFrom
    // while failing closed with 403 INVITATION_NOT_YET_VALID beforehand!
    const futureUser = await signUpAndSignIn(`future-${suffix}@norte.test`, 'Invitado Futuro');
    const futureFrom = new Date(Date.now() + 3_600_000).toISOString();
    const futureUntil = new Date(Date.now() + 86_400_000).toISOString();
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-future',
          firmName: 'Estudio Futuro',
          inviteeUserId: futureUser.userId,
          inviteeEmail: `future-${suffix}@norte.test`,
          role: 'viewer',
          validFrom: futureFrom,
          validUntil: futureUntil,
        })
      ).status,
    ).toBe(201);
    // Membership row exists so activation works automatically once validFrom arrives,
    // while requests before validFrom fail closed with 403 INVITATION_NOT_YET_VALID!
    const futureBlocked = await futureUser.agent.req('GET', '/api/multicompany/mobile-summary');
    expect(futureBlocked.status).toBe(403);
    expect(futureBlocked.json.error).toBe('INVITATION_NOT_YET_VALID');
    const futureSession = await futureUser.agent.req('GET', '/api/session');
    expect(futureSession.status).toBe(200);
    expect(futureSession.json.activeScope).toBeNull();
    expect((futureSession.json.memberships as unknown[]).length).toBe(0);

    // (D) Concurrent revocation of old invitation + creation of new invitation for the same user
    // is serialized under PostgreSQL advisory lock so the new invitation NEVER loses membership!
    const raceUser = await signUpAndSignIn(`race-${suffix}@norte.test`, 'Usuario Concurrencia');
    const raceOld = await owner1.agent.req('POST', '/api/multicompany/invitations', {
      firmId: 'firm-race-old',
      firmName: 'Estudio Race Viejo',
      inviteeUserId: raceUser.userId,
      inviteeEmail: `race-${suffix}@norte.test`,
      role: 'viewer',
      validFrom,
      validUntil,
    });
    expect(raceOld.status).toBe(201);
    const raceOldId = (raceOld.json.invitation as { id: string }).id;

    const [revokeRaceRes, createRaceRes] = await Promise.all([
      owner1.agent.req('POST', `/api/multicompany/invitations/${raceOldId}/revoke`, {
        reasonCode: 'CONCURRENT_REVOKE',
        mode: 'revoked',
      }),
      owner1.agent.req('POST', '/api/multicompany/invitations', {
        firmId: 'firm-race-new',
        firmName: 'Estudio Race Nuevo',
        inviteeUserId: raceUser.userId,
        inviteeEmail: `race-${suffix}@norte.test`,
        role: 'analyst',
        validFrom,
        validUntil,
      }),
    ]);
    expect(revokeRaceRes.status).toBe(200);
    expect(createRaceRes.status).toBe(201);
    // Regardless of which transaction won the lock first, the user MUST retain valid 'analyst' access for the new invitation!
    const raceSummary = await raceUser.agent.req('GET', '/api/multicompany/mobile-summary');
    expect(raceSummary.status).toBe(200);
    expect((raceSummary.json.entityScope as { activeRole: string }).activeRole).toBe('analyst');

    // (E) Role and capability checks stay bound to the SAME invitation grant (Codex P1):
    // A user holding a read-only `admin` invitation + a separate `controller` invitation with `approve`
    // MUST NOT administer invitations or create API keys (since the `admin` grant lacks `approve`),
    // while still being able to exercise `controller` financial decisions.
    const splitGrantUser = await signUpAndSignIn(
      `split-grant-${suffix}@norte.test`,
      'Usuario Grants Separados',
    );
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-ro-admin',
          firmName: 'Estudio Admin Lectura',
          inviteeUserId: splitGrantUser.userId,
          inviteeEmail: `split-grant-${suffix}@norte.test`,
          role: 'admin',
          capabilities: ['read'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-ctrl-approve',
          firmName: 'Estudio Controller Aprobador',
          inviteeUserId: splitGrantUser.userId,
          inviteeEmail: `split-grant-${suffix}@norte.test`,
          role: 'controller',
          capabilities: ['read', 'approve'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);

    // Owner/admin-only operations MUST fail with 403 CAPABILITY_NOT_GRANTED (never combine admin role + controller approve)
    const splitListInv = await splitGrantUser.agent.req('GET', '/api/multicompany/invitations');
    expect(splitListInv.status).toBe(403);
    expect(splitListInv.json.error).toBe('CAPABILITY_NOT_GRANTED');

    const splitCreateKey = await splitGrantUser.agent.req('POST', '/api/auth/api-keys', {
      label: `split-blocked-${suffix}`,
      scopes: ['mcp:read'],
    });
    expect(splitCreateKey.status).toBe(403);
    expect(splitCreateKey.json.error).toBe('CAPABILITY_NOT_GRANTED');

    // Controller financial operation is authorized by the controller grant itself
    const splitHold = await splitGrantUser.agent.req('POST', '/api/decisions', {
      obligationId: obl1ReadyId,
      expectedAssessmentId: obl1ReadyAssessId,
      action: 'hold_payment',
      idempotencyKey: `split-grant-hold-${suffix}`,
      rationale: 'Hold autorizado por grant controller',
    });
    expect(splitHold.status).toBe(201);

    // Read-only owner + full admin cannot combine owner role with admin approve to invite an owner
    const ownerRoPlusAdmin = await signUpAndSignIn(
      `owner-ro-admin-${suffix}@norte.test`,
      'Owner Lectura + Admin',
    );
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-ro-owner',
          firmName: 'Estudio Owner Lectura',
          inviteeUserId: ownerRoPlusAdmin.userId,
          inviteeEmail: `owner-ro-admin-${suffix}@norte.test`,
          role: 'owner',
          capabilities: ['read'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-full-admin',
          firmName: 'Estudio Admin Pleno',
          inviteeUserId: ownerRoPlusAdmin.userId,
          inviteeEmail: `owner-ro-admin-${suffix}@norte.test`,
          role: 'admin',
          capabilities: ['read', 'approve'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    const crossGrantEscalation = await ownerRoPlusAdmin.agent.req(
      'POST',
      '/api/multicompany/invitations',
      {
        firmId: 'firm-escalated',
        firmName: 'Estudio Escalado',
        inviteeUserId: raceUser.userId,
        inviteeEmail: `race-${suffix}@norte.test`,
        role: 'owner',
        capabilities: ['read', 'approve'],
        validFrom,
        validUntil,
      },
    );
    expect(crossGrantEscalation.status).toBe(403);
    expect(crossGrantEscalation.json.error).toBe('ROLE_ESCALATION_FORBIDDEN');

    // (F) Template replication authorizes target entity against LIVE invitation grants (Codex P2):
    // When target entity's stored tenant_memberships role is still `document_contributor` (e.g.
    // because a future-dated `analyst` invitation activated once `validFrom` passed), replicating
    // a template from Entity 1 -> Entity 2 MUST succeed via live invitation evaluation!
    const liveReplUser = await signUpAndSignIn(
      `live-repl-${suffix}@norte.test`,
      'Analista Activado Target',
    );
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-repl-src',
          firmName: 'Estudio Repl Origen',
          inviteeUserId: liveReplUser.userId,
          inviteeEmail: `live-repl-${suffix}@norte.test`,
          role: 'analyst',
          capabilities: ['read', 'review'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    // Switch owner1 to Entity 2 to issue contributor + now-valid analyst invitations on Entity 2
    expect((await owner1.agent.req('POST', '/api/session/active-entity', scope2)).status).toBe(200);
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-repl-dst-contrib',
          firmName: 'Estudio Repl Destino Contrib',
          inviteeUserId: liveReplUser.userId,
          inviteeEmail: `live-repl-${suffix}@norte.test`,
          role: 'document_contributor',
          capabilities: ['read', 'contribute_documents'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-repl-dst-analyst',
          firmName: 'Estudio Repl Destino Analista',
          inviteeUserId: liveReplUser.userId,
          inviteeEmail: `live-repl-${suffix}@norte.test`,
          role: 'analyst',
          capabilities: ['read', 'review'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    // Simulate stored membership still holding `document_contributor` from before the analyst grant's validFrom
    await upsertTenantMembership(authPool, {
      userId: liveReplUser.userId,
      tenantId: tenantFirm1,
      legalEntityId: entity2,
      role: 'document_contributor',
    });

    // Switch liveReplUser to Entity 1 and replicate template to Entity 2 -> succeeds via live analyst grant!
    expect((await liveReplUser.agent.req('POST', '/api/session/active-entity', scope1)).status).toBe(
      200,
    );
    const liveReplicate = await liveReplUser.agent.req(
      'POST',
      '/api/multicompany/templates/rutina-viernes-e2e/replicate',
      {
        targetTenantId: tenantFirm1,
        targetLegalEntityId: entity2,
        targetTemplateKey: `rutina-live-target-${suffix}`,
      },
    );
    expect(liveReplicate.status).toBe(201);

    // Conversely, a read-only analyst grant on Entity 2 MUST be rejected (403) on replication!
    const roTargetUser = await signUpAndSignIn(
      `ro-target-${suffix}@norte.test`,
      'Analista Lectura Destino',
    );
    expect((await owner1.agent.req('POST', '/api/session/active-entity', scope1)).status).toBe(200);
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-ro-src',
          firmName: 'Estudio RO Origen',
          inviteeUserId: roTargetUser.userId,
          inviteeEmail: `ro-target-${suffix}@norte.test`,
          role: 'analyst',
          capabilities: ['read', 'review'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    expect((await owner1.agent.req('POST', '/api/session/active-entity', scope2)).status).toBe(200);
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-ro-dst',
          firmName: 'Estudio RO Destino',
          inviteeUserId: roTargetUser.userId,
          inviteeEmail: `ro-target-${suffix}@norte.test`,
          role: 'analyst',
          capabilities: ['read'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);
    expect((await roTargetUser.agent.req('POST', '/api/session/active-entity', scope1)).status).toBe(
      200,
    );
    const roReplicate = await roTargetUser.agent.req(
      'POST',
      '/api/multicompany/templates/rutina-viernes-e2e/replicate',
      {
        targetTenantId: tenantFirm1,
        targetLegalEntityId: entity2,
        targetTemplateKey: `rutina-ro-blocked-${suffix}`,
      },
    );
    expect(roReplicate.status).toBe(403);
    expect(roReplicate.json.error).toBe('FORBIDDEN_TARGET_ENTITY_SCOPE');

    // (G) Direct memberships are protected from being downgraded or deleted by invitation APIs (Codex P1):
    // An invited `admin` on Entity 1 CANNOT invite the existing direct `owner1` as a `viewer`
    // and CANNOT remove `owner1`'s direct membership via `/api/multicompany/entities/remove`!
    expect((await owner1.agent.req('POST', '/api/session/active-entity', scope1)).status).toBe(200);
    const invitedAdmin = await signUpAndSignIn(
      `invited-admin-${suffix}@norte.test`,
      'Admin Invitado',
    );
    expect(
      (
        await owner1.agent.req('POST', '/api/multicompany/invitations', {
          firmId: 'firm-invited-admin',
          firmName: 'Estudio Admin Invitado',
          inviteeUserId: invitedAdmin.userId,
          inviteeEmail: `invited-admin-${suffix}@norte.test`,
          role: 'admin',
          capabilities: ['read', 'approve'],
          validFrom,
          validUntil,
        })
      ).status,
    ).toBe(201);

    const downgradeDirectOwner = await invitedAdmin.agent.req(
      'POST',
      '/api/multicompany/invitations',
      {
        firmId: 'firm-hijack',
        firmName: 'Estudio Hijack',
        inviteeUserId: owner1Id,
        inviteeEmail: owner1Email,
        role: 'viewer',
        capabilities: ['read'],
        validFrom,
        validUntil,
      },
    );
    expect(downgradeDirectOwner.status).toBe(409);
    expect(downgradeDirectOwner.json.error).toBe('DIRECT_MEMBERSHIP_PROTECTED');

    const removeDirectOwner = await invitedAdmin.agent.req(
      'POST',
      '/api/multicompany/entities/remove',
      {
        targetUserId: owner1Id,
        reasonCode: 'ATTEMPT_REMOVE_DIRECT_OWNER',
      },
    );
    expect(removeDirectOwner.status).toBe(409);
    expect(removeDirectOwner.json.error).toBe('DIRECT_MEMBERSHIP_PROTECTED');

    // Direct owner1 still retains full direct owner authority with zero invitations overwriting it!
    const owner1StillOwner = await owner1.agent.req('GET', '/api/multicompany/invitations');
    expect(owner1StillOwner.status).toBe(200);
    expect(
      (owner1StillOwner.json.invitations as Array<{ inviteeUserId: string }>).some(
        (inv) => inv.inviteeUserId === owner1Id,
      ),
    ).toBe(false);
  });
});
