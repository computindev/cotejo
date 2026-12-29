import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  buildSignedAuditBundle,
  computeAuditBundleKeyFingerprint,
  createPool,
  createRuleVersion,
  evaluateAndPersistCession,
  evaluateAndPersistDuplicates,
  findObligationByKey,
  ingestObligation,
  linkCreditNoteToObligation,
  listObligationsQueue,
  listRuleVersions,
  loadExportCandidatesAtomic,
  queryObligationAsOf,
  recordCessionEvidence,
  recordDecision,
  recordRpetcBatchAtomic,
  recordShadowOutcome,
  recordSourceSnapshot,
  transitionRuleMode,
  verifySignedAuditBundle,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const DISPATCHER_URL =
  process.env.DATABASE_DISPATCHER_URL ??
  'postgres://dispatcher_role:dispatcher_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Bitemporal Ledger & FORCE RLS Integration (Anchor Test)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let dispatcherPool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();

  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    dispatcherPool = createPool(DISPATCHER_URL);

    // Seed tenants & legal_entities via admin bootstrap role
    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Grupo Alfa'), ($2, 'Grupo Beta')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Alfa Logistica SpA', 'CL'),
         ($1, $3, 'Alfa Inmobiliaria Ltda', 'CL'),
         ($4, $5, 'Beta Retail S.A.', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await dispatcherPool.end();
    await adminPool.end();
  });

  it('Verifies runtime role is NOT superuser and CANNOT bypass RLS (anti-SET-ROLE hardening)', async () => {
    const verified = await assertRuntimeRole(runtimePool);
    expect(verified).toEqual({
      currentUser: 'app_runtime',
      sessionUser: 'app_runtime',
    });

    // Rejects superuser adminPool and wrong non-runtime role
    await expect(assertRuntimeRole(adminPool)).rejects.toThrow(/UNSAFE_DB_RUNTIME_ROLE/);
    await expect(assertRuntimeRole(dispatcherPool)).rejects.toThrow(/UNSAFE_DB_RUNTIME_ROLE/);

    // Anti-SET-ROLE hardening: superuser calling SET LOCAL ROLE app_runtime MUST still be rejected
    // because session_user remains privileged ('postgres') and could RESET ROLE / bypass RLS.
    const adminClient = await adminPool.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL ROLE app_runtime');
      const roleCheck = await adminClient.query<{ cur: string; sess: string }>(
        'SELECT current_user AS cur, session_user AS sess',
      );
      expect(roleCheck.rows[0]).toEqual({ cur: 'app_runtime', sess: 'postgres' });
      await expect(assertRuntimeRole(adminClient)).rejects.toThrow(/UNSAFE_DB_RUNTIME_ROLE/);
    } finally {
      await adminClient.query('ROLLBACK');
      adminClient.release();
    }
  });

  it('Executes the Day-1 Bitemporal Anchor Test + Tenant & Multi-RUT FORCE RLS isolation', async () => {
    const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

    // 1. Ingest Factura DTE 33 in Tenant A / Entity A1
    const obl = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76.555.444-3',
      folio: '9001',
      documentType: 'dte_33',
      amountClp: 12_500_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: 'sha256:dte-9001-v1',
    });
    expect(obl.isDuplicate).toBe(false);

    // Duplicate ingestion must be recorded as occurrence, NOT lost
    const dup = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76.555.444-3',
      folio: '9001',
      documentType: 'dte_33',
      amountClp: 12_500_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'email_pdf',
      rawHash: 'sha256:dte-9001-pdf',
    });
    expect(dup.obligationId).toBe(obl.obligationId);
    expect(dup.isDuplicate).toBe(true);

    // 2. Without any RPETC snapshot -> missing_evidence (NEVER clean!)
    const a0 = await evaluateAndPersistCession(runtimePool, scopeA1, obl.obligationId);
    expect(a0.assessment.result).toBe('missing_evidence');
    expect(a0.assessment.cleanValidUntil).toBeNull();

    // 3. Complete fresh RPETC snapshot arrives at t1 -> clean
    const validUntilT1 = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: validUntilT1,
      payloadSha256: 'sha256:rpetc-t1',
    });

    const a1 = await evaluateAndPersistCession(runtimePool, scopeA1, obl.obligationId);
    expect(a1.assessment.result).toBe('clean');
    expect(a1.assessment.cleanValidUntil).not.toBeNull();

    // 4. Authenticated human approves D1 based on assessment a1
    const d1 = await recordDecision(runtimePool, scopeA1, {
      obligationId: obl.obligationId,
      expectedAssessmentId: a1.id,
      actorId: 'user-cfo-alfa',
      action: 'approve_for_payment',
      idempotencyKey: `approve-${obl.obligationId}-t1`,
      rationale: 'Clean RPETC snapshot verified at t1',
    });
    const t1Marker = d1.recordedAt;

    // 5. Late cession arrives at t2 with effective_at BEFORE t1
    const snapT2 = await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: 'sha256:rpetc-t2',
    });

    await recordCessionEvidence(runtimePool, scopeA1, {
      obligationId: obl.obligationId,
      sourceSnapshotId: snapT2.id,
      cessionaireRut: '96.777.888-9',
      cessionaireName: 'Factoring Pacifico S.A.',
      effectiveAt: new Date(t1Marker.getTime() - 60_000),
    });

    // Re-evaluate at t2 -> exception + supersedes D1
    const a2 = await evaluateAndPersistCession(runtimePool, scopeA1, obl.obligationId);
    expect(a2.assessment.result).toBe('exception');
    expect(a2.assessment.reasonCode).toBe('LATE_CESSION_DETECTED');
    expect(a2.supersededDecisionIds).toEqual([d1.id]);

    // 6. Bitemporal audit verification:
    // AS OF t1: still clean, D1 still active!
    const stateAtT1 = await queryObligationAsOf(
      runtimePool,
      scopeA1,
      obl.obligationId,
      t1Marker,
    );
    expect(stateAtT1.latestAssessment?.result).toBe('clean');
    expect(stateAtT1.decisions).toHaveLength(1);
    expect(stateAtT1.decisions[0]?.status).toBe('active');

    // AS OF t2: exception, D1 superseded_by_recheck!
    const stateAtT2 = await queryObligationAsOf(
      runtimePool,
      scopeA1,
      obl.obligationId,
      a2.recordedAt,
    );
    expect(stateAtT2.latestAssessment?.result).toBe('exception');
    expect(stateAtT2.decisions).toHaveLength(1);
    expect(stateAtT2.decisions[0]?.status).toBe('superseded_by_recheck');

    // 7. Stale CAS decision rejection (trying to decide against old a1 must fail!)
    await expect(
      recordDecision(runtimePool, scopeA1, {
        obligationId: obl.obligationId,
        expectedAssessmentId: a1.id,
        actorId: 'user-cfo-alfa',
        action: 'approve_for_payment',
        idempotencyKey: `approve-stale-${obl.obligationId}`,
        rationale: 'Should fail CAS',
      }),
    ).rejects.toThrow(/STALE_ASSESSMENT_CAS/);

    // 8. Append-only immutability check: UPDATE/DELETE on assessments must be denied to app_runtime
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`UPDATE assessments SET result = 'clean' WHERE id = $1`, [a2.id]),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 9. FORCE RLS cross-tenant isolation (Tenant B sees 0 rows of Tenant A)
    const tenantBCount = await withTenantTx(runtimePool, scopeB1, async (client) => {
      const r = await client.query<{ c: string }>('SELECT count(*) AS c FROM obligations');
      return Number(r.rows[0]!.c);
    });
    expect(tenantBCount).toBe(0);

    // 10. FORCE RLS intra-tenant multi-RUT isolation (Entity A2 sees 0 rows of Entity A1)
    const entityA2Count = await withTenantTx(runtimePool, scopeA2, async (client) => {
      const r = await client.query<{ c: string }>('SELECT count(*) AS c FROM obligations');
      return Number(r.rows[0]!.c);
    });
    expect(entityA2Count).toBe(0);

    // 11. Fail-closed when tenant context is missing (0 rows, never leaks)
    const noContextCount = await runtimePool.query<{ c: string }>(
      'SELECT count(*) AS c FROM obligations',
    );
    expect(Number(noContextCount.rows[0]!.c)).toBe(0);

    // 12. Dispatcher role can read snapshot metadata ONLY, and is denied access to obligations
    const dispatcherSnap = await dispatcherPool.query<{ id: string }>(
      'SELECT id FROM source_snapshots LIMIT 1',
    );
    expect(dispatcherSnap.rows.length).toBeGreaterThanOrEqual(1);
    await expect(
      dispatcherPool.query('SELECT id FROM obligations LIMIT 1'),
    ).rejects.toThrow(/permission denied/i);
  });

  it('Enforces append-only Policy Engine lifecycle (shadow -> propose -> enforce -> auto-demote -> archived) under app_runtime + FORCE RLS', async () => {
    const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

    const ruleKey = 'hold-unverified-dte33';
    const created = await createRuleVersion(runtimePool, scopeA1, {
      ruleKey,
      actorId: 'user-cfo-alfa',
      definition: {
        matchIssuerRut: '76.555.444-3',
        matchDocumentType: 'dte_33',
        maxAmountClp: 15_000_000,
        recommendedAction: 'hold_payment',
        rationaleTemplate: 'Hold payment while RPETC cession check is pending',
      },
    });
    expect(created.version).toBe(1);
    expect(created.mode).toBe('shadow');
    expect(created.shadowMatches).toBe(0);
    expect(created.shadowConflicts).toBe(0);

    // Direct jump shadow -> enforce MUST be rejected
    await expect(
      transitionRuleMode(runtimePool, scopeA1, {
        ruleKey,
        targetMode: 'enforce',
        actorId: 'user-cfo-alfa',
      }),
    ).rejects.toThrow(/POLICY_TRANSITION_DENIED:CANNOT_SKIP_PROPOSE_STAGE/);

    // shadow -> propose requires >= 1 shadow match
    await expect(
      transitionRuleMode(runtimePool, scopeA1, {
        ruleKey,
        targetMode: 'propose',
        actorId: 'user-cfo-alfa',
      }),
    ).rejects.toThrow(/POLICY_TRANSITION_DENIED:INSUFFICIENT_SHADOW_EVIDENCE_FOR_PROPOSE/);

    // Record 1st shadow match -> promote shadow -> propose
    const v2 = await recordShadowOutcome(runtimePool, scopeA1, {
      ruleKey,
      matched: true,
      actorId: 'user-cfo-alfa',
    });
    expect(v2.version).toBe(2);
    expect(v2.mode).toBe('shadow');
    expect(v2.shadowMatches).toBe(1);

    const v3 = await transitionRuleMode(runtimePool, scopeA1, {
      ruleKey,
      targetMode: 'propose',
      actorId: 'user-cfo-alfa',
    });
    expect(v3.version).toBe(3);
    expect(v3.mode).toBe('propose');
    expect(v3.reason).toBe('PROMOTED_TO_PROPOSE');

    // propose -> enforce requires >= 2 shadow matches
    await expect(
      transitionRuleMode(runtimePool, scopeA1, {
        ruleKey,
        targetMode: 'enforce',
        actorId: 'user-cfo-alfa',
      }),
    ).rejects.toThrow(/POLICY_TRANSITION_DENIED:INSUFFICIENT_SHADOW_EVIDENCE_FOR_ENFORCE/);

    // Record 2nd shadow match -> promote propose -> enforce
    const v4 = await recordShadowOutcome(runtimePool, scopeA1, {
      ruleKey,
      matched: true,
      actorId: 'user-cfo-alfa',
    });
    expect(v4.version).toBe(4);
    expect(v4.shadowMatches).toBe(2);

    const v5 = await transitionRuleMode(runtimePool, scopeA1, {
      ruleKey,
      targetMode: 'enforce',
      actorId: 'user-cfo-alfa',
    });
    expect(v5.version).toBe(5);
    expect(v5.mode).toBe('enforce');
    expect(v5.reason).toBe('PROMOTED_TO_ENFORCE');

    // Shadow conflict while in enforce MUST auto-demote to propose
    const v6 = await recordShadowOutcome(runtimePool, scopeA1, {
      ruleKey,
      matched: false,
      actorId: 'user-cfo-alfa',
    });
    expect(v6.version).toBe(6);
    expect(v6.mode).toBe('propose');
    expect(v6.shadowConflicts).toBe(1);
    expect(v6.lastEventType).toBe('demoted');

    // Archive rule without DDL change -> derived mode is 'archived'
    const v7 = await transitionRuleMode(runtimePool, scopeA1, {
      ruleKey,
      targetMode: 'archived',
      actorId: 'user-cfo-alfa',
    });
    expect(v7.version).toBe(7);
    expect(v7.mode).toBe('archived');

    const listedA1 = await listRuleVersions(runtimePool, scopeA1);
    expect(listedA1).toHaveLength(1);
    expect(listedA1[0]).toMatchObject({
      ruleKey,
      version: 7,
      mode: 'archived',
      shadowMatches: 2,
      shadowConflicts: 1,
    });

    // Archived is terminal
    await expect(
      transitionRuleMode(runtimePool, scopeA1, {
        ruleKey,
        targetMode: 'shadow',
        actorId: 'user-cfo-alfa',
      }),
    ).rejects.toThrow(/POLICY_TRANSITION_DENIED:ARCHIVED_RULE_IS_TERMINAL/);

    // Append-only immutability on rule_versions
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`UPDATE rule_versions SET mode = 'enforce' WHERE id = $1`, [v7.id]),
      ),
    ).rejects.toThrow(/permission denied/i);

    // FORCE RLS isolation: other entity and other tenant see 0 policies
    expect(await listRuleVersions(runtimePool, scopeA2)).toEqual([]);
    expect(await listRuleVersions(runtimePool, scopeB1)).toEqual([]);
  });

  it('M8 Hardening: Migration 005 grants/indexes, folio canonicalization, atomic RPETC re-eval, fresh-clean approval guard, SQL-first queue filter, loadExportCandidatesAtomic, and HMAC keyFingerprint audit bundle', async () => {
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };

    // 1. Migration 005: app_runtime MUST NOT have SELECT on tenant_memberships or mcp_api_keys
    await expect(
      withTenantTx(runtimePool, scopeA2, (client) =>
        client.query('SELECT id FROM tenant_memberships LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA2, (client) =>
        client.query('SELECT id FROM mcp_api_keys LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    // Verify all 7 Migration 005 composite indexes exist and redundant idx_mcp_api_keys_hash is dropped
    const idxRes = await adminPool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const idxNames = new Set(idxRes.rows.map((r) => r.indexname));
    for (const expectedIdx of [
      'idx_decisions_obl_recorded',
      'idx_ingestions_obl_recorded',
      'idx_links_target_type',
      'idx_assessment_evidence_ass',
      'idx_assessments_ctrl_obl_rec',
      'idx_rule_events_ver_rec',
      'idx_snapshots_source_valid',
    ]) {
      expect(idxNames.has(expectedIdx), `missing index ${expectedIdx}`).toBe(true);
    }
    expect(idxNames.has('idx_mcp_api_keys_hash')).toBe(false);

    // 2. Canonicalized folio ('004002' -> '4002') matches across ingest, lookup, and RPETC batch
    const oblZero = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '76086428-5',
      folio: '004002',
      documentType: 'dte_33',
      amountClp: 2_000_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `m8-004002-${tenantA}`,
    });
    const foundByShort = await findObligationByKey(
      runtimePool,
      scopeA2,
      '76086428-5',
      'dte_33',
      '4002',
    );
    const foundByPadded = await findObligationByKey(
      runtimePool,
      scopeA2,
      '76086428-5',
      'dte_33',
      '0004002',
    );
    expect(foundByShort?.id).toBe(oblZero.obligationId);
    expect(foundByPadded?.id).toBe(oblZero.obligationId);

    // 3. recordDecision rejects approve_for_payment on non-clean (missing_evidence) assessment!
    const aMissing = await evaluateAndPersistCession(
      runtimePool,
      scopeA2,
      oblZero.obligationId,
    );
    expect(aMissing.assessment.result).toBe('missing_evidence');
    await expect(
      recordDecision(runtimePool, scopeA2, {
        obligationId: oblZero.obligationId,
        expectedAssessmentId: aMissing.id,
        actorId: 'user-cfo',
        action: 'approve_for_payment',
        idempotencyKey: `approve-missing-${oblZero.obligationId}`,
        rationale: 'Should fail: not clean',
      }),
    ).rejects.toThrow(/APPROVAL_REQUIRES_FRESH_CLEAN/);

    // Complete RPETC snapshot -> clean -> approve succeeds
    await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `m8-rpetc-clean-${tenantA}`,
    });
    const aClean = await evaluateAndPersistCession(
      runtimePool,
      scopeA2,
      oblZero.obligationId,
    );
    expect(aClean.assessment.result).toBe('clean');

    const dApproved = await recordDecision(runtimePool, scopeA2, {
      obligationId: oblZero.obligationId,
      expectedAssessmentId: aClean.id,
      actorId: 'user-cfo',
      action: 'approve_for_payment',
      idempotencyKey: `approve-clean-${oblZero.obligationId}`,
      rationale: 'Clean snapshot verified',
    });

    // 4. recordRpetcBatchAtomic matches '4002' against '004002' AND IMMEDIATELY re-evaluates
    //    inside the same serialized transaction, superseding dApproved before commit!
    const batch = await recordRpetcBatchAtomic(runtimePool, scopeA2, {
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `m8-rpetc-ced-${tenantA}`,
      cessions: [
        {
          issuerRut: '76086428-5',
          documentType: 'dte_33',
          folio: '4002',
          cessionaireRut: '96888777-K',
          cessionaireName: 'Factoring Andes SpA',
          effectiveAt: new Date('2026-11-02T09:00:00Z'),
        },
      ],
    });
    expect(batch.matchedCount).toBe(1);
    expect(batch.unmatchedCount).toBe(0);
    expect(batch.reevaluatedMatched).toHaveLength(1);
    expect(batch.reevaluatedMatched![0]).toMatchObject({
      obligationId: oblZero.obligationId,
      result: 'exception',
      supersededDecisionIds: [dApproved.id],
    });

    // 5. SQL-first queue `results` filter returns clean obligation even when limit=1 and exception sorts first!
    const oblClean = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '77234567-6',
      folio: '4010',
      documentType: 'dte_33',
      amountClp: 1_000_000,
      issuedAt: new Date('2026-11-02T12:00:00Z'),
      effectiveAt: new Date('2026-11-02T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `m8-4010-${tenantA}`,
    });
    const oblCleanAss = await evaluateAndPersistCession(
      runtimePool,
      scopeA2,
      oblClean.obligationId,
    );
    expect(oblCleanAss.assessment.result).toBe('clean');
    await recordDecision(runtimePool, scopeA2, {
      obligationId: oblClean.obligationId,
      expectedAssessmentId: oblCleanAss.id,
      actorId: 'user-cfo',
      action: 'approve_for_payment',
      idempotencyKey: `approve-4010-${oblClean.obligationId}`,
      rationale: 'Clean invoice',
    });

    const cleanOnlyLimit1 = await listObligationsQueue(runtimePool, scopeA2, {
      results: ['clean'],
      limit: 1,
    });
    expect(cleanOnlyLimit1).toHaveLength(1);
    expect(cleanOnlyLimit1[0]!.obligationId).toBe(oblClean.obligationId);

    // 6. loadExportCandidatesAtomic computes netPayableClp minus linked DTE 61, loads Control #3
    //    exceptions, and re-evaluates if un-assessed RPETC evidence exists!
    const cnForClean = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '77234567-6',
      folio: '6410',
      documentType: 'dte_61',
      amountClp: 250_000,
      issuedAt: new Date('2026-11-03T12:00:00Z'),
      effectiveAt: new Date('2026-11-03T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `m8-6410-${tenantA}`,
    });
    await linkCreditNoteToObligation(runtimePool, scopeA2, {
      creditNoteObligationId: cnForClean.obligationId,
      targetObligationId: oblClean.obligationId,
    });
    // Also seed a same-amount economic duplicate peer to verify Control #3 blocking exception
    await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '77234567-6',
      folio: '4011',
      documentType: 'dte_33',
      amountClp: 1_000_000,
      issuedAt: new Date('2026-11-03T12:00:00Z'),
      effectiveAt: new Date('2026-11-03T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `m8-4011-${tenantA}`,
    });
    await evaluateAndPersistDuplicates(runtimePool, scopeA2);

    const exportLoaded = await loadExportCandidatesAtomic(runtimePool, scopeA2, [
      oblClean.obligationId,
      oblClean.obligationId, // duplicate requested ID tracked cleanly
    ]);
    expect(exportLoaded.duplicateRequestedIds).toEqual([oblClean.obligationId]);
    expect(exportLoaded.candidates).toHaveLength(1);
    expect(exportLoaded.candidates[0]).toMatchObject({
      obligationId: oblClean.obligationId,
      grossAmountClp: 1_000_000,
      creditNotesTotalClp: 250_000,
      netPayableClp: 750_000,
      amountClp: 750_000,
      linkedCreditNoteIds: [cnForClean.obligationId],
      blockingControlExceptions: [
        expect.objectContaining({
          controlKey: 'cl.duplicate_obligation',
          reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
        }),
      ],
    });

    // If raw cession evidence is inserted AFTER latest clean assessment, loadExportCandidatesAtomic
    // re-evaluates immediately inside the serialized export tx!
    await recordCessionEvidence(runtimePool, scopeA2, {
      obligationId: oblClean.obligationId,
      sourceSnapshotId: batch.snapshotId,
      cessionaireRut: '96888777-K',
      cessionaireName: 'Factoring Late Race SpA',
      effectiveAt: new Date('2026-11-02T14:00:00Z'),
    });
    const exportAfterRace = await loadExportCandidatesAtomic(runtimePool, scopeA2, [
      oblClean.obligationId,
    ]);
    expect(exportAfterRace.candidates[0]?.reevaluatedOnExport).toBe(true);
    expect(exportAfterRace.candidates[0]?.latestAssessment?.result).toBe('exception');
    expect(exportAfterRace.candidates[0]?.latestDecision?.status).toBe(
      'superseded_by_recheck',
    );

    // 7. Signed audit bundle runs inside single REPEATABLE READ tx & uses domain-separated HMAC keyFingerprint
    const secret = 'm8-test-signing-secret-xyz';
    const bundle = await buildSignedAuditBundle(
      runtimePool,
      scopeA2,
      oblClean.obligationId,
      { signingSecret: secret },
    );
    expect(bundle).not.toBeNull();
    const rawSha256Fp = crypto
      .createHash('sha256')
      .update(secret, 'utf8')
      .digest('hex')
      .slice(0, 16);
    expect(bundle!.integrity.keyFingerprint).toBe(
      computeAuditBundleKeyFingerprint(secret),
    );
    expect(bundle!.integrity.keyFingerprint).not.toBe(rawSha256Fp);
    expect(verifySignedAuditBundle(bundle, secret)).toMatchObject({
      valid: true,
      reason: 'OK',
    });
  }, 20_000);
});
