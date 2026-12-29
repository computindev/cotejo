/**
 * Idempotent Development Demo Seeder for Cotejo (PostgreSQL 17 + FORCE RLS + Better-auth).
 *
 * Seeds:
 * - Ensures all numbered SQL migrations (`001`..`005`+) are applied via `scripts/migrate-db.mjs`
 * - Tenant: "Grupo Andino Demo"
 * - Demo Better-auth user: `cfo@grupoandino.cl` / `CotejoDemo2026!`
 *   - Memberships to BOTH `Andino Logistica SpA` (default active) and `Andino Inmobiliaria Ltda`
 *   - Deterministic scoped read-only/draft `/mcp` API key:
 *     `ctk_dev_andino_logistica_mcp_readonly_01` (SHA-256 hashed in PG17)
 * - Legal Entity 1: "Andino Logistica SpA"
 *   - Folio 4003 (DTE 33): missing_evidence (ingested prior to RPETC snapshot, never false clean)
 *   - Complete fresh SII RPETC snapshot (valid 24h)
 *   - Folio 4001 (DTE 33): clean + active CFO `approve_for_payment` decision + duplicate ingestion occurrence
 *   - Folio 4002 (DTE 33): exception (`CESSION_DETECTED` to Factoring Austral S.A.)
 *   - Folio 801  (DTE 61): not_applicable (Credit Note, non-cedible under Ley 19.983)
 *   - Folios 4010 & 4011 (DTE 33): clean, unpaid and ready to approve (green in the Semáforo)
 *   - 2 Policy Rules:
 *     1. `maestranza-ceded-dte33-redirect` (`propose` mode — matches Folio 4002 -> `redirect_to_cessionaire`)
 *     2. `cordillera-missing-rpetc-hold` (`shadow` mode — matches Folio 4003 -> `hold_payment`)
 * - Legal Entity 2: "Andino Inmobiliaria Ltda" (multi-RUT isolation demo)
 *   - Partial SII RPETC snapshot
 *   - Folio 7001 (DTE 33): missing_evidence (`RPETC_SNAPSHOT_INCOMPLETE`)
 *
 * Safe to run repeatedly: uses fixed deterministic UUIDs + `ON CONFLICT DO NOTHING`
 * for tenant/auth bootstrap, and inspects existing append-only ledger rows under `app_runtime`
 * before inserting so re-runs produce zero duplicates and zero errors.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRutDv, normalizeRut } from '../packages/adapters/src/index.js';
import {
  assertRuntimeRole,
  createPool,
  createRuleVersion,
  evaluateAndPersistCession,
  evaluateAndPersistClaimWindows,
  evaluateAndPersistDuplicates,
  findObligationByKey,
  getObligationAuditPack,
  ingestBankStatementAndReconcile,
  ingestObligation,
  linkCreditNoteToObligation,
  listClaimWindowStatus,
  listDuplicateStatus,
  listObligationsQueue,
  listReconciliationStatus,
  listRuleVersions,
  recordCessionEvidence,
  recordDecision,
  recordShadowOutcome,
  recordSourceSnapshot,
  transitionRuleMode,
  upsertDeterministicMcpApiKey,
  upsertTenantMembership,
  withTenantTx,
  type TenantScope,
} from '../packages/db/src/index.js';
import { createCotejoAuth } from '../apps/server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATE_SCRIPT_PATH = path.resolve(__dirname, './migrate-db.mjs');

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_RUNTIME_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const SERVER_BASE_URL = process.env.COTEJO_SERVER_URL ?? 'http://127.0.0.1:4100';
const BETTER_AUTH_SECRET =
  process.env.BETTER_AUTH_SECRET ??
  'cotejo-dev-better-auth-secret-change-in-prod-32bytes!';

// Fixed deterministic IDs for repeatable local demos
const DEMO_TENANT_ID = '11111111-1111-4111-8111-111111111111';
const ENTITY_LOGISTICA_ID = '22222222-2222-4222-8222-222222222221';
const ENTITY_INMOBILIARIA_ID = '22222222-2222-4222-8222-222222222222';
const TAX_ID_LOGISTICA = '33333333-3333-4333-8333-333333333321';
const TAX_ID_INMOBILIARIA = '33333333-3333-4333-8333-333333333322';
const MEMBERSHIP_LOGISTICA_ID = '44444444-4444-4444-8444-444444444421';
const MEMBERSHIP_INMOBILIARIA_ID = '44444444-4444-4444-8444-444444444422';
const DEV_MCP_KEY_ID = '55555555-5555-4555-8555-555555555521';

const DEMO_USER_EMAIL = 'cfo@grupoandino.cl';
const DEMO_USER_PASSWORD = 'CotejoDemo2026!';
const DEMO_USER_NAME = 'CFO Grupo Andino';
const DEV_MCP_API_KEY = 'ctk_dev_andino_logistica_mcp_readonly_01';

const POLICY_PROPOSE_KEY = 'maestranza-ceded-dte33-redirect';
const POLICY_SHADOW_KEY = 'cordillera-missing-rpetc-hold';

function makeValidRut(bodyDigits: string): string {
  return normalizeRut(`${bodyDigits}-${computeRutDv(bodyDigits)}`);
}

const RUT_ANDINO_LOGISTICA = makeValidRut('76111222');
const RUT_ANDINO_INMOBILIARIA = makeValidRut('76111333');
const RUT_PROV_INDUSTRIAL = makeValidRut('76086428');
const RUT_PROV_MAESTRANZA = makeValidRut('76555444');
const RUT_PROV_CORDILLERA = makeValidRut('77234567');
const RUT_PROV_PACIFICO = makeValidRut('77890123');
const RUT_FACTORING_AUSTRAL = makeValidRut('96888777');

const SNAPSHOT_HASH_LOGISTICA_COMPLETE = 'seed:sii_rpetc:andino_logistica:complete:v3';
const SNAPSHOT_HASH_LOGISTICA_RCV_COMPLETE = 'seed:sii_rcv:andino_logistica:complete:v1';
const SNAPSHOT_HASH_LOGISTICA_BANK_COMPLETE = 'seed:bank_feed:andino_logistica:complete:v1';
const SNAPSHOT_HASH_INMOBILIARIA_PARTIAL = 'seed:sii_rpetc:andino_inmobiliaria:partial:v1';
const APPROVE_IDEMPOTENCY_KEY = 'seed-approve-andino-logistica-4001-v1';

async function main() {
  const adminPool = createPool(ADMIN_URL);
  const runtimePool = createPool(RUNTIME_URL);
  let authPool: ReturnType<typeof createPool> | null = null;

  try {
    // -----------------------------------------------------------------------
    // 0. Run idempotent SQL migration runner (001..005+) without replaying
    //    earlier raw SQL files over newer hardening migrations.
    // -----------------------------------------------------------------------
    execFileSync(process.execPath, [MIGRATE_SCRIPT_PATH], {
      stdio: 'inherit',
      env: {
        ...process.env,
        DATABASE_ADMIN_URL: ADMIN_URL,
      },
    });

    authPool = createPool(AUTH_RUNTIME_URL);
    await assertRuntimeRole(runtimePool, 'app_runtime');
    await assertRuntimeRole(authPool, 'auth_runtime');

    // -----------------------------------------------------------------------
    // 1. Admin bootstrap: Tenant, Legal Entities, and Chilean RUT Tax IDs
    // -----------------------------------------------------------------------
    await adminPool.query(
      `INSERT INTO tenants (id, name)
       VALUES ($1, 'Grupo Andino Demo')
       ON CONFLICT (id) DO NOTHING`,
      [DEMO_TENANT_ID],
    );

    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Andino Logistica SpA', 'CL'),
         ($1, $3, 'Andino Inmobiliaria Ltda', 'CL')
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [DEMO_TENANT_ID, ENTITY_LOGISTICA_ID, ENTITY_INMOBILIARIA_ID],
    );

    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES
         ($1, $2, $4, 'CL_RUT', $6),
         ($1, $3, $5, 'CL_RUT', $7)
       ON CONFLICT DO NOTHING`,
      [
        DEMO_TENANT_ID,
        ENTITY_LOGISTICA_ID,
        ENTITY_INMOBILIARIA_ID,
        TAX_ID_LOGISTICA,
        TAX_ID_INMOBILIARIA,
        RUT_ANDINO_LOGISTICA,
        RUT_ANDINO_INMOBILIARIA,
      ],
    );

    const scopeLogistica: TenantScope = {
      tenantId: DEMO_TENANT_ID,
      legalEntityId: ENTITY_LOGISTICA_ID,
    };
    const scopeInmobiliaria: TenantScope = {
      tenantId: DEMO_TENANT_ID,
      legalEntityId: ENTITY_INMOBILIARIA_ID,
    };

    const stats = { created: 0, reused: 0 };

    // -----------------------------------------------------------------------
    // 1b. Better-auth local PG17 user, Multi-RUT Memberships & Dev MCP API Key
    // -----------------------------------------------------------------------
    const auth = createCotejoAuth({
      authPool,
      secret: BETTER_AUTH_SECRET,
      baseURL: SERVER_BASE_URL,
      trustedOrigins: [SERVER_BASE_URL, 'http://localhost:5173', 'http://localhost:4100'],
    });

    const existingUserRes = await authPool.query<{ id: string }>(
      `SELECT id FROM "user" WHERE lower(email) = lower($1) LIMIT 1`,
      [DEMO_USER_EMAIL],
    );

    let demoUserId = existingUserRes.rows[0]?.id ?? null;
    if (!demoUserId) {
      const signedUp = await auth.api.signUpEmail({
        body: {
          email: DEMO_USER_EMAIL,
          password: DEMO_USER_PASSWORD,
          name: DEMO_USER_NAME,
        },
      });
      demoUserId = signedUp.user.id;
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // Grant membership to Andino Logistica SpA FIRST so it is default activeScope
    const memLogistica = await upsertTenantMembership(authPool, {
      id: MEMBERSHIP_LOGISTICA_ID,
      userId: demoUserId,
      tenantId: DEMO_TENANT_ID,
      legalEntityId: ENTITY_LOGISTICA_ID,
      role: 'cfo',
    });
    stats[memLogistica.created ? 'created' : 'reused'] += 1;

    const memInmobiliaria = await upsertTenantMembership(authPool, {
      id: MEMBERSHIP_INMOBILIARIA_ID,
      userId: demoUserId,
      tenantId: DEMO_TENANT_ID,
      legalEntityId: ENTITY_INMOBILIARIA_ID,
      role: 'cfo',
    });
    stats[memInmobiliaria.created ? 'created' : 'reused'] += 1;

    // Seed deterministic SHA-256 hashed MCP API key for Andino Logistica SpA
    const seededKey = await upsertDeterministicMcpApiKey(authPool, {
      id: DEV_MCP_KEY_ID,
      rawKey: DEV_MCP_API_KEY,
      label: 'Local Dev MCP Agent (Andino Logistica SpA)',
      tenantId: DEMO_TENANT_ID,
      legalEntityId: ENTITY_LOGISTICA_ID,
      createdByUserId: demoUserId,
      scopes: ['mcp:read', 'mcp:draft'],
    });
    stats[seededKey.created ? 'created' : 'reused'] += 1;

    // -----------------------------------------------------------------------
    // 2. Entity 1: Andino Logistica SpA
    // -----------------------------------------------------------------------

    // 2a. Missing-evidence DTE 33 (Folio 4003) — ingested & evaluated BEFORE any RPETC snapshot
    let oblMissing = await findObligationByKey(
      runtimePool,
      scopeLogistica,
      RUT_PROV_CORDILLERA,
      'dte_33',
      '4003',
    );
    if (!oblMissing) {
      const ing = await ingestObligation(runtimePool, scopeLogistica, {
        issuerRut: RUT_PROV_CORDILLERA,
        folio: '4003',
        documentType: 'dte_33',
        amountClp: 6_450_000,
        issuedAt: new Date('2026-11-04T14:00:00Z'),
        effectiveAt: new Date('2026-11-04T14:00:00Z'),
        siiReceivedAt: new Date('2026-11-04T14:30:00Z'),
        source: 'sii_rcv_csv',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:logistica:dte_33:4003')
          .digest('hex'),
      });
      await evaluateAndPersistCession(runtimePool, scopeLogistica, ing.obligationId);
      oblMissing = { id: ing.obligationId };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2b. Fresh complete SII RPETC snapshot for Andino Logistica SpA
    let completeSnapshotId = await withTenantTx(
      runtimePool,
      scopeLogistica,
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id
             FROM source_snapshots
            WHERE source = 'sii_rpetc'
              AND status = 'complete'
              AND payload_sha256 = $1
              AND valid_until > clock_timestamp() + interval '1 hour'
            ORDER BY recorded_at DESC
            LIMIT 1`,
          [SNAPSHOT_HASH_LOGISTICA_COMPLETE],
        );
        return res.rows[0]?.id ?? null;
      },
    );

    // Greens must rest on the snapshot of this run, not on one that is gone or undated.
    const snapshotIsNew = !completeSnapshotId;
    if (!completeSnapshotId) {
      const now = new Date();
      const validUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      const snap = await recordSourceSnapshot(runtimePool, scopeLogistica, {
        source: 'sii_rpetc',
        status: 'complete',
        effectiveAt: now,
        validUntil,
        payloadSha256: SNAPSHOT_HASH_LOGISTICA_COMPLETE,
        windowStart: new Date('2026-11-01T00:00:00Z'),
        windowEnd: validUntil,
      });
      completeSnapshotId = snap.id;
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2c. Clean + Approved DTE 33 (Folio 4001) + duplicate ingestion occurrence
    let oblClean = await findObligationByKey(
      runtimePool,
      scopeLogistica,
      RUT_PROV_INDUSTRIAL,
      'dte_33',
      '4001',
    );
    if (!oblClean) {
      const ing = await ingestObligation(runtimePool, scopeLogistica, {
        issuerRut: RUT_PROV_INDUSTRIAL,
        folio: '4001',
        documentType: 'dte_33',
        amountClp: 14_850_000,
        issuedAt: new Date('2026-11-01T12:00:00Z'),
        effectiveAt: new Date('2026-11-01T12:00:00Z'),
        siiReceivedAt: new Date('2026-11-01T12:30:00Z'),
        source: 'sii_rcv_csv',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:logistica:dte_33:4001:rcv')
          .digest('hex'),
      });
      oblClean = { id: ing.obligationId };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // Ensure duplicate ingestion occurrence exists (exactly once, idempotently)
    const cleanIngCount = await withTenantTx(runtimePool, scopeLogistica, async (client) => {
      const res = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM obligation_ingestions WHERE obligation_id = $1`,
        [oblClean.id],
      );
      return Number(res.rows[0]?.cnt ?? '0');
    });

    if (cleanIngCount < 2) {
      await ingestObligation(runtimePool, scopeLogistica, {
        issuerRut: RUT_PROV_INDUSTRIAL,
        folio: '4001',
        documentType: 'dte_33',
        amountClp: 14_850_000,
        issuedAt: new Date('2026-11-01T12:00:00Z'),
        effectiveAt: new Date('2026-11-01T12:00:00Z'),
        source: 'email_pdf',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:logistica:dte_33:4001:email_pdf_duplicate')
          .digest('hex'),
      });
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // Ensure clean assessment + active CFO approval decision exist
    const cleanPack = await getObligationAuditPack(runtimePool, scopeLogistica, oblClean.id);
    const cleanCessionAssessments = (cleanPack?.assessments ?? []).filter(
      (a) => a.controlKey === 'cl.sii.rpetc_cession',
    );
    let latestCleanAssessment =
      cleanCessionAssessments[cleanCessionAssessments.length - 1] ?? null;

    if (!latestCleanAssessment || latestCleanAssessment.result !== 'clean') {
      const persisted = await evaluateAndPersistCession(
        runtimePool,
        scopeLogistica,
        oblClean.id,
      );
      latestCleanAssessment = {
        id: persisted.id,
        controlKey: persisted.assessment.controlKey,
        result: persisted.assessment.result,
        reasonCode: persisted.assessment.reasonCode,
        summary: persisted.assessment.summary,
        cleanValidUntil: persisted.assessment.cleanValidUntil,
        recordedAt: persisted.recordedAt,
      };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    const hasApproveDecision = await withTenantTx(
      runtimePool,
      scopeLogistica,
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id FROM decisions WHERE idempotency_key = $1 LIMIT 1`,
          [APPROVE_IDEMPOTENCY_KEY],
        );
        return Boolean(res.rows[0]);
      },
    );

    if (!hasApproveDecision && latestCleanAssessment) {
      await recordDecision(runtimePool, scopeLogistica, {
        obligationId: oblClean.id,
        expectedAssessmentId: latestCleanAssessment.id,
        actorId: DEMO_USER_EMAIL,
        action: 'approve_for_payment',
        idempotencyKey: APPROVE_IDEMPOTENCY_KEY,
        rationale: 'Verified clean against complete SII RPETC snapshot; approved for payment batch.',
      });
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2d. Ceded exception DTE 33 (Folio 4002)
    let oblCeded = await findObligationByKey(
      runtimePool,
      scopeLogistica,
      RUT_PROV_MAESTRANZA,
      'dte_33',
      '4002',
    );
    if (!oblCeded) {
      const ing = await ingestObligation(runtimePool, scopeLogistica, {
        issuerRut: RUT_PROV_MAESTRANZA,
        folio: '4002',
        documentType: 'dte_33',
        amountClp: 22_900_000,
        issuedAt: new Date('2026-11-02T10:30:00Z'),
        effectiveAt: new Date('2026-11-02T10:30:00Z'),
        siiReceivedAt: new Date('2026-11-02T11:00:00Z'),
        source: 'sii_rcv_csv',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:logistica:dte_33:4002')
          .digest('hex'),
      });
      oblCeded = { id: ing.obligationId };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    const cededPack = await getObligationAuditPack(runtimePool, scopeLogistica, oblCeded.id);
    const cededCessionEvidence = (cededPack?.evidence ?? []).filter(
      (e) => e.kind === 'sii_rpetc_cession',
    );
    const cededCessionAssessments = (cededPack?.assessments ?? []).filter(
      (a) => a.controlKey === 'cl.sii.rpetc_cession',
    );
    if (!cededPack || cededCessionEvidence.length === 0) {
      await recordCessionEvidence(runtimePool, scopeLogistica, {
        obligationId: oblCeded.id,
        sourceSnapshotId: completeSnapshotId,
        cessionaireRut: RUT_FACTORING_AUSTRAL,
        cessionaireName: 'Factoring Austral S.A.',
        effectiveAt: new Date('2026-11-03T15:00:00Z'),
      });
      await evaluateAndPersistCession(runtimePool, scopeLogistica, oblCeded.id);
      stats.created += 1;
    } else if (cededCessionAssessments.length === 0) {
      await evaluateAndPersistCession(runtimePool, scopeLogistica, oblCeded.id);
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2e. Credit Note DTE 61 (Folio 801) -> not_applicable
    let oblCreditNote = await findObligationByKey(
      runtimePool,
      scopeLogistica,
      RUT_PROV_MAESTRANZA,
      'dte_61',
      '801',
    );
    if (!oblCreditNote) {
      const ing = await ingestObligation(runtimePool, scopeLogistica, {
        issuerRut: RUT_PROV_MAESTRANZA,
        folio: '801',
        documentType: 'dte_61',
        amountClp: 1_900_000,
        issuedAt: new Date('2026-11-03T18:00:00Z'),
        effectiveAt: new Date('2026-11-03T18:00:00Z'),
        siiReceivedAt: new Date('2026-11-03T18:15:00Z'),
        source: 'sii_rcv_csv',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:logistica:dte_61:801')
          .digest('hex'),
      });
      await evaluateAndPersistCession(runtimePool, scopeLogistica, ing.obligationId);
      oblCreditNote = { id: ing.obligationId };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2e-bis. Dedicated non-ceded DTE 33 (Folio 4004, 5.000.000 CLP) for Control #2 duplicate payment demo
    let oblDupPay = await findObligationByKey(
      runtimePool,
      scopeLogistica,
      RUT_PROV_INDUSTRIAL,
      'dte_33',
      '4004',
    );
    if (!oblDupPay) {
      const ing = await ingestObligation(runtimePool, scopeLogistica, {
        issuerRut: RUT_PROV_INDUSTRIAL,
        folio: '4004',
        documentType: 'dte_33',
        amountClp: 5_000_000,
        issuedAt: new Date('2026-11-04T09:00:00Z'),
        effectiveAt: new Date('2026-11-04T09:00:00Z'),
        siiReceivedAt: new Date('2026-11-04T09:30:00Z'),
        source: 'sii_rcv_csv',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:logistica:dte_33:4004')
          .digest('hex'),
      });
      await evaluateAndPersistCession(runtimePool, scopeLogistica, ing.obligationId);
      oblDupPay = { id: ing.obligationId };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2e-ter. Control #2 complete fresh bank_feed snapshot + reconciliation demo for Andino Logistica SpA
    // Shows: Folio 4001 -> RECONCILED_EXACT (clean), Folio 4004 -> DUPLICATE_PAYMENT_DETECTED (exception),
    // Folio 4002 & 4003 -> PAYMENT_NOT_FOUND_IN_STATEMENT (exception), Folio 801 -> NON_PAYABLE_DOCUMENT_TYPE.
    const hasFreshBankSnap = await withTenantTx(
      runtimePool,
      scopeLogistica,
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id
             FROM source_snapshots
            WHERE source = 'bank_feed'
              AND status = 'complete'
              AND payload_sha256 = $1
              AND valid_until > clock_timestamp() + interval '1 hour'
            ORDER BY recorded_at DESC
            LIMIT 1`,
          [SNAPSHOT_HASH_LOGISTICA_BANK_COMPLETE],
        );
        return Boolean(res.rows[0]);
      },
    );

    if (!hasFreshBankSnap) {
      const now = new Date();
      const validUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      await ingestBankStatementAndReconcile(runtimePool, scopeLogistica, {
        status: 'complete',
        effectiveAt: now,
        validUntil,
        payloadSha256: SNAPSHOT_HASH_LOGISTICA_BANK_COMPLETE,
        transactions: [
          {
            id: 'seed-btx-4001-exact',
            fitId: 'seed-btx-4001-exact',
            direction: 'outflow',
            amountClp: 14_850_000,
            postedAt: new Date('2026-11-06T14:30:00Z'),
            counterpartyRut: RUT_PROV_INDUSTRIAL,
            counterpartyName: 'Industrial Proveedor SpA',
            description: `TEF Pago Factura Folio 4001 RUT ${RUT_PROV_INDUSTRIAL}`,
            referenceFolio: '4001',
            rawHash: crypto
              .createHash('sha256')
              .update('seed:bank_tx:logistica:4001:exact')
              .digest('hex'),
          },
          {
            id: 'seed-btx-4004-dup-1',
            fitId: 'seed-btx-4004-dup-1',
            direction: 'outflow',
            amountClp: 5_000_000,
            postedAt: new Date('2026-11-06T15:00:00Z'),
            counterpartyRut: RUT_PROV_INDUSTRIAL,
            counterpartyName: 'Industrial Proveedor SpA',
            description: `TEF Pago Factura Folio 4004 RUT ${RUT_PROV_INDUSTRIAL}`,
            referenceFolio: '4004',
            rawHash: crypto
              .createHash('sha256')
              .update('seed:bank_tx:logistica:4004:dup-1')
              .digest('hex'),
          },
          {
            id: 'seed-btx-4004-dup-2',
            fitId: 'seed-btx-4004-dup-2',
            direction: 'outflow',
            amountClp: 5_000_000,
            postedAt: new Date('2026-11-07T11:15:00Z'),
            counterpartyRut: RUT_PROV_INDUSTRIAL,
            counterpartyName: 'Industrial Proveedor SpA',
            description: `TEF Reenvio Pago Factura Folio 4004 RUT ${RUT_PROV_INDUSTRIAL}`,
            referenceFolio: '4004',
            rawHash: crypto
              .createHash('sha256')
              .update('seed:bank_tx:logistica:4004:dup-2')
              .digest('hex'),
          },
        ],
      });
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2e-quater. Control #3 Economic Duplicate Pair (Folio 4005 & Folio 4008 from RUT_PROV_CORDILLERA
    // for 3.250.000 CLP 2 days apart) + fresh complete sii_rcv snapshot + Control #3 scan (idempotent)
    let oblEcoDupA = await findObligationByKey(
      runtimePool,
      scopeLogistica,
      RUT_PROV_CORDILLERA,
      'dte_33',
      '4005',
    );
    if (!oblEcoDupA) {
      const ing = await ingestObligation(runtimePool, scopeLogistica, {
        issuerRut: RUT_PROV_CORDILLERA,
        folio: '4005',
        documentType: 'dte_33',
        amountClp: 3_250_000,
        issuedAt: new Date('2026-11-05T10:00:00Z'),
        effectiveAt: new Date('2026-11-05T10:00:00Z'),
        siiReceivedAt: new Date('2026-11-05T10:30:00Z'),
        source: 'sii_rcv_csv',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:logistica:dte_33:4005')
          .digest('hex'),
      });
      await evaluateAndPersistCession(runtimePool, scopeLogistica, ing.obligationId);
      oblEcoDupA = { id: ing.obligationId };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    let oblEcoDupB = await findObligationByKey(
      runtimePool,
      scopeLogistica,
      RUT_PROV_CORDILLERA,
      'dte_33',
      '4008',
    );
    if (!oblEcoDupB) {
      const ing = await ingestObligation(runtimePool, scopeLogistica, {
        issuerRut: RUT_PROV_CORDILLERA,
        folio: '4008',
        documentType: 'dte_33',
        amountClp: 3_250_000,
        issuedAt: new Date('2026-11-07T10:00:00Z'),
        effectiveAt: new Date('2026-11-07T10:00:00Z'),
        siiReceivedAt: new Date('2026-11-07T10:30:00Z'),
        source: 'sii_rcv_csv',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:logistica:dte_33:4008')
          .digest('hex'),
      });
      await evaluateAndPersistCession(runtimePool, scopeLogistica, ing.obligationId);
      oblEcoDupB = { id: ing.obligationId };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2e-quater-bis. Two unpaid invoices ready to approve, so the Semáforo opens with something payable
    for (const demo of [
      { folio: '4010', issuerRut: RUT_PROV_INDUSTRIAL, issuerName: 'Industrial Proveedor SpA', amountClp: 8_400_000 },
      { folio: '4011', issuerRut: RUT_PROV_PACIFICO, issuerName: 'Servicios Pacifico Ltda', amountClp: 2_150_000 },
    ]) {
      const found = await findObligationByKey(
        runtimePool,
        scopeLogistica,
        demo.issuerRut,
        'dte_33',
        demo.folio,
      );
      const issuedAt = new Date('2026-11-10T10:00:00Z');
      const obligationId =
        found?.id ??
        (
          await ingestObligation(runtimePool, scopeLogistica, {
            ...demo,
            documentType: 'dte_33',
            issuedAt,
            effectiveAt: issuedAt,
            siiReceivedAt: new Date('2026-11-10T10:30:00Z'),
            source: 'sii_rcv_csv',
            rawHash: crypto
              .createHash('sha256')
              .update(`seed:logistica:dte_33:${demo.folio}`)
              .digest('hex'),
          })
        ).obligationId;
      const pack = await getObligationAuditPack(runtimePool, scopeLogistica, obligationId);
      const cleanUntil = pack?.assessments
        .filter((a) => a.controlKey === 'cl.sii.rpetc_cession')
        .at(-1)?.cleanValidUntil;
      if (snapshotIsNew || !cleanUntil || new Date(cleanUntil).getTime() < Date.now() + 60 * 60 * 1000) {
        await evaluateAndPersistCession(runtimePool, scopeLogistica, obligationId);
        stats.created += 1;
      } else {
        stats.reused += 1;
      }
    }

    const hasFreshRcvSnap = await withTenantTx(
      runtimePool,
      scopeLogistica,
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id
             FROM source_snapshots
            WHERE source = 'sii_rcv'
              AND status = 'complete'
              AND payload_sha256 = $1
              AND valid_until > clock_timestamp() + interval '1 hour'
            ORDER BY recorded_at DESC
            LIMIT 1`,
          [SNAPSHOT_HASH_LOGISTICA_RCV_COMPLETE],
        );
        return Boolean(res.rows[0]);
      },
    );

    if (!hasFreshRcvSnap) {
      const now = new Date();
      const validUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      await recordSourceSnapshot(runtimePool, scopeLogistica, {
        source: 'sii_rcv',
        status: 'complete',
        effectiveAt: now,
        validUntil,
        payloadSha256: SNAPSHOT_HASH_LOGISTICA_RCV_COMPLETE,
      });
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    const hasAllDuplicateAssessments = await withTenantTx(
      runtimePool,
      scopeLogistica,
      async (client) => {
        const res = await client.query<{ missing_cnt: string }>(
          `SELECT count(*)::text AS missing_cnt
             FROM obligations o
            WHERE NOT EXISTS (
              SELECT 1
                FROM assessments a
               WHERE a.obligation_id = o.id
                 AND a.control_key = 'cl.duplicate_obligation'
            )`,
        );
        return Number(res.rows[0]?.missing_cnt ?? '0') === 0;
      },
    );

    if (!hasFreshRcvSnap || !hasAllDuplicateAssessments) {
      await evaluateAndPersistDuplicates(runtimePool, scopeLogistica);
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2e-quinquies. Control #4 Ley 19.983 Art. 3 & 9 (8-Day SII Claim Window + Post-Cession CN Inoponibilidad):
    // Link Credit Note Folio 801 (dte_61) to ceded Folio 4002 (dte_33, issued 2026-11-02, irrevocably accepted)
    // idempotently and run evaluateAndPersistClaimWindows so Andino Logistica SpA showcases:
    //   - Folio 4002 -> exception (CREDIT_NOTE_INOPONIBLE_LEY_19983)
    //   - Folios 4001, 4003, 4004, 4005, 4008 -> clean (IRREVOCABLY_ACCEPTED_NO_CONFLICT)
    //   - Folio 801 -> not_applicable (NON_APPLICABLE_DOCUMENT_TYPE)
    const isCn801LinkedTo4002 = await withTenantTx(
      runtimePool,
      scopeLogistica,
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id
             FROM obligation_links
            WHERE from_obligation_id = $1
              AND to_obligation_id = $2
              AND link_type = 'credit_note'
            LIMIT 1`,
          [oblCreditNote.id, oblCeded.id],
        );
        return Boolean(res.rows[0]);
      },
    );

    if (!isCn801LinkedTo4002) {
      await linkCreditNoteToObligation(runtimePool, scopeLogistica, {
        creditNoteObligationId: oblCreditNote.id,
        targetObligationId: oblCeded.id,
      });
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // Idempotently backfill sii_received_at for pre-003 seeded demo rows (admin bootstrap only;
    // runtime `app_runtime` stays strictly append-only).
    const backfillRes = await adminPool.query<{ id: string }>(
      `UPDATE obligations
          SET sii_received_at = issued_at + interval '30 minutes'
        WHERE tenant_id = $1
          AND sii_received_at IS NULL
        RETURNING id`,
      [DEMO_TENANT_ID],
    );
    const backfilledSiiReceivedCount = backfillRes.rowCount ?? 0;

    const hasAllClaimWindowAssessments = await withTenantTx(
      runtimePool,
      scopeLogistica,
      async (client) => {
        const res = await client.query<{ missing_cnt: string }>(
          `SELECT count(*)::text AS missing_cnt
             FROM obligations o
            WHERE NOT EXISTS (
              SELECT 1
                FROM assessments a
               WHERE a.obligation_id = o.id
                 AND a.control_key = 'cl.sii_8day_claim_window'
            )`,
        );
        return Number(res.rows[0]?.missing_cnt ?? '0') === 0;
      },
    );

    if (
      !hasFreshRcvSnap ||
      !isCn801LinkedTo4002 ||
      !hasAllClaimWindowAssessments ||
      backfilledSiiReceivedCount > 0
    ) {
      await evaluateAndPersistClaimWindows(runtimePool, scopeLogistica);
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // 2f. Demo Policy Rules for Andino Logistica SpA (1 propose + 1 shadow)
    const existingPolicies = await listRuleVersions(runtimePool, scopeLogistica);
    const policyByKey = new Map(existingPolicies.map((p) => [p.ruleKey, p]));

    if (!policyByKey.has(POLICY_PROPOSE_KEY)) {
      await createRuleVersion(runtimePool, scopeLogistica, {
        ruleKey: POLICY_PROPOSE_KEY,
        actorId: DEMO_USER_EMAIL,
        definition: {
          matchIssuerRut: RUT_PROV_MAESTRANZA,
          matchDocumentType: 'dte_33',
          recommendedAction: 'redirect_to_cessionaire',
          rationaleTemplate:
            'Recurring factoring cession for Maestranza DTE 33; redirect payment to verified RPETC cessionaire.',
        },
      });
      await recordShadowOutcome(runtimePool, scopeLogistica, {
        ruleKey: POLICY_PROPOSE_KEY,
        matched: true,
        actorId: DEMO_USER_EMAIL,
      });
      await transitionRuleMode(runtimePool, scopeLogistica, {
        ruleKey: POLICY_PROPOSE_KEY,
        targetMode: 'propose',
        actorId: DEMO_USER_EMAIL,
      });
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    if (!policyByKey.has(POLICY_SHADOW_KEY)) {
      await createRuleVersion(runtimePool, scopeLogistica, {
        ruleKey: POLICY_SHADOW_KEY,
        actorId: DEMO_USER_EMAIL,
        definition: {
          matchIssuerRut: RUT_PROV_CORDILLERA,
          matchDocumentType: 'dte_33',
          maxAmountClp: 10_000_000,
          recommendedAction: 'hold_payment',
          rationaleTemplate:
            'Hold Cordillera DTE 33 obligations <= 10M CLP while complete SII RPETC coverage is pending.',
        },
      });
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // -----------------------------------------------------------------------
    // 3. Entity 2: Andino Inmobiliaria Ltda (Multi-RUT Isolation + Partial Snapshot)
    // -----------------------------------------------------------------------
    const hasPartialSnap = await withTenantTx(
      runtimePool,
      scopeInmobiliaria,
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id
             FROM source_snapshots
            WHERE source = 'sii_rpetc'
              AND status = 'partial'
              AND payload_sha256 = $1
            LIMIT 1`,
          [SNAPSHOT_HASH_INMOBILIARIA_PARTIAL],
        );
        return Boolean(res.rows[0]);
      },
    );

    if (!hasPartialSnap) {
      const now = new Date();
      await recordSourceSnapshot(runtimePool, scopeInmobiliaria, {
        source: 'sii_rpetc',
        status: 'partial',
        effectiveAt: now,
        validUntil: new Date(now.getTime() + 12 * 60 * 60 * 1000),
        payloadSha256: SNAPSHOT_HASH_INMOBILIARIA_PARTIAL,
      });
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    let oblInmob = await findObligationByKey(
      runtimePool,
      scopeInmobiliaria,
      RUT_PROV_PACIFICO,
      'dte_33',
      '7001',
    );
    if (!oblInmob) {
      const ing = await ingestObligation(runtimePool, scopeInmobiliaria, {
        issuerRut: RUT_PROV_PACIFICO,
        folio: '7001',
        documentType: 'dte_33',
        amountClp: 35_200_000,
        issuedAt: new Date('2026-11-05T11:00:00Z'),
        effectiveAt: new Date('2026-11-05T11:00:00Z'),
        siiReceivedAt: new Date('2026-11-05T11:30:00Z'),
        source: 'sii_rcv_csv',
        rawHash: crypto
          .createHash('sha256')
          .update('seed:inmobiliaria:dte_33:7001')
          .digest('hex'),
      });
      await evaluateAndPersistCession(runtimePool, scopeInmobiliaria, ing.obligationId);
      oblInmob = { id: ing.obligationId };
      stats.created += 1;
    } else {
      stats.reused += 1;
    }

    // -----------------------------------------------------------------------
    // 4. Read back live queues & policies under app_runtime (FORCE RLS)
    // -----------------------------------------------------------------------
    const logisticaQueue = await listObligationsQueue(runtimePool, scopeLogistica);
    const logisticaRecon = await listReconciliationStatus(runtimePool, scopeLogistica);
    const logisticaDuplicates = await listDuplicateStatus(runtimePool, scopeLogistica);
    const logisticaClaimWindows = await listClaimWindowStatus(runtimePool, scopeLogistica);
    const logisticaPolicies = await listRuleVersions(runtimePool, scopeLogistica);
    const inmobiliariaQueue = await listObligationsQueue(runtimePool, scopeInmobiliaria);

    console.log('\n=== Cotejo Dev Seed Complete (Idempotent) ===');
    console.log(
      `Operations: ${stats.created} created, ${stats.reused} reused (zero duplicates)`,
    );
    console.log('\nDemo Better-auth User (Local PG17):');
    console.log(`  Email:    ${DEMO_USER_EMAIL}`);
    console.log(`  Password: ${DEMO_USER_PASSWORD}`);
    console.log(
      `  Memberships: Andino Logistica SpA (${ENTITY_LOGISTICA_ID}), Andino Inmobiliaria Ltda (${ENTITY_INMOBILIARIA_ID})`,
    );

    console.log('\nTenant: Grupo Andino Demo');
    console.log(
      `  - Andino Logistica SpA     (${RUT_ANDINO_LOGISTICA}): ${ENTITY_LOGISTICA_ID} [${logisticaQueue.length} obligations, ${logisticaPolicies.length} policies]`,
    );
    for (const item of logisticaQueue) {
      const dec = item.latestDecision
        ? `${item.latestDecision.action} (${item.latestDecision.status})`
        : 'none';
      console.log(
        `      • ${item.documentType} folio=${item.folio} clp=${item.amountClp} result=${item.latestAssessment?.result ?? 'none'} (${item.latestAssessment?.reasonCode ?? '-'}) dup=${item.hasDuplicateIngestion} ingestions=${item.ingestionCount} decision=${dec}`,
      );
    }
    for (const pol of logisticaPolicies) {
      console.log(
        `      • policy ${pol.ruleKey} v${pol.version} mode=${pol.mode} action=${pol.definition.recommendedAction} matches=${pol.shadowMatches}`,
      );
    }
    console.log(
      `      • Control #2 bank_feed snapshot=${logisticaRecon.latestBankSnapshot?.status ?? 'none'} (${logisticaRecon.items.length} obligations reconciled):`,
    );
    for (const r of logisticaRecon.items) {
      console.log(
        `          - folio=${r.folio} net=${r.netPayableClp} matchedTx=${r.matchedPayments.length} recon=${r.latestAssessment?.result ?? 'none'} (${r.latestAssessment?.reasonCode ?? '-'})`,
      );
    }
    console.log(
      `      • Control #3 sii_rcv snapshot=${logisticaDuplicates.latestRcvSnapshot?.status ?? 'none'} (window=${logisticaDuplicates.windowDays}d, ${logisticaDuplicates.items.length} obligations scanned):`,
    );
    for (const d of logisticaDuplicates.items) {
      console.log(
        `          - folio=${d.folio} clp=${d.amountClp} ingestions=${d.ingestionCount} peers=${d.matchedPeerObligationIds.length} delta=${d.minDayDelta ?? '-'}d dup=${d.latestAssessment?.result ?? 'none'} (${d.latestAssessment?.reasonCode ?? '-'})`,
      );
    }
    console.log(
      `      • Control #4 Ley 19.983 claim window (sii_rcv snapshot=${logisticaClaimWindows.latestRcvSnapshot?.status ?? 'none'}, ${logisticaClaimWindows.items.length} obligations scanned):`,
    );
    for (const cw of logisticaClaimWindows.items) {
      console.log(
        `          - folio=${cw.folio} type=${cw.documentType} ceded=${cw.isCeded} cn=${cw.linkedCreditNoteCount} irrev=${cw.irrevocablyAccepted} rem=${cw.daysRemaining ?? '-'}d claimWindow=${cw.latestAssessment?.result ?? 'none'} (${cw.latestAssessment?.reasonCode ?? '-'})`,
      );
    }

    console.log(
      `  - Andino Inmobiliaria Ltda (${RUT_ANDINO_INMOBILIARIA}): ${ENTITY_INMOBILIARIA_ID} [${inmobiliariaQueue.length} obligations]`,
    );
    for (const item of inmobiliariaQueue) {
      console.log(
        `      • ${item.documentType} folio=${item.folio} clp=${item.amountClp} result=${item.latestAssessment?.result ?? 'none'} (${item.latestAssessment?.reasonCode ?? '-'})`,
      );
    }

    console.log('\n# 1) Sign in as CFO (saves Better-auth httpOnly cookie):');
    console.log(
      `curl -s -c /tmp/cotejo.cookies -X POST ${SERVER_BASE_URL}/api/auth/sign-in/email \\\n  -H "Content-Type: application/json" \\\n  -H "Origin: ${SERVER_BASE_URL}" \\\n  -d '{"email":"${DEMO_USER_EMAIL}","password":"${DEMO_USER_PASSWORD}"}' | jq`,
    );

    console.log('\n# 2) Inspect active session, exception queue & bitemporal audit pack:');
    console.log(`curl -s -b /tmp/cotejo.cookies ${SERVER_BASE_URL}/api/session | jq`);
    console.log(`curl -s -b /tmp/cotejo.cookies ${SERVER_BASE_URL}/api/queue | jq`);
    console.log(
      `curl -s -b /tmp/cotejo.cookies ${SERVER_BASE_URL}/api/obligations/${oblCeded.id}/audit | jq`,
    );

    console.log('\n# 3) Switch active legal entity (multi-RUT BPO switching):');
    console.log(
      `curl -s -b /tmp/cotejo.cookies -c /tmp/cotejo.cookies -X POST ${SERVER_BASE_URL}/api/session/active-entity \\\n  -H "Content-Type: application/json" \\\n  -H "Origin: ${SERVER_BASE_URL}" \\\n  -d '{"tenantId":"${DEMO_TENANT_ID}","legalEntityId":"${ENTITY_INMOBILIARIA_ID}"}' | jq`,
    );

    console.log('\n# 4) Call read-only + draft-proposal Streamable HTTP /mcp with scoped API key:');
    console.log(
      `curl -s -X POST ${SERVER_BASE_URL}/mcp \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  -H "Authorization: Bearer ${DEV_MCP_API_KEY}" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | jq`,
    );
    console.log('');
  } finally {
    if (authPool) {
      await authPool.end();
    }
    await runtimePool.end();
    await adminPool.end();
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[dev:seed] Failed:', err);
    process.exit(1);
  });
