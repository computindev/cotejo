import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evaluatePaymentReadiness } from './payment-readiness.js';
import { evaluateVerifiedBatch, type VerifiedBatchInput } from './verified-batch.js';

const now = new Date('2026-11-05T12:00:00Z');
const at = (offset: number) => new Date(now.getTime() + offset);
const ttl = { recordedAt: at(-3), validUntil: at(60_000) };
const snapshot = { ...ttl, effectiveAt: at(-4), status: 'complete' } as const;
const clean = { obligationId: 'invoice-1', recordedAt: at(-2), cleanValidUntil: ttl.validUntil, result: 'clean' } as const;
const destination = { payeeId: 'recipient-1', accountId: 'destination-1' };
const bank = {
  ...snapshot, source: 'bank_feed', assessmentId: 'c2', periodCovered: true,
  ambiguousPayment: false, accountId: 'a', id: 'statement-a',
} as const;
const approval = {
  id: 'decision-1', action: 'approve_for_payment', status: 'active', human: true,
  obligationId: 'invoice-1', assessmentId: 'c1', revisionId: 'rev-1', amountClp: 100,
  policyVersion: 1, ...destination, actorId: 'reviewer-1', permissionId: 'grant-1',
  recordedAt: at(-1), validUntil: ttl.validUntil,
} as const;

function invoice(): VerifiedBatchInput {
  return {
    policyVersion: 1, revisionId: 'rev-1', obligationId: 'invoice-1', documentType: 'dte_33',
    issuerId: 'issuer-1', grossAmountClp: 100, creditNoteDeductionClp: 0, matchedBankOutflowClp: 0,
    confirmedCessionEvidenceCount: 0, hasUnassessedCessionEvidence: false,
    cession: { ...clean, assessmentId: 'c1', reasonCode: 'NO_CESSION_WITH_COMPLETE_SNAPSHOT' },
    reconciliation: {
      obligationId: 'invoice-1', assessmentId: 'c2', recordedAt: at(-2), result: 'exception',
      reasonCode: 'PAYMENT_NOT_FOUND_IN_STATEMENT', cleanValidUntil: null,
    },
    duplicate: { ...clean, assessmentId: 'c3', reasonCode: 'NO_DUPLICATE_DETECTED' },
    claimWindow: { ...clean, assessmentId: 'c4', reasonCode: 'WITHIN_8_DAY_CLAIM_WINDOW' },
    latestBatchRecordedAt: null, latestDecision: approval,
    rpetc: {
      ...snapshot, id: 'snapshot-1', source: 'sii_rpetc', assessmentId: 'c1',
      obligationId: 'invoice-1', official: true, periodCovered: true,
    },
    requiredAccountIds: ['a', 'b'],
    statements: [bank, { ...bank, accountId: 'b', id: 'statement-b' }],
    purchases: {
      ...snapshot, id: 'purchases-1', source: 'sii_rcv', missingMonths: [],
      hasLinkedCreditNote: false, hasUnlinkedCreditNote: false,
    },
    payee: { ...ttl, ...destination, issuerId: 'issuer-1', verified: true },
    permission: { ...ttl, id: 'grant-1', actorId: 'reviewer-1', status: 'active' },
  };
}

const evaluate = (changes: Partial<VerifiedBatchInput> = {}, instant = now) =>
  evaluateVerifiedBatch({ ...invoice(), ...changes }, instant);

describe('Verified batch v1 — one obligation at the supplied cut-off', () => {
  it('only narrows shared readiness; clean cession and approval alone do not suffice', () => {
    expect(evaluate()).toMatchObject({ status: 'ready', policyVersion: 1, validUntil: ttl.validUntil });
    const missing = { statements: [], purchases: null, payee: null, permission: null };
    expect(evaluatePaymentReadiness({ ...invoice(), ...missing }, now).exportable).toBe(true);
    expect(evaluate(missing)).toMatchObject({
      status: 'held', validUntil: null,
      controls: {
        cession: { status: 'satisfied' },
        payments: { status: 'missing', causes: [
          { code: 'BANK_STATEMENT_MISSING', accountId: 'a' },
          { code: 'BANK_STATEMENT_MISSING', accountId: 'b' },
        ] },
        notes: { status: 'missing' }, payee: { status: 'missing' }, permission: { status: 'missing' },
      },
    });
    expect(evaluate({ latestBatchRecordedAt: now })).toMatchObject({
      status: 'held', blockers: expect.arrayContaining(['ALREADY_IN_PAYMENT_BATCH']),
    });
  });

  it('binds every assessment to the invoice and the verified destination to its issuer', () => {
    const f = invoice();
    const checks = [ ['cession', 'cession'], ['reconciliation', 'payments'],
      ['duplicate', 'duplicates'], ['claimWindow', 'claimWindow'] ] as const;
    for (const [key, control] of checks) {
      const result = evaluateVerifiedBatch({ ...f, [key]: { ...f[key], obligationId: 'invoice-2' } }, now);
      expect(result).toMatchObject({ status: 'held', controls: {
        [control]: { status: 'conflict', causes: [{ code: 'OBLIGATION_MISMATCH' }] },
      } });
    }
    const wrongIssuer = { ...f.payee, issuerId: 'issuer-2' };
    expect(evaluateVerifiedBatch({ ...f, payee: wrongIssuer }, now)).toMatchObject({
      status: 'held', controls: { payee: { status: 'conflict', causes: [{ code: 'ISSUER_MISMATCH' }] } },
    });
  });

  it('requires a new statement per account and a new reconciliation after export', () => {
    const after = evaluate({ latestBatchRecordedAt: at(-5) });
    expect(after).toMatchObject({ status: 'ready', caveats: expect.arrayContaining(['REAPPROVED_AFTER_BATCH']) });
    for (const effectiveAt of [at(-6), at(-5)]) {
      const result = evaluate({ latestBatchRecordedAt: at(-5),
        statements: [bank, { ...invoice().statements[1]!, effectiveAt }] });
      expect(result).toMatchObject({ status: 'held', controls: { payments: { status: 'missing',
        causes: [{ code: 'BANK_STATEMENT_NOT_AFTER_BATCH', accountId: 'b' }],
      } } });
    }
    expect(evaluate({ latestBatchRecordedAt: at(-2) })).toMatchObject({ status: 'held',
      controls: { payments: { status: 'missing' } },
      blockers: expect.arrayContaining(['RECONCILIATION_NOT_AFTER_BATCH']),
    });
  });

  it('requires approval strictly later than all evidence and keeps the account on future causes', () => {
    const f = invoice();
    for (const key of ['cession', 'reconciliation', 'duplicate', 'claimWindow', 'rpetc', 'purchases', 'payee', 'permission'] as const) {
      expect(evaluate({ [key]: { ...f[key], recordedAt: approval.recordedAt } })).toMatchObject({
        status: 'held', blockers: expect.arrayContaining(['APPROVAL_PREDATES_EVIDENCE']),
      });
    }
    const result = evaluate({ statements: [bank, { ...f.statements[1]!, recordedAt: at(1) }] });
    expect(result.controls.payments.causes).toContainEqual({ code: 'FUTURE_EVIDENCE', accountId: 'b' });
    expect(evaluate({ statements: [{ ...bank, recordedAt: approval.recordedAt }, f.statements[1]!],
      reconciliation: { ...f.reconciliation!, recordedAt: approval.recordedAt } }).status).toBe('held');
  });

  it.each(['mark_duplicate', 'hold_payment', 'redirect_to_cessionaire', 'escalate'] as const)(
    'retains %s and prior batch causes even behind a cession', (action) => {
      const duplicate = action === 'mark_duplicate';
      const code = duplicate ? 'MARKED_DUPLICATE' : 'HELD_BY_DECISION';
      const result = evaluate({ latestBatchRecordedAt: at(-5), confirmedCessionEvidenceCount: 1,
        latestDecision: { ...approval, action } });
      expect(result.controls[duplicate ? 'duplicates' : 'approval'].causes).toContainEqual({ code });
      expect(result.controls.payments.causes).toContainEqual({ code: 'ALREADY_IN_PAYMENT_BATCH' });
      expect(result.blockers).toEqual(expect.arrayContaining([code, 'CESSION_DETECTED', 'ALREADY_IN_PAYMENT_BATCH']));
    },
  );

  it('records NO_BALANCE on payments alone and behind cession, duplicate or bank outflow', () => {
    const zero = { grossAmountClp: 0, latestDecision: { ...approval, amountClp: 0 } };
    expect(evaluate(zero)).toMatchObject({
      status: 'held', blockers: ['NO_BALANCE'],
      controls: { payments: { status: 'conflict', causes: [{ code: 'NO_BALANCE' }] } },
    });
    const behindCession = evaluate({ ...zero, confirmedCessionEvidenceCount: 1 });
    expect(behindCession.controls.payments.causes).toContainEqual({ code: 'NO_BALANCE' });
    expect(behindCession.blockers).toEqual(expect.arrayContaining(['CESSION_DETECTED', 'NO_BALANCE']));
    const behindDuplicate = evaluate({
      ...zero, duplicate: { ...invoice().duplicate!, result: 'exception', reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE', cleanValidUntil: null },
    });
    expect(behindDuplicate.controls.payments.causes).toContainEqual({ code: 'NO_BALANCE' });
    expect(behindDuplicate.blockers).toEqual(expect.arrayContaining(['ECONOMIC_DUPLICATE_CANDIDATE', 'NO_BALANCE']));
    const behindPayment = evaluate({ ...zero, creditNoteDeductionClp: 100, grossAmountClp: 100, matchedBankOutflowClp: 1 });
    expect(behindPayment.controls.payments.causes).toEqual(expect.arrayContaining([
      { code: 'ALREADY_PAID' }, { code: 'NO_BALANCE' },
    ]));
    expect(behindPayment.blockers).toEqual(expect.arrayContaining(['ALREADY_PAID', 'NO_BALANCE', 'LINKED_CREDIT_NOTE']));
  });

  it('preserves REAPPROVED_AFTER_BATCH in caveats across rules 2 to 7 vetoes', () => {
    const f = invoice();
    const vetoes: Partial<VerifiedBatchInput>[] = [
      { confirmedCessionEvidenceCount: 1 },
      { duplicate: { ...f.duplicate!, result: 'exception', reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE', cleanValidUntil: null } },
      { claimWindow: { ...f.claimWindow!, result: 'exception', reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983', cleanValidUntil: null } },
      { matchedBankOutflowClp: 100 },
      { matchedBankOutflowClp: 1 },
      { grossAmountClp: 0, latestDecision: { ...approval, amountClp: 0 } },
    ];
    for (const veto of vetoes) {
      const result = evaluate({ latestBatchRecordedAt: at(-5), ...veto });
      expect(result.status).toBe('held');
      expect(result.caveats.filter((c) => c === 'REAPPROVED_AFTER_BATCH')).toEqual(['REAPPROVED_AFTER_BATCH']);
    }
  });

  it('emits APPROVAL_PREDATES_EVIDENCE only for approve_for_payment and deduplicates identical causes', () => {
    for (const action of ['hold_payment', 'mark_duplicate', 'redirect_to_cessionaire', 'escalate'] as const) {
      const result = evaluate({ latestDecision: { ...approval, action, recordedAt: at(-10) } });
      expect(result.status).toBe('held');
      expect(result.blockers).not.toContain('APPROVAL_PREDATES_EVIDENCE');
      expect(result.controls.approval.causes.some((c) => c.code === 'APPROVAL_PREDATES_EVIDENCE')).toBe(false);
    }
    const heldResult = evaluate({ latestDecision: { ...approval, action: 'hold_payment', recordedAt: at(-10) } });
    expect(heldResult.controls.approval.causes).toEqual([
      { code: 'HELD_BY_DECISION' }, { code: 'APPROVAL_INACTIVE' },
    ]);
    const predatingApproval = evaluate({ latestDecision: { ...approval, action: 'approve_for_payment', recordedAt: at(-10) } });
    expect(predatingApproval.controls.approval.causes).toEqual([
      { code: 'APPROVAL_PREDATES_EVIDENCE' },
      { code: 'APPROVAL_PREDATES_EVIDENCE', accountId: 'a' },
      { code: 'APPROVAL_PREDATES_EVIDENCE', accountId: 'b' },
    ]);
  });

  it('uses FUTURE_EVIDENCE when dte_34 has a future claimWindow assessment', () => {
    const baseClaimWindow = {
      obligationId: 'invoice-1', assessmentId: 'c4', result: 'not_applicable' as const,
      reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE' as const, cleanValidUntil: null,
    };
    expect(evaluate({
      documentType: 'dte_34', claimWindow: { ...baseClaimWindow, recordedAt: approval.recordedAt },
    })).toMatchObject({ status: 'ready', controls: { claimWindow: { status: 'not_applicable', causes: [] } } });
    expect(evaluate({
      documentType: 'dte_34', claimWindow: { ...baseClaimWindow, recordedAt: at(1) },
    })).toMatchObject({
      status: 'held', blockers: ['FUTURE_EVIDENCE'],
      controls: { claimWindow: { status: 'missing', causes: [{ code: 'FUTURE_EVIDENCE' }] } },
    });
    const futureAdverse = evaluate({
      documentType: 'dte_34',
      claimWindow: { ...invoice().claimWindow!, result: 'exception', reasonCode: 'CLAIM_WINDOW_EXPIRING_URGENT', cleanValidUntil: null, recordedAt: at(1) },
    });
    expect(futureAdverse.controls.claimWindow).toMatchObject({
      status: 'conflict',
      causes: [{ code: 'FUTURE_EVIDENCE' }, { code: 'ASSESSMENT_MISMATCH' }],
    });
  });

  it('requires C4 for DTE 33 only, never treats an unsupported document as payable', () => {
    expect(evaluate({ claimWindow: null }).status).toBe('held');
    expect(evaluate({ documentType: 'dte_34', claimWindow: null })).toMatchObject({
      status: 'ready', controls: { claimWindow: { status: 'not_applicable' } },
    });
    for (const documentType of ['dte_61', 'dte_56', 'dte_39', 'other'] as const) {
      expect(evaluate({ documentType, claimWindow: null })).toMatchObject({
        status: 'held', blockers: ['DOCUMENT_NOT_PAYABLE'],
      });
    }
  });

  it.each([
    ['late cession', { confirmedCessionEvidenceCount: 1 }, 'cession', 'CESSION_DETECTED'],
    ['unassessed cession', { hasUnassessedCessionEvidence: true }, 'cession', 'CESSION_EVIDENCE_UNASSESSED'],
    ['partial payment', { matchedBankOutflowClp: 1 }, 'payments', 'PARTIAL_PAYMENT'],
    ['full payment', { matchedBankOutflowClp: 100 }, 'payments', 'ALREADY_PAID'],
    ['credit note', { creditNoteDeductionClp: 1 }, 'notes', 'LINKED_CREDIT_NOTE'],
    ['new payee', { payee: { ...invoice().payee!, payeeId: 'recipient-2' } }, 'approval', 'PAYEE_CHANGED'],
    ['new account', { payee: { ...invoice().payee!, accountId: 'destination-2' } }, 'approval', 'ACCOUNT_CHANGED'],
    ['revoked permission', { permission: { ...invoice().permission!, status: 'revoked' } }, 'permission', 'PERMISSION_REVOKED'],
    ['new revision', { revisionId: 'rev-2' }, 'approval', 'REVISION_CHANGED'],
  ] as const)('ready → held on %s', (_, changes, control, cause) => {
    const before = invoice();
    expect(evaluateVerifiedBatch(before, now).status).toBe('ready');
    const result = evaluateVerifiedBatch({ ...before, ...changes }, at(1));
    expect(result).toMatchObject({ status: 'held', validUntil: null,
      controls: { [control]: { status: 'conflict' } }, blockers: expect.arrayContaining([cause]) });
    expect(evaluateVerifiedBatch(before, now).status).toBe('ready');
  });

  it('retains simultaneous causes, including gaps and confirmed conflicts behind exceptions', () => {
    const result = evaluate({
      cession: { ...invoice().cession!, result: 'exception', reasonCode: 'LATE_CESSION_DETECTED', cleanValidUntil: null },
      matchedBankOutflowClp: 5,
      statements: [{ ...bank, ambiguousPayment: true }],
      purchases: { ...invoice().purchases!, hasUnlinkedCreditNote: true, missingMonths: ['202610'] },
      duplicate: { ...invoice().duplicate!, result: 'exception', reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE', cleanValidUntil: null },
    });
    expect(result).toMatchObject({ status: 'held', controls: {
      cession: { status: 'conflict' }, payments: { status: 'conflict' },
      duplicates: { status: 'exception' },
      notes: { causes: expect.arrayContaining([{ code: 'PURCHASES_MONTH_MISSING', month: '202610' }]) },
    } });
    expect(result.blockers).toEqual(expect.arrayContaining([
      'LATE_CESSION_DETECTED', 'PARTIAL_PAYMENT', 'AMBIGUOUS_BANK_PAYMENT', 'BANK_STATEMENT_MISSING',
      'UNLINKED_CREDIT_NOTE', 'PURCHASES_MONTH_MISSING', 'ECONOMIC_DUPLICATE_CANDIDATE',
    ]));
  });

  describe('isolated assessment timing, account inventory and batch consistency guards', () => {
    const f = invoice();
    const b = f.statements[1]!;
    const cases: [Partial<VerifiedBatchInput>, string][] = [
      [{ cession: { ...f.cession!, recordedAt: at(-4) } }, 'ASSESSMENT_MISMATCH'],
      [{ reconciliation: { ...f.reconciliation!, result: 'clean' } }, 'ASSESSMENT_MISMATCH'],
      [{ reconciliation: { ...f.reconciliation!, cleanValidUntil: ttl.validUntil } }, 'ASSESSMENT_MISMATCH'],
      [{ requiredAccountIds: ['a', 'b', 'a'] }, 'BANK_ACCOUNT_MISMATCH'],
      [{ statements: [bank, b, { ...bank, accountId: 'c', id: 'statement-c' }] }, 'BANK_ACCOUNT_MISMATCH'],
      [{ statements: [bank, b, { ...bank, id: 'statement-c' }] }, 'BANK_ACCOUNT_MISMATCH'],
      [{ statements: [bank, { ...b, id: bank.id }] }, 'BANK_ACCOUNT_MISMATCH'],
      [{ reconciliation: { ...f.reconciliation!, recordedAt: at(-4) } }, 'ASSESSMENT_MISMATCH'],
      [{ duplicate: { ...f.duplicate!, recordedAt: at(-4) } }, 'ASSESSMENT_MISMATCH'],
      [{ claimWindow: { ...f.claimWindow!, recordedAt: at(-4) } }, 'ASSESSMENT_MISMATCH'],
      [{ documentType: 'dte_34' }, 'ASSESSMENT_MISMATCH'],
      [{ latestBatchId: 'batch-1' }, 'INVALID_INPUT'],
      [{ documentType: 'dte_39', claimWindow: null }, 'DOCUMENT_NOT_PAYABLE'],
    ];
    it.each(cases)('case %# holds for %j with %s', (change, code) => {
      expect(evaluate(change)).toMatchObject({ status: 'held', blockers: [code] });
    });
    it('does not hide an adverse C4 on DTE 34 behind not_applicable', () => {
      const claimWindow = { ...f.claimWindow!, result: 'exception' as const,
        reasonCode: 'CLAIM_WINDOW_EXPIRING_URGENT' as const, cleanValidUntil: null };
      expect(evaluate({ documentType: 'dte_34', claimWindow }).controls.claimWindow).toMatchObject({
        status: 'conflict', causes: [{ code: 'ASSESSMENT_MISMATCH' }],
      });
    });
  });

  it('rejects gaps, stale or mismatched assessments and unsupported approval evidence', () => {
    const f = invoice();
    const changes: Partial<VerifiedBatchInput>[] = [
      ...[{ official: false }, { status: 'partial' as const }, { periodCovered: false },
        { assessmentId: 'older' }, { obligationId: 'other' }, { effectiveAt: at(-86_400_000) },
      ].map((change) => ({ rpetc: { ...f.rpetc!, ...change } })),
      { cession: { ...f.cession!, cleanValidUntil: null } },
      { cession: { ...f.cession!, reasonCode: 'CESSION_DETECTED' } },
      { requiredAccountIds: [] }, { statements: [bank, bank] },
      ...[{ status: 'partial' as const }, { periodCovered: false }, { ambiguousPayment: true },
        { assessmentId: 'older' }, { effectiveAt: at(-86_400_000) },
      ].map((change) => ({ statements: [{ ...bank, ...change }, f.statements[1]!] })),
      { reconciliation: { ...f.reconciliation!, reasonCode: 'UNDERPAYMENT_OR_PARTIAL_PAYMENT' } },
      { reconciliation: { ...clean, assessmentId: 'c2', reasonCode: 'RECONCILED_EXACT' } },
      { duplicate: { ...f.duplicate!, reasonCode: 'DOCUMENTARY_AMOUNT_MISMATCH' } },
      { claimWindow: { ...f.claimWindow!, reasonCode: 'CLAIMED_WITHIN_8_DAYS' } },
      { purchases: { ...f.purchases!, status: 'partial' } },
      { purchases: { ...f.purchases!, hasLinkedCreditNote: true } },
      { payee: { ...f.payee!, verified: false } },
      { permission: { ...f.permission!, actorId: 'other' } },
      ...[{ human: false }, { status: 'revoked' as const }, { action: 'hold_payment' as const },
        { amountClp: 1 }, { obligationId: 'other' }, { assessmentId: 'older' },
        { policyVersion: 2 }, { permissionId: 'other' }, { recordedAt: at(-5) },
      ].map((change) => ({ latestDecision: { ...approval, ...change } })),
    ];
    for (const change of changes) expect(evaluate(change), JSON.stringify(change)).toMatchObject({ status: 'held', validUntil: null });
  });

  it('holds malformed, unknown or future inputs rather than guessing', () => {
    const f = invoice();
    for (const change of [
      { policyVersion: 2 }, { documentType: 'new' }, { override: true }, { obligationId: ' ' },
      { matchedBankOutflowClp: -1 }, { grossAmountClp: 2 ** 54 }, { latestBatchRecordedAt: at(1) },
      { rpetc: { ...f.rpetc, source: 'sii_rcv' } }, { rpetc: { ...f.rpetc, recordedAt: at(1) } },
      { payee: { ...f.payee, recordedAt: at(1) } }, { permission: { ...f.permission, recordedAt: at(1) } },
      { latestDecision: { ...approval, recordedAt: at(1) } }, { purchases: { ...f.purchases, effectiveAt: at(1) } },
      { cession: { ...f.cession, recordedAt: at(1) } }, { reconciliation: { ...f.reconciliation, recordedAt: at(1) } },
      { claimWindow: { ...f.claimWindow, recordedAt: at(1) } }, { duplicate: { ...f.duplicate, reasonCode: 'UNKNOWN' } },
      { statements: [bank, { ...f.statements[1], recordedAt: at(1) }] },
    ]) expect(evaluateVerifiedBatch({ ...f, ...change }, now).status).toBe('held');
    expect(evaluateVerifiedBatch(null, now).status).toBe('held');
    expect(evaluateVerifiedBatch(f, new Date(NaN)).status).toBe('held');
  });

  it('holds exactly at each required deadline, never one millisecond before', () => {
    const f = invoice();
    const deadline = at(500);
    const changes: Partial<VerifiedBatchInput>[] = [
      ...(['cession', 'duplicate', 'claimWindow'] as const).map((key) => ({ [key]: { ...f[key], cleanValidUntil: deadline } })),
      ...(['rpetc', 'purchases', 'payee', 'permission', 'latestDecision'] as const).map((key) => ({ [key]: { ...f[key], validUntil: deadline } })),
      { statements: [bank, { ...f.statements[1]!, validUntil: deadline }] },
      { rpetc: { ...f.rpetc!, effectiveAt: at(500 - 86_400_000) } },
    ];
    for (const change of changes) {
      expect(evaluate(change, at(499))).toMatchObject({ status: 'ready', validUntil: deadline });
      const expired = evaluate(change, deadline);
      expect(expired).toMatchObject({ status: 'held', validUntil: null });
      expect(Object.values(expired.controls).some((c) => c.status === 'expired')).toBe(true);
    }
  });

  it('fast-check: removing any nonempty subset of mandatory evidence can never enable export', () => {
    const required = ['cession', 'rpetc', 'reconciliation', 'statements', 'purchases', 'duplicate',
      'claimWindow', 'payee', 'latestDecision', 'permission'] as const;
    fc.assert(fc.property(fc.subarray([...required], { minLength: 1 }), fc.boolean(), (remove, conflict) => {
      const f = invoice();
      if (conflict) f.matchedBankOutflowClp = 10;
      expect(evaluateVerifiedBatch(f, now).status).toBe(conflict ? 'held' : 'ready');
      for (const key of remove) {
        if (key === 'statements') f.statements.pop();
        else f[key] = null;
      }
      expect(evaluateVerifiedBatch(f, now)).toMatchObject({ status: 'held', validUntil: null });
    }), { numRuns: 300 });
  });

  it('fast-check: deterministic minimum across sources, accounts and approval; never overrides the engine', () => {
    const offset = fc.integer({ min: 1, max: 60_000 });
    fc.assert(fc.property(offset, offset, offset, offset, offset, fc.boolean(), (s, a, b, d, p, ceded) => {
      const f = invoice();
      f.rpetc!.validUntil = at(s);
      f.statements = [{ ...bank, validUntil: at(a) }, { ...f.statements[1]!, validUntil: at(b) }];
      f.latestDecision = { ...approval, validUntil: at(d) };
      f.permission!.validUntil = at(p);
      f.hasUnassessedCessionEvidence = ceded;
      const result = evaluateVerifiedBatch(f, now);
      expect(result).toEqual(evaluateVerifiedBatch(f, now));
      expect(result.status === 'ready').toBe(evaluatePaymentReadiness(f, now).exportable);
      expect(result.validUntil).toEqual(ceded ? null : at(Math.min(s, a, b, d, p)));
    }), { numRuns: 300 });
  });
});
