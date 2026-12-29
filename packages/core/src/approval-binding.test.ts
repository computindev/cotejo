import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeAccountFingerprint,
  computeApprovalRevisionId,
  computeEvidenceDigest,
  detectApprovalMaterialDrift,
  evaluateApprovalConfirmation,
  evaluatePayeeAccountVerification,
  sha256HexPure,
  type ApprovalRevisionSnapshot,
  type StepUpProof,
} from './approval-binding.js';

const NOW = new Date('2026-12-10T12:00:00.000Z');
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const ENTITY_ID = '22222222-2222-4222-8222-222222222222';
const OBLIGATION_ID = '33333333-3333-4333-8333-333333333333';
const ASSESSMENT_ID = '44444444-4444-4444-8444-444444444444';
const PAYEE_ID = '55555555-5555-4555-8555-555555555555';
const ACCOUNT_ID = '66666666-6666-4666-8666-666666666666';
const PERMISSION_ID = '77777777-7777-4777-8777-777777777777';
const RPETC_SNAPSHOT_ID = '88888888-8888-4888-8888-888888888888';
const RULE_VERSION_ID = '99999999-9999-4999-8999-999999999999';
const CHALLENGE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeSnapshot(overrides: Partial<ApprovalRevisionSnapshot> = {}): ApprovalRevisionSnapshot {
  const fp = computeAccountFingerprint({
    bankCode: '001',
    accountType: 'checking',
    accountNumber: '001234567890',
    issuerRut: '76.111.222-3',
  });
  const baseEvidence = {
    cessionAssessmentId: ASSESSMENT_ID,
    cessionResult: 'clean' as const,
    cessionReasonCode: 'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
    cessionCleanValidUntil: at(60 * 60 * 1000),
    rpetcSnapshotId: RPETC_SNAPSHOT_ID,
    rpetcValidUntil: at(60 * 60 * 1000),
    bankSnapshotId: null,
    bankValidUntil: null,
    rcvSnapshotId: null,
    rcvValidUntil: null,
    matchedBankOutflowClp: 0,
    confirmedCessionEvidenceCount: 0,
    hasUnassessedCessionEvidence: false,
    duplicateBlocked: false,
    claimWindowBlocked: false,
    unlinkedCreditNoteCount: 0,
    ambiguousBankPaymentCount: 0,
    rcvSnapshotPartial: false,
    bankSnapshotPartial: false,
    reconciliationAssessmentId: null,
    duplicateAssessmentId: null,
    claimWindowAssessmentId: null,
  };
  const evidence = {
    ...baseEvidence,
    evidenceDigestSha256: computeEvidenceDigest(baseEvidence),
  };

  return {
    company: {
      tenantId: TENANT_ID,
      legalEntityId: ENTITY_ID,
      legalName: 'Constructora Sintética SpA',
      entityRut: '77000111-4',
    },
    documents: [
      {
        obligationId: OBLIGATION_ID,
        issuerRut: '76111222-3',
        folio: '1001',
        documentType: 'dte_33',
        grossAmountClp: 1_500_000,
        creditNoteDeductionClp: 0,
        netPayableClp: 1_500_000,
        expectedAssessmentId: ASSESSMENT_ID,
      },
    ],
    currency: 'CLP',
    totalNetAmountClp: 1_500_000,
    payee: {
      payeeId: PAYEE_ID,
      issuerRut: '76111222-3',
      legalName: 'Proveedor Sintético Ltda',
      provenanceSource: 'supplier_onboarding',
      provenanceRef: 'onboarding-ticket-001',
    },
    destinationAccount: {
      accountId: ACCOUNT_ID,
      accountSeq: 1,
      bankCode: '001',
      accountType: 'checking',
      accountLast4: fp.accountLast4,
      accountFingerprintSha256: fp.accountFingerprintSha256,
      currency: 'CLP',
      status: 'verified',
      provenanceSource: 'bank_confirmation',
      provenanceRef: 'cert-bank-001',
      proposedByActorId: 'analyst-1',
      verificationChannel: 'known_callback',
      verificationRef: 'call-log-2026-01',
      verifiedByActorId: 'controller-2',
      verifiedValidUntil: at(24 * 60 * 60 * 1000),
    },
    evidence,
    policy: {
      policyVersion: 1,
      ruleVersionIds: [RULE_VERSION_ID],
    },
    permission: {
      permissionId: PERMISSION_ID,
      subjectPersonId: 'cfo-1',
      entityRut: '77000111-4',
      status: 'active',
      purpose: 'review_obligations',
      validFrom: at(-60_000),
      validUntil: at(2 * 60 * 60 * 1000),
      latestEventSeq: 1,
    },
    validUntil: at(60 * 60 * 1000),
    ...overrides,
  };
}

function makeStepUp(revisionId: string, overrides: Partial<StepUpProof> = {}): StepUpProof {
  return {
    challengeId: CHALLENGE_ID,
    actorId: 'cfo-1',
    revisionId,
    authMethod: 'passkey_webauthn',
    authenticatedAt: at(-10_000),
    expiresAt: at(120_000),
    ...overrides,
  };
}

describe('Approval version binding pure engine (@cotejo/core)', () => {
  it('computes bit-identical FIPS 180-4 SHA-256 matching node:crypto', () => {
    const vectors = [
      '',
      'abc',
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      'Cotejo bitemporal revision binding — ñandú 76.111.222-3 CLP 1500000',
    ];
    for (const v of vectors) {
      const expected = crypto.createHash('sha256').update(v, 'utf8').digest('hex');
      expect(sha256HexPure(v)).toBe(expected);
    }
  });

  it('enforces four-eyes independent human verification for destination accounts', () => {
    const selfVerify = evaluatePayeeAccountVerification(
      { status: 'pending_verification', proposedByActorId: 'analyst-1' },
      {
        verifiedByActorId: 'analyst-1',
        verifierIsHuman: true,
        verificationChannel: 'known_callback',
        verificationRef: 'call-001',
        validUntil: at(3600_000),
      },
      NOW,
    );
    expect(selfVerify).toEqual({ allowed: false, blockers: ['INDEPENDENT_VERIFIER_REQUIRED'] });

    const botVerify = evaluatePayeeAccountVerification(
      { status: 'pending_verification', proposedByActorId: 'analyst-1' },
      {
        verifiedByActorId: 'agent-bot',
        verifierIsHuman: false,
        verificationChannel: 'known_callback',
        verificationRef: 'call-001',
        validUntil: at(3600_000),
      },
      NOW,
    );
    expect(botVerify).toEqual({ allowed: false, blockers: ['VERIFIER_NOT_HUMAN'] });

    const independent = evaluatePayeeAccountVerification(
      { status: 'pending_verification', proposedByActorId: 'analyst-1' },
      {
        verifiedByActorId: 'controller-2',
        verifierIsHuman: true,
        verificationChannel: 'signed_bank_certificate',
        verificationRef: 'cert-2026-99',
        validUntil: at(3600_000),
      },
      NOW,
    );
    expect(independent).toEqual({ allowed: true, blockers: [] });
  });

  it('changes revisionId deterministically on any material change (account, amount, cession, evidence, rule, permission)', () => {
    const base = makeSnapshot();
    const baseRev = computeApprovalRevisionId(base);
    expect(baseRev).toMatch(/^rev_[0-9a-f]{64}$/);
    expect(computeApprovalRevisionId(makeSnapshot())).toBe(baseRev);

    const newFp = computeAccountFingerprint({
      bankCode: '037',
      accountType: 'checking',
      accountNumber: '009988776655',
      issuerRut: '76111222-3',
    });
    const changedAccount = makeSnapshot({
      destinationAccount: {
        ...base.destinationAccount!,
        accountSeq: 2,
        bankCode: '037',
        accountLast4: newFp.accountLast4,
        accountFingerprintSha256: newFp.accountFingerprintSha256,
      },
    });
    expect(computeApprovalRevisionId(changedAccount)).not.toBe(baseRev);

    const changedAmount = makeSnapshot({
      totalNetAmountClp: 1_400_000,
      documents: [{ ...base.documents[0]!, creditNoteDeductionClp: 100_000, netPayableClp: 1_400_000 }],
    });
    expect(computeApprovalRevisionId(changedAmount)).not.toBe(baseRev);

    const changedPolicy = makeSnapshot({
      policy: { policyVersion: 1, ruleVersionIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] },
    });
    expect(computeApprovalRevisionId(changedPolicy)).not.toBe(baseRev);

    const changedPermission = makeSnapshot({
      permission: { ...base.permission!, latestEventSeq: 2 },
    });
    expect(computeApprovalRevisionId(changedPermission)).not.toBe(baseRev);
  });

  it('requires human step-up auth, exact revision/assessment CAS, verified account, active permission, and valid draft', () => {
    const snap = makeSnapshot();
    const rev = computeApprovalRevisionId(snap);

    const ok = evaluateApprovalConfirmation(
      {
        snapshot: snap,
        liveRevisionId: rev,
        expectedRevisionId: rev,
        expectedAssessmentId: ASSESSMENT_ID,
        actorId: 'cfo-1',
        actorRole: 'cfo',
        actorIsHuman: true,
        stepUp: makeStepUp(rev),
        draft: {
          tenantId: TENANT_ID,
          legalEntityId: ENTITY_ID,
          obligationId: OBLIGATION_ID,
          expectedAssessmentId: ASSESSMENT_ID,
          proposedAction: 'approve_for_payment',
          expiresAt: at(60_000),
        },
      },
      NOW,
    );
    expect(ok).toEqual({ allowed: true, blockers: [], validUntil: at(60 * 60 * 1000) });

    // Missing step-up, non-human, expired draft, stale revision
    const denied = evaluateApprovalConfirmation(
      {
        snapshot: snap,
        liveRevisionId: rev,
        expectedRevisionId: 'rev_' + '0'.repeat(64),
        expectedAssessmentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        actorId: 'cfo-1',
        actorRole: 'viewer',
        actorIsHuman: false,
        stepUp: null,
        draft: {
          tenantId: TENANT_ID,
          legalEntityId: ENTITY_ID,
          obligationId: OBLIGATION_ID,
          expectedAssessmentId: ASSESSMENT_ID,
          proposedAction: 'approve_for_payment',
          expiresAt: at(-1),
        },
      },
      NOW,
    );
    expect(denied.allowed).toBe(false);
    expect(denied.blockers).toEqual(
      expect.arrayContaining([
        'APPROVAL_NOT_HUMAN',
        'FORBIDDEN_ROLE',
        'STEP_UP_AUTH_REQUIRED',
        'STALE_ASSESSMENT_CAS',
        'STALE_REVISION_CONFLICT',
        'DRAFT_TOKEN_EXPIRED',
      ]),
    );

    // Preserves existing approval evidence blockers: unlinked credit note, ambiguous payment, partial RCV, partial bank
    const blockedEvBase = {
      ...snap.evidence,
      unlinkedCreditNoteCount: 1,
      ambiguousBankPaymentCount: 1,
      rcvSnapshotPartial: true,
      bankSnapshotPartial: true,
    };
    const blockedSnap = makeSnapshot({
      evidence: {
        ...blockedEvBase,
        evidenceDigestSha256: computeEvidenceDigest(blockedEvBase),
      },
    });
    const blockedRev = computeApprovalRevisionId(blockedSnap);
    expect(blockedRev).not.toBe(rev);
    const blockedCheck = evaluateApprovalConfirmation(
      {
        snapshot: blockedSnap,
        liveRevisionId: blockedRev,
        expectedRevisionId: blockedRev,
        expectedAssessmentId: ASSESSMENT_ID,
        actorId: 'cfo-1',
        actorRole: 'cfo',
        actorIsHuman: true,
        stepUp: makeStepUp(blockedRev),
      },
      NOW,
    );
    expect(blockedCheck.allowed).toBe(false);
    expect(blockedCheck.blockers).toEqual(
      expect.arrayContaining([
        'UNLINKED_CREDIT_NOTE',
        'AMBIGUOUS_BANK_PAYMENT',
        'RCV_SNAPSHOT_PARTIAL',
        'BANK_STATEMENT_PARTIAL',
      ]),
    );

    // Backwards compatibility: bankSnapshotPartial=false preserves the exact pre-existing evidence digest
    const { bankSnapshotPartial: _omitted, ...legacyEv } = snap.evidence;
    const legacyDigest = computeEvidenceDigest(
      legacyEv as unknown as Parameters<typeof computeEvidenceDigest>[0],
    );
    expect(computeEvidenceDigest({ ...snap.evidence, bankSnapshotPartial: false })).toBe(
      legacyDigest,
    );
    expect(computeEvidenceDigest({ ...snap.evidence, bankSnapshotPartial: true })).not.toBe(
      legacyDigest,
    );
  });

  it('detects concurrent material drift across account, amount, cession, evidence, policy, permission and expiry', () => {
    const bound = makeSnapshot();
    expect(detectApprovalMaterialDrift(bound, makeSnapshot(), NOW)).toEqual({
      valid: true,
      changes: [],
    });

    const driftedEvidenceBase = {
      ...bound.evidence,
      cessionAssessmentId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      cessionResult: 'exception' as const,
      cessionReasonCode: 'LATE_CESSION_DETECTED',
      confirmedCessionEvidenceCount: 1,
    };
    const drifted = makeSnapshot({
      totalNetAmountClp: 1_200_000,
      destinationAccount: {
        ...bound.destinationAccount!,
        accountId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        status: 'pending_verification',
      },
      evidence: {
        ...driftedEvidenceBase,
        evidenceDigestSha256: computeEvidenceDigest(driftedEvidenceBase),
      },
      policy: {
        policyVersion: 1,
        ruleVersionIds: ['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'],
      },
      permission: {
        ...bound.permission!,
        status: 'revoked',
        latestEventSeq: 2,
      },
    });

    const result = detectApprovalMaterialDrift(bound, drifted, at(2 * 60 * 60 * 1000));
    expect(result.valid).toBe(false);
    expect(result.changes).toEqual(
      expect.arrayContaining([
        'APPROVAL_EXPIRED',
        'ACCOUNT_CHANGED',
        'ACCOUNT_UNVERIFIED',
        'AMOUNT_CHANGED',
        'ASSESSMENT_CHANGED',
        'CESSION_CHANGED',
        'EVIDENCE_CHANGED',
        'POLICY_CHANGED',
        'PERMISSION_REVOKED',
        'PERMISSION_CHANGED',
      ]),
    );
  });
});
