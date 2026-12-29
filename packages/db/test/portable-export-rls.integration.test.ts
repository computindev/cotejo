import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  PORTABLE_EXPORT_EXCLUDED_CATEGORIES,
  PORTABLE_EXPORT_SCHEMA_ID,
  canonicalizePortableJson,
  compareInstallationSnapshots,
  sealPortableExportPayload,
} from '@cotejo/core';
import {
  assertRuntimeRole,
  createEntityInvitation,
  createPool,
  createRoutineTemplate,
  createRuleVersion,
  evaluateAndPersistCession,
  evaluateAndPersistDuplicates,
  exportPortableEntityBundle,
  grantScopedPermission,
  importStatementForBatchReconciliation,
  ingestObligation,
  listRuleVersions,
  listScopedPermissions,
  loadSemaforo,
  recordCessionEvidence,
  recordDecision,
  recordEntitySyncHeartbeat,
  recordExternalNoticeDispatch,
  recordPaymentBatch,
  recordShadowOutcome,
  recordSourceSnapshot,
  resolveAmbiguousReconciliationMovement,
  restorePortableEntityBundle,
  snapshotInstallationDomainState,
  transitionRuleMode,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Portable Entity Export & Atomic Restore (FORCE RLS app_runtime, Issue #26)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA = crypto.randomUUID();
  const scopeA = { tenantId: tenantA, legalEntityId: entityA };

  const tenantB = crypto.randomUUID();
  const entityB = crypto.randomUUID();
  const scopeB = { tenantId: tenantB, legalEntityId: entityB };

  const tenantC = crypto.randomUUID();
  const entityC = crypto.randomUUID();
  const scopeC = { tenantId: tenantC, legalEntityId: entityC };

  const tenantD = crypto.randomUUID();
  const entityD = crypto.randomUUID();
  const scopeD = { tenantId: tenantD, legalEntityId: entityD };

  const tenantMismatch = crypto.randomUUID();
  const entityMismatch = crypto.randomUUID();
  const scopeMismatch = { tenantId: tenantMismatch, legalEntityId: entityMismatch };

  const companyRut = '77410001-6';
  const otherCompanyRut = '77419999-3';
  const supplierRut = '76555444-6';
  const factoringRut = '96888777-7';

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    for (const [tid, tname, eid, ename] of [
      [tenantA, 'Install A Org', entityA, 'Taller del Lago Sintetico SpA'],
      [tenantB, 'Install B Clean Org', entityB, 'Taller del Lago Sintetico SpA'],
      [tenantC, 'Install C Preexisting Org', entityC, 'Taller del Lago Sintetico SpA'],
      [tenantD, 'Install D Rollback Org', entityD, 'Taller del Lago Sintetico SpA'],
      [tenantMismatch, 'Install Mismatch Org', entityMismatch, 'Otra Empresa Distinta SpA'],
    ] as const) {
      await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [tid, tname]);
      await adminPool.query(
        `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
         VALUES ($1, $2, $3, 'CL')`,
        [tid, eid, ename],
      );
    }

    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantA, entityA, crypto.randomUUID(), companyRut],
    );
  });

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
  });

  it('exports portable data and rules without credentials/permissions, restores into isolated new identities with exact parity, and never revives expired snapshots or superseded/revoked decisions', async () => {
    const now = new Date();
    const issuedDay = new Date(now.getTime() - 14 * 86_400_000);
    const windowStart = new Date(now.getTime() - 30 * 86_400_000);
    const futureValidUntil = new Date(now.getTime() + 12 * 3_600_000);
    const pastValidUntil = new Date(now.getTime() - 6 * 3_600_000);

    // 1. Seed rules (versioned + promoted) on Installation A
    await createRuleVersion(runtimePool, scopeA, {
      ruleKey: 'hold_over_5m',
      definition: {
        recommendedAction: 'hold_payment',
        rationaleTemplate: 'Retener facturas sobre 5M para revision reforzada',
        matchDocumentType: 'dte_33',
        maxAmountClp: 5_000_000,
      },
      actorId: 'owner-a@install-a.test',
    });
    for (let i = 0; i < 3; i += 1) {
      await recordShadowOutcome(runtimePool, scopeA, {
        ruleKey: 'hold_over_5m',
        matched: true,
        actorId: 'owner-a@install-a.test',
      });
    }
    await transitionRuleMode(runtimePool, scopeA, {
      ruleKey: 'hold_over_5m',
      targetMode: 'propose',
      actorId: 'owner-a@install-a.test',
    });

    // 2. Seed an active scoped permission on Installation A (MUST NOT transfer to Installation B!)
    await grantScopedPermission(runtimePool, scopeA, {
      subjectPersonId: 'person-owner-a',
      applicationId: 'cotejo-local-connector',
      deviceId: 'dev-install-a-01',
      environment: 'certification',
      purpose: 'background_sync',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['version', 'case_id', 'state', 'revision', 'valid_until'],
      validFrom: new Date(now.getTime() - 60_000),
      validUntil: futureValidUntil,
      grantedByActorId: 'owner-a@install-a.test',
    });
    const permsA = await listScopedPermissions(runtimePool, scopeA);
    expect(permsA.length).toBe(1);

    // 3. Seed obligations:
    //    - oblCleanApproved: clean & approved + exported payment batch
    //    - oblSuperseded: initially approved, then late cession arrives -> decision superseded_by_recheck
    //    - oblRevoked: approved, then decision explicitly revoked
    //    - oblExpiredOnly: evaluated against an EXPIRED snapshot (valid_until in the past)
    const oblClean = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      folio: '9001',
      documentType: 'dte_33',
      amountClp: 1_500_000,
      issuedAt: issuedDay,
      effectiveAt: issuedDay,
      siiReceivedAt: issuedDay,
      source: 'sii_rcv',
      rawHash: '1'.repeat(64),
      issuerName: 'Proveedor Portabilidad SpA',
    });
    const oblSuperseded = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      folio: '9002',
      documentType: 'dte_33',
      amountClp: 900_000,
      issuedAt: issuedDay,
      effectiveAt: issuedDay,
      siiReceivedAt: issuedDay,
      source: 'sii_rcv',
      rawHash: '2'.repeat(64),
      issuerName: 'Proveedor Portabilidad SpA',
    });
    const oblRevoked = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      folio: '9003',
      documentType: 'dte_33',
      amountClp: 750_000,
      issuedAt: issuedDay,
      effectiveAt: issuedDay,
      siiReceivedAt: issuedDay,
      source: 'sii_rcv',
      rawHash: '3'.repeat(64),
      issuerName: 'Proveedor Portabilidad SpA',
    });
    const oblExpired = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      folio: '9004',
      documentType: 'dte_33',
      amountClp: 600_000,
      issuedAt: issuedDay,
      effectiveAt: issuedDay,
      siiReceivedAt: issuedDay,
      source: 'sii_rcv',
      rawHash: '4'.repeat(64),
      issuerName: 'Proveedor Portabilidad SpA',
    });

    // Dedicated folio 9005 re-ingested with a conflicting amount to verify obligation_ingestions.amount_clp
    // survives portable export/restore and still triggers DOCUMENTARY_AMOUNT_MISMATCH (Codex P1)
    const oblMismatch = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      folio: '9005',
      documentType: 'dte_33',
      amountClp: 500_000,
      issuedAt: issuedDay,
      effectiveAt: issuedDay,
      siiReceivedAt: issuedDay,
      source: 'sii_rcv',
      rawHash: '5'.repeat(64),
      issuerName: 'Proveedor Portabilidad SpA',
    });
    await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierRut,
      folio: '9005',
      documentType: 'dte_33',
      amountClp: 750_000,
      issuedAt: issuedDay,
      effectiveAt: issuedDay,
      siiReceivedAt: issuedDay,
      source: 'sii_rcv',
      rawHash: '8'.repeat(64),
      issuerName: 'Proveedor Portabilidad SpA',
    });
    const dupResA = await evaluateAndPersistDuplicates(runtimePool, scopeA);
    const dup9005A = dupResA.assessments.find((a) => a.obligationId === oblMismatch.obligationId);
    expect(dup9005A?.assessment.result).toBe('exception');
    expect(dup9005A?.assessment.reasonCode).toBe('DOCUMENTARY_AMOUNT_MISMATCH');

    // Record an already-expired historical RPETC snapshot for oblExpired
    // (recorded 24h before its past valid_until covering issuedDay..downloadDay so historical backing is authentic)
    const expiredSnapId = crypto.randomUUID();
    const expiredSnapRecordedAt = new Date(pastValidUntil.getTime() - 24 * 3_600_000);
    await withTenantTx(runtimePool, scopeA, async (client) => {
      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at,
           valid_until, payload_sha256, window_start, window_end)
         VALUES ($1, $2, $3, 'sii_rpetc', 'complete', $4, $4, $5, $6, $7, $8)`,
        [
          scopeA.tenantId,
          scopeA.legalEntityId,
          expiredSnapId,
          expiredSnapRecordedAt,
          pastValidUntil,
          'e'.repeat(64),
          windowStart,
          expiredSnapRecordedAt,
        ],
      );
    });
    // Record a fresh complete RPETC snapshot
    const freshSnap = await recordSourceSnapshot(runtimePool, scopeA, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      validUntil: futureValidUntil,
      payloadSha256: 'f'.repeat(64),
      windowStart,
      windowEnd: now,
    });
    expect(expiredSnapId).not.toBe(freshSnap.id);

    const asmClean = await evaluateAndPersistCession(runtimePool, scopeA, oblClean.obligationId);
    const asmSup1 = await evaluateAndPersistCession(runtimePool, scopeA, oblSuperseded.obligationId);
    const asmRev = await evaluateAndPersistCession(runtimePool, scopeA, oblRevoked.obligationId);
    expect(asmClean.assessment.result).toBe('clean');
    expect(asmSup1.assessment.result).toBe('clean');
    expect(asmRev.assessment.result).toBe('clean');

    // Insert an explicitly expired assessment for oblExpired (clean_valid_until in the past)
    await withTenantTx(runtimePool, scopeA, async (client) => {
      const expAsmId = crypto.randomUUID();
      await client.query(
        `INSERT INTO assessments
          (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code,
           summary, clean_valid_until, effective_at, recorded_at)
         VALUES ($1, $2, $3, $4, 'cession_control', 'clean', 'NO_CESSION_FOUND',
                 'Corte caducado historico', $5, $6, $6)`,
        [
          scopeA.tenantId,
          scopeA.legalEntityId,
          expAsmId,
          oblExpired.obligationId,
          pastValidUntil,
          new Date(pastValidUntil.getTime() - 23 * 3_600_000),
        ],
      );
      await client.query(
        `INSERT INTO assessment_evidence
          (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
         VALUES ($1, $2, $3, $4, NULL)`,
        [scopeA.tenantId, scopeA.legalEntityId, expAsmId, expiredSnapId],
      );
    });

    // Decisions on Installation A:
    const decClean = await recordDecision(runtimePool, scopeA, {
      obligationId: oblClean.obligationId,
      expectedAssessmentId: asmClean.id,
      actorId: 'owner-a@install-a.test',
      action: 'approve_for_payment',
      idempotencyKey: 'port-clean-9001',
      rationale: 'Aprobada limpia en origen',
    });
    const decSup = await recordDecision(runtimePool, scopeA, {
      obligationId: oblSuperseded.obligationId,
      expectedAssessmentId: asmSup1.id,
      actorId: 'owner-a@install-a.test',
      action: 'approve_for_payment',
      idempotencyKey: 'port-sup-9002',
      rationale: 'Aprobada antes de cesion tardia',
    });
    const decRev = await recordDecision(runtimePool, scopeA, {
      obligationId: oblRevoked.obligationId,
      expectedAssessmentId: asmRev.id,
      actorId: 'owner-a@install-a.test',
      action: 'approve_for_payment',
      idempotencyKey: 'port-rev-9003',
      rationale: 'Aprobada y luego revocada',
    });
    expect(decSup.id).toBeTruthy();

    // Explicitly revoke decRev in decision_events
    await withTenantTx(runtimePool, scopeA, async (client) => {
      await client.query(
        `INSERT INTO decision_events
          (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
         VALUES ($1, $2, $3, $4, 'revoked', NULL, 'Revocacion manual previa a salida', clock_timestamp() + interval '1 second')`,
        [scopeA.tenantId, scopeA.legalEntityId, crypto.randomUUID(), decRev.id],
      );
    });

    // Late cession arrives on oblSuperseded -> supersedes decSup!
    const lateSnap = await recordSourceSnapshot(runtimePool, scopeA, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: new Date(now.getTime() + 1_000),
      validUntil: futureValidUntil,
      payloadSha256: 'c'.repeat(64),
      windowStart,
      windowEnd: now,
    });
    await recordCessionEvidence(runtimePool, scopeA, {
      obligationId: oblSuperseded.obligationId,
      sourceSnapshotId: lateSnap.id,
      cessionaireRut: factoringRut,
      cessionaireName: 'Factoring Portabilidad S.A.',
      effectiveAt: now,
    });
    const asmSup2 = await evaluateAndPersistCession(runtimePool, scopeA, oblSuperseded.obligationId);
    expect(asmSup2.assessment.result).toBe('exception');

    // Record an exported payment batch for oblClean
    await withTenantTx(
      runtimePool,
      scopeA,
      async (client) =>
        recordPaymentBatch(client, scopeA, {
          idempotencyKey: 'batch-port-01',
          bankFormat: 'bci_csv',
          exportedByUserId: 'owner-a@install-a.test',
          exportedByEmail: 'owner-a@install-a.test',
          csvSha256: '9'.repeat(64),
          items: [
            {
              obligationId: oblClean.obligationId,
              decisionId: decClean.id,
              assessmentId: asmClean.id,
              grossAmountClp: 1_500_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 1_500_000,
            },
          ],
        }),
      { serializeEntityWrites: true },
    );

    // 4. Export portable bundle from Installation A
    const bundleA = await exportPortableEntityBundle(runtimePool, scopeA, {
      appVersion: '0.1.0-portable-test',
    });
    const bundleRaw = JSON.stringify(bundleA);
    expect(bundleA.schemaId).toBe(PORTABLE_EXPORT_SCHEMA_ID);
    expect(bundleA.payload.portabilityBoundary.credentialsIncluded).toBe(false);
    expect(bundleA.payload.portabilityBoundary.permissionsIncluded).toBe(false);
    expect(bundleA.payload.portabilityBoundary.excludedCategories).toEqual([
      ...PORTABLE_EXPORT_EXCLUDED_CATEGORIES,
    ]);
    // Zero raw emails or auth credentials leaked in exported bundle
    expect(bundleRaw).not.toContain('owner-a@install-a.test');
    expect(bundleRaw).not.toContain('install-a:perm-01');

    // 5. Restore into isolated Installation B (new tenantB + entityB)
    const restoreRes = await restorePortableEntityBundle(runtimePool, scopeB, bundleRaw);
    expect(restoreRes.ok).toBe(true);
    if (restoreRes.ok) {
      expect(restoreRes.targetTenantId).toBe(tenantB);
      expect(restoreRes.targetLegalEntityId).toBe(entityB);
      expect(restoreRes.reauthorizationRequired).toBe(true);
      expect(restoreRes.remappedRecordIdsCount).toBeGreaterThan(0);
    }

    // 6. Compare Installation A vs Installation B domain state
    const snapA = await snapshotInstallationDomainState(runtimePool, scopeA);
    const snapB = await snapshotInstallationDomainState(runtimePool, scopeB);
    const parity = compareInstallationSnapshots(snapA, snapB);
    expect(parity.parityPassed).toBe(true);
    expect(parity.differences).toEqual([]);
    expect(parity.comparedCounts.rules).toBe(snapA.rules.length);
    expect(parity.comparedCounts.obligations).toBe(5);
    expect(parity.comparedCounts.paymentBatches).toBe(1);

    // Scoped permissions from A MUST NOT exist on B!
    expect(snapA.activePermissionsCount).toBe(1);
    expect(snapB.activePermissionsCount).toBe(0);
    expect(await listScopedPermissions(runtimePool, scopeB)).toEqual([]);

    // Rules on B have exact same mode/version/shadowMatches
    const rulesB = await listRuleVersions(runtimePool, scopeB);
    expect(rulesB[0]).toMatchObject({
      ruleKey: 'hold_over_5m',
      mode: 'propose',
      shadowMatches: 3,
      shadowConflicts: 0,
    });

    // Verify Semáforo parity AND that superseded, revoked, and expired states were NOT revived on Installation B
    const semA = await loadSemaforo(runtimePool, scopeA);
    const semB = await loadSemaforo(runtimePool, scopeB);
    const byFolioA = new Map(semA.items.map((i) => [i.folio, i]));
    const byFolioB = new Map(semB.items.map((i) => [i.folio, i]));
    for (const folio of ['9001', '9002', '9003', '9004', '9005']) {
      expect(byFolioB.get(folio)?.readiness.light).toBe(byFolioA.get(folio)?.readiness.light);
      expect(byFolioB.get(folio)?.readiness.state).toBe(
        byFolioA.get(folio)?.readiness.state,
      );
      expect(byFolioB.get(folio)?.readiness.recommendedAction).toBe(
        byFolioA.get(folio)?.readiness.recommendedAction,
      );
      expect(byFolioB.get(folio)?.latestDecisionStatus).toBe(
        byFolioA.get(folio)?.latestDecisionStatus,
      );
    }
    expect(byFolioB.get('9001')?.readiness.light).toBe('gris'); // exported batch preserved
    expect(byFolioB.get('9001')?.latestDecisionStatus).toBe('active');
    expect(byFolioB.get('9002')?.readiness.light).toBe('rojo'); // late cession preserved
    expect(byFolioB.get('9002')?.latestDecisionStatus).toBe('superseded_by_recheck');
    expect(byFolioB.get('9003')?.latestDecisionStatus).toBe('revoked'); // revoked never reactivated
    // Folio 9004 had only an EXPIRED assessment -> stays non-verde (never revived as verde!)
    expect(byFolioB.get('9004')?.readiness.light).not.toBe('verde');
    expect(byFolioB.get('9005')?.readiness.light).toBe('rojo'); // conflicting amount mismatch preserved

    // Re-running Control #3 (duplicates) on restored Installation B MUST still detect
    // DOCUMENTARY_AMOUNT_MISMATCH because obligation_ingestions.amount_clp was preserved (Codex P1)
    const obl9005B = byFolioB.get('9005')!.obligationId;
    const dupResB = await evaluateAndPersistDuplicates(runtimePool, scopeB);
    const dup9005B = dupResB.assessments.find((a) => a.obligationId === obl9005B);
    expect(dup9005B?.assessment.result).toBe('exception');
    expect(dup9005B?.assessment.reasonCode).toBe('DOCUMENTARY_AMOUNT_MISMATCH');
  });

  it('rejects incomplete files, mixed entities, incompatible formats, forbidden data, non-empty targets, and mid-tx failures atomically while preserving pre-existing state', async () => {
    const bundleA = await exportPortableEntityBundle(runtimePool, scopeA);
    const validRaw = JSON.stringify(bundleA);

    // Seed pre-existing canary state on Entity C
    const now = new Date();
    const issuedDay = new Date(now.getTime() - 10 * 86_400_000);
    await ingestObligation(runtimePool, scopeC, {
      issuerRut: supplierRut,
      folio: '7777',
      documentType: 'dte_33',
      amountClp: 420_000,
      issuedAt: issuedDay,
      effectiveAt: issuedDay,
      siiReceivedAt: issuedDay,
      source: 'sii_rcv',
      rawHash: '7'.repeat(64),
      issuerName: 'Canario Previo SpA',
    });
    const preSnapC = await snapshotInstallationDomainState(runtimePool, scopeC);
    const preJsonC = canonicalizePortableJson(preSnapC);

    // 1. Truncated JSON
    const r1 = await restorePortableEntityBundle(runtimePool, scopeC, validRaw.slice(0, 120));
    expect(r1).toMatchObject({ ok: false, code: 'INVALID_JSON_OR_TRUNCATED', rolledBackAtomically: true });

    // 2. Incomplete bundle (missing decisions section)
    const missingObj = JSON.parse(validRaw) as Record<string, unknown>;
    delete ((missingObj.payload as Record<string, unknown>).sections as Record<string, unknown>).decisions;
    const r2 = await restorePortableEntityBundle(runtimePool, scopeC, JSON.stringify(missingObj));
    expect(r2).toMatchObject({ ok: false, code: 'INCOMPLETE_BUNDLE', rolledBackAtomically: true });

    // 3. Incompatible format version (2.0)
    const v2Obj = { ...bundleA, formatVersion: { major: 2, minor: 0 } };
    const r3 = await restorePortableEntityBundle(runtimePool, scopeC, JSON.stringify(v2Obj));
    expect(r3).toMatchObject({ ok: false, code: 'INCOMPATIBLE_FORMAT_VERSION', rolledBackAtomically: true });

    // 4. Mixed entity bundle
    const mixedPayload = JSON.parse(JSON.stringify(bundleA.payload)) as typeof bundleA.payload;
    mixedPayload.sections.obligations[0]!.sourceLegalEntityId = entityD;
    const mixedBundle = sealPortableExportPayload(mixedPayload);
    const r4 = await restorePortableEntityBundle(runtimePool, scopeC, JSON.stringify(mixedBundle));
    expect(r4).toMatchObject({ ok: false, code: 'MIXED_ENTITY_BUNDLE', rolledBackAtomically: true });

    // 5. Forbidden credentials embedded
    const credsObj = { ...JSON.parse(validRaw), credentials: { api_key: 'ctk_forbidden_canary_123456' } };
    const r5 = await restorePortableEntityBundle(runtimePool, scopeC, JSON.stringify(credsObj));
    expect(r5).toMatchObject({ ok: false, code: 'FORBIDDEN_NON_PORTABLE_DATA', rolledBackAtomically: true });

    // 6. Valid bundle against NON-EMPTY Entity C -> TARGET_ENTITY_NOT_EMPTY
    const r6 = await restorePortableEntityBundle(runtimePool, scopeC, validRaw);
    expect(r6).toMatchObject({ ok: false, code: 'TARGET_ENTITY_NOT_EMPTY', rolledBackAtomically: true });

    // Verify Entity C pre-existing state is 100% unchanged after ALL 6 failed attempts!
    const postSnapC = await snapshotInstallationDomainState(runtimePool, scopeC);
    expect(canonicalizePortableJson(postSnapC)).toBe(preJsonC);

    // 7. True mid-transaction rollback test on empty Entity D:
    //    Inject failure AFTER inserting tax_identifiers, rules, snapshots, and obligations.
    const preSnapD = await snapshotInstallationDomainState(runtimePool, scopeD);
    const midTxFail = await restorePortableEntityBundle(runtimePool, scopeD, validRaw, {
      onBeforeCommitForTest: () => {
        throw new Error('SIMULATED_MID_RESTORE_IO_CRASH');
      },
    });
    expect(midTxFail.ok).toBe(false);
    expect(midTxFail).toMatchObject({ rolledBackAtomically: true });
    // Entity D MUST remain 100% empty (0 partial rules, 0 snapshots, 0 obligations)!
    const postCrashSnapD = await snapshotInstallationDomainState(runtimePool, scopeD);
    expect(canonicalizePortableJson(postCrashSnapD)).toBe(canonicalizePortableJson(preSnapD));
    expect(postCrashSnapD.obligations.length).toBe(0);
    expect(postCrashSnapD.rules.length).toBe(0);
    expect(postCrashSnapD.sourcesAndCuts.length).toBe(0);

    // 8. Destination bound to a DIFFERENT CL_RUT rejects restore with MIXED_ENTITY_BUNDLE
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantD, entityD, crypto.randomUUID(), otherCompanyRut],
    );
    const wrongRutTarget = await restorePortableEntityBundle(runtimePool, scopeD, validRaw);
    expect(wrongRutTarget).toMatchObject({
      ok: false,
      code: 'MIXED_ENTITY_BUNDLE',
      rolledBackAtomically: true,
    });

    // 9. Destination with mismatched legal_name or country_code rejects restore with MIXED_ENTITY_BUNDLE (Codex P2)
    const wrongNameTarget = await restorePortableEntityBundle(runtimePool, scopeMismatch, validRaw);
    expect(wrongNameTarget).toMatchObject({
      ok: false,
      code: 'MIXED_ENTITY_BUNDLE',
      rolledBackAtomically: true,
    });
    const mismatchSnap = await snapshotInstallationDomainState(runtimePool, scopeMismatch);
    expect(mismatchSnap.obligations.length).toBe(0);
  });

  it('preserves 019 currency/reconciliation ledger and 020 routine_templates across restore while excluding 020 invitations, heartbeats, and external notices', async () => {
    const tenantSrc = crypto.randomUUID();
    const entitySrc = crypto.randomUUID();
    const scopeSrc = { tenantId: tenantSrc, legalEntityId: entitySrc };

    const tenantDst = crypto.randomUUID();
    const entityDst = crypto.randomUUID();
    const scopeDst = { tenantId: tenantDst, legalEntityId: entityDst };

    const tenantTplOnly = crypto.randomUUID();
    const entityTplOnly = crypto.randomUUID();
    const scopeTplOnly = { tenantId: tenantTplOnly, legalEntityId: entityTplOnly };

    const seamRut = '77410088-1';
    for (const [tid, tname, eid] of [
      [tenantSrc, 'Seam Src Org', entitySrc],
      [tenantDst, 'Seam Dst Org', entityDst],
      [tenantTplOnly, 'Seam TplOnly Org', entityTplOnly],
    ] as const) {
      await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [tid, tname]);
      await adminPool.query(
        `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
         VALUES ($1, $2, 'Comercial Seam Sintetica SpA', 'CL')`,
        [tid, eid],
      );
    }
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantSrc, entitySrc, crypto.randomUUID(), seamRut],
    );

    const now = new Date();
    const issuedAt = new Date(now.getTime() - 10 * 86_400_000);
    const futureValid = new Date(now.getTime() + 12 * 3_600_000);

    // 1. Seed two obligations with identical amount so a bank outflow triggers an ambiguous_hold,
    //    then resolve via human_resolution (creating a supersedes_allocation_id chain!)
    const obl1 = await ingestObligation(runtimePool, scopeSrc, {
      issuerRut: supplierRut,
      folio: '9101',
      documentType: 'dte_33',
      amountClp: 450_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '9'.repeat(64),
      issuerName: 'Proveedor Seam SpA',
    });
    const obl2 = await ingestObligation(runtimePool, scopeSrc, {
      issuerRut: supplierRut,
      folio: '9102',
      documentType: 'dte_33',
      amountClp: 450_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '8'.repeat(64),
      issuerName: 'Proveedor Seam SpA',
    });

    // 2. Seed a foreign-currency USD bank statement snapshot (must NOT silently become 'CLP' on restore!)
    const usdSnapId = await withTenantTx(
      runtimePool,
      scopeSrc,
      async (client) => {
        const id = crypto.randomUUID();
        await client.query(
          `INSERT INTO source_snapshots
            (tenant_id, legal_entity_id, id, source, status, currency, effective_at,
             recorded_at, valid_until, payload_sha256, window_start, window_end, account_key)
           VALUES ($1, $2, $3, 'bank_feed', 'complete', 'USD', $4, $4, $5, $6, $7, $4, 'acct-usd-01')`,
          [
            tenantSrc,
            entitySrc,
            id,
            now,
            futureValid,
            'd'.repeat(64),
            issuedAt,
          ],
        );
        return id;
      },
      { serializeEntityWrites: true },
    );
    expect(usdSnapId).toBeTruthy();

    // 3. Import a CLP bank statement creating an ambiguous_hold, then resolve it with human_resolution
    const importRes = await importStatementForBatchReconciliation(runtimePool, scopeSrc, {
      accountKey: 'acct-clp-01',
      currency: 'CLP',
      status: 'complete',
      payloadSha256: 'e'.repeat(64),
      effectiveAt: now,
      validUntil: futureValid,
      windowStart: issuedAt,
      windowEnd: now,
      recordedBy: 'analyst-src@install-a.test',
      transactions: [
        {
          id: 'tx-amb-9101',
          fitId: 'FIT-AMB-9101',
          direction: 'outflow',
          amountClp: 450_000,
          postedAt: now,
          counterpartyRut: supplierRut,
          counterpartyName: 'Proveedor Seam SpA',
          description: 'Transferencia sin folio',
          referenceFolio: null,
        },
      ],
    });
    expect(importRes.ambiguousHoldsCount).toBe(1);
    expect(importRes.unresolvedAmbiguities.length).toBe(1);
    const ambiguousMovementId = importRes.unresolvedAmbiguities[0]!.movementId!;

    const resolveRes = await resolveAmbiguousReconciliationMovement(runtimePool, scopeSrc, {
      movementId: ambiguousMovementId,
      resolutionType: 'assign_obligations',
      allocations: [{ obligationId: obl1.obligationId, amountClp: 450_000 }],
      causeCode: 'HUMAN_MATCHED_9101',
      rationale: 'Respaldado por comprobante interno',
      actorId: 'cfo-src@install-a.test',
    });
    expect(resolveRes.paymentInstructionsEmitted).toBe(0);
    expect(obl2.obligationId).toBeTruthy();

    // 4. Seed 020 portable routine_template + NON-PORTABLE invitation, heartbeat, and external notice
    await createRoutineTemplate(runtimePool, scopeSrc, {
      rawDefinition: {
        templateKey: 'monthly_close_cl',
        name: 'Cierre mensual CL',
        description: 'Plantilla declarativa sin datos de empresa',
        scheduleCadence: 'monthly',
        requiredSources: ['sii_rcv', 'sii_rpetc', 'bank_feed'],
        ruleSpecs: [
          {
            ruleKey: 'hold_high_value',
            definition: {
              recommendedAction: 'hold_payment',
              rationaleTemplate: 'Revisar montos altos',
              matchDocumentType: 'dte_33',
              maxAmountClp: 3_000_000,
            },
          },
        ],
      },
      createdByActorId: 'owner-src@install-a.test',
    });

    await createEntityInvitation(runtimePool, scopeSrc, {
      claimedEntityRut: seamRut,
      firmId: 'firm-estudio-sintetico',
      firmName: 'Estudio Contable Sintetico',
      inviteeUserId: 'external-user-01',
      inviteeEmail: 'contador@estudio-sintetico.test',
      role: 'analyst',
      capabilities: ['read', 'review'],
      allowedMobileFields: ['status', 'urgency'],
      validFrom: issuedAt,
      validUntil: futureValid,
      invitedByActorId: 'owner-src@install-a.test',
    });

    await recordEntitySyncHeartbeat(runtimePool, scopeSrc, {
      deviceId: 'device-origin-01',
      deviceState: 'online',
      lastSyncAt: now,
      reportedByActorId: 'owner-src@install-a.test',
    });

    await recordExternalNoticeDispatch(runtimePool, scopeSrc, {
      eventCategory: 'pending_review',
      urgency: 'high',
      recipientUserId: 'external-user-01',
      webBaseUrl: 'https://origin.local',
    });

    // 5. Export from Installation A and verify 019+020 inclusion & exclusion boundaries
    const bundle = await exportPortableEntityBundle(runtimePool, scopeSrc, {
      appVersion: '0.2.0-test',
    });
    expect(bundle.formatVersion).toEqual({ major: 1, minor: 2 });
    expect(bundle.payload.sections.sourceSnapshots.some((s) => s.currency === 'USD')).toBe(true);
    expect(bundle.payload.sections.bankStatementMovements.length).toBe(1);
    expect(bundle.payload.sections.reconciliationAllocations.length).toBe(2);
    expect(
      bundle.payload.sections.reconciliationAllocations.some(
        (a) => a.supersedesAllocationId !== null,
      ),
    ).toBe(true);
    expect(bundle.payload.sections.reconciliationRuns.length).toBe(2);
    expect(bundle.payload.sections.routineTemplates.length).toBe(1);
    const rawBundle = JSON.stringify(bundle);
    expect(rawBundle).not.toContain('contador@estudio-sintetico.test');
    expect(rawBundle).not.toContain('device-origin-01');
    expect(rawBundle).not.toContain('https://origin.local');

    // 6. Restore into clean Installation B and verify 100% parity including currency, reconciliation & templates
    const restoreRes = await restorePortableEntityBundle(runtimePool, scopeDst, rawBundle);
    expect(restoreRes.ok).toBe(true);

    const snapSrc = await snapshotInstallationDomainState(runtimePool, scopeSrc);
    const snapDst = await snapshotInstallationDomainState(runtimePool, scopeDst);
    const parity = compareInstallationSnapshots(snapSrc, snapDst);
    expect(parity.parityPassed).toBe(true);
    expect(parity.differences).toEqual([]);
    expect(parity.comparedCounts.reconciliationMovements).toBe(1);
    expect(parity.comparedCounts.reconciliationAllocations).toBe(2);
    expect(parity.comparedCounts.reconciliationRuns).toBe(2);
    expect(parity.comparedCounts.routineTemplates).toBe(1);
    expect(snapDst.sourcesAndCuts.some((s) => s.currency === 'USD')).toBe(true);

    // 7. Confirm 020 non-portable tables are strictly empty on Installation B
    const nonPortableCounts = await withTenantTx(runtimePool, scopeDst, async (client) => {
      const r = await client.query<{
        inv: string;
        inv_evt: string;
        hb: string;
        notice: string;
      }>(
        `SELECT
          (SELECT count(*) FROM entity_invitations)::text AS inv,
          (SELECT count(*) FROM entity_invitation_events)::text AS inv_evt,
          (SELECT count(*) FROM entity_sync_heartbeats)::text AS hb,
          (SELECT count(*) FROM external_notice_dispatches)::text AS notice`,
      );
      return r.rows[0]!;
    });
    expect(nonPortableCounts).toEqual({ inv: '0', inv_evt: '0', hb: '0', notice: '0' });

    // 8. Confirm TARGET_ENTITY_NOT_EMPTY triggers when destination only holds a routine_template
    await createRoutineTemplate(runtimePool, scopeTplOnly, {
      rawDefinition: {
        templateKey: 'existing_tpl',
        name: 'Plantilla existente',
        description: 'Debe impedir restauracion sobre entidad no vacia',
        scheduleCadence: 'weekly',
        requiredSources: ['sii_rcv'],
        ruleSpecs: [],
      },
      createdByActorId: 'owner-dst@install-c.test',
    });
    const blockedOnTpl = await restorePortableEntityBundle(runtimePool, scopeTplOnly, rawBundle);
    expect(blockedOnTpl).toMatchObject({
      ok: false,
      code: 'TARGET_ENTITY_NOT_EMPTY',
      rolledBackAtomically: true,
    });
  });
});
