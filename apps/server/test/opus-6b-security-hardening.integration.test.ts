import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertRuntimeRole,
  confirmBoundApproval,
  createPool,
  evaluateAndPersistCession,
  exportPortableEntityBundle,
  grantScopedPermission,
  ingestObligation,
  issueApprovalStepUpChallenge,
  linkCreditNoteToObligation,
  loadApprovalPreview,
  proposePayeeAccount,
  recordSourceSnapshot,
  registerPayee,
  restorePortableEntityBundle,
  upsertTenantMembership,
  verifyPayeeAccount,
  withTenantTx,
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
  process.env.AUTH_DATABASE_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const ORIGIN = 'http://localhost:5173';
const AUTH_BASE_URL = 'http://localhost:4100';
const AUTH_SECRET = 'opus6b-better-auth-secret-32bytes-minimum!';
const DRAFT_SECRET = 'opus6b-draft-signing-secret-32bytes-minim!';
const TEST_PASSWORD = 'SyntheticOpus6bPassword2026!';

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
  const digits = String(77_600_000 + (seedNum % 1_800_000));
  return `${digits}-${computeRutDv(digits)}`;
}

class CookieJarClient {
  private readonly cookies = new Map<string, string>();

  constructor(private readonly app: ReturnType<typeof createCotejoApp>) {}

  private absorb(res: Response): void {
    const raw =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie')!]
          : [];
    for (const item of raw) {
      const first = item.split(';')[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (!val) this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }

  cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async signUpAndSignIn(email: string, name: string): Promise<string> {
    const signUp = await this.app.request(`${AUTH_BASE_URL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: TEST_PASSWORD, name }),
    });
    expect(signUp.status).toBe(200);
    this.absorb(signUp);
    const json = (await signUp.json()) as { user: { id: string } };
    return json.user.id;
  }

  async postJson(
    path: string,
    body: unknown,
  ): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
    const res = await this.app.request(`${AUTH_BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        cookie: this.cookieHeader(),
      },
      body: JSON.stringify(body),
    });
    this.absorb(res);
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-JSON response (e.g., CSV)
    }
    return { status: res.status, json, text };
  }

  async getJson(path: string): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await this.app.request(`${AUTH_BASE_URL}${path}`, {
      method: 'GET',
      headers: { cookie: this.cookieHeader() },
    });
    this.absorb(res);
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  }
}

describe('Opus 5.6 6-Boundary Security Hardening (P1-A1, P1-A2, P1-B, B4-P2-1 on PG17 FORCE RLS)', () => {
  const adminPool = createPool(ADMIN_URL);
  const runtimePool = createPool(RUNTIME_URL);
  const authPool = createPool(AUTH_URL);

  const auth = createCotejoAuth({
    authPool,
    secret: AUTH_SECRET,
    baseURL: AUTH_BASE_URL,
    trustedOrigins: [ORIGIN],
  });
  const app = createCotejoApp({
    pool: runtimePool,
    auth,
    authPool,
    allowedOrigins: [ORIGIN],
    webBaseUrl: ORIGIN,
    draftSigningSecret: DRAFT_SECRET,
  });

  const seed = Math.floor(Math.random() * 900_000) + 100_000;
  const companyRutA = makeUniqueRut(seed + 1);
  const supplierRut = makeUniqueRut(seed + 3);

  const tenantA = crypto.randomUUID();
  const entityA = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB = crypto.randomUUID();
  const scopeA: TenantScope = { tenantId: tenantA, legalEntityId: entityA };
  const scopeB: TenantScope = { tenantId: tenantB, legalEntityId: entityB };

  let cfoA: CookieJarClient;
  let viewerA: CookieJarClient;
  let cfoB: CookieJarClient;
  let cfoAUserId = '';

  beforeAll(async () => {
    const role = await assertRuntimeRole(runtimePool);
    expect(role.currentUser).toBe('app_runtime');
    expect(role.sessionUser).toBe('app_runtime');
    const roleFlags = await adminPool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_runtime'`,
    );
    expect(roleFlags.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

    // Mandatory PG17 + FORCE ROW LEVEL SECURITY + tenant/entity GUC verification (AGENTS.md)
    const verRes = await adminPool.query<{ server_version_num: string }>(
      `SHOW server_version_num`,
    );
    expect(Number(verRes.rows[0]!.server_version_num)).toBeGreaterThanOrEqual(170000);

    const rlsRes = await adminPool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname = ANY($1::text[])`,
      [['decisions', 'decision_events', 'payment_batch_items', 'approval_bindings', 'assessments']],
    );
    expect(rlsRes.rows).toHaveLength(5);
    for (const row of rlsRes.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
    }

    for (const [tId, eId, name, rut] of [
      [tenantA, entityA, 'Opus 6B Source SpA', companyRutA],
      [tenantB, entityB, 'Opus 6B Source SpA', companyRutA],
    ] as const) {
      await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [tId, `${name} ${tId.slice(0, 6)}`]);
      await adminPool.query(
        `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code) VALUES ($1, $2, $3, 'CL')`,
        [tId, eId, name],
      );
      await adminPool.query(
        `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value) VALUES ($1, $2, $3, 'CL_RUT', $4)`,
        [tId, eId, crypto.randomUUID(), rut],
      );
    }

    // Verify effective tenant/entity GUCs & zero cross-tenant visibility under app_runtime
    await withTenantTx(runtimePool, scopeA, async (client) => {
      const gucs = await client.query<{ tid: string; eid: string }>(
        `SELECT current_setting('app.tenant_id', true) AS tid, current_setting('app.legal_entity_id', true) AS eid`,
      );
      expect(gucs.rows[0]).toEqual({ tid: tenantA, eid: entityA });
    });

    // Create CFO and direct-membership Viewer on Entity A, and CFO on Entity B (restore target)
    cfoA = new CookieJarClient(app);
    cfoAUserId = await cfoA.signUpAndSignIn(`cfo-a-${seed}@synthetic.invalid`, 'CFO Source');
    await upsertTenantMembership(authPool, {
      userId: cfoAUserId,
      tenantId: tenantA,
      legalEntityId: entityA,
      role: 'cfo',
    });

    viewerA = new CookieJarClient(app);
    const viewerAUserId = await viewerA.signUpAndSignIn(`viewer-a-${seed}@synthetic.invalid`, 'Viewer Direct');
    await upsertTenantMembership(authPool, {
      userId: viewerAUserId,
      tenantId: tenantA,
      legalEntityId: entityA,
      role: 'viewer',
    });

    cfoB = new CookieJarClient(app);
    const cfoBUserId = await cfoB.signUpAndSignIn(`cfo-b-${seed}@synthetic.invalid`, 'CFO Restore Target');
    await upsertTenantMembership(authPool, {
      userId: cfoBUserId,
      tenantId: tenantB,
      legalEntityId: entityB,
      role: 'cfo',
    });
  });

  afterAll(async () => {
    await runtimePool.end();
    await authPool.end();
    await adminPool.end();
  });

  it('P1-A1: expired approval against assessment A1 NEVER revives when fresh RPETC produces clean assessment A2', async () => {
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
    const windowStart = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    const windowEnd = new Date(now.getTime() + 60 * 60 * 1000);

    // 1. Fresh RPETC snapshot A1 (expires shortly in 1.2s) -> clean assessment A1 -> approve via /api/decisions
    const shortValidUntil = new Date(now.getTime() + 1_200);
    await recordSourceSnapshot(runtimePool, scopeA, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      windowStart,
      windowEnd,
      validUntil: shortValidUntil,
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });

    const ing = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor A1 A2 SpA',
      folio: '71001100',
      documentType: 'dte_33',
      amountClp: 1_500_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: `rcv-a1a2-${seed}`,
    });
    const a1 = await evaluateAndPersistCession(runtimePool, scopeA, ing.obligationId);
    expect(a1.assessment.result).toBe('clean');

    const decRes = await cfoA.postJson('/api/decisions', {
      obligationId: ing.obligationId,
      expectedAssessmentId: a1.id,
      action: 'approve_for_payment',
      idempotencyKey: `dec-a1-${seed}`,
      rationale: 'Aprobacion contra evaluacion A1',
    });
    expect(decRes.status).toBe(201);

    // 2. Wait for A1 to expire, then upload fresh RPETC snapshot -> produces new clean assessment A2
    await new Promise((r) => setTimeout(r, 1_400));
    const freshNow = new Date();
    await recordSourceSnapshot(runtimePool, scopeA, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: freshNow,
      windowStart,
      windowEnd: new Date(freshNow.getTime() + 60 * 60 * 1000),
      validUntil: new Date(freshNow.getTime() + 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const a2 = await evaluateAndPersistCession(runtimePool, scopeA, ing.obligationId);
    expect(a2.assessment.result).toBe('clean');
    expect(a2.id).not.toBe(a1.id);

    // 3. Export MUST fail-closed (409, PAYMENT_BATCH_BLOCKED) because approval was issued against expired A1, NOT A2!
    const expBlocked = await cfoA.postJson('/api/export/payment-batch', {
      obligationIds: [ing.obligationId],
      bankFormat: 'bci_csv',
      idempotencyKey: `exp-a1-expired-${seed}`,
    });
    expect(expBlocked.status).toBe(409);
    expect(expBlocked.json.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(expBlocked.json.blockedItems).toEqual([
      expect.objectContaining({
        obligationId: ing.obligationId,
        reason: 'NO_ACTIVE_APPROVAL:superseded_by_recheck',
      }),
    ]);

    // 4. Fresh explicit approval against A2 unlocks export (200)
    const reapprove = await cfoA.postJson('/api/decisions', {
      obligationId: ing.obligationId,
      expectedAssessmentId: a2.id,
      action: 'approve_for_payment',
      idempotencyKey: `dec-a2-${seed}`,
      rationale: 'Reaprobacion explicita contra evaluacion vigente A2',
    });
    expect(reapprove.status).toBe(201);

    const expOk = await cfoA.postJson('/api/export/payment-batch', {
      obligationIds: [ing.obligationId],
      bankFormat: 'bci_csv',
      idempotencyKey: `exp-a2-ok-${seed}`,
    });
    expect(expOk.status).toBe(200);
    expect(expOk.text).toContain('71001100');
  });

  it('P1-A2: linking a credit note immediately supersedes unbound active approve_for_payment decisions', async () => {
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const inv = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor NC SpA',
      folio: '71002200',
      documentType: 'dte_33',
      amountClp: 2_000_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: `rcv-nc-inv-${seed}`,
    });
    const asm = await evaluateAndPersistCession(runtimePool, scopeA, inv.obligationId);
    expect(asm.assessment.result).toBe('clean');

    // Approve unbound for $2.000.000
    const decRes = await cfoA.postJson('/api/decisions', {
      obligationId: inv.obligationId,
      expectedAssessmentId: asm.id,
      action: 'approve_for_payment',
      idempotencyKey: `dec-nc-unbound-${seed}`,
      rationale: 'Aprobacion inicial antes de NC',
    });
    expect(decRes.status).toBe(201);

    // Ingest and link credit note for $400.000 (net payable drops to $1.600.000)
    const cn = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor NC SpA',
      folio: '71002201',
      documentType: 'dte_61',
      amountClp: 400_000,
      issuedAt: now,
      effectiveAt: now,
      source: 'sii_rcv_csv',
      rawHash: `rcv-nc-cn-${seed}`,
    });
    await linkCreditNoteToObligation(runtimePool, scopeA, {
      creditNoteObligationId: cn.obligationId,
      targetObligationId: inv.obligationId,
    });

    // Export MUST fail closed (409, PAYMENT_BATCH_BLOCKED) until re-approved for the reduced net amount!
    const blocked = await cfoA.postJson('/api/export/payment-batch', {
      obligationIds: [inv.obligationId],
      bankFormat: 'bci_csv',
      idempotencyKey: `exp-nc-blocked-${seed}`,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(blocked.json.blockedItems).toEqual([
      expect.objectContaining({
        obligationId: inv.obligationId,
        reason: 'NO_ACTIVE_APPROVAL:superseded_by_recheck',
      }),
    ]);
  });

  it('B4-P2-1: /api/copilot/ask withholds mcp:draft from direct-membership viewer while allowing CFO positive control', async () => {
    const semRes = await viewerA.getJson('/api/semaforo');
    expect(semRes.status).toBe(200);
    const items = (semRes.json.items ?? []) as Array<{ obligationId: string; folio: string }>;
    const target = items.find((i) => i.folio === '71002200');
    expect(target).toBeDefined();

    // Negative: direct-membership viewer gets zero draft URL
    const askRes = await viewerA.postJson('/api/copilot/ask', {
      question: `Prepara un borrador para aprobar la factura ${target!.folio}`,
      obligationId: target!.obligationId,
    });
    expect(askRes.status).toBe(200);
    expect(askRes.json.draftUrl ?? null).toBeNull();
    expect(JSON.stringify(askRes.json)).not.toContain('#draft=');

    // Positive control: CFO on the exact same obligation DOES receive a signed draft URL
    const cfoAsk = await cfoA.postJson('/api/copilot/ask', {
      question: `Prepara un borrador para aprobar la factura ${target!.folio}`,
      obligationId: target!.obligationId,
    });
    expect(cfoAsk.status).toBe(200);
    expect(JSON.stringify(cfoAsk.json)).toContain('#draft=');
  });

  it('P1-B: portable export + restore NEVER revives an expired bound approval or unexported active approval', async () => {
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    // Ensure fresh RPETC snapshot covers entity A
    await recordSourceSnapshot(runtimePool, scopeA, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      windowStart: new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 60 * 60 * 1000),
      validUntil: new Date(now.getTime() + 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });

    const inv = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor Portabilidad P1B SpA',
      folio: '71003300',
      documentType: 'dte_33',
      amountClp: 950_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: `rcv-port-p1b-${seed}`,
    });
    const asm = await evaluateAndPersistCession(runtimePool, scopeA, inv.obligationId);
    expect(asm.assessment.result).toBe('clean');

    // Register payee + verified destination account (two distinct human actors) + short-lived scoped permission (1.2s TTL)
    const payee = await registerPayee(runtimePool, scopeA, {
      issuerRut: supplierRut,
      legalName: 'Proveedor Portabilidad P1B SpA',
      provenanceSource: 'supplier_onboarding',
      provenanceRef: `payee-p1b-${seed}`,
      createdByActorId: 'analyst-p1b',
    });
    const acct = await proposePayeeAccount(runtimePool, scopeA, {
      payeeId: payee.payeeId,
      bankCode: '016',
      accountType: 'checking',
      accountNumber: '001122334455',
      provenanceSource: 'bank_confirmation',
      provenanceRef: `acct-p1b-${seed}`,
      proposedByActorId: 'analyst-p1b',
    });
    await verifyPayeeAccount(runtimePool, scopeA, {
      payeeId: payee.payeeId,
      accountId: acct.account.accountId,
      verifiedByActorId: cfoAUserId,
      verifierIsHuman: true,
      verificationChannel: 'known_callback',
      verificationRef: `ver-p1b-${seed}`,
      validUntil: new Date(now.getTime() + 60 * 60 * 1000),
    });
    const shortPerm = await grantScopedPermission(runtimePool, scopeA, {
      subjectPersonId: cfoAUserId,
      applicationId: 'cotejo-web',
      deviceId: 'desktop-p1b',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'resume_review'],
      allowedFields: ['batch.summary'],
      validFrom: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 1_200),
      grantedByActorId: cfoAUserId,
    });

    const preview = await loadApprovalPreview(runtimePool, scopeA, {
      obligationId: inv.obligationId,
      permissionId: shortPerm.id,
    });
    expect(preview).not.toBeNull();
    expect(preview!.approvable).toBe(true);
    const challenge = await issueApprovalStepUpChallenge(runtimePool, scopeA, {
      actorId: cfoAUserId,
      revisionId: preview!.revisionId,
      authMethod: 'reauth_password',
    });
    const confirmed = await confirmBoundApproval(runtimePool, scopeA, {
      obligationId: inv.obligationId,
      expectedAssessmentId: asm.id,
      expectedRevisionId: preview!.revisionId,
      stepUpChallengeId: challenge.challengeId,
      actorId: cfoAUserId,
      actorRole: 'cfo',
      actorIsHuman: true,
      permissionId: shortPerm.id,
      idempotencyKey: `bound-p1b-${seed}`,
      rationale: 'Aprobacion vinculada con permiso de corta duracion',
    });
    expect(confirmed.decisionId).toBeTruthy();

    // Also create TWO still-valid approvals at export time to exercise restore-side supersession:
    // (a) an unbatched still-valid approval (folio 71003301)
    // (b) a previously batched invoice (folio 71003302, decision D1) that later received a newer
    //     still-valid unbatched re-approval (decision D2) — MUST NOT be exempted by D1's batch item!
    const invUnbatched = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor Portabilidad P1B SpA',
      folio: '71003301',
      documentType: 'dte_33',
      amountClp: 550_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: `rcv-port-unbatched-${seed}`,
    });
    const asmUnbatched = await evaluateAndPersistCession(runtimePool, scopeA, invUnbatched.obligationId);
    expect(asmUnbatched.assessment.result).toBe('clean');
    const approveUnbatched = await cfoA.postJson('/api/decisions', {
      obligationId: invUnbatched.obligationId,
      expectedAssessmentId: asmUnbatched.id,
      action: 'approve_for_payment',
      idempotencyKey: `dec-unbatched-live-${seed}`,
      rationale: 'Aprobacion vigente no exportada antes de backup',
    });
    expect(approveUnbatched.status).toBe(201);

    const invReapproved = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      issuerName: 'Proveedor Portabilidad P1B SpA',
      folio: '71003302',
      documentType: 'dte_33',
      amountClp: 650_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: `rcv-port-reapproved-${seed}`,
    });
    const asmReapproved = await evaluateAndPersistCession(runtimePool, scopeA, invReapproved.obligationId);
    expect(asmReapproved.assessment.result).toBe('clean');
    // D1 approved + exported in batch
    const approveD1 = await cfoA.postJson('/api/decisions', {
      obligationId: invReapproved.obligationId,
      expectedAssessmentId: asmReapproved.id,
      action: 'approve_for_payment',
      idempotencyKey: `dec-d1-batched-${seed}`,
      rationale: 'Aprobacion D1 exportada en lote',
    });
    expect(approveD1.status).toBe(201);
    const expD1 = await cfoA.postJson('/api/export/payment-batch', {
      obligationIds: [invReapproved.obligationId],
      bankFormat: 'bci_csv',
      idempotencyKey: `batch-d1-${seed}`,
    });
    expect(expD1.status).toBe(200);
    // D2 newer still-valid re-approval on the same obligation (NOT in any batch)
    const approveD2 = await cfoA.postJson('/api/decisions', {
      obligationId: invReapproved.obligationId,
      expectedAssessmentId: asmReapproved.id,
      action: 'approve_for_payment',
      idempotencyKey: `dec-d2-unbatched-${seed}`,
      rationale: 'Reaprobacion D2 vigente no exportada tras lote D1',
    });
    expect(approveD2.status).toBe(201);
    const d2Id = String(approveD2.json.id);

    // Let scoped permission expire on Source Installation A (affects 71003300 only; 71003301 & D2 stay valid at export)
    await new Promise((r) => setTimeout(r, 1_400));

    // Export portable bundle v1.2 from Installation A
    const exported = await exportPortableEntityBundle(runtimePool, scopeA);

    // 1. Export MUST have materialized the expired bound approval's invalidation in decisionEvents (71003300)
    const invEvents = exported.payload.sections.decisionEvents.filter(
      (e) => e.decisionId === confirmed.decisionId,
    );
    expect(invEvents[invEvents.length - 1]?.status).not.toBe('active');
    // 2. Unbatched 71003301 and D2 on 71003302 were still active at export time -> restore MUST supersede both!
    const d2ExportEvents = exported.payload.sections.decisionEvents.filter((e) => e.decisionId === d2Id);
    expect(d2ExportEvents[d2ExportEvents.length - 1]?.status).toBe('active');

    // Restore into clean Target Installation B (new tenant & entity)
    const restored = await restorePortableEntityBundle(
      runtimePool,
      scopeB,
      JSON.stringify(exported),
    );
    expect(restored.ok).toBe(true);

    // Verify FORCE RLS cross-tenant isolation: Entity B sees ONLY its restored rows, never Entity A's raw IDs
    const semB = await cfoB.getJson('/api/semaforo');
    expect(semB.status).toBe(200);
    const itemsB = (semB.json.items ?? []) as Array<{ obligationId: string; folio: string }>;
    const restoredExpired = itemsB.find((i) => i.folio === '71003300')!;
    const restoredUnbatched = itemsB.find((i) => i.folio === '71003301')!;
    const restoredReapproved = itemsB.find((i) => i.folio === '71003302')!;
    expect(restoredExpired.obligationId).not.toBe(inv.obligationId);

    // All three MUST fail closed (409, NO_ACTIVE_APPROVAL:superseded_by_recheck) on Target Installation B!
    for (const [label, targetObl] of [
      ['expired-bound-71003300', restoredExpired],
      ['live-unbatched-71003301', restoredUnbatched],
      ['batched-then-reapproved-d2-71003302', restoredReapproved],
    ] as const) {
      const expRestored = await cfoB.postJson('/api/export/payment-batch', {
        obligationIds: [targetObl.obligationId],
        bankFormat: 'bci_csv',
        allowReexport: label === 'batched-then-reapproved-d2-71003302',
        idempotencyKey: `exp-p1b-${label}-${seed}`,
      });
      expect(expRestored.status, label).toBe(409);
      expect(expRestored.json.error, label).toBe('PAYMENT_BATCH_BLOCKED');
      expect(expRestored.json.blockedItems, label).toEqual([
        expect.objectContaining({
          obligationId: targetObl.obligationId,
          reason: 'NO_ACTIVE_APPROVAL:superseded_by_recheck',
        }),
      ]);
    }
  });
});
