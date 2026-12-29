import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  evaluateAndPersistCession,
  ingestObligation,
  recordSourceSnapshot,
  upsertTenantMembership,
} from '@cotejo/db';
import { createDecisionDraft, signDecisionDraftToken } from '@cotejo/mcp';
import { createCotejoApp } from '../src/app.js';
import { createCotejoAuth } from '../src/auth.js';
import { siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_URL =
  process.env.AUTH_DATABASE_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const ORIGIN = 'http://localhost:5173';
const DRAFT_SECRET = 'synthetic-approval-binding-e2e-secret-32b!';
const STEP_UP_TEST_SECRET = 'synthetic-step-up-verifier-key-32bytes!';

function signTestStepUpProof(actorId: string, revisionId: string, authMethod: string): string {
  return crypto
    .createHmac('sha256', STEP_UP_TEST_SECRET)
    .update(`${actorId}:${revisionId}:${authMethod}`)
    .digest('hex');
}

describe('Approval Version Binding & Payee Master API E2E (Issue #12)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let app: ReturnType<typeof createCotejoApp>;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
  const entityRutA1 = '77250001-3';
  const entityRutA2 = '77250002-1';
  const supplierRut = '76888999-2';

  function req(
    path: string,
    opts: {
      method?: string;
      actor?: string | null;
      origin?: string | null;
      body?: unknown;
    } = {},
  ) {
    const headers: Record<string, string> = {};
    if (opts.actor !== null) headers['x-test-actor'] = opts.actor ?? 'cfo-1';
    if (opts.origin !== null) headers['origin'] = opts.origin ?? ORIGIN;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    return app.request(path, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  }

  async function seedCleanInvoice(folio: string, amountClp = 1_000_000) {
    const now = new Date();
    const ing = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: supplierRut,
      folio,
      documentType: 'dte_33',
      amountClp,
      issuedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      source: 'sii_rcv_csv',
      rawHash: crypto.createHash('sha256').update(`${entityA1}:${folio}`).digest('hex'),
    });
    await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const assessment = await evaluateAndPersistCession(runtimePool, scopeA1, ing.obligationId);
    expect(assessment.assessment.result).toBe('clean');
    return { obligationId: ing.obligationId, assessmentId: assessment.id };
  }

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'E2E Approval Org')`, [
      tenantA,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'E2E Approval Entity 1 SpA', 'CL'),
              ($1, $3, 'E2E Approval Entity 2 Ltda', 'CL')`,
      [tenantA, entityA1, entityA2],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4), ($1, $5, $6, 'CL_RUT', $7)`,
      [
        tenantA, entityA1, crypto.randomUUID(), entityRutA1,
        entityA2, crypto.randomUUID(), entityRutA2,
      ],
    );

    const actors: Record<
      string,
      { tenantId: string; legalEntityId: string; actorId: string; role: string }
    > = {
      'analyst-1': { tenantId: tenantA, legalEntityId: entityA1, actorId: 'analyst-1', role: 'controller' },
      'cfo-1': { tenantId: tenantA, legalEntityId: entityA1, actorId: 'cfo-1', role: 'cfo' },
      'controller-2': { tenantId: tenantA, legalEntityId: entityA1, actorId: 'controller-2', role: 'controller' },
      'viewer-1': { tenantId: tenantA, legalEntityId: entityA1, actorId: 'viewer-1', role: 'viewer' },
      'other-entity': { tenantId: tenantA, legalEntityId: entityA2, actorId: 'cfo-2', role: 'cfo' },
    };

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async (request) => {
        const key = request.headers.get('x-test-actor');
        if (!key || !actors[key]) return null;
        const a = actors[key]!;
        return {
          actorId: a.actorId,
          role: a.role,
          scope: { tenantId: a.tenantId, legalEntityId: a.legalEntityId },
        };
      },
      verifyStepUpAuth: async ({ session, revisionId, authMethod, reauthProof }) => {
        const expected = signTestStepUpProof(session.actorId, revisionId, authMethod);
        const a = Buffer.from(reauthProof);
        const b = Buffer.from(expected);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          return { verified: true };
        }
        return { verified: false, reason: 'INVALID_STEP_UP_ASSERTION' };
      },
    });
  });

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
  });

  it('enforces JSON CSRF, authentication, role boundaries, and independent human payee verification', async () => {
    // Missing Origin -> 403 CSRF
    const csrfBlocked = await req('/api/payees', {
      origin: null,
      body: {
        issuerRut: supplierRut,
        legalName: 'Proveedor E2E Ltda',
        provenanceSource: 'supplier_onboarding',
        provenanceRef: 'onb-e2e-1',
      },
    });
    expect(csrfBlocked.status).toBe(403);

    // Unauthenticated -> 401
    const unauth = await req('/api/payees', { actor: null });
    expect(unauth.status).toBe(401);

    // Viewer cannot mutate -> 403
    const viewerBlocked = await req('/api/payees', {
      actor: 'viewer-1',
      body: {
        issuerRut: supplierRut,
        legalName: 'Proveedor E2E Ltda',
        provenanceSource: 'supplier_onboarding',
        provenanceRef: 'onb-e2e-1',
      },
    });
    expect(viewerBlocked.status).toBe(403);

    // Register payee & propose account as analyst-1
    const payeeRes = await req('/api/payees', {
      actor: 'analyst-1',
      body: {
        issuerRut: supplierRut,
        legalName: 'Proveedor E2E Ltda',
        provenanceSource: 'supplier_onboarding',
        provenanceRef: 'onb-e2e-1',
      },
    });
    expect(payeeRes.status).toBe(201);
    const payee = (await payeeRes.json()) as { payeeId: string };

    const rawAccountNum = '00112233445566';
    const accRes = await req(`/api/payees/${payee.payeeId}/accounts`, {
      actor: 'analyst-1',
      body: {
        bankCode: '001',
        accountType: 'checking',
        accountNumber: rawAccountNum,
        provenanceSource: 'bank_confirmation',
        provenanceRef: 'cert-e2e-1',
      },
    });
    expect(accRes.status).toBe(201);
    const accJson = (await accRes.json()) as { account: { accountId: string; accountLast4: string } };
    expect(accJson.account.accountLast4).toBe('5566');
    expect(JSON.stringify(accJson)).not.toContain(rawAccountNum);

    // Self-verification by analyst-1 MUST fail closed (403)
    const selfVerify = await req(
      `/api/payees/${payee.payeeId}/accounts/${accJson.account.accountId}/verify`,
      {
        actor: 'analyst-1',
        body: {
          verificationChannel: 'known_callback',
          verificationRef: 'cb-self',
          validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        },
      },
    );
    expect(selfVerify.status).toBe(403);
    expect(((await selfVerify.json()) as { error: string }).error).toBe(
      'INDEPENDENT_VERIFIER_REQUIRED',
    );

    // Independent verification by controller-2 succeeds
    const indepVerify = await req(
      `/api/payees/${payee.payeeId}/accounts/${accJson.account.accountId}/verify`,
      {
        actor: 'controller-2',
        body: {
          verificationChannel: 'known_callback',
          verificationRef: 'cb-verified-1',
          validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        },
      },
    );
    expect(indepVerify.status).toBe(200);
    expect(((await indepVerify.json()) as { status: string }).status).toBe('verified');
  });

  it('prevents double confirmation by two concurrent reviewers and handles account change, late cession, permission revocation, and expired MCP drafts', async () => {
    const payeesRes = await req('/api/payees');
    const { payees } = (await payeesRes.json()) as {
      payees: Array<{ payee: { payeeId: string } }>;
    };
    const payeeId = payees[0]!.payee.payeeId;

    // 1. Concurrent confirmation by two reviewers on the same live revision
    const inv1 = await seedCleanInvoice(`E2E-CONC-${Date.now()}`);
    const previewRes = await req('/api/approvals/preview', {
      body: { obligationId: inv1.obligationId },
    });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      binding: boolean;
      revisionId: string;
      approvable: boolean;
      snapshot: {
        company: { entityRut: string };
        currency: string;
        totalNetAmountClp: number;
        destinationAccount: { accountId: string; status: string };
      };
    };
    expect(preview.binding).toBe(false);
    expect(preview.approvable).toBe(true);
    expect(preview.snapshot.company.entityRut).toBe(entityRutA1);
    expect(preview.snapshot.currency).toBe('CLP');
    expect(preview.snapshot.totalNetAmountClp).toBe(1_000_000);

    // Arbitrary unverified 6-char proof MUST fail closed (403) before issuing any challenge
    const forgedStepUp = await req('/api/approvals/step-up', {
      actor: 'cfo-1',
      body: {
        revisionId: preview.revisionId,
        authMethod: 'passkey_webauthn',
        reauthProof: '123456',
      },
    });
    expect(forgedStepUp.status).toBe(403);
    expect(((await forgedStepUp.json()) as { error: string }).error).toBe('STEP_UP_AUTH_FAILED');

    const [su1Res, su2Res] = await Promise.all([
      req('/api/approvals/step-up', {
        actor: 'cfo-1',
        body: {
          revisionId: preview.revisionId,
          authMethod: 'passkey_webauthn',
          reauthProof: signTestStepUpProof('cfo-1', preview.revisionId, 'passkey_webauthn'),
        },
      }),
      req('/api/approvals/step-up', {
        actor: 'controller-2',
        body: {
          revisionId: preview.revisionId,
          authMethod: 'totp_mfa',
          reauthProof: signTestStepUpProof('controller-2', preview.revisionId, 'totp_mfa'),
        },
      }),
    ]);
    const su1 = (await su1Res.json()) as { challengeId: string };
    const su2 = (await su2Res.json()) as { challengeId: string };

    const [c1, c2] = await Promise.all([
      req('/api/approvals/confirm', {
        actor: 'cfo-1',
        body: {
          obligationId: inv1.obligationId,
          expectedAssessmentId: inv1.assessmentId,
          expectedRevisionId: preview.revisionId,
          stepUpChallengeId: su1.challengeId,
          idempotencyKey: `e2e-c1-${crypto.randomUUID()}`,
          rationale: 'CFO confirma nómina vigente',
        },
      }),
      req('/api/approvals/confirm', {
        actor: 'controller-2',
        body: {
          obligationId: inv1.obligationId,
          expectedAssessmentId: inv1.assessmentId,
          expectedRevisionId: preview.revisionId,
          stepUpChallengeId: su2.challengeId,
          idempotencyKey: `e2e-c2-${crypto.randomUUID()}`,
          rationale: 'Controller confirma concurrentemente',
        },
      }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const winnerBody = (c1.status === 201 ? await c1.json() : await c2.json()) as {
      id: string;
      status: string;
    };
    const loserBody = (c1.status === 409 ? await c1.json() : await c2.json()) as { error: string };
    expect(loserBody.error).toBe('REVISION_ALREADY_CONFIRMED');

    // Cross-entity read is 404
    const crossRead = await req(`/api/approvals/${winnerBody.id}`, { actor: 'other-entity' });
    expect(crossRead.status).toBe(404);

    // 2. Account modification supersedes active binding via append-only event
    const newAccRes = await req(`/api/payees/${payeeId}/accounts`, {
      actor: 'analyst-1',
      body: {
        bankCode: '037',
        accountType: 'checking',
        accountNumber: '00998877665544',
        provenanceSource: 'bank_confirmation',
        provenanceRef: 'cert-e2e-2',
      },
    });
    expect(newAccRes.status).toBe(201);
    const newAcc = (await newAccRes.json()) as {
      account: { accountId: string };
      invalidatedBindingIds: string[];
    };
    expect(newAcc.invalidatedBindingIds).toContain(winnerBody.id);

    const historyRes = await req(`/api/approvals/${winnerBody.id}`);
    const history = (await historyRes.json()) as {
      status: string;
      events: Array<{ eventType: string; changeCodes: string[] }>;
    };
    expect(history.status).toBe('superseded_material_change');
    expect(history.events.map((e) => e.eventType)).toEqual([
      'confirmed',
      'superseded_material_change',
    ]);
    expect(history.events[1]!.changeCodes).toContain('ACCOUNT_CHANGED');

    // Independently verify new account for next scenarios
    const verifyNewAcc = await req(
      `/api/payees/${payeeId}/accounts/${newAcc.account.accountId}/verify`,
      {
        actor: 'controller-2',
        body: {
          verificationChannel: 'signed_bank_certificate',
          verificationRef: 'cert-e2e-verified-2',
          validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        },
      },
    );
    expect(verifyNewAcc.status).toBe(200);

    // 3. Permission grant -> bound confirmation -> permission revoke invalidates approval
    const permRes = await req('/api/permissions', {
      actor: 'cfo-1',
      body: {
        subjectPersonId: 'cfo-1',
        applicationId: 'cotejo-web',
        deviceId: 'dev-e2e-1',
        environment: 'local',
        purpose: 'review_obligations',
        operations: ['start_review', 'resume_review'],
        allowedFields: ['obligation.folio', 'obligation.amount_clp'],
        validFrom: new Date(Date.now() - 60_000).toISOString(),
        validUntil: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      },
    });
    expect(permRes.status).toBe(201);
    const perm = (await permRes.json()) as { id: string };

    const inv2 = await seedCleanInvoice(`E2E-PERM-${Date.now()}`);
    const prev2Res = await req('/api/approvals/preview', {
      actor: 'cfo-1',
      body: { obligationId: inv2.obligationId, permissionId: perm.id },
    });
    const prev2 = (await prev2Res.json()) as { revisionId: string };
    const suPermRes = await req('/api/approvals/step-up', {
      actor: 'cfo-1',
      body: {
        revisionId: prev2.revisionId,
        authMethod: 'hardware_token',
        reauthProof: signTestStepUpProof('cfo-1', prev2.revisionId, 'hardware_token'),
      },
    });
    const suPerm = (await suPermRes.json()) as { challengeId: string };
    const confPermRes = await req('/api/approvals/confirm', {
      actor: 'cfo-1',
      body: {
        obligationId: inv2.obligationId,
        expectedAssessmentId: inv2.assessmentId,
        expectedRevisionId: prev2.revisionId,
        permissionId: perm.id,
        stepUpChallengeId: suPerm.challengeId,
        idempotencyKey: `e2e-perm-${crypto.randomUUID()}`,
        rationale: 'Aprobación vinculada a permiso',
      },
    });
    expect(confPermRes.status).toBe(201);
    const confPerm = (await confPermRes.json()) as { id: string };

    const revokeRes = await req(`/api/permissions/${perm.id}/revoke`, {
      actor: 'cfo-1',
      body: { reasonCode: 'PERM_REVOKED_E2E' },
    });
    expect(revokeRes.status).toBe(200);

    // Viewer MUST NOT be allowed to trigger mutating revalidation (403 FORBIDDEN_ROLE)
    const viewerReval = await req(`/api/approvals/${confPerm.id}/revalidate`, {
      actor: 'viewer-1',
      method: 'POST',
    });
    expect(viewerReval.status).toBe(403);

    const revalRes = await req(`/api/approvals/${confPerm.id}/revalidate`, {
      actor: 'cfo-1',
      method: 'POST',
    });
    expect(revalRes.status).toBe(200);
    const reval = (await revalRes.json()) as {
      valid: boolean;
      status: string;
      changes: string[];
    };
    expect(reval.valid).toBe(false);
    expect(reval.status).toBe('superseded_material_change');
    expect(reval.changes).toContain('PERMISSION_REVOKED');

    // 4. Late cession invalidates active binding
    const folioCes = String(900000 + Math.floor(Math.random() * 99999));
    const inv3 = await seedCleanInvoice(folioCes);
    const prev3Res = await req('/api/approvals/preview', {
      actor: 'cfo-1',
      body: { obligationId: inv3.obligationId },
    });
    const prev3 = (await prev3Res.json()) as { revisionId: string };
    const suCesRes = await req('/api/approvals/step-up', {
      actor: 'cfo-1',
      body: {
        revisionId: prev3.revisionId,
        authMethod: 'passkey_webauthn',
        reauthProof: signTestStepUpProof('cfo-1', prev3.revisionId, 'passkey_webauthn'),
      },
    });
    const suCes = (await suCesRes.json()) as { challengeId: string };
    const confCesRes = await req('/api/approvals/confirm', {
      actor: 'cfo-1',
      body: {
        obligationId: inv3.obligationId,
        expectedAssessmentId: inv3.assessmentId,
        expectedRevisionId: prev3.revisionId,
        stepUpChallengeId: suCes.challengeId,
        idempotencyKey: `e2e-ces-${crypto.randomUUID()}`,
        rationale: 'Aprobación antes de cesión tardía E2E',
      },
    });
    expect(confCesRes.status).toBe(201);
    const confCes = (await confCesRes.json()) as { id: string };

    const cessionCsv = siiCessionsTxt(
      [{ issuerRut: supplierRut, folio: folioCes, cessionaire: 'Factoring Sintetico S.A.' }],
      {
        rut: entityRutA1,
        from: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        to: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      },
    );
    const ingestCes = await req('/api/ingest/rpetc', {
      actor: 'cfo-1',
      body: {
        format: 'csv',
        content: cessionCsv,
        status: 'complete',
        validForHours: 24,
        downloadedAt: new Date().toISOString(),
      },
    });
    expect(ingestCes.status).toBe(200);
    const ingestCesJson = (await ingestCes.json()) as { matchedCessions: number };
    expect(ingestCesJson.matchedCessions).toBe(1);

    const cesHistory = (await (await req(`/api/approvals/${confCes.id}`)).json()) as {
      status: string;
      events: Array<{ eventType: string; changeCodes: string[] }>;
    };
    expect(cesHistory.status).toBe('superseded_material_change');
    expect(cesHistory.events[1]!.changeCodes).toContain('CESSION_CHANGED');

    // 5. MCP Draft link: expired draft rejected, valid draft opens authenticated preview & confirms once
    const inv4 = await seedCleanInvoice(`E2E-DRAFT-${Date.now()}`);
    const expiredToken = signDecisionDraftToken(
      {
        tenantId: tenantA,
        legalEntityId: entityA1,
        obligationId: inv4.obligationId,
        expectedAssessmentId: inv4.assessmentId,
        proposedAction: 'approve_for_payment',
        rationale: 'Borrador vencido de agente',
        agentLabel: 'SyntheticAgent',
        issuedAtEpochMs: Date.now() - 120_000,
        expiresAtEpochMs: Date.now() - 1_000,
      },
      DRAFT_SECRET,
    );

    const expiredPreview = await req('/api/approvals/preview', {
      actor: 'cfo-1',
      body: { draftToken: expiredToken },
    });
    expect(expiredPreview.status).toBe(400);
    expect(((await expiredPreview.json()) as { error: string }).error).toBe('DRAFT_TOKEN_EXPIRED');

    const createdDraft = await createDecisionDraft(
      { pool: runtimePool, scope: scopeA1, webBaseUrl: ORIGIN, draftSigningSecret: DRAFT_SECRET },
      {
        obligationId: inv4.obligationId,
        expectedAssessmentId: inv4.assessmentId,
        proposedAction: 'approve_for_payment',
        rationale: 'Borrador MCP para revisión humana autenticada',
        agentLabel: 'SyntheticAgent',
      },
    );
    expect(createdDraft.ok).toBe(true);
    const validToken = (createdDraft as { ok: true; reviewUrl: string }).reviewUrl.split('#draft=')[1]!;

    // Unauthenticated preview with valid draft token MUST fail (401)
    const unauthDraft = await req('/api/approvals/preview', {
      actor: null,
      body: { draftToken: validToken },
    });
    expect(unauthDraft.status).toBe(401);

    // Authenticated preview returns non-binding summary
    const draftPrevRes = await req('/api/approvals/preview', {
      actor: 'cfo-1',
      body: { draftToken: validToken },
    });
    expect(draftPrevRes.status).toBe(200);
    const draftPrev = (await draftPrevRes.json()) as {
      binding: boolean;
      revisionId: string;
      draft: { stale: boolean };
    };
    expect(draftPrev.binding).toBe(false);
    expect(draftPrev.draft.stale).toBe(false);

    // Step-up + confirm bound to draft
    const suDraftRes = await req('/api/approvals/step-up', {
      actor: 'cfo-1',
      body: {
        revisionId: draftPrev.revisionId,
        authMethod: 'passkey_webauthn',
        reauthProof: signTestStepUpProof('cfo-1', draftPrev.revisionId, 'passkey_webauthn'),
      },
    });
    const suDraft = (await suDraftRes.json()) as { challengeId: string };
    const confirmDraft = await req('/api/approvals/confirm', {
      actor: 'cfo-1',
      body: {
        obligationId: inv4.obligationId,
        expectedAssessmentId: inv4.assessmentId,
        expectedRevisionId: draftPrev.revisionId,
        stepUpChallengeId: suDraft.challengeId,
        idempotencyKey: `e2e-draft-${crypto.randomUUID()}`,
        rationale: 'CFO aprueba tras revisar borrador MCP',
        draftToken: validToken,
      },
    });
    expect(confirmDraft.status).toBe(201);

    // Reusing the same draft link MUST fail (409 DRAFT_ALREADY_USED)
    const suDraft2Res = await req('/api/approvals/step-up', {
      actor: 'cfo-1',
      body: {
        revisionId: draftPrev.revisionId,
        authMethod: 'passkey_webauthn',
        reauthProof: signTestStepUpProof('cfo-1', draftPrev.revisionId, 'passkey_webauthn'),
      },
    });
    const suDraft2 = (await suDraft2Res.json()) as { challengeId: string };
    const replayDraft = await req('/api/approvals/confirm', {
      actor: 'cfo-1',
      body: {
        obligationId: inv4.obligationId,
        expectedAssessmentId: inv4.assessmentId,
        expectedRevisionId: draftPrev.revisionId,
        stepUpChallengeId: suDraft2.challengeId,
        idempotencyKey: `e2e-draft-replay-${crypto.randomUUID()}`,
        rationale: 'Intento de reuso de borrador',
        draftToken: validToken,
      },
    });
    expect(replayDraft.status).toBe(409);
    expect(((await replayDraft.json()) as { error: string }).error).toBe('DRAFT_ALREADY_USED');

    // Cross-endpoint check A: draft confirmed via /api/approvals/confirm MUST also be seen as used by /api/drafts/decide
    const crossDecide = await req('/api/drafts/decide', {
      actor: 'cfo-1',
      body: { token: validToken, outcome: 'reject', rationale: 'Intento de rechazar borrador ya aprobado' },
    });
    expect(crossDecide.status).toBe(409);
    expect(((await crossDecide.json()) as { error: string }).error).toBe('DRAFT_ALREADY_USED');

    // Cross-endpoint check B: draft rejected via /api/drafts/decide MUST NOT be confirmable via /api/approvals/confirm
    const inv5 = await seedCleanInvoice(String(700000 + Math.floor(Math.random() * 99999)));
    const draft5 = await createDecisionDraft(
      { pool: runtimePool, scope: scopeA1, webBaseUrl: ORIGIN, draftSigningSecret: DRAFT_SECRET },
      {
        obligationId: inv5.obligationId,
        expectedAssessmentId: inv5.assessmentId,
        proposedAction: 'approve_for_payment',
        rationale: 'Borrador que será rechazado por /api/drafts/decide',
        agentLabel: 'SyntheticAgent',
      },
    );
    expect(draft5.ok).toBe(true);
    const rejectedToken = (draft5 as { ok: true; reviewUrl: string }).reviewUrl.split('#draft=')[1]!;
    const rejectRes = await req('/api/drafts/decide', {
      actor: 'cfo-1',
      body: { token: rejectedToken, outcome: 'reject', rationale: 'Rechazado por revisor humano' },
    });
    expect(rejectRes.status).toBe(201);

    const prev5Res = await req('/api/approvals/preview', {
      actor: 'cfo-1',
      body: { obligationId: inv5.obligationId },
    });
    const prev5 = (await prev5Res.json()) as { revisionId: string };
    const su5Res = await req('/api/approvals/step-up', {
      actor: 'cfo-1',
      body: {
        revisionId: prev5.revisionId,
        authMethod: 'passkey_webauthn',
        reauthProof: signTestStepUpProof('cfo-1', prev5.revisionId, 'passkey_webauthn'),
      },
    });
    const su5 = (await su5Res.json()) as { challengeId: string };
    const confirmRejected = await req('/api/approvals/confirm', {
      actor: 'cfo-1',
      body: {
        obligationId: inv5.obligationId,
        expectedAssessmentId: inv5.assessmentId,
        expectedRevisionId: prev5.revisionId,
        stepUpChallengeId: su5.challengeId,
        idempotencyKey: `e2e-rejected-draft-${crypto.randomUUID()}`,
        rationale: 'Intento de aprobar borrador ya rechazado',
        draftToken: rejectedToken,
      },
    });
    expect(confirmRejected.status).toBe(409);
    expect(((await confirmRejected.json()) as { error: string }).error).toBe('DRAFT_ALREADY_USED');
  });

  it('blocks payment batch export when account verification expires before C1 TTL without manual revalidation', async () => {
    const payeesRes = await req('/api/payees');
    const { payees } = (await payeesRes.json()) as {
      payees: Array<{ payee: { payeeId: string } }>;
    };
    const payeeId = payees[0]!.payee.payeeId;

    // Propose & independently verify an account whose verification expires in 1.5s (C1 is valid 6h)
    const shortAccRes = await req(`/api/payees/${payeeId}/accounts`, {
      actor: 'analyst-1',
      body: {
        bankCode: '012',
        accountType: 'checking',
        accountNumber: '00123456780099',
        provenanceSource: 'bank_confirmation',
        provenanceRef: 'cert-short-expiry',
      },
    });
    expect(shortAccRes.status).toBe(201);
    const shortAcc = (await shortAccRes.json()) as { account: { accountId: string } };
    const verifyShort = await req(
      `/api/payees/${payeeId}/accounts/${shortAcc.account.accountId}/verify`,
      {
        actor: 'controller-2',
        body: {
          verificationChannel: 'known_callback',
          verificationRef: 'cb-short-expiry',
          validUntil: new Date(Date.now() + 1_500).toISOString(),
        },
      },
    );
    expect(verifyShort.status).toBe(200);

    const inv = await seedCleanInvoice(String(800000 + Math.floor(Math.random() * 99999)));
    const prevRes = await req('/api/approvals/preview', {
      actor: 'cfo-1',
      body: { obligationId: inv.obligationId },
    });
    const prev = (await prevRes.json()) as { revisionId: string; approvable: boolean };
    expect(prev.approvable).toBe(true);

    const suRes = await req('/api/approvals/step-up', {
      actor: 'cfo-1',
      body: {
        revisionId: prev.revisionId,
        authMethod: 'passkey_webauthn',
        reauthProof: signTestStepUpProof('cfo-1', prev.revisionId, 'passkey_webauthn'),
      },
    });
    expect(suRes.status).toBe(201);
    const su = (await suRes.json()) as { challengeId: string };

    const confRes = await req('/api/approvals/confirm', {
      actor: 'cfo-1',
      body: {
        obligationId: inv.obligationId,
        expectedAssessmentId: inv.assessmentId,
        expectedRevisionId: prev.revisionId,
        stepUpChallengeId: su.challengeId,
        idempotencyKey: `e2e-exp-${crypto.randomUUID()}`,
        rationale: 'Aprobación con cuenta de vigencia corta',
      },
    });
    expect(confRes.status).toBe(201);
    const conf = (await confRes.json()) as { id: string };

    // Wait past account verification expiry WITHOUT calling /api/approvals/:id/revalidate
    await new Promise((resolve) => setTimeout(resolve, 1_750));

    // Preview & export gate MUST block fail-closed!
    const batchPreview = await req('/api/payment-batches/preview', {
      actor: 'cfo-1',
      body: { obligationIds: [inv.obligationId] },
    });
    expect(batchPreview.status).toBe(200);
    const batchPreviewJson = (await batchPreview.json()) as {
      exportable: boolean;
      blockedItems: Array<{ obligationId: string; reason: string }>;
    };
    expect(batchPreviewJson.exportable).toBe(false);
    expect(
      batchPreviewJson.blockedItems.some((b) => b.reason.includes('APPROVAL_BINDING_INVALID')),
    ).toBe(true);

    const batchExport = await req('/api/export/payment-batch', {
      actor: 'cfo-1',
      body: { obligationIds: [inv.obligationId] },
    });
    expect(batchExport.status).toBe(409);

    // Export gate also persisted the immutable invalidation event on the binding
    const afterExport = (await (await req(`/api/approvals/${conf.id}`)).json()) as {
      status: string;
      events: Array<{ eventType: string; changeCodes: string[] }>;
    };
    expect(afterExport.status).not.toBe('confirmed');
    expect(afterExport.events.length).toBeGreaterThanOrEqual(2);
  });

  it('verifies real Better-auth password hash for step-up and fails closed when unconfigured or wrong password', async () => {
    // 1. Server with neither auth nor verifyStepUpAuth MUST fail closed (403)
    const unconfiguredApp = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async () => ({
        actorId: 'cfo-1',
        role: 'cfo',
        scope: scopeA1,
      }),
    });
    const fakeRev = `rev_${'a'.repeat(64)}`;
    const noVerifierRes = await unconfiguredApp.request('/api/approvals/step-up', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        revisionId: fakeRev,
        authMethod: 'reauth_password',
        reauthProof: 'arbitrary-six-char',
      }),
    });
    expect(noVerifierRes.status).toBe(403);
    expect(((await noVerifierRes.json()) as { error: string }).error).toBe(
      'STEP_UP_AUTH_VERIFIER_UNAVAILABLE',
    );

    // 2. Real Better-auth PG17 password verification
    const authPool = createPool(AUTH_URL);
    try {
      const auth = createCotejoAuth({
        authPool,
        secret: 'synthetic-better-auth-stepup-secret-32b!',
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
      });
      const authApp = createCotejoApp({
        pool: runtimePool,
        auth,
        authPool,
        allowedOrigins: [ORIGIN],
        webBaseUrl: ORIGIN,
        draftSigningSecret: DRAFT_SECRET,
      });

      const email = `stepup-${crypto.randomUUID()}@synthetic.invalid`;
      // Deliberately includes leading and trailing spaces to prove step-up preserves exact credentials
      const password = '  Synthetic-StepUp-Password-2026!  ';
      const signUpRes = await authApp.request('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ email, password, name: 'CFO StepUp Test' }),
      });
      expect(signUpRes.status).toBe(200);
      const signUpJson = (await signUpRes.json()) as { user: { id: string } };
      const setCookie = signUpRes.headers.get('set-cookie') ?? '';
      const sessionCookie = setCookie.split(';')[0]!;

      await upsertTenantMembership(authPool, {
        userId: signUpJson.user.id,
        tenantId: tenantA,
        legalEntityId: entityA1,
        role: 'cfo',
      });

      // Trimmed password (without the real leading/trailing spaces) MUST fail (403)
      const trimmedPass = await authApp.request('/api/approvals/step-up', {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          revisionId: fakeRev,
          authMethod: 'reauth_password',
          reauthProof: password.trim(),
        }),
      });
      expect(trimmedPass.status).toBe(403);
      expect(((await trimmedPass.json()) as { error: string }).error).toBe('STEP_UP_AUTH_FAILED');

      // Wrong password MUST fail closed (403)
      const wrongPass = await authApp.request('/api/approvals/step-up', {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          revisionId: fakeRev,
          authMethod: 'reauth_password',
          reauthProof: 'wrong-password-123',
        }),
      });
      expect(wrongPass.status).toBe(403);
      expect(((await wrongPass.json()) as { error: string }).error).toBe('STEP_UP_AUTH_FAILED');

      // Unconfigured passkey_webauthn without external verifier MUST fail closed (403)
      const unsupportedMethod = await authApp.request('/api/approvals/step-up', {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          revisionId: fakeRev,
          authMethod: 'passkey_webauthn',
          reauthProof: 'arbitrary-assertion',
        }),
      });
      expect(unsupportedMethod.status).toBe(403);

      // Correct real password succeeds (201)
      const validPass = await authApp.request('/api/approvals/step-up', {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          revisionId: fakeRev,
          authMethod: 'reauth_password',
          reauthProof: password,
        }),
      });
      expect(validPass.status).toBe(201);
      const challenge = (await validPass.json()) as { challengeId: string; authMethod: string };
      expect(challenge.challengeId).toBeTruthy();
      expect(challenge.authMethod).toBe('reauth_password');
    } finally {
      await authPool.end();
    }
  });
});
