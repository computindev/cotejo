import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  confirmBoundApproval,
  createPool,
  createRuleVersion,
  evaluateAndPersistCession,
  evaluateLoadedReadiness,
  getApprovalBindingWithHistory,
  grantScopedPermission,
  ingestObligation,
  issueApprovalStepUpChallenge,
  linkCreditNoteToObligation,
  listApprovalBindings,
  listPayeesWithAccounts,
  loadApprovalPreview,
  loadExportCandidatesAtomic,
  loadReadinessFactsInTx,
  proposePayeeAccount,
  recordCessionEvidence,
  recordSourceSnapshot,
  registerPayee,
  revalidateApprovalBinding,
  revokeScopedPermission,
  updateScopedPermission,
  verifyPayeeAccount,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Approval Version Binding & Payee Master (017 FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
  const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
  const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

  const entityRutA1 = '77120001-1';
  const entityRutA2 = '77120002-K';
  const entityRutB1 = '77120003-8';
  const supplierRut = '76543210-K';

  async function seedCleanObligation(
    scope: { tenantId: string; legalEntityId: string },
    folio: string,
    amountClp = 1_250_000,
  ) {
    const now = new Date();
    const ing = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierRut,
      folio,
      documentType: 'dte_33',
      amountClp,
      issuedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      source: 'sii_rcv_csv',
      rawHash: crypto.createHash('sha256').update(`${scope.legalEntityId}:${folio}`).digest('hex'),
    });
    await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const assessment = await evaluateAndPersistCession(runtimePool, scope, ing.obligationId);
    expect(assessment.assessment.result).toBe('clean');
    return { obligationId: ing.obligationId, assessmentId: assessment.id };
  }

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Binding Org A'), ($2, 'Binding Org B')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Binding Entity A1 SpA', 'CL'),
         ($1, $3, 'Binding Entity A2 Ltda', 'CL'),
         ($4, $5, 'Binding Entity B1 SpA', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES
         ($1, $2, $3, 'CL_RUT', $4),
         ($1, $5, $6, 'CL_RUT', $7),
         ($8, $9, $10, 'CL_RUT', $11)`,
      [
        tenantA, entityA1, crypto.randomUUID(), entityRutA1,
        entityA2, crypto.randomUUID(), entityRutA2,
        tenantB, entityB1, crypto.randomUUID(), entityRutB1,
      ],
    );
  });

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
  });

  it('enforces append-only immutability (zero UPDATE, zero DELETE) for app_runtime on all 6 tables', async () => {
    const tables = [
      'payees',
      'payee_accounts',
      'payee_account_events',
      'approval_step_up_challenges',
      'approval_bindings',
      'approval_binding_events',
    ];
    for (const tbl of tables) {
      await expect(
        withTenantTx(runtimePool, scopeA1, async (client) => {
          await client.query(`DELETE FROM ${tbl}`);
        }),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        withTenantTx(runtimePool, scopeA1, async (client) => {
          await client.query(`UPDATE ${tbl} SET recorded_at = clock_timestamp()`);
        }),
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it('enforces payee provenance, independent human verification, zero raw account storage, and FORCE RLS isolation', async () => {
    const payee = await registerPayee(runtimePool, scopeA1, {
      issuerRut: '76.543.210-k',
      legalName: 'Proveedor Sintético Uno Ltda',
      provenanceSource: 'supplier_onboarding',
      provenanceRef: 'onb-case-01',
      createdByActorId: 'analyst-a1',
    });
    expect(payee.issuerRut).toBe(supplierRut);

    const rawSecretAccount = '00199988877766';
    const proposed = await proposePayeeAccount(runtimePool, scopeA1, {
      payeeId: payee.payeeId,
      bankCode: '001',
      accountType: 'checking',
      accountNumber: rawSecretAccount,
      provenanceSource: 'bank_confirmation',
      provenanceRef: 'bank-cert-01',
      proposedByActorId: 'analyst-a1',
    });
    expect(proposed.account.status).toBe('pending_verification');
    expect(proposed.account.accountLast4).toBe('7766');
    expect(JSON.stringify(proposed.account)).not.toContain(rawSecretAccount);

    // Same actor cannot verify their own proposed account
    await expect(
      verifyPayeeAccount(runtimePool, scopeA1, {
        payeeId: payee.payeeId,
        accountId: proposed.account.accountId,
        verifiedByActorId: 'analyst-a1',
        verifierIsHuman: true,
        verificationChannel: 'known_callback',
        verificationRef: 'cb-001',
        validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      }),
    ).rejects.toThrow(/INDEPENDENT_VERIFIER_REQUIRED/);

    // Independent human verifies via known channel
    const verified = await verifyPayeeAccount(runtimePool, scopeA1, {
      payeeId: payee.payeeId,
      accountId: proposed.account.accountId,
      verifiedByActorId: 'controller-a1',
      verifierIsHuman: true,
      verificationChannel: 'known_callback',
      verificationRef: 'cb-002',
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    expect(verified.status).toBe('verified');
    expect(verified.verifiedByActorId).toBe('controller-a1');

    // FORCE RLS isolation: Entity A2 & Tenant B see zero payees of Entity A1
    expect(await listPayeesWithAccounts(runtimePool, scopeA2)).toEqual([]);
    expect(await listPayeesWithAccounts(runtimePool, scopeB1)).toEqual([]);
  });

  it('allows only one winner when two concurrent reviewers confirm the live revision and blocks replays', async () => {
    const { obligationId, assessmentId } = await seedCleanObligation(scopeA1, `F-CONC-${Date.now()}`);
    const preview = await loadApprovalPreview(runtimePool, scopeA1, { obligationId });
    expect(preview).not.toBeNull();
    expect(preview!.approvable).toBe(true);
    expect(preview!.snapshot.company.entityRut).toBe(entityRutA1);
    expect(preview!.snapshot.currency).toBe('CLP');
    expect(preview!.snapshot.destinationAccount?.status).toBe('verified');

    const [su1, su2] = await Promise.all([
      issueApprovalStepUpChallenge(runtimePool, scopeA1, {
        actorId: 'cfo-a1',
        revisionId: preview!.revisionId,
        authMethod: 'passkey_webauthn',
      }),
      issueApprovalStepUpChallenge(runtimePool, scopeA1, {
        actorId: 'controller-a1',
        revisionId: preview!.revisionId,
        authMethod: 'totp_mfa',
      }),
    ]);

    const outcomes = await Promise.allSettled([
      confirmBoundApproval(runtimePool, scopeA1, {
        obligationId,
        expectedAssessmentId: assessmentId,
        expectedRevisionId: preview!.revisionId,
        stepUpChallengeId: su1.challengeId,
        actorId: 'cfo-a1',
        actorRole: 'cfo',
        actorIsHuman: true,
        idempotencyKey: `conc-1-${crypto.randomUUID()}`,
        rationale: 'Revisor 1 confirma versión vigente',
      }),
      confirmBoundApproval(runtimePool, scopeA1, {
        obligationId,
        expectedAssessmentId: assessmentId,
        expectedRevisionId: preview!.revisionId,
        stepUpChallengeId: su2.challengeId,
        actorId: 'controller-a1',
        actorRole: 'controller',
        actorIsHuman: true,
        idempotencyKey: `conc-2-${crypto.randomUUID()}`,
        rationale: 'Revisor 2 confirma concurrentemente',
      }),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(
      /REVISION_ALREADY_CONFIRMED/,
    );

    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof confirmBoundApproval>>>).value;
    expect(winner.status).toBe('confirmed');
    expect(winner.events.map((e) => e.eventType)).toEqual(['confirmed']);

    // Cross-entity isolation on approval bindings
    expect(await getApprovalBindingWithHistory(runtimePool, scopeA2, winner.id)).toBeNull();
    expect(await listApprovalBindings(runtimePool, scopeB1)).toEqual([]);
  });

  it('appends replacement events on account change, late cession, credit note, rule change, and permission change/revocation', async () => {
    const payees = await listPayeesWithAccounts(runtimePool, scopeA1);
    const payeeId = payees[0]!.payee.payeeId;

    // Grant #5 scoped permission for signer
    const perm = await grantScopedPermission(runtimePool, scopeA1, {
      subjectPersonId: 'cfo-a1',
      applicationId: 'cotejo-web',
      deviceId: 'dev-cfo-1',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'resume_review'],
      allowedFields: ['obligation.folio', 'obligation.amount_clp'],
      validFrom: new Date(Date.now() - 60_000),
      validUntil: new Date(Date.now() + 2 * 60 * 60 * 1000),
      grantedByActorId: 'owner-a1',
    });

    // 1. Account change invalidates active bound approval & requires independent re-verification
    const inv1 = await seedCleanObligation(scopeA1, `F-ACC-${Date.now()}`);
    const prev1 = await loadApprovalPreview(runtimePool, scopeA1, {
      obligationId: inv1.obligationId,
      permissionId: perm.id,
    });
    expect(prev1!.approvable).toBe(true);
    const suAcc = await issueApprovalStepUpChallenge(runtimePool, scopeA1, {
      actorId: 'cfo-a1',
      revisionId: prev1!.revisionId,
      authMethod: 'hardware_token',
    });
    const bound1 = await confirmBoundApproval(runtimePool, scopeA1, {
      obligationId: inv1.obligationId,
      expectedAssessmentId: inv1.assessmentId,
      expectedRevisionId: prev1!.revisionId,
      permissionId: perm.id,
      stepUpChallengeId: suAcc.challengeId,
      actorId: 'cfo-a1',
      actorRole: 'cfo',
      actorIsHuman: true,
      idempotencyKey: `acc-${crypto.randomUUID()}`,
      rationale: 'Aprobación vinculada antes de cambio de cuenta',
    });

    const newAcc = await proposePayeeAccount(runtimePool, scopeA1, {
      payeeId,
      bankCode: '037',
      accountType: 'checking',
      accountNumber: '00555444333222',
      provenanceSource: 'bank_confirmation',
      provenanceRef: 'bank-cert-02',
      proposedByActorId: 'analyst-a1',
    });
    expect(newAcc.invalidatedBindingIds).toContain(bound1.id);

    const bound1AfterAcc = await getApprovalBindingWithHistory(runtimePool, scopeA1, bound1.id);
    expect(bound1AfterAcc!.status).toBe('superseded_material_change');
    expect(bound1AfterAcc!.events.map((e) => e.eventType)).toEqual([
      'confirmed',
      'superseded_material_change',
    ]);
    expect(bound1AfterAcc!.events[1]!.changeCodes).toContain('ACCOUNT_CHANGED');

    // Verify new account independently so subsequent scenarios can confirm cleanly
    await verifyPayeeAccount(runtimePool, scopeA1, {
      payeeId,
      accountId: newAcc.account.accountId,
      verifiedByActorId: 'controller-a1',
      verifierIsHuman: true,
      verificationChannel: 'signed_bank_certificate',
      verificationRef: 'cert-2026-02',
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    // 2. Late cession appends superseded_material_change event
    const inv2 = await seedCleanObligation(scopeA1, `F-CES-${Date.now()}`);
    const prev2 = await loadApprovalPreview(runtimePool, scopeA1, {
      obligationId: inv2.obligationId,
      permissionId: perm.id,
    });
    const suCes = await issueApprovalStepUpChallenge(runtimePool, scopeA1, {
      actorId: 'cfo-a1',
      revisionId: prev2!.revisionId,
      authMethod: 'passkey_webauthn',
    });
    const bound2 = await confirmBoundApproval(runtimePool, scopeA1, {
      obligationId: inv2.obligationId,
      expectedAssessmentId: inv2.assessmentId,
      expectedRevisionId: prev2!.revisionId,
      permissionId: perm.id,
      stepUpChallengeId: suCes.challengeId,
      actorId: 'cfo-a1',
      actorRole: 'cfo',
      actorIsHuman: true,
      idempotencyKey: `ces-${crypto.randomUUID()}`,
      rationale: 'Aprobación antes de cesión tardía',
    });

    const lateSnap = await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    await recordCessionEvidence(runtimePool, scopeA1, {
      obligationId: inv2.obligationId,
      sourceSnapshotId: lateSnap.id,
      cessionaireRut: '99888777-6',
      cessionaireName: 'Factoring Sintético S.A.',
      effectiveAt: new Date(),
    });
    await evaluateAndPersistCession(runtimePool, scopeA1, inv2.obligationId);

    const bound2AfterCes = await getApprovalBindingWithHistory(runtimePool, scopeA1, bound2.id);
    expect(bound2AfterCes!.status).toBe('superseded_material_change');
    expect(bound2AfterCes!.events[1]!.changeCodes).toContain('CESSION_CHANGED');

    // 3. Amount change via linked credit note + rule version change
    const inv3 = await seedCleanObligation(scopeA1, `F-AMT-${Date.now()}`, 2_000_000);
    const prev3 = await loadApprovalPreview(runtimePool, scopeA1, {
      obligationId: inv3.obligationId,
      permissionId: perm.id,
    });
    const suAmt = await issueApprovalStepUpChallenge(runtimePool, scopeA1, {
      actorId: 'cfo-a1',
      revisionId: prev3!.revisionId,
      authMethod: 'reauth_password',
    });
    const bound3 = await confirmBoundApproval(runtimePool, scopeA1, {
      obligationId: inv3.obligationId,
      expectedAssessmentId: inv3.assessmentId,
      expectedRevisionId: prev3!.revisionId,
      permissionId: perm.id,
      stepUpChallengeId: suAmt.challengeId,
      actorId: 'cfo-a1',
      actorRole: 'cfo',
      actorIsHuman: true,
      idempotencyKey: `amt-${crypto.randomUUID()}`,
      rationale: 'Aprobación antes de nota de crédito',
    });

    const cnIng = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: supplierRut,
      folio: `NC-${Date.now()}`,
      documentType: 'dte_61',
      amountClp: 300_000,
      issuedAt: new Date(),
      effectiveAt: new Date(),
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await linkCreditNoteToObligation(runtimePool, scopeA1, {
      creditNoteObligationId: cnIng.obligationId,
      targetObligationId: inv3.obligationId,
    });

    const bound3AfterCn = await getApprovalBindingWithHistory(runtimePool, scopeA1, bound3.id);
    expect(bound3AfterCn!.status).toBe('superseded_material_change');
    expect(bound3AfterCn!.events[1]!.changeCodes).toContain('AMOUNT_CHANGED');

    // 4. Rule version change & permission update/revocation
    const inv4 = await seedCleanObligation(scopeA1, `F-POL-${Date.now()}`);
    const prev4 = await loadApprovalPreview(runtimePool, scopeA1, {
      obligationId: inv4.obligationId,
      permissionId: perm.id,
    });
    const suPol = await issueApprovalStepUpChallenge(runtimePool, scopeA1, {
      actorId: 'cfo-a1',
      revisionId: prev4!.revisionId,
      authMethod: 'passkey_webauthn',
    });
    const bound4 = await confirmBoundApproval(runtimePool, scopeA1, {
      obligationId: inv4.obligationId,
      expectedAssessmentId: inv4.assessmentId,
      expectedRevisionId: prev4!.revisionId,
      permissionId: perm.id,
      stepUpChallengeId: suPol.challengeId,
      actorId: 'cfo-a1',
      actorRole: 'cfo',
      actorIsHuman: true,
      idempotencyKey: `pol-${crypto.randomUUID()}`,
      rationale: 'Aprobación antes de cambio de regla',
    });

    await createRuleVersion(runtimePool, scopeA1, {
      ruleKey: `cl.approval.threshold.${Date.now()}`,
      definition: {
        recommendedAction: 'hold_payment',
        rationaleTemplate: 'Synthetic threshold policy requires dual approval',
        maxAmountClp: 500_000,
      },
      actorId: 'owner-a1',
    });

    const bound4AfterPol = await getApprovalBindingWithHistory(runtimePool, scopeA1, bound4.id);
    expect(bound4AfterPol!.status).toBe('superseded_material_change');
    expect(bound4AfterPol!.events[1]!.changeCodes).toContain('POLICY_CHANGED');

    // 5. Permission update & revocation invalidation
    const inv5 = await seedCleanObligation(scopeA1, `F-PRM-${Date.now()}`);
    const prev5 = await loadApprovalPreview(runtimePool, scopeA1, {
      obligationId: inv5.obligationId,
      permissionId: perm.id,
    });
    const suPrm = await issueApprovalStepUpChallenge(runtimePool, scopeA1, {
      actorId: 'cfo-a1',
      revisionId: prev5!.revisionId,
      authMethod: 'totp_mfa',
    });
    const bound5 = await confirmBoundApproval(runtimePool, scopeA1, {
      obligationId: inv5.obligationId,
      expectedAssessmentId: inv5.assessmentId,
      expectedRevisionId: prev5!.revisionId,
      permissionId: perm.id,
      stepUpChallengeId: suPrm.challengeId,
      actorId: 'cfo-a1',
      actorRole: 'cfo',
      actorIsHuman: true,
      idempotencyKey: `prm-${crypto.randomUUID()}`,
      rationale: 'Aprobación antes de cambio de permiso',
    });

    await updateScopedPermission(runtimePool, scopeA1, {
      permissionId: perm.id,
      actorId: 'owner-a1',
      operations: ['start_review'],
      allowedFields: ['obligation.folio'],
      validFrom: new Date(Date.now() - 60_000),
      validUntil: new Date(Date.now() + 60 * 60 * 1000),
      reasonCode: 'NARROW_SCOPE',
    });
    const bound5AfterUpdate = await getApprovalBindingWithHistory(runtimePool, scopeA1, bound5.id);
    expect(bound5AfterUpdate!.status).toBe('superseded_material_change');
    expect(bound5AfterUpdate!.events[1]!.changeCodes).toContain('PERMISSION_CHANGED');

    // Reconfirm on updated permission, then revoke permission -> invalidated + cannot reconfirm
    const prev5b = await loadApprovalPreview(runtimePool, scopeA1, {
      obligationId: inv5.obligationId,
      permissionId: perm.id,
    });
    expect(prev5b!.revisionId).not.toBe(prev5!.revisionId);
    const suPrm2 = await issueApprovalStepUpChallenge(runtimePool, scopeA1, {
      actorId: 'cfo-a1',
      revisionId: prev5b!.revisionId,
      authMethod: 'totp_mfa',
    });
    const bound5b = await confirmBoundApproval(runtimePool, scopeA1, {
      obligationId: inv5.obligationId,
      expectedAssessmentId: inv5.assessmentId,
      expectedRevisionId: prev5b!.revisionId,
      permissionId: perm.id,
      stepUpChallengeId: suPrm2.challengeId,
      actorId: 'cfo-a1',
      actorRole: 'cfo',
      actorIsHuman: true,
      idempotencyKey: `prm2-${crypto.randomUUID()}`,
      rationale: 'Re-aprobación tras cambio de permiso',
    });

    await revokeScopedPermission(runtimePool, scopeA1, {
      permissionId: perm.id,
      actorId: 'owner-a1',
      reasonCode: 'SIGNER_OFFBOARDED',
    });

    const reval = await revalidateApprovalBinding(runtimePool, scopeA1, {
      bindingId: bound5b.id,
      actorId: 'auditor-a1',
    });
    expect(reval!.valid).toBe(false);
    expect(reval!.status).toBe('superseded_material_change');
    expect(reval!.changes).toContain('PERMISSION_REVOKED');
  });

  it('enforces binding expiration directly in loadReadinessFactsInTx and loadExportCandidatesAtomic without manual revalidation', async () => {
    const payees = await listPayeesWithAccounts(runtimePool, scopeA1);
    const payeeId = payees[0]!.payee.payeeId;

    // Grant a short-lived permission (expires in 1.2s) while C1 clean assessment is valid for 6 hours
    const shortPerm = await grantScopedPermission(runtimePool, scopeA1, {
      subjectPersonId: 'cfo-a1',
      applicationId: 'cotejo-web',
      deviceId: 'dev-short-ttl',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review'],
      allowedFields: ['obligation.folio'],
      validFrom: new Date(Date.now() - 5_000),
      validUntil: new Date(Date.now() + 1_200),
      grantedByActorId: 'owner-a1',
    });

    // Ensure payee has a long-lived verified account so permission TTL is strictly the earliest bound deadline
    const acc = await proposePayeeAccount(runtimePool, scopeA1, {
      payeeId,
      bankCode: '001',
      accountType: 'checking',
      accountNumber: '00777666555444',
      provenanceSource: 'bank_confirmation',
      provenanceRef: 'cert-short-perm-test',
      proposedByActorId: 'analyst-a1',
    });
    await verifyPayeeAccount(runtimePool, scopeA1, {
      payeeId,
      accountId: acc.account.accountId,
      verifiedByActorId: 'controller-a1',
      verifierIsHuman: true,
      verificationChannel: 'known_callback',
      verificationRef: 'cb-short-perm-test',
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const inv = await seedCleanObligation(scopeA1, `F-EXP-${Date.now()}`);
    const prev = await loadApprovalPreview(runtimePool, scopeA1, {
      obligationId: inv.obligationId,
      permissionId: shortPerm.id,
    });
    expect(prev!.approvable).toBe(true);
    const su = await issueApprovalStepUpChallenge(runtimePool, scopeA1, {
      actorId: 'cfo-a1',
      revisionId: prev!.revisionId,
      authMethod: 'passkey_webauthn',
    });
    const bound = await confirmBoundApproval(runtimePool, scopeA1, {
      obligationId: inv.obligationId,
      expectedAssessmentId: inv.assessmentId,
      expectedRevisionId: prev!.revisionId,
      permissionId: shortPerm.id,
      stepUpChallengeId: su.challengeId,
      actorId: 'cfo-a1',
      actorRole: 'cfo',
      actorIsHuman: true,
      idempotencyKey: `exp-${crypto.randomUUID()}`,
      rationale: 'Aprobación acotada a permiso de corta vigencia',
    });
    expect(bound.validUntil.getTime()).toBeLessThan(Date.now() + 5_000);

    // Wait past permission & binding expiry WITHOUT calling revalidateApprovalBinding
    await new Promise((resolve) => setTimeout(resolve, 1_450));

    const loaded = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) => loadReadinessFactsInTx(client, scopeA1, { obligationIds: [inv.obligationId] }),
      { readOnly: true },
    );
    const evaluated = evaluateLoadedReadiness(loaded)[0]!;
    expect(evaluated.readiness.exportable).toBe(false);
    expect(evaluated.readiness.hasActiveApproval).toBe(false);

    const atomic = await loadExportCandidatesAtomic(runtimePool, scopeA1, [inv.obligationId]);
    expect(atomic.candidates[0]?.latestDecision?.status).not.toBe('active');
  });

  it('blocks approval preview and confirmation on unlinked credit note, ambiguous bank payment, and partial RCV evidence', async () => {
    // Use isolated entity A2 so fixtures do not pollute entity A1
    const payeeA2 = await registerPayee(runtimePool, scopeA2, {
      issuerRut: supplierRut,
      legalName: 'Proveedor Evidencia Bloqueo Ltda',
      provenanceSource: 'supplier_onboarding',
      provenanceRef: 'onb-a2-blockers',
      createdByActorId: 'analyst-a2',
    });
    const accA2 = await proposePayeeAccount(runtimePool, scopeA2, {
      payeeId: payeeA2.payeeId,
      bankCode: '001',
      accountType: 'checking',
      accountNumber: '00334455667788',
      provenanceSource: 'bank_confirmation',
      provenanceRef: 'cert-a2-1',
      proposedByActorId: 'analyst-a2',
    });
    await verifyPayeeAccount(runtimePool, scopeA2, {
      payeeId: payeeA2.payeeId,
      accountId: accA2.account.accountId,
      verifiedByActorId: 'controller-a2',
      verifierIsHuman: true,
      verificationChannel: 'known_callback',
      verificationRef: 'cb-a2-1',
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const inv = await seedCleanObligation(scopeA2, `F-BLK-${Date.now()}`, 500_000);

    // 1. Unlinked credit note from same supplier
    await ingestObligation(runtimePool, scopeA2, {
      issuerRut: supplierRut,
      folio: `NC-UNL-${Date.now()}`,
      documentType: 'dte_61',
      amountClp: 50_000,
      issuedAt: new Date(),
      effectiveAt: new Date(),
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });

    // 2. Partial RCV snapshot
    await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'sii_rcv',
      status: 'partial',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });

    // 3. Ambiguous unmatched bank outflow matching the invoice amount/supplier
    const bankSnap = await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'bank_feed',
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    await withTenantTx(
      runtimePool,
      scopeA2,
      async (client) => {
        await client.query(
          `INSERT INTO unmatched_bank_outflows (
             tenant_id, legal_entity_id, id, source_snapshot_id, fit_id,
             amount_clp, posted_at, counterparty_rut, description
           )
           VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp(), $7, 'Pago ambiguo sintético')`,
          [
            scopeA2.tenantId,
            scopeA2.legalEntityId,
            crypto.randomUUID(),
            bankSnap.id,
            `fit-ambig-${crypto.randomUUID()}`,
            500_000,
            supplierRut,
          ],
        );
      },
      { serializeEntityWrites: true },
    );

    const preview = await loadApprovalPreview(runtimePool, scopeA2, {
      obligationId: inv.obligationId,
    });
    expect(preview).not.toBeNull();
    expect(preview!.approvable).toBe(false);
    expect(preview!.blockers).toEqual(
      expect.arrayContaining([
        'UNLINKED_CREDIT_NOTE',
        'AMBIGUOUS_BANK_PAYMENT',
        'RCV_SNAPSHOT_PARTIAL',
      ]),
    );

    const su = await issueApprovalStepUpChallenge(runtimePool, scopeA2, {
      actorId: 'cfo-a2',
      revisionId: preview!.revisionId,
      authMethod: 'passkey_webauthn',
    });
    await expect(
      confirmBoundApproval(runtimePool, scopeA2, {
        obligationId: inv.obligationId,
        expectedAssessmentId: inv.assessmentId,
        expectedRevisionId: preview!.revisionId,
        stepUpChallengeId: su.challengeId,
        actorId: 'cfo-a2',
        actorRole: 'cfo',
        actorIsHuman: true,
        idempotencyKey: `blk-${crypto.randomUUID()}`,
        rationale: 'Intento de aprobar pese a bloqueos de evidencia',
      }),
    ).rejects.toThrow(/UNLINKED_CREDIT_NOTE|AMBIGUOUS_BANK_PAYMENT|RCV_SNAPSHOT_PARTIAL/);
  });
});
