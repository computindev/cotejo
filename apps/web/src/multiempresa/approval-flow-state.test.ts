import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  INITIAL_APPROVAL_FLOW_STATE,
  canOpenApprovalPreview,
  classifyServerApprovalError,
  formatBoundedAccountReference,
  formatDocumentLabel,
  makeEntityKey,
  reduceApprovalFlow,
  resolveLocalConfirmationGuidance,
} from './approval-flow-state';
import type {
  ApprovalConfirmResponse,
  ApprovalPreviewResponse,
  AuthorizedMobilePendingItem,
  AuthorizedMobileSummary,
  StepUpChallengeResponse,
} from './multicompany-api';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const ENTITY_ANDINO_LOG = '22222222-2222-4222-8222-222222222222';
const ENTITY_ANDINO_INM = '33333333-3333-4333-8333-333333333333';
const OBLIGATION_ID = '44444444-4444-4444-8444-444444444444';
const ASSESSMENT_ID = '55555555-5555-4555-8555-555555555555';
const REVISION_1 = `rev_${'a'.repeat(64)}`;
const REVISION_2 = `rev_${'b'.repeat(64)}`;

function makePreview(overrides?: Partial<ApprovalPreviewResponse>): ApprovalPreviewResponse {
  return {
    binding: false,
    canConfirm: true,
    approvable: true,
    revisionId: REVISION_1,
    evaluatedAt: '2026-12-29T12:00:00.000Z',
    blockers: [],
    snapshot: {
      company: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_ANDINO_LOG,
        legalName: 'Andino Logistica SpA',
        entityRut: '76111222-8',
      },
      documents: [
        {
          obligationId: OBLIGATION_ID,
          issuerRut: '76999888-1',
          folio: '4101',
          documentType: 'dte_33',
          grossAmountClp: 1_250_000,
          creditNoteDeductionClp: 0,
          netPayableClp: 1_250_000,
          expectedAssessmentId: ASSESSMENT_ID,
        },
      ],
      currency: 'CLP',
      totalNetAmountClp: 1_250_000,
      payee: {
        payeeId: '66666666-6666-4666-8666-666666666666',
        issuerRut: '76999888-1',
        legalName: 'Transportes Australes SpA',
        provenanceSource: 'supplier_onboarding',
        provenanceRef: 'onb-4101',
      },
      destinationAccount: {
        accountId: '77777777-7777-4777-8777-777777777777',
        accountSeq: 1,
        bankCode: '001',
        accountType: 'checking',
        accountLast4: '5566',
        accountFingerprintSha256: 'f'.repeat(64),
        currency: 'CLP',
        status: 'verified',
        provenanceSource: 'bank_confirmation',
        provenanceRef: 'cert-4101',
        proposedByActorId: 'analyst@andino.test',
        verificationChannel: 'known_callback',
        verificationRef: 'cb-4101',
        verifiedByActorId: 'controller@andino.test',
        verifiedValidUntil: '2027-01-29T12:00:00.000Z',
      },
      evidence: {
        cessionAssessmentId: ASSESSMENT_ID,
        cessionResult: 'clean',
        cessionReasonCode: 'NO_CESSION_FOUND',
        cessionCleanValidUntil: '2026-12-30T12:00:00.000Z',
        evidenceDigestSha256: 'e'.repeat(64),
      },
      validUntil: '2026-12-30T12:00:00.000Z',
    },
    ...overrides,
  };
}

function makeChallenge(overrides?: Partial<StepUpChallengeResponse>): StepUpChallengeResponse {
  return {
    challengeId: '88888888-8888-4888-8888-888888888888',
    actorId: 'cfo@andino.test',
    revisionId: REVISION_1,
    authMethod: 'reauth_password',
    authenticatedAt: '2026-12-29T12:01:00.000Z',
    expiresAt: '2026-12-29T12:04:00.000Z',
    ...overrides,
  };
}

function makeReceipt(overrides?: Partial<ApprovalConfirmResponse>): ApprovalConfirmResponse {
  const preview = makePreview();
  return {
    id: '99999999-9999-4999-8999-999999999999',
    decisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    obligationId: OBLIGATION_ID,
    expectedAssessmentId: ASSESSMENT_ID,
    revisionId: REVISION_1,
    currency: 'CLP',
    netAmountClp: 1_250_000,
    payeeId: preview.snapshot.payee!.payeeId,
    accountId: preview.snapshot.destinationAccount!.accountId,
    stepUpChallengeId: '88888888-8888-4888-8888-888888888888',
    stepUpAuthMethod: 'reauth_password',
    actorId: 'cfo@andino.test',
    actorRole: 'cfo',
    status: 'confirmed',
    validUntil: '2026-12-30T12:00:00.000Z',
    recordedAt: '2026-12-29T12:01:30.000Z',
    snapshot: preview.snapshot,
    ...overrides,
  };
}

function makePendingItem(
  overrides?: Partial<AuthorizedMobilePendingItem>,
): AuthorizedMobilePendingItem {
  return {
    itemRef: 'item-001-44444444',
    obligationId: OBLIGATION_ID,
    folio: '4101',
    supplierName: 'Transportes Australes SpA',
    supplierRut: '76999888-1',
    amountClp: 1_250_000,
    urgency: 'medium',
    responsibleRole: 'cfo',
    statusCode: 'por_aprobar',
    statusLabel: 'Lista para aprobar',
    light: 'verde',
    validUntil: '2026-12-30T12:00:00.000Z',
    isExpired: false,
    isStale: false,
    nextStep: 'Aprobar para pago',
    redactedFields: [],
    confirmationCircuit: {
      canConfirm: true,
      requiresLocalStepUp: true,
      requiredRevisionId: REVISION_1,
      previewEndpoint: '/api/approvals/preview',
      confirmationEndpoint: '/api/approvals/confirm',
      stepUpEndpoint: '/api/approvals/step-up',
      blockedReason: null,
    },
    ...overrides,
  };
}

function makeSummary(args?: {
  legalEntityId?: string;
  legalName?: string;
  entityRut?: string;
  deviceState?: 'online' | 'device_offline' | 'connector_off_files_only';
  items?: AuthorizedMobilePendingItem[];
}): AuthorizedMobileSummary {
  return {
    schemaVersion: 'cotejo.multicompany_mobile_summary.v1',
    evaluatedAt: '2026-12-29T12:00:00.000Z',
    sortMode: 'urgency',
    entityScope: {
      tenantId: TENANT_A,
      legalEntityId: args?.legalEntityId ?? ENTITY_ANDINO_LOG,
      legalName: args?.legalName ?? 'Andino Logistica SpA',
      entityRut: args?.entityRut ?? '76111222-8',
      activeRole: 'cfo',
      capabilities: ['read', 'review', 'approve'],
      allowedMobileFields: ['status', 'urgency', 'responsible', 'validity', 'coverage', 'last_sync', 'amounts', 'supplier_name', 'folio'],
      firmId: null,
      firmName: null,
    },
    syncStatus: {
      lastSyncAt: '2026-12-29T12:00:00.000Z',
      deviceState: args?.deviceState ?? 'connector_off_files_only',
      deviceOfflineWarning: null,
      isStale: args?.deviceState === 'device_offline',
      staleReasonCodes: [],
      coverage: [],
    },
    changesSinceLastReview: {
      hasChanges: false,
      previousRevisionId: null,
      currentRevisionId: REVISION_1,
      changedCount: null,
      summaryEs: 'Sin cambios',
    },
    totals: {
      amountsRedacted: false,
      totalPendingCount: (args?.items ?? [makePendingItem()]).length,
      criticalCount: 0,
      blockedClp: 0,
      uncertainClp: 0,
      verifiedReadyClp: 1_250_000,
    },
    pagination: {
      limit: 50,
      offset: 0,
      totalPendingCount: (args?.items ?? [makePendingItem()]).length,
      returnedCount: (args?.items ?? [makePendingItem()]).length,
      hasMore: false,
    },
    items: args?.items ?? [makePendingItem()],
  };
}

describe('multiempresa 4-step approval flow state machine (Issue #76)', () => {
  it('strictly separates preview -> reauth -> confirm -> receipt and only marks approved on matching server receipt', () => {
    const entityKey = makeEntityKey(TENANT_A, ENTITY_ANDINO_LOG);
    const s1 = reduceApprovalFlow(INITIAL_APPROVAL_FLOW_STATE, {
      type: 'OPEN_PREVIEW',
      entityKey,
      itemRef: 'item-001-44444444',
      obligationId: OBLIGATION_ID,
    });
    expect(s1.stage).toBe('loading_preview');

    const s2 = reduceApprovalFlow(s1, {
      type: 'PREVIEW_LOADED',
      entityKey,
      obligationId: OBLIGATION_ID,
      preview: makePreview(),
    });
    expect(s2.stage).toBe('preview');
    expect(s2.challenge).toBeNull();
    expect(s2.receipt).toBeNull();

    const s3 = reduceApprovalFlow(s2, { type: 'START_REAUTH' });
    expect(s3.stage).toBe('reauth');
    expect(s3.receipt).toBeNull();

    // Completing reauth alone transitions ONLY to `confirm`, NEVER `receipt`
    const s4 = reduceApprovalFlow(s3, {
      type: 'REAUTH_VERIFIED',
      entityKey,
      challenge: makeChallenge(),
      idempotencyKey: 'mc-confirm-1',
    });
    expect(s4.stage).toBe('confirm');
    expect(s4.challenge?.challengeId).toBe('88888888-8888-4888-8888-888888888888');
    expect(s4.receipt).toBeNull();

    // Server receipt with mismatched revision MUST fail closed
    const badReceipt = reduceApprovalFlow(s4, {
      type: 'CONFIRM_SUCCEEDED',
      entityKey,
      receipt: makeReceipt({ revisionId: REVISION_2 }),
    });
    expect(badReceipt.stage).toBe('idle');
    expect(badReceipt.receipt).toBeNull();
    expect(badReceipt.invalidationNotice?.reason).toBe('ACCOUNT_OR_EVIDENCE_CHANGED');

    // Exact matching server receipt transitions to `receipt` and clears transient challenge
    const s5 = reduceApprovalFlow(s4, {
      type: 'CONFIRM_SUCCEEDED',
      entityKey,
      receipt: makeReceipt(),
    });
    expect(s5.stage).toBe('receipt');
    expect(s5.receipt?.decisionId).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(s5.challenge).toBeNull();
    expect(s5.idempotencyKey).toBeNull();
  });

  it('clears all transient state on company/RUT switch, challenge expiration, account/evidence drift, and cancellation', () => {
    const entityKey = makeEntityKey(TENANT_A, ENTITY_ANDINO_LOG);
    let state = reduceApprovalFlow(INITIAL_APPROVAL_FLOW_STATE, {
      type: 'OPEN_PREVIEW',
      entityKey,
      itemRef: 'item-001-44444444',
      obligationId: OBLIGATION_ID,
    });
    state = reduceApprovalFlow(state, {
      type: 'PREVIEW_LOADED',
      entityKey,
      obligationId: OBLIGATION_ID,
      preview: makePreview(),
    });
    state = reduceApprovalFlow(state, { type: 'START_REAUTH' });
    state = reduceApprovalFlow(state, {
      type: 'REAUTH_VERIFIED',
      entityKey,
      challenge: makeChallenge({ expiresAt: '2026-12-29T12:04:00.000Z' }),
      idempotencyKey: 'mc-confirm-2',
    });
    expect(state.stage).toBe('confirm');

    // 1. Company/RUT switch clears transient state immediately
    const afterSwitch = reduceApprovalFlow(state, {
      type: 'SYNC_WITH_SUMMARY',
      summary: makeSummary({
        legalEntityId: ENTITY_ANDINO_INM,
        legalName: 'Andino Inmobiliaria Ltda',
        entityRut: '76222333-6',
      }),
    });
    expect(afterSwitch.stage).toBe('idle');
    expect(afterSwitch.challenge).toBeNull();
    expect(afterSwitch.preview).toBeNull();
    expect(afterSwitch.invalidationNotice?.reason).toBe('ENTITY_SWITCHED');

    // 2. Challenge expiration clears transient state immediately
    const beforeExpiry = reduceApprovalFlow(state, {
      type: 'CHECK_CHALLENGE_EXPIRY',
      nowMs: Date.parse('2026-12-29T12:03:59.000Z'),
    });
    expect(beforeExpiry.stage).toBe('confirm');

    const atExpiry = reduceApprovalFlow(state, {
      type: 'CHECK_CHALLENGE_EXPIRY',
      nowMs: Date.parse('2026-12-29T12:04:00.000Z'),
    });
    expect(atExpiry.stage).toBe('idle');
    expect(atExpiry.challenge).toBeNull();
    expect(atExpiry.invalidationNotice?.reason).toBe('CHALLENGE_EXPIRED');

    // 3. Revision / account / evidence drift in refreshed summary clears transient state
    const driftedItem = makePendingItem({
      confirmationCircuit: {
        canConfirm: true,
        requiresLocalStepUp: true,
        requiredRevisionId: REVISION_2,
        previewEndpoint: '/api/approvals/preview',
        confirmationEndpoint: '/api/approvals/confirm',
        stepUpEndpoint: '/api/approvals/step-up',
        blockedReason: null,
      },
    });
    const afterDrift = reduceApprovalFlow(state, {
      type: 'SYNC_WITH_SUMMARY',
      summary: makeSummary({ items: [driftedItem] }),
    });
    expect(afterDrift.stage).toBe('idle');
    expect(afterDrift.challenge).toBeNull();
    expect(afterDrift.invalidationNotice?.reason).toBe('ACCOUNT_OR_EVIDENCE_CHANGED');

    // 4. Explicit cancel clears transient state without recording any receipt
    const cancelled = reduceApprovalFlow(state, { type: 'CANCEL' });
    expect(cancelled.stage).toBe('idle');
    expect(cancelled.challenge).toBeNull();
    expect(cancelled.receipt).toBeNull();
    expect(cancelled.invalidationNotice?.reason).toBe('CANCELLED');
  });

  it('preserves an in-flight confirmation if the challenge timer expires before the server response arrives', () => {
    const entityKey = makeEntityKey(TENANT_A, ENTITY_ANDINO_LOG);
    let state = reduceApprovalFlow(INITIAL_APPROVAL_FLOW_STATE, {
      type: 'OPEN_PREVIEW',
      entityKey,
      itemRef: 'item-001-44444444',
      obligationId: OBLIGATION_ID,
    });
    state = reduceApprovalFlow(state, {
      type: 'PREVIEW_LOADED',
      entityKey,
      obligationId: OBLIGATION_ID,
      preview: makePreview(),
    });
    state = reduceApprovalFlow(state, { type: 'START_REAUTH' });
    state = reduceApprovalFlow(state, {
      type: 'REAUTH_VERIFIED',
      entityKey,
      challenge: makeChallenge({ expiresAt: '2026-12-29T12:04:00.000Z' }),
      idempotencyKey: 'mc-confirm-inflight',
    });

    // User clicks Confirm right before expiry -> in-flight flag protects state from timer tick
    const inFlight = reduceApprovalFlow(state, { type: 'CONFIRM_STARTED' });
    expect(inFlight.confirmInFlight).toBe(true);

    const afterExpiryTick = reduceApprovalFlow(inFlight, {
      type: 'CHECK_CHALLENGE_EXPIRY',
      nowMs: Date.parse('2026-12-29T12:04:05.000Z'),
    });
    expect(afterExpiryTick.stage).toBe('confirm');
    expect(afterExpiryTick.confirmInFlight).toBe(true);
    expect(afterExpiryTick.preview?.revisionId).toBe(REVISION_1);

    // Authoritative server confirmation arrives after timer tick -> receipt is shown cleanly!
    const receiptState = reduceApprovalFlow(afterExpiryTick, {
      type: 'CONFIRM_SUCCEEDED',
      entityKey,
      receipt: makeReceipt(),
    });
    expect(receiptState.stage).toBe('receipt');
    expect(receiptState.confirmInFlight).toBe(false);
    expect(receiptState.receipt?.decisionId).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    // Conversely, if a recoverable failure resets confirmInFlight, the expiry check now clears state
    const afterRecoverableErr = reduceApprovalFlow(afterExpiryTick, {
      type: 'CONFIRM_FAILED_RECOVERABLE',
    });
    expect(afterRecoverableErr.confirmInFlight).toBe(false);
    const expiredAfterErr = reduceApprovalFlow(afterRecoverableErr, {
      type: 'CHECK_CHALLENGE_EXPIRY',
      nowMs: Date.parse('2026-12-29T12:04:05.000Z'),
    });
    expect(expiredAfterErr.stage).toBe('idle');
    expect(expiredAfterErr.invalidationNotice?.reason).toBe('CHALLENGE_EXPIRED');
  });

  it('classifies server stale/account/expiry error codes and formats bounded masked account references', () => {
    expect(classifyServerApprovalError('STALE_REVISION_CONFLICT')?.reason).toBe(
      'ACCOUNT_OR_EVIDENCE_CHANGED',
    );
    expect(classifyServerApprovalError('STEP_UP_AUTH_MISMATCH')?.reason).toBe(
      'ACCOUNT_OR_EVIDENCE_CHANGED',
    );
    expect(classifyServerApprovalError('ACCOUNT_REVOKED')?.reason).toBe(
      'ACCOUNT_OR_EVIDENCE_CHANGED',
    );
    expect(classifyServerApprovalError('CESSION_DETECTED')?.reason).toBe(
      'ACCOUNT_OR_EVIDENCE_CHANGED',
    );
    expect(classifyServerApprovalError('STEP_UP_AUTH_EXPIRED')?.reason).toBe('CHALLENGE_EXPIRED');
    expect(classifyServerApprovalError('REVISION_ALREADY_CONFIRMED')?.reason).toBe(
      'REVISION_ALREADY_CONFIRMED',
    );

    const preview = makePreview();
    const formatted = formatBoundedAccountReference(preview.snapshot.destinationAccount);
    expect(formatted).toContain('Banco 001');
    expect(formatted).toContain('Cuenta corriente');
    expect(formatted).toContain('••••5566');
    expect(formatted).toContain('Verificada');
    expect(formatted).toContain('Huella ffffffffffff…');
    expect(formatBoundedAccountReference(null)).toContain('Sin cuenta bancaria verificada');
    expect(formatDocumentLabel('dte_33', '4101')).toBe('Factura electrónica (DTE 33) · Folio 4101');
  });

  it('provides local-confirmation resume guidance without offering remote approval when policy requires local confirmation', () => {
    const offlineItem = makePendingItem({
      isStale: true,
      confirmationCircuit: {
        canConfirm: false,
        requiresLocalStepUp: true,
        requiredRevisionId: null,
        previewEndpoint: '/api/approvals/preview',
        confirmationEndpoint: '/api/approvals/confirm',
        stepUpEndpoint: '/api/approvals/step-up',
        blockedReason: 'DEVICE_OFFLINE_OR_STALE_EVIDENCE',
      },
    });
    const guidance = resolveLocalConfirmationGuidance({
      entityName: 'Andino Logistica SpA',
      entityRut: '76111222-8',
      deviceState: 'device_offline',
      canApproveByRole: true,
      item: offlineItem,
    });
    expect(guidance).not.toBeNull();
    expect(guidance?.required).toBe(true);
    expect(guidance?.steps.join(' ')).toContain('Andino Logistica SpA');
    expect(guidance?.steps.join(' ')).toContain('76111222-8');

    // Non-approver gets null local guidance (role cannot approve)
    const reviewerGuidance = resolveLocalConfirmationGuidance({
      entityName: 'Andino Logistica SpA',
      entityRut: '76111222-8',
      deviceState: 'device_offline',
      canApproveByRole: false,
      item: offlineItem,
    });
    expect(reviewerGuidance).toBeNull();

    // Ready autonomous files-only item returns null guidance so local circuit can proceed
    const readyGuidance = resolveLocalConfirmationGuidance({
      entityName: 'Andino Logistica SpA',
      entityRut: '76111222-8',
      deviceState: 'connector_off_files_only',
      canApproveByRole: true,
      item: makePendingItem(),
    });
    expect(readyGuidance).toBeNull();
  });

  it('never uses localStorage, sessionStorage, indexedDB, or document.cookie in apps/web/src/multiempresa/', () => {
    const files = fs
      .readdirSync(THIS_DIR)
      .filter((f) => /\.(?:ts|tsx)$/.test(f) && !f.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) {
      const raw = fs.readFileSync(path.join(THIS_DIR, file), 'utf8');
      const codeOnly = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      expect(codeOnly, file).not.toMatch(/\blocalStorage\b/);
      expect(codeOnly, file).not.toMatch(/\bsessionStorage\b/);
      expect(codeOnly, file).not.toMatch(/\bindexedDB\b/);
      expect(codeOnly, file).not.toMatch(/\bdocument\.cookie\b/);
    }
  });

  it('ignores OPEN_PREVIEW and PREVIEW_FAILED while confirmInFlight is true and disables preview buttons (PR #94 P2)', () => {
    const entityKey = makeEntityKey(TENANT_A, ENTITY_ANDINO_LOG);
    const preview = makePreview();
    const challenge = makeChallenge();
    const receipt = makeReceipt();

    let state = reduceApprovalFlow(INITIAL_APPROVAL_FLOW_STATE, {
      type: 'OPEN_PREVIEW',
      entityKey,
      itemRef: 'item-4101',
      obligationId: OBLIGATION_ID,
    });
    expect(canOpenApprovalPreview(state)).toBe(true);

    state = reduceApprovalFlow(state, {
      type: 'PREVIEW_LOADED',
      entityKey,
      obligationId: OBLIGATION_ID,
      preview,
    });
    state = reduceApprovalFlow(state, { type: 'START_REAUTH' });
    state = reduceApprovalFlow(state, {
      type: 'REAUTH_VERIFIED',
      entityKey,
      challenge,
      idempotencyKey: 'mc-confirm-key-1',
    });
    expect(canOpenApprovalPreview(state)).toBe(true);

    // Confirmation POST starts -> preview controls MUST be disabled and OPEN_PREVIEW ignored!
    state = reduceApprovalFlow(state, { type: 'CONFIRM_STARTED' });
    expect(state.confirmInFlight).toBe(true);
    expect(canOpenApprovalPreview(state)).toBe(false);

    // Attempt to open preview for ANOTHER invoice while confirmInFlight === true
    const otherObligationId = '66666666-6666-4666-8666-666666666666';
    const afterOtherPreview = reduceApprovalFlow(state, {
      type: 'OPEN_PREVIEW',
      entityKey,
      itemRef: 'item-4102',
      obligationId: otherObligationId,
    });
    expect(afterOtherPreview).toBe(state);
    expect(afterOtherPreview.stage).toBe('confirm');
    expect(afterOtherPreview.confirmInFlight).toBe(true);
    expect(afterOtherPreview.idempotencyKey).toBe('mc-confirm-key-1');
    expect(afterOtherPreview.preview?.revisionId).toBe(REVISION_1);

    // Attempt to open preview for the SAME invoice while confirmInFlight === true
    const afterSamePreview = reduceApprovalFlow(afterOtherPreview, {
      type: 'OPEN_PREVIEW',
      entityKey,
      itemRef: 'item-4101',
      obligationId: OBLIGATION_ID,
    });
    expect(afterSamePreview).toBe(state);

    // Late PREVIEW_FAILED while confirmInFlight === true must also be ignored
    const afterLateFailure = reduceApprovalFlow(afterSamePreview, {
      type: 'PREVIEW_FAILED',
      messageEs: 'late failure',
    });
    expect(afterLateFailure).toBe(state);

    // Server confirms -> cleanly transitions to receipt with ZERO spurious invalidation!
    const finalState = reduceApprovalFlow(afterLateFailure, {
      type: 'CONFIRM_SUCCEEDED',
      entityKey,
      receipt,
    });
    expect(finalState.stage).toBe('receipt');
    expect(finalState.confirmInFlight).toBe(false);
    expect(finalState.invalidationNotice).toBeNull();
    expect(finalState.receipt?.id).toBe(receipt.id);
    expect(canOpenApprovalPreview(finalState)).toBe(true);

    // Verify MulticompanyPanel disables preview buttons via `disabled={!canOpenPreview}`
    const panelSource = fs.readFileSync(path.join(THIS_DIR, 'MulticompanyPanel.tsx'), 'utf8');
    expect(panelSource).toContain('disabled={!canOpenPreview}');
    expect(panelSource).toContain('!canOpenPreview');
  });
});
