import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  AuditPackSchema,
  ClaimWindowResponseSchema,
  CreatedMcpApiKeySchema,
  DuplicatesResponseSchema,
  IngestBankStatementResponseSchema,
  IngestRcvResponseSchema,
  IngestRpetcResponseSchema,
  LinkCreditNoteResponseSchema,
  McpApiKeyListResponseSchema,
  McpApiKeySummarySchema,
  PaymentBatchBlockedSchema,
  PolicyListResponseSchema,
  PolicyRuleSchema,
  PolicyTransitionResponseSchema,
  QueueResponseSchema,
  REDACTED_MCP_KEY_PLACEHOLDER,
  ReconciliationResponseSchema,
  ScanClaimWindowResponseSchema,
  ScanDuplicatesResponseSchema,
  SessionResponseSchema,
  SignedAuditBundleSchema,
  VAULT_PROVIDER_PRESETS,
  VaultCredentialListResponseSchema,
  VaultCredentialMetadataSchema,
  buildDecisionIdempotencyKey,
  buildMcpClientSnippet,
  classifyBlockedReason,
  confirmVaultWiden,
  createMcpApiKey,
  createPolicy,
  createVaultCredential,
  describeClaimWindowReason,
  describeDuplicateReason,
  describePolicyReason,
  describeReconciliationReason,
  describeVaultError,
  exportPaymentBatch,
  fetchClaimWindow,
  fetchDuplicates,
  fetchMcpApiKeys,
  fetchObligationAudit,
  fetchPolicies,
  fetchReconciliation,
  fetchServerHealth,
  fetchSession,
  fetchSignedAuditBundle,
  fetchVaultCredentials,
  ingestRcv,
  setActiveEntityGuardScope,
  getMcpApiKeyStatus,
  ingestBankStatement,
  isBankSnapshotFresh,
  isExceptionOrMissingEvidence,
  isRcvSnapshotFresh,
  isUnauthenticatedError,
  linkCreditNote,
  matchPoliciesForItem,
  narrowVaultCredential,
  normalizeRutClient,
  parseCommaSeparatedList,
  recordPolicyShadowOutcome,
  requestVaultWiden,
  revokeMcpApiKey,
  revokeVaultCredential,
  scanClaimWindow,
  scanDuplicates,
  signInWithEmail,
  signOut,
  submitHumanDecision,
  summarizeClaimWindowItems,
  summarizeDuplicateItems,
  summarizeReconciliationItems,
  switchActiveEntity,
  transitionPolicyMode,
  type ClaimWindowItem,
  type DuplicateItem,
  type PolicyRule,
  type QueueItem,
  type ReconciliationItem,
} from './api';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('QueueResponseSchema', () => {
  it('parses a valid exception-first queue with all 4 coverage states and nullable fields', () => {
    const payload = {
      count: 4,
      items: [
        {
          obligationId: '11111111-1111-4111-8111-111111111111',
          issuerRut: '76.543.210-K',
          folio: '10421',
          documentType: 'dte_33',
          amountClp: 1850000,
          issuedAt: '2026-12-15T12:00:00.000Z',
          ingestionCount: 2,
          hasDuplicateIngestion: true,
          latestAssessment: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            result: 'exception',
            reasonCode: 'CESSION_REGISTERED_IN_RPETC',
            summary: 'DTE cedido a Factoring Pacífico S.A.',
            cleanValidUntil: null,
            recordedAt: '2026-12-26T14:00:00.000Z',
          },
          latestDecision: {
            id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            action: 'approve_for_payment',
            status: 'superseded_by_recheck',
            actorId: 'cfo@andino.cl',
            rationale: 'Aprobado antes de cesión tardía',
            recordedAt: '2026-12-26T14:00:00.000Z',
          },
        },
        {
          obligationId: '22222222-2222-4222-8222-222222222222',
          issuerRut: '77.111.222-3',
          folio: '8820',
          documentType: 'dte_33',
          amountClp: 4200000,
          issuedAt: '2026-12-16T12:00:00.000Z',
          ingestionCount: 1,
          hasDuplicateIngestion: false,
          latestAssessment: {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            result: 'clean',
            reasonCode: 'NO_CESSION_COMPLETE_SNAPSHOT',
            summary: 'Snapshot RPETC complete vigente',
            cleanValidUntil: '2026-12-27T14:00:00.000Z',
            recordedAt: '2026-12-26T14:00:00.000Z',
          },
          latestDecision: {
            id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            action: 'approve_for_payment',
            status: 'active',
            actorId: 'cfo@andino.cl',
            rationale: 'Factura validada sin cesión',
            recordedAt: '2026-12-26T14:05:00.000Z',
          },
        },
        {
          obligationId: '33333333-3333-4333-8333-333333333333',
          issuerRut: '78.222.333-4',
          folio: '501',
          documentType: 'dte_61',
          amountClp: 250000,
          issuedAt: '2026-12-16T12:00:00.000Z',
          ingestionCount: 1,
          hasDuplicateIngestion: false,
          latestAssessment: {
            id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            result: 'not_applicable',
            reasonCode: 'DOC_TYPE_NOT_CEDABLE',
            summary: 'Nota de crédito no cedible',
            cleanValidUntil: null,
            recordedAt: '2026-12-26T14:00:00.000Z',
          },
          latestDecision: null,
        },
        {
          obligationId: '44444444-4444-4444-8444-444444444444',
          issuerRut: '79.333.444-5',
          folio: '991',
          documentType: 'dte_33',
          amountClp: 980000,
          issuedAt: '2026-12-16T12:00:00.000Z',
          ingestionCount: 1,
          hasDuplicateIngestion: false,
          latestAssessment: null,
          latestDecision: null,
        },
      ],
    };

    const parsed = QueueResponseSchema.parse(payload);
    expect(parsed.count).toBe(4);
    expect(parsed.items[0]?.latestAssessment?.result).toBe('exception');
    expect(parsed.items[0]?.latestDecision?.status).toBe('superseded_by_recheck');
    expect(parsed.items[1]?.latestAssessment?.cleanValidUntil).toBe('2026-12-27T14:00:00.000Z');
    expect(parsed.items[2]?.latestAssessment?.result).toBe('not_applicable');
    expect(parsed.items[3]?.latestAssessment).toBeNull();
  });

  it('rejects an invalid assessment result enum value', () => {
    const invalid = {
      count: 1,
      items: [
        {
          obligationId: '11111111-1111-4111-8111-111111111111',
          issuerRut: '76.543.210-K',
          folio: '10421',
          documentType: 'dte_33',
          amountClp: 1850000,
          issuedAt: '2026-12-15T12:00:00.000Z',
          ingestionCount: 1,
          hasDuplicateIngestion: false,
          latestAssessment: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            result: 'probably_ok',
            reasonCode: 'UNKNOWN',
            summary: 'Invalid verdict',
            cleanValidUntil: null,
            recordedAt: '2026-12-26T14:00:00.000Z',
          },
          latestDecision: null,
        },
      ],
    };

    const result = QueueResponseSchema.safeParse(invalid);
    expect(result.success).toBe(false);
  });
});

describe('AuditPackSchema', () => {
  it('parses a bitemporal audit pack comparing t1 clean vs t2 exception + superseded_by_recheck', () => {
    const t2Pack = {
      obligation: {
        id: '11111111-1111-4111-8111-111111111111',
        issuerRut: '77.111.222-3',
        folio: '8820',
        documentType: 'dte_33',
        amountClp: 4200000,
        issuedAt: '2026-12-16T12:00:00.000Z',
        recordedAt: '2026-12-26T10:00:00.000Z',
      },
      asOfRecordedAt: '2026-12-26T15:00:00.000Z',
      assessments: [
        {
          id: 'ass-t1',
          result: 'clean',
          reasonCode: 'NO_CESSION_COMPLETE_SNAPSHOT',
          summary: 'Clean en t1 bajo snapshot completo',
          cleanValidUntil: '2026-12-27T10:00:00.000Z',
          recordedAt: '2026-12-26T10:05:00.000Z',
        },
        {
          id: 'ass-t2',
          result: 'exception',
          reasonCode: 'CESSION_REGISTERED_IN_RPETC',
          summary: 'Cesión tardía detectada en t2',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T14:30:00.000Z',
        },
      ],
      evidence: [
        {
          id: 'ev-1',
          kind: 'sii_rpetc_cession',
          sourceSnapshotId: 'snap-2',
          payload: {
            cessionaireRut: '96.888.777-1',
            cessionaireName: 'Factoring Pacífico S.A.',
          },
          effectiveAt: '2026-12-17T12:00:00.000Z',
          recordedAt: '2026-12-26T14:29:00.000Z',
        },
      ],
      decisions: [
        {
          id: 'dec-1',
          assessmentId: 'ass-t1',
          actorId: 'tesoreria@andino.cl',
          action: 'approve_for_payment',
          rationale: 'Aprobado en t1 con snapshot complete',
          recordedAt: '2026-12-26T10:10:00.000Z',
          events: [
            {
              id: 'de-1',
              status: 'active',
              causedByAssessmentId: null,
              reason: 'Initial authenticated decision',
              recordedAt: '2026-12-26T10:10:00.000Z',
            },
            {
              id: 'de-2',
              status: 'superseded_by_recheck',
              causedByAssessmentId: 'ass-t2',
              reason: 'Superseded by recheck (CESSION_REGISTERED_IN_RPETC)',
              recordedAt: '2026-12-26T14:30:00.000Z',
            },
          ],
        },
      ],
    };

    const parsed = AuditPackSchema.parse(t2Pack);
    expect(parsed.assessments).toHaveLength(2);
    expect(parsed.assessments[0]?.result).toBe('clean');
    expect(parsed.assessments[1]?.result).toBe('exception');
    expect(parsed.evidence[0]?.kind).toBe('sii_rpetc_cession');
    expect(parsed.decisions[0]?.events).toHaveLength(2);
    expect(parsed.decisions[0]?.events[1]?.status).toBe('superseded_by_recheck');
    expect(parsed.decisions[0]?.events[1]?.causedByAssessmentId).toBe('ass-t2');
  });

  it('rejects audit packs missing mandatory obligation metadata', () => {
    const res = AuditPackSchema.safeParse({
      asOfRecordedAt: '2026-12-26T15:00:00.000Z',
      assessments: [],
      evidence: [],
      decisions: [],
    });
    expect(res.success).toBe(false);
  });

  it('passes asOf query parameter when fetching audit pack', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          obligation: {
            id: 'obl-1',
            issuerRut: '76.543.210-K',
            folio: '10421',
            documentType: 'dte_33',
            amountClp: 100000,
            issuedAt: '2026-12-15T00:00:00.000Z',
            recordedAt: '2026-12-26T10:00:00.000Z',
          },
          asOfRecordedAt: '2026-12-26T10:05:00.000Z',
          assessments: [],
          evidence: [],
          decisions: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', mockFetch);

    const pack = await fetchObligationAudit('obl-1', '2026-12-26T10:05:00.000Z');
    expect(pack.asOfRecordedAt).toBe('2026-12-26T10:05:00.000Z');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/obligations/obl-1/audit?asOf=2026-12-26T10%3A05%3A00.000Z',
      { credentials: 'include' },
    );
  });
});

describe('PaymentBatchBlockedSchema & exportPaymentBatch', () => {
  it('parses 409 PAYMENT_BATCH_BLOCKED with deterministic reasons', () => {
    const blockedPayload = {
      error: 'PAYMENT_BATCH_BLOCKED',
      blockedItems: [
        {
          obligationId: '11111111-1111-4111-8111-111111111111',
          folio: '8820',
          reason: 'ASSESSMENT_NOT_CLEAN:exception:CESSION_REGISTERED_IN_RPETC',
        },
        {
          obligationId: '22222222-2222-4222-8222-222222222222',
          folio: '10421',
          reason: 'CLEAN_TTL_EXPIRED',
        },
        {
          obligationId: '33333333-3333-4333-8333-333333333333',
          folio: '9912',
          reason: 'NO_ACTIVE_APPROVAL:superseded_by_recheck',
        },
      ],
    };

    const parsed = PaymentBatchBlockedSchema.parse(blockedPayload);
    expect(parsed.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(parsed.blockedItems).toHaveLength(3);
    expect(classifyBlockedReason(parsed.blockedItems[0]!.reason).code).toBe(
      'ASSESSMENT_NOT_CLEAN',
    );
    expect(classifyBlockedReason(parsed.blockedItems[1]!.reason).code).toBe('CLEAN_TTL_EXPIRED');
    expect(classifyBlockedReason(parsed.blockedItems[2]!.reason).code).toBe('NO_ACTIVE_APPROVAL');
  });

  it('rejects a PAYMENT_BATCH_BLOCKED payload with empty blockedItems or wrong error literal', () => {
    expect(
      PaymentBatchBlockedSchema.safeParse({
        error: 'PAYMENT_BATCH_BLOCKED',
        blockedItems: [],
      }).success,
    ).toBe(false);

    expect(
      PaymentBatchBlockedSchema.safeParse({
        error: 'SOME_OTHER_ERROR',
        blockedItems: [{ obligationId: 'id-1', folio: '1', reason: 'CLEAN_TTL_EXPIRED' }],
      }).success,
    ).toBe(false);
  });

  it('returns structured blockedItems on 409 and CSV payload on 200', async () => {
    const blockedResponse = new Response(
      JSON.stringify({
        error: 'PAYMENT_BATCH_BLOCKED',
        blockedItems: [
          {
            obligationId: 'obl-1',
            folio: '8820',
            reason: 'NO_ACTIVE_APPROVAL:none',
          },
        ],
      }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    );
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(blockedResponse));

    const blockedOutcome = await exportPaymentBatch(['obl-1']);
    expect(blockedOutcome.ok).toBe(false);
    if (!blockedOutcome.ok) {
      expect(blockedOutcome.error).toBe('PAYMENT_BATCH_BLOCKED');
      expect(blockedOutcome.blockedItems[0]?.folio).toBe('8820');
    }

    const csvText =
      'RUT Beneficiario;Nombre;Tipo Doc;Folio;Monto CLP;Assessment ID;Decision ID;Clean Valid Until\n' +
      '77.111.222-3;;dte_33;8820;4200000;ass-1;dec-1;2026-12-27T14:00:00.000Z\n';
    const okResponse = new Response(csvText, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'x-cotejo-exported-count': '1',
        'x-cotejo-total-clp': '4200000',
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse));

    const okOutcome = await exportPaymentBatch(['obl-1']);
    expect(okOutcome.ok).toBe(true);
    if (okOutcome.ok) {
      expect(okOutcome.filename).toBe('cotejo-nomina-pagos.csv');
      expect(okOutcome.exportedCount).toBe(1);
      expect(okOutcome.totalAmountClp).toBe(4200000);
      expect(okOutcome.csv).toContain('77.111.222-3');
    }
  });
});

describe('Ingest schemas', () => {
  it('validates RCV and RPETC responses', () => {
    const rcv = IngestRcvResponseSchema.parse({
      ingestedCount: 1,
      warnings: [],
      payloadSha256: 'abc123',
      results: [
        {
          obligationId: 'obl-1',
          folio: '10421',
          isDuplicate: false,
          assessmentResult: 'missing_evidence',
          assessmentId: 'ass-1',
        },
      ],
    });
    expect(rcv.ingestedCount).toBe(1);

    const rpetc = IngestRpetcResponseSchema.parse({
      snapshotId: 'snap-1',
      status: 'complete',
      validUntil: '2026-12-27T14:00:00.000Z',
      parsedCessions: 1,
      matchedCessions: 1,
      warnings: [],
      reevaluated: [
        {
          obligationId: 'obl-1',
          result: 'exception',
          supersededDecisionIds: ['dec-1'],
        },
      ],
    });
    expect(rpetc.reevaluated[0]?.supersededDecisionIds).toEqual(['dec-1']);
  });
});

function makePolicy(overrides: Partial<PolicyRule> = {}): PolicyRule {
  return {
    id: 'pol-1',
    ruleKey: 'maestranza-dte33-factoring',
    version: 2,
    mode: 'propose',
    shadowMatches: 2,
    shadowConflicts: 0,
    definition: {
      matchIssuerRut: '76555444-K',
      matchDocumentType: 'dte_33',
      maxAmountClp: 25_000_000,
      recommendedAction: 'redirect_to_cessionaire',
      rationaleTemplate: 'Proveedor opera habitualmente con cesión RPETC.',
    },
    lastEventType: 'promoted',
    lastActorId: 'cfo@grupoandino.cl',
    recordedAt: '2026-12-26T15:00:00.000Z',
    ...overrides,
  };
}

function makeQueueItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    obligationId: 'obl-4002',
    issuerRut: '76.555.444-k',
    folio: '4002',
    documentType: 'dte_33',
    amountClp: 22_900_000,
    issuedAt: '2026-11-02T10:30:00.000Z',
    ingestionCount: 1,
    hasDuplicateIngestion: false,
    latestAssessment: {
      id: 'ass-4002',
      result: 'exception',
      reasonCode: 'CESSION_DETECTED',
      summary: 'DTE cedido a Factoring Austral S.A.',
      cleanValidUntil: null,
      recordedAt: '2026-12-26T14:00:00.000Z',
    },
    latestDecision: null,
    ...overrides,
  };
}

describe('Policy Schemas & API Client', () => {
  it('validates PolicyListResponseSchema, PolicyRuleSchema, and PolicyTransitionResponseSchema', () => {
    const rule = makePolicy();
    expect(PolicyRuleSchema.parse(rule).ruleKey).toBe('maestranza-dte33-factoring');

    const list = PolicyListResponseSchema.parse({ count: 1, policies: [rule] });
    expect(list.count).toBe(1);
    expect(list.policies[0]?.mode).toBe('propose');

    const transitioned = PolicyTransitionResponseSchema.parse({
      ...rule,
      version: 3,
      mode: 'enforce',
      reason: 'PROMOTED_TO_ENFORCE',
    });
    expect(transitioned.mode).toBe('enforce');
    expect(transitioned.reason).toBe('PROMOTED_TO_ENFORCE');

    expect(
      PolicyRuleSchema.safeParse({
        ...rule,
        mode: 'auto_magic',
      }).success,
    ).toBe(false);
  });

  it('fetches, creates, records shadow outcomes, and transitions policies via /api/policies*', async () => {
    const rule = makePolicy({ mode: 'shadow', version: 1, shadowMatches: 0 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ count: 1, policies: [rule] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(rule), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...rule, version: 2, shadowMatches: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...rule,
            version: 3,
            mode: 'propose',
            shadowMatches: 1,
            reason: 'PROMOTED_TO_PROPOSE',
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const listed = await fetchPolicies(false);
    expect(listed).toHaveLength(1);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/policies?includeArchived=false', {
      credentials: 'include',
    });

    const created = await createPolicy({
      ruleKey: rule.ruleKey,
      definition: rule.definition,
    });
    expect(created.mode).toBe('shadow');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/policies',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );

    const matched = await recordPolicyShadowOutcome(rule.ruleKey, true);
    expect(matched.shadowMatches).toBe(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      `/api/policies/${encodeURIComponent(rule.ruleKey)}/shadow-outcome`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ matched: true }),
      }),
    );

    const promoted = await transitionPolicyMode(rule.ruleKey, 'propose');
    expect(promoted.mode).toBe('propose');
    expect(promoted.reason).toBe('PROMOTED_TO_PROPOSE');
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      `/api/policies/${encodeURIComponent(rule.ruleKey)}/transition`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ targetMode: 'propose' }),
      }),
    );
  });

  it('parses deterministic 409 policy transition and conflict errors into ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'POLICY_TRANSITION_DENIED',
            reason: 'CANNOT_SKIP_PROPOSE_STAGE',
            detail: 'POLICY_TRANSITION_DENIED:CANNOT_SKIP_PROPOSE_STAGE',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    await expect(transitionPolicyMode('rule-a', 'enforce')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(409);
      expect(apiErr.code).toBe('POLICY_TRANSITION_DENIED');
      expect(apiErr.reason).toBe('CANNOT_SKIP_PROPOSE_STAGE');
      expect(describePolicyReason(apiErr.reason!)).toContain('propose');
      return true;
    });

    expect(describePolicyReason('INSUFFICIENT_SHADOW_MATCHES')).toContain('shadowMatches');
    expect(describePolicyReason('ARCHIVED_RULE_IS_TERMINAL')).toContain('terminales');
  });
});

describe('normalizeRutClient & matchPoliciesForItem', () => {
  it('normalizes Chilean RUTs consistently without server/adapter imports', () => {
    expect(normalizeRutClient('76.555.444-k')).toBe('76555444-K');
    expect(normalizeRutClient('076.555.444-K')).toBe('76555444-K');
    expect(normalizeRutClient('  76555444K ')).toBe('76555444-K');
    expect(normalizeRutClient('77.111.222-3')).toBe('77111222-3');
  });

  it('matches only propose/enforce rules by RUT, docType, and maxAmountClp and sorts enforce first', () => {
    const item = makeQueueItem();
    const rules: PolicyRule[] = [
      makePolicy({ id: 'p-shadow', ruleKey: 'shadow-rule', mode: 'shadow' }),
      makePolicy({ id: 'p-archived', ruleKey: 'archived-rule', mode: 'archived' }),
      makePolicy({ id: 'p-propose', ruleKey: 'b-propose-rule', mode: 'propose' }),
      makePolicy({
        id: 'p-enforce',
        ruleKey: 'z-enforce-rule',
        mode: 'enforce',
        definition: {
          matchIssuerRut: '76.555.444-K',
          matchDocumentType: 'dte_33',
          maxAmountClp: 30_000_000,
          recommendedAction: 'hold_payment',
          rationaleTemplate: 'Retener hasta validar cesión.',
        },
      }),
      makePolicy({
        id: 'p-too-low-cap',
        ruleKey: 'low-cap-rule',
        mode: 'enforce',
        definition: {
          matchIssuerRut: '76555444-K',
          maxAmountClp: 10_000_000,
          recommendedAction: 'hold_payment',
          rationaleTemplate: 'Solo montos bajos.',
        },
      }),
      makePolicy({
        id: 'p-wrong-doc',
        ruleKey: 'wrong-doc-rule',
        mode: 'propose',
        definition: {
          matchIssuerRut: '76555444-K',
          matchDocumentType: 'dte_61',
          recommendedAction: 'escalate',
          rationaleTemplate: 'Solo NC.',
        },
      }),
    ];

    const matched = matchPoliciesForItem(item, rules);
    expect(matched.map((m) => m.ruleKey)).toEqual(['z-enforce-rule', 'b-propose-rule']);
    expect(matched[0]?.mode).toBe('enforce');
    expect(matched[0]?.blockedByHardControl).toBe(false);
    expect(matched[1]?.mode).toBe('propose');
  });

  it('blocks approve_for_payment suggestions whenever obligation is not clean with valid TTL', () => {
    const approveRule = makePolicy({
      id: 'p-approve',
      ruleKey: 'auto-approve-small',
      mode: 'enforce',
      definition: {
        matchDocumentType: 'dte_33',
        maxAmountClp: 50_000_000,
        recommendedAction: 'approve_for_payment',
        rationaleTemplate: 'Aprobación estándar.',
      },
    });

    const exceptionItem = makeQueueItem();
    const blockedMatch = matchPoliciesForItem(exceptionItem, [approveRule]);
    expect(blockedMatch).toHaveLength(1);
    expect(blockedMatch[0]?.blockedByHardControl).toBe(true);

    const cleanWithoutTtl = makeQueueItem({
      latestAssessment: {
        id: 'ass-no-ttl',
        result: 'clean',
        reasonCode: 'NO_CESSION',
        summary: 'Clean sin TTL',
        cleanValidUntil: null,
        recordedAt: '2026-12-26T14:00:00.000Z',
      },
    });
    expect(matchPoliciesForItem(cleanWithoutTtl, [approveRule])[0]?.blockedByHardControl).toBe(
      true,
    );

    const cleanWithTtl = makeQueueItem({
      latestAssessment: {
        id: 'ass-clean',
        result: 'clean',
        reasonCode: 'NO_CESSION_COMPLETE_SNAPSHOT',
        summary: 'Clean vigente',
        cleanValidUntil: '2026-12-27T14:00:00.000Z',
        recordedAt: '2026-12-26T14:00:00.000Z',
      },
    });
    expect(matchPoliciesForItem(cleanWithTtl, [approveRule])[0]?.blockedByHardControl).toBe(false);
  });
});

describe('Session & Multi-RUT Helpers', () => {
  const sampleSession = {
    authenticated: true as const,
    user: { id: 'usr-1', email: 'cfo@grupoandino.cl', name: 'CFO Andino' },
    activeScope: {
      tenantId: '11111111-1111-4111-8111-111111111111',
      legalEntityId: '22222222-2222-4222-8222-222222222221',
      legalName: 'Andino Logistica SpA',
      rut: '76111222-4',
    },
    memberships: [
      {
        tenantId: '11111111-1111-4111-8111-111111111111',
        tenantName: 'Grupo Andino Demo',
        legalEntityId: '22222222-2222-4222-8222-222222222221',
        legalName: 'Andino Logistica SpA',
        rut: '76111222-4',
        role: 'owner',
      },
      {
        tenantId: '11111111-1111-4111-8111-111111111111',
        tenantName: 'Grupo Andino Demo',
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        legalName: 'Andino Inmobiliaria Ltda',
        rut: '76111333-1',
        role: 'owner',
      },
    ],
  };

  it('returns parsed session on 200 and gracefully returns null on 401/404', async () => {
    expect(SessionResponseSchema.parse(sampleSession).memberships).toHaveLength(2);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleSession), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'UNAUTHENTICATED' }), { status: 401 }))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const ok = await fetchSession();
    expect(ok?.user.email).toBe('cfo@grupoandino.cl');
    expect(ok?.memberships).toHaveLength(2);

    expect(await fetchSession()).toBeNull();
    expect(await fetchSession()).toBeNull();
  });

  it('handles signInWithEmail, switchActiveEntity, signOut, and 401 detection', async () => {
    const switchedSession = {
      ...sampleSession,
      activeScope: {
        tenantId: sampleSession.activeScope.tenantId,
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        legalName: 'Andino Inmobiliaria Ltda',
        rut: '76111333-1',
      },
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ user: sampleSession.user }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(switchedSession), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'INVALID_CREDENTIALS', message: 'Bad password' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await signInWithEmail('cfo@grupoandino.cl', 'CotejoDemo2026!');
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/auth/sign-in/email',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ email: 'cfo@grupoandino.cl', password: 'CotejoDemo2026!' }),
      }),
    );

    const updated = await switchActiveEntity(
      sampleSession.activeScope.tenantId,
      '22222222-2222-4222-8222-222222222222',
    );
    expect(updated?.activeScope?.legalName).toBe('Andino Inmobiliaria Ltda');

    await signOut();
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/api/auth/sign-out',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );

    await expect(signInWithEmail('cfo@grupoandino.cl', 'wrong')).rejects.toSatisfy(
      (err: unknown) => {
        expect(isUnauthenticatedError(err)).toBe(true);
        expect((err as Error).message).toContain('Bad password');
        return true;
      },
    );
  });
});

function makeReconciliationItem(
  overrides: Partial<ReconciliationItem> = {},
): ReconciliationItem {
  return {
    obligationId: '11111111-1111-4111-8111-111111111111',
    issuerRut: '76086428-5',
    folio: '4001',
    documentType: 'dte_33',
    amountClp: 14_850_000,
    issuedAt: '2026-11-01T12:00:00.000Z',
    creditNotesTotalClp: 0,
    netPayableClp: 14_850_000,
    linkedCreditNotes: [],
    matchedPayments: [
      {
        evidenceId: 'ev-bank-1',
        txId: 'OP-4001',
        amountClp: 14_850_000,
        bookedAt: '2026-11-05T12:00:00.000Z',
        counterpartyRut: '76086428-5',
        reference: 'Pago Factura 4001',
      },
    ],
    latestAssessment: {
      id: 'ass-recon-1',
      result: 'clean',
      reasonCode: 'RECONCILED_EXACT',
      summary: 'Reconciled exact payment 14850000 CLP against complete bank snapshot.',
      cleanValidUntil: '2026-12-27T14:00:00.000Z',
      recordedAt: '2026-12-26T14:00:00.000Z',
    },
    ...overrides,
  };
}

describe('Control #2 Bank Reconciliation Schemas, Helpers & Client', () => {
  it('validates ReconciliationResponseSchema with linked credit notes, matched payments, and nullable snapshot', () => {
    const payload = {
      count: 2,
      latestBankSnapshot: {
        id: 'snap-bank-1',
        status: 'complete',
        effectiveAt: '2026-12-26T12:00:00.000Z',
        validUntil: '2026-12-27T12:00:00.000Z',
        recordedAt: '2026-12-26T12:00:05.000Z',
      },
      items: [
        makeReconciliationItem(),
        makeReconciliationItem({
          obligationId: '22222222-2222-4222-8222-222222222222',
          issuerRut: '76555444-K',
          folio: '4002',
          amountClp: 22_900_000,
          creditNotesTotalClp: 1_900_000,
          netPayableClp: 21_000_000,
          linkedCreditNotes: [
            {
              obligationId: '33333333-3333-4333-8333-333333333333',
              folio: '801',
              amountClp: 1_900_000,
            },
          ],
          matchedPayments: [
            {
              evidenceId: 'ev-bank-2',
              txId: 'OP-4002',
              amountClp: 22_900_000,
              bookedAt: '2026-11-06T12:00:00.000Z',
              counterpartyRut: null,
              reference: null,
            },
          ],
          latestAssessment: {
            id: 'ass-recon-2',
            result: 'exception',
            reasonCode: 'OVERPAYMENT_IGNORING_CREDIT_NOTE',
            summary: 'Paid gross amount ignoring linked credit note 801.',
            cleanValidUntil: null,
            recordedAt: '2026-12-26T14:00:00.000Z',
          },
        }),
      ],
    };

    const parsed = ReconciliationResponseSchema.parse(payload);
    expect(parsed.count).toBe(2);
    expect(parsed.latestBankSnapshot?.status).toBe('complete');
    expect(parsed.items[1]?.linkedCreditNotes[0]?.folio).toBe('801');
    expect(parsed.items[1]?.matchedPayments[0]?.counterpartyRut).toBeNull();

    const emptyNullSnapshot = ReconciliationResponseSchema.parse({
      count: 0,
      latestBankSnapshot: null,
      items: [],
    });
    expect(emptyNullSnapshot.latestBankSnapshot).toBeNull();

    expect(
      ReconciliationResponseSchema.safeParse({
        count: 1,
        latestBankSnapshot: {
          id: 'snap-bad',
          status: 'unknown_status',
          effectiveAt: '2026-12-26T12:00:00.000Z',
          validUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T12:00:00.000Z',
        },
        items: [],
      }).success,
    ).toBe(false);
  });

  it('validates IngestBankStatementResponseSchema and LinkCreditNoteResponseSchema', () => {
    const ingestPayload = {
      snapshotId: 'snap-bank-2',
      detectedFormat: 'ofx',
      status: 'complete',
      validUntil: '2026-12-27T14:00:00.000Z',
      payloadSha256: 'deadbeef0123456789abcdef',
      totalTransactions: 4,
      matchedCount: 2,
      unmatchedTransactions: ['FITID-UNMATCHED-1'],
      ambiguousTransactions: [
        {
          transactionId: 'FITID-AMB-1',
          candidateObligationIds: ['obl-1', 'obl-2'],
          reason: 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
        },
      ],
      warnings: ['Row 4: ignored zero amount'],
      reevaluated: [
        {
          obligationId: 'obl-1',
          folio: '4001',
          result: 'clean',
          reasonCode: 'RECONCILED_EXACT',
          cleanValidUntil: '2026-12-27T14:00:00.000Z',
        },
      ],
    };
    const parsedIngest = IngestBankStatementResponseSchema.parse(ingestPayload);
    expect(parsedIngest.detectedFormat).toBe('ofx');
    expect(parsedIngest.matchedCount).toBe(2);
    expect(Array.isArray(parsedIngest.ambiguousTransactions)).toBe(true);

    const linkPayload = {
      linkId: 'link-cn-1',
      targetObligationId: 'obl-4002',
      creditNoteObligationId: 'obl-801',
      assessment: {
        id: 'ass-recon-3',
        result: 'exception',
        reasonCode: 'CREDIT_NOTE_INOPONIBLE_POST_CESSION',
        summary: 'NC arrived after RPETC cession.',
        cleanValidUntil: null,
        recordedAt: '2026-12-26T14:05:00.000Z',
      },
    };
    const parsedLink = LinkCreditNoteResponseSchema.parse(linkPayload);
    expect(parsedLink.linkId).toBe('link-cn-1');
    expect(parsedLink.assessment?.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_POST_CESSION');

    expect(
      IngestBankStatementResponseSchema.safeParse({
        ...ingestPayload,
        detectedFormat: 'pdf',
      }).success,
    ).toBe(false);
  });

  it('formats all Control #2 Spanish reason labels, snapshot freshness, and summary metrics', () => {
    expect(describeReconciliationReason('DUPLICATE_PAYMENT_DETECTED').label).toContain(
      'Pago duplicado',
    );
    expect(describeReconciliationReason('OVERPAYMENT_IGNORING_CREDIT_NOTE').label).toContain(
      'Nota de Crédito',
    );
    expect(describeReconciliationReason('UNDERPAYMENT_OR_PARTIAL_PAYMENT').label).toContain(
      'Pago parcial',
    );
    expect(describeReconciliationReason('PAYMENT_NOT_FOUND_IN_STATEMENT').label).toContain(
      'no encontrado',
    );
    expect(describeReconciliationReason('CREDIT_NOTE_INOPONIBLE_POST_CESSION').label).toContain(
      'Ley 19.983',
    );
    expect(describeReconciliationReason('BANK_SNAPSHOT_MISSING').label).toContain(
      'nunca falso clean',
    );
    expect(describeReconciliationReason('RECONCILED_WITH_PARTIAL_CREDIT_NOTE').label).toContain(
      'Conciliado neto',
    );

    const nowMs = Date.parse('2026-12-26T15:00:00.000Z');
    expect(isBankSnapshotFresh(null, nowMs).coverageOk).toBe(false);
    expect(
      isBankSnapshotFresh(
        {
          id: 's1',
          status: 'partial',
          effectiveAt: '2026-12-26T12:00:00.000Z',
          validUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T12:00:00.000Z',
        },
        nowMs,
      ).coverageOk,
    ).toBe(false);
    expect(
      isBankSnapshotFresh(
        {
          id: 's2',
          status: 'complete',
          effectiveAt: '2026-12-25T12:00:00.000Z',
          validUntil: '2026-12-26T14:00:00.000Z',
          recordedAt: '2026-12-25T12:00:00.000Z',
        },
        nowMs,
      ),
    ).toMatchObject({ coverageOk: false, expired: true });
    expect(
      isBankSnapshotFresh(
        {
          id: 's3',
          status: 'complete',
          effectiveAt: '2026-12-26T12:00:00.000Z',
          validUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T12:00:00.000Z',
        },
        nowMs,
      ),
    ).toMatchObject({ coverageOk: true, expired: false });

    const summary = summarizeReconciliationItems([
      makeReconciliationItem(),
      makeReconciliationItem({
        obligationId: 'obl-dup',
        folio: '4003',
        amountClp: 6_450_000,
        netPayableClp: 6_450_000,
        matchedPayments: [
          {
            evidenceId: 'ev-1',
            txId: 'OP-A',
            amountClp: 6_450_000,
            bookedAt: '2026-11-06T12:00:00.000Z',
            counterpartyRut: '77234567-4',
            reference: 'Pago 4003',
          },
          {
            evidenceId: 'ev-2',
            txId: 'OP-B',
            amountClp: 6_450_000,
            bookedAt: '2026-11-06T12:05:00.000Z',
            counterpartyRut: '77234567-4',
            reference: 'Pago 4003 dup',
          },
        ],
        latestAssessment: {
          id: 'ass-dup',
          result: 'exception',
          reasonCode: 'DUPLICATE_PAYMENT_DETECTED',
          summary: 'Duplicate payment',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T14:00:00.000Z',
        },
      }),
      makeReconciliationItem({
        obligationId: 'obl-cn',
        folio: '801',
        documentType: 'dte_61',
        amountClp: 1_900_000,
        netPayableClp: 0,
        matchedPayments: [],
        latestAssessment: {
          id: 'ass-na',
          result: 'not_applicable',
          reasonCode: 'NON_PAYABLE_DOCUMENT_TYPE',
          summary: 'DTE 61',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T14:00:00.000Z',
        },
      }),
    ]);

    expect(summary.clean).toBe(1);
    expect(summary.exceptions).toBe(1);
    expect(summary.notApplicable).toBe(1);
    expect(summary.missing).toBe(0);
    expect(summary.totalNetPayableClp).toBe(14_850_000 + 6_450_000);
    expect(summary.totalMatchedPaidClp).toBe(14_850_000 + 6_450_000 * 2);
  });

  it('calls GET /api/reconciliation, POST /api/ingest/bank-statement, and POST /api/obligations/:id/credit-notes', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 1,
            latestBankSnapshot: null,
            items: [makeReconciliationItem()],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 1,
            latestBankSnapshot: null,
            items: [makeReconciliationItem()],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            snapshotId: 'snap-1',
            detectedFormat: 'csv',
            status: 'complete',
            validUntil: '2026-12-27T14:00:00.000Z',
            payloadSha256: 'abc123',
            totalTransactions: 1,
            matchedCount: 1,
            unmatchedTransactions: [],
            ambiguousTransactions: [],
            warnings: [],
            reevaluated: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            linkId: 'link-1',
            targetObligationId: 'obl-4002',
            creditNoteObligationId: 'obl-801',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await fetchReconciliation('exceptions');
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/reconciliation?results=exception,missing_evidence',
      { credentials: 'include' },
    );

    await fetchReconciliation('all');
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/reconciliation', {
      credentials: 'include',
    });

    const ingested = await ingestBankStatement({
      format: 'auto',
      content: 'Fecha;Cargo\n05/11/2026;14850000',
      status: 'complete',
      validForHours: 24,
    });
    expect(ingested.snapshotId).toBe('snap-1');
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/api/ingest/bank-statement',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );

    const linked = await linkCreditNote({
      targetObligationId: 'obl-4002',
      creditNoteObligationId: 'obl-801',
    });
    expect(linked.linkId).toBe('link-1');
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      '/api/obligations/obl-4002/credit-notes',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ creditNoteObligationId: 'obl-801' }),
      }),
    );
  });
});

describe('Scoped /mcp API Keys Schemas, Client & buildMcpClientSnippet', () => {
  const sampleKey = {
    id: '55555555-5555-4555-8555-555555555521',
    keyPrefix: 'ctk_dev_andino_l',
    label: 'Claude Desktop — Tesorería',
    tenantId: '11111111-1111-4111-8111-111111111111',
    legalEntityId: '22222222-2222-4222-8222-222222222221',
    createdByUserId: 'usr-1',
    scopes: ['mcp:read', 'mcp:draft'] as const,
    expiresAt: '2027-03-26T00:00:00.000Z',
    revokedAt: null,
    createdAt: '2026-12-26T15:00:00.000Z',
  };

  it('validates API key schemas matching apps/server/src/app.ts and rejects write scopes', () => {
    expect(McpApiKeySummarySchema.parse(sampleKey).keyPrefix).toBe('ctk_dev_andino_l');
    expect(McpApiKeyListResponseSchema.parse({ count: 1, apiKeys: [sampleKey] }).count).toBe(1);

    const created = CreatedMcpApiKeySchema.parse({
      ...sampleKey,
      rawKey: 'ctk_1234567890abcdef1234567890abcdef',
    });
    expect(created.rawKey).toMatch(/^ctk_/);

    expect(
      McpApiKeySummarySchema.safeParse({
        ...sampleKey,
        scopes: ['mcp:read', 'mcp:approve'],
      }).success,
    ).toBe(false);
  });

  it('computes active, revoked, and expired lifecycle states accurately', () => {
    const nowMs = Date.parse('2026-12-26T15:00:00.000Z');
    expect(getMcpApiKeyStatus({ revokedAt: null, expiresAt: null }, nowMs)).toBe('active');
    expect(
      getMcpApiKeyStatus({ revokedAt: null, expiresAt: '2027-01-01T00:00:00.000Z' }, nowMs),
    ).toBe('active');
    expect(
      getMcpApiKeyStatus({ revokedAt: null, expiresAt: '2026-12-01T00:00:00.000Z' }, nowMs),
    ).toBe('expired');
    expect(
      getMcpApiKeyStatus(
        { revokedAt: '2026-12-26T14:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z' },
        nowMs,
      ),
    ).toBe('revoked');
  });

  it('builds a clean read-only + draft-proposal JSON MCP client snippet', () => {
    const snippet = buildMcpClientSnippet({
      serverOrigin: 'http://127.0.0.1:4100/',
      rawKeyOrPlaceholder: 'ctk_secret_sample_key_1234',
    });
    const parsed = JSON.parse(snippet) as {
      mcpServers: {
        'cotejo-readonly': {
          type: string;
          url: string;
          headers: { Authorization: string };
          description: string;
        };
      };
    };

    expect(parsed.mcpServers['cotejo-readonly'].url).toBe('http://127.0.0.1:4100/mcp');
    expect(parsed.mcpServers['cotejo-readonly'].headers.Authorization).toBe(
      'Bearer ctk_secret_sample_key_1234',
    );
    expect(parsed.mcpServers['cotejo-readonly'].description.toLowerCase()).toContain('read-only');
    expect(parsed.mcpServers['cotejo-readonly'].description.toLowerCase()).toContain(
      'draft-proposal',
    );

    const fallbackSnippet = buildMcpClientSnippet({
      serverOrigin: '  ',
      rawKeyOrPlaceholder: '',
    });
    expect(fallbackSnippet).toContain('http://127.0.0.1:4100/mcp');
    expect(fallbackSnippet).toContain(`Bearer ${REDACTED_MCP_KEY_PLACEHOLDER}`);
  });

  it('fetches, creates, and revokes keys via /api/auth/api-keys*', async () => {
    const createdResponse = {
      ...sampleKey,
      rawKey: 'ctk_newly_generated_key_value_0001',
    };
    const revokedResponse = {
      ...sampleKey,
      revokedAt: '2026-12-26T16:00:00.000Z',
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ count: 1, apiKeys: [sampleKey] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(createdResponse), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(revokedResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const listed = await fetchMcpApiKeys();
    expect(listed).toHaveLength(1);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/auth/api-keys', {
      credentials: 'include',
    });

    const created = await createMcpApiKey({
      label: 'Claude Desktop — Tesorería',
      scopes: ['mcp:read', 'mcp:draft'],
      expiresInDays: 90,
    });
    expect(created.rawKey).toBe('ctk_newly_generated_key_value_0001');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/auth/api-keys',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({
          label: 'Claude Desktop — Tesorería',
          scopes: ['mcp:read', 'mcp:draft'],
          expiresInDays: 90,
        }),
      }),
    );

    const revoked = await revokeMcpApiKey(sampleKey.id);
    expect(revoked.revokedAt).toBe('2026-12-26T16:00:00.000Z');
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      `/api/auth/api-keys/${sampleKey.id}/revoke`,
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
      }),
    );
  });
});

function makeDuplicateItem(overrides: Partial<DuplicateItem> = {}): DuplicateItem {
  return {
    obligationId: '11111111-1111-4111-8111-111111111115',
    issuerRut: '77234567-4',
    folio: '4005',
    documentType: 'dte_33',
    amountClp: 3_250_000,
    issuedAt: '2026-11-10T12:00:00.000Z',
    ingestionCount: 1,
    matchedPeerObligationIds: ['11111111-1111-4111-8111-111111111118'],
    minDayDelta: 2,
    annulledPeerObligationIds: [],
    latestAssessment: {
      id: 'ass-dup-4005',
      result: 'exception',
      reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
      summary: 'Economic duplicate candidate within 7d window (min delta: 2d).',
      cleanValidUntil: null,
      recordedAt: '2026-12-26T15:00:00.000Z',
    },
    ...overrides,
  };
}

describe('Control #3 Duplicates Schemas, Helpers & Client', () => {
  it('validates DuplicatesResponseSchema and ScanDuplicatesResponseSchema and rejects invalid enums', () => {
    const responsePayload = {
      count: 3,
      windowDays: 7,
      latestRcvSnapshot: {
        id: 'snap-rcv-1',
        status: 'complete',
        effectiveAt: '2026-12-26T12:00:00.000Z',
        validUntil: '2026-12-27T12:00:00.000Z',
        recordedAt: '2026-12-26T12:00:05.000Z',
      },
      items: [
        makeDuplicateItem(),
        makeDuplicateItem({
          obligationId: '22222222-2222-4222-8222-222222222201',
          folio: '4001',
          ingestionCount: 2,
          matchedPeerObligationIds: [],
          minDayDelta: null,
          latestAssessment: {
            id: 'ass-dup-4001',
            result: 'clean',
            reasonCode: 'IDEMPOTENT_REINGESTION_CLEAN',
            summary: 'Idempotent re-ingestion with identical amount under complete RCV snapshot.',
            cleanValidUntil: '2026-12-27T12:00:00.000Z',
            recordedAt: '2026-12-26T15:00:00.000Z',
          },
        }),
        makeDuplicateItem({
          obligationId: '33333333-3333-4333-8333-333333333301',
          folio: '4010',
          matchedPeerObligationIds: [],
          minDayDelta: null,
          annulledPeerObligationIds: ['33333333-3333-4333-8333-333333333300'],
          latestAssessment: {
            id: 'ass-dup-4010',
            result: 'clean',
            reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
            summary: 'Earlier invoice was fully annulled by DTE 61 prior to re-invoicing.',
            cleanValidUntil: '2026-12-27T12:00:00.000Z',
            recordedAt: '2026-12-26T15:00:00.000Z',
          },
        }),
      ],
    };

    const parsed = DuplicatesResponseSchema.parse(responsePayload);
    expect(parsed.count).toBe(3);
    expect(parsed.windowDays).toBe(7);
    expect(parsed.latestRcvSnapshot?.status).toBe('complete');
    expect(parsed.items[0]?.minDayDelta).toBe(2);
    expect(parsed.items[1]?.ingestionCount).toBe(2);
    expect(parsed.items[2]?.annulledPeerObligationIds).toHaveLength(1);

    const nullSnapshot = DuplicatesResponseSchema.parse({
      count: 0,
      windowDays: 14,
      latestRcvSnapshot: null,
      items: [],
    });
    expect(nullSnapshot.latestRcvSnapshot).toBeNull();

    expect(
      DuplicatesResponseSchema.safeParse({
        ...responsePayload,
        latestRcvSnapshot: {
          ...responsePayload.latestRcvSnapshot,
          status: 'corrupted',
        },
      }).success,
    ).toBe(false);

    const scanPayload = {
      scannedCount: 4,
      windowDays: 14,
      exceptionCount: 2,
      cleanCount: 1,
      missingEvidenceCount: 0,
      notApplicableCount: 1,
      results: [
        {
          obligationId: 'obl-4005',
          folio: '4005',
          result: 'exception',
          reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
          cleanValidUntil: null,
        },
        {
          obligationId: 'obl-4001',
          folio: '4001',
          result: 'clean',
          reasonCode: 'IDEMPOTENT_REINGESTION_CLEAN',
          cleanValidUntil: '2026-12-27T12:00:00.000Z',
        },
      ],
    };
    const parsedScan = ScanDuplicatesResponseSchema.parse(scanPayload);
    expect(parsedScan.scannedCount).toBe(4);
    expect(parsedScan.exceptionCount).toBe(2);
    expect(parsedScan.results[1]?.cleanValidUntil).toBe('2026-12-27T12:00:00.000Z');

    expect(
      ScanDuplicatesResponseSchema.safeParse({
        ...scanPayload,
        results: [
          {
            obligationId: 'obl-bad',
            folio: '999',
            result: 'suspect',
            reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
            cleanValidUntil: null,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('formats all 9 Control #3 Spanish reason labels and evaluates RCV snapshot freshness', () => {
    expect(describeDuplicateReason('ECONOMIC_DUPLICATE_CANDIDATE').label).toContain(
      'duplicado económico',
    );
    expect(describeDuplicateReason('DOCUMENTARY_AMOUNT_MISMATCH').label).toContain(
      'Conflicto documental',
    );
    expect(describeDuplicateReason('IDEMPOTENT_REINGESTION_CLEAN').label).toContain(
      'Re-ingesta idempotente',
    );
    expect(describeDuplicateReason('REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT').label).toContain(
      'DTE 61',
    );
    expect(describeDuplicateReason('NO_DUPLICATE_DETECTED').label).toContain('Sin duplicados');
    expect(describeDuplicateReason('RCV_SNAPSHOT_MISSING').label).toContain('nunca falso clean');
    expect(describeDuplicateReason('RCV_SNAPSHOT_INCOMPLETE').label).toContain('incompleto');
    expect(describeDuplicateReason('RCV_SNAPSHOT_EXPIRED').label).toContain('expirado');
    expect(describeDuplicateReason('NON_INVOICE_DOCUMENT_TYPE').label).toContain('DTE 61');
    expect(describeDuplicateReason('NO_ASSESSMENT').label).toContain('Sin evaluación Control #3');

    const nowMs = Date.parse('2026-12-26T15:00:00.000Z');
    expect(isRcvSnapshotFresh(null, nowMs).coverageOk).toBe(false);
    expect(
      isRcvSnapshotFresh(
        {
          id: 'rcv-partial',
          status: 'partial',
          effectiveAt: '2026-12-26T12:00:00.000Z',
          validUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T12:00:00.000Z',
        },
        nowMs,
      ).coverageOk,
    ).toBe(false);
    expect(
      isRcvSnapshotFresh(
        {
          id: 'rcv-expired',
          status: 'complete',
          effectiveAt: '2026-12-25T12:00:00.000Z',
          validUntil: '2026-12-26T14:00:00.000Z',
          recordedAt: '2026-12-25T12:00:00.000Z',
        },
        nowMs,
      ),
    ).toMatchObject({ coverageOk: false, expired: true });
    expect(
      isRcvSnapshotFresh(
        {
          id: 'rcv-fresh',
          status: 'complete',
          effectiveAt: '2026-12-26T12:00:00.000Z',
          validUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T12:00:00.000Z',
        },
        nowMs,
      ),
    ).toMatchObject({ coverageOk: true, expired: false });
  });

  it('summarizes Control #3 KPI categories accurately across all verdict & reason types', () => {
    const summary = summarizeDuplicateItems([
      makeDuplicateItem(),
      makeDuplicateItem({
        obligationId: 'obl-conflict',
        folio: '4006',
        ingestionCount: 2,
        matchedPeerObligationIds: [],
        minDayDelta: null,
        latestAssessment: {
          id: 'ass-conflict',
          result: 'exception',
          reasonCode: 'DOCUMENTARY_AMOUNT_MISMATCH',
          summary: 'Conflicting amounts for same folio.',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T15:00:00.000Z',
        },
      }),
      makeDuplicateItem({
        obligationId: 'obl-idem',
        folio: '4001',
        ingestionCount: 3,
        matchedPeerObligationIds: [],
        minDayDelta: null,
        latestAssessment: {
          id: 'ass-idem',
          result: 'clean',
          reasonCode: 'IDEMPOTENT_REINGESTION_CLEAN',
          summary: 'Idempotent re-ingestion.',
          cleanValidUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T15:00:00.000Z',
        },
      }),
      makeDuplicateItem({
        obligationId: 'obl-annulled',
        folio: '4010',
        ingestionCount: 1,
        matchedPeerObligationIds: [],
        minDayDelta: null,
        annulledPeerObligationIds: ['obl-4009'],
        latestAssessment: {
          id: 'ass-annulled',
          result: 'clean',
          reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
          summary: 'Re-invoiced after DTE 61 annulment.',
          cleanValidUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T15:00:00.000Z',
        },
      }),
      makeDuplicateItem({
        obligationId: 'obl-missing',
        folio: '4011',
        matchedPeerObligationIds: [],
        minDayDelta: null,
        latestAssessment: {
          id: 'ass-missing',
          result: 'missing_evidence',
          reasonCode: 'RCV_SNAPSHOT_MISSING',
          summary: 'No RCV snapshot.',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T15:00:00.000Z',
        },
      }),
      makeDuplicateItem({
        obligationId: 'obl-unassessed',
        folio: '4012',
        matchedPeerObligationIds: [],
        minDayDelta: null,
        latestAssessment: null,
      }),
      makeDuplicateItem({
        obligationId: 'obl-nc',
        folio: '801',
        documentType: 'dte_61',
        matchedPeerObligationIds: [],
        minDayDelta: null,
        latestAssessment: {
          id: 'ass-nc',
          result: 'not_applicable',
          reasonCode: 'NON_INVOICE_DOCUMENT_TYPE',
          summary: 'Credit note.',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T15:00:00.000Z',
        },
      }),
    ]);

    expect(summary).toEqual({
      economicDuplicates: 1,
      documentaryConflicts: 1,
      idempotentReingestions: 1,
      creditNoteExemptions: 1,
      missingEvidence: 2,
      clean: 2,
      exceptions: 2,
      notApplicable: 1,
    });
  });

  it('calls GET /api/duplicates with filter/windowDays and POST /api/duplicates/scan', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 1,
            windowDays: 7,
            latestRcvSnapshot: null,
            items: [makeDuplicateItem()],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 1,
            windowDays: 14,
            latestRcvSnapshot: null,
            items: [makeDuplicateItem()],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 0,
            windowDays: 7,
            latestRcvSnapshot: null,
            items: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 0,
            windowDays: 30,
            latestRcvSnapshot: null,
            items: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            scannedCount: 5,
            windowDays: 14,
            exceptionCount: 2,
            cleanCount: 2,
            missingEvidenceCount: 0,
            notApplicableCount: 1,
            results: [
              {
                obligationId: 'obl-4005',
                folio: '4005',
                result: 'exception',
                reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
                cleanValidUntil: null,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await fetchDuplicates('exceptions');
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/duplicates?results=exception,missing_evidence',
      { credentials: 'include' },
    );

    await fetchDuplicates('exceptions', 14);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/duplicates?results=exception,missing_evidence&windowDays=14',
      { credentials: 'include' },
    );

    await fetchDuplicates('all');
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/duplicates', {
      credentials: 'include',
    });

    await fetchDuplicates('all', 30);
    expect(fetchMock).toHaveBeenNthCalledWith(4, '/api/duplicates?windowDays=30', {
      credentials: 'include',
    });

    const scanned = await scanDuplicates(14);
    expect(scanned.scannedCount).toBe(5);
    expect(scanned.exceptionCount).toBe(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      5,
      '/api/duplicates/scan',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ windowDays: 14 }),
      }),
    );
  });
});

describe('SignedAuditBundleSchema & fetchSignedAuditBundle', () => {
  const sampleSignedBundle = {
    payload: {
      schemaVersion: 'cotejo.audit_bundle.v1',
      exportedAt: '2026-12-26T18:30:00.000Z',
      asOfRecordedAt: '2026-12-26T18:00:00.000Z',
      tenantId: '11111111-1111-4111-8111-111111111111',
      legalEntityId: '22222222-2222-4222-8222-222222222221',
      issuerLabel: 'cotejo-server',
      obligation: {
        id: 'obl-4002',
        issuerRut: '76555444-K',
        folio: '4002',
        documentType: 'dte_33',
        amountClp: 22_900_000,
        issuedAt: '2026-11-02T10:30:00.000Z',
        recordedAt: '2026-12-26T10:00:00.000Z',
      },
      ingestions: [{ id: 'ing-1', source: 'sii_rcv_csv' }],
      linkedCreditNotes: [],
      assessments: [
        {
          id: 'ass-4002',
          controlKey: 'cl.sii.rpetc_cession',
          result: 'exception',
          reasonCode: 'CESSION_DETECTED',
          summary: 'DTE cedido a Factoring Austral S.A.',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T14:00:00.000Z',
        },
      ],
      evidence: [
        {
          id: 'ev-4002',
          kind: 'sii_rpetc_cession',
          sourceSnapshotId: 'snap-1',
          payload: {
            cessionaireRut: '96888777-2',
            cessionaireName: 'Factoring Austral S.A.',
          },
          effectiveAt: '2026-11-03T15:00:00.000Z',
          recordedAt: '2026-12-26T13:59:00.000Z',
        },
      ],
      decisions: [],
    },
    integrity: {
      algorithm: 'HMAC-SHA256',
      payloadSha256: 'a'.repeat(64),
      signature: 'b'.repeat(64),
      keyFingerprint: '0123456789abcdef',
    },
  };

  it('validates SignedAuditBundleSchema and preserves canonical payload fields', () => {
    const parsed = SignedAuditBundleSchema.parse(sampleSignedBundle);
    expect(parsed.payload.schemaVersion).toBe('cotejo.audit_bundle.v1');
    expect(parsed.payload.obligation.folio).toBe('4002');
    expect(parsed.integrity.algorithm).toBe('HMAC-SHA256');
    expect(parsed.integrity.payloadSha256).toBe('a'.repeat(64));
    expect(parsed.integrity.keyFingerprint).toBe('0123456789abcdef');
    expect(parsed.payload.assessments[0]).toHaveProperty('controlKey', 'cl.sii.rpetc_cession');
  });

  it('rejects malformed SignedAuditBundle payloads (wrong algorithm or truncated hash)', () => {
    expect(
      SignedAuditBundleSchema.safeParse({
        ...sampleSignedBundle,
        integrity: { ...sampleSignedBundle.integrity, algorithm: 'MD5' },
      }).success,
    ).toBe(false);

    expect(
      SignedAuditBundleSchema.safeParse({
        ...sampleSignedBundle,
        integrity: { ...sampleSignedBundle.integrity, payloadSha256: 'not-a-sha256' },
      }).success,
    ).toBe(false);
  });

  it('calls GET /api/obligations/:id/audit-bundle with and without asOf and surfaces ApiError', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleSignedBundle), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...sampleSignedBundle,
            payload: {
              ...sampleSignedBundle.payload,
              asOfRecordedAt: '2026-12-26T10:05:00.000Z',
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'NOT_FOUND' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const current = await fetchSignedAuditBundle('obl-4002');
    expect(current.integrity.keyFingerprint).toBe('0123456789abcdef');
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/obligations/obl-4002/audit-bundle', {
      credentials: 'include',
    });

    const historical = await fetchSignedAuditBundle('obl-4002', '2026-12-26T10:05:00.000Z');
    expect(historical.payload.asOfRecordedAt).toBe('2026-12-26T10:05:00.000Z');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/obligations/obl-4002/audit-bundle?asOf=2026-12-26T10%3A05%3A00.000Z',
      { credentials: 'include' },
    );

    await expect(fetchSignedAuditBundle('missing-obl')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(404);
      expect((err as ApiError).code).toBe('NOT_FOUND');
      return true;
    });
  });
});

function makeClaimWindowItem(overrides: Partial<ClaimWindowItem> = {}): ClaimWindowItem {
  return {
    obligationId: '11111111-1111-4111-8111-111111114002',
    issuerRut: '76555444-K',
    folio: '4002',
    documentType: 'dte_33',
    amountClp: 22_900_000,
    issuedAt: '2026-11-02T10:30:00.000Z',
    siiReceivedAt: '2026-11-02T10:30:00.000Z',
    claimDeadlineAt: '2026-11-10T10:30:00.000Z',
    daysElapsed: 54,
    daysRemaining: 0,
    irrevocablyAccepted: true,
    isCeded: true,
    linkedCreditNoteCount: 1,
    latestAssessment: {
      id: 'ass-cw-4002',
      result: 'exception',
      reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
      summary:
        'Invoice folio 4002 is irrevocably accepted and ceded in RPETC with linked DTE 61.',
      cleanValidUntil: null,
      recordedAt: '2026-12-26T18:00:00.000Z',
    },
    ...overrides,
  };
}

describe('Control #4 Claim Window (Ley 19.983) Schemas, Helpers & Client', () => {
  it('validates ClaimWindowResponseSchema and ScanClaimWindowResponseSchema and rejects invalid enums', () => {
    const responsePayload = {
      count: 3,
      latestRcvSnapshot: {
        id: 'snap-rcv-1',
        status: 'complete',
        effectiveAt: '2026-12-26T12:00:00.000Z',
        validUntil: '2026-12-27T12:00:00.000Z',
        recordedAt: '2026-12-26T12:00:05.000Z',
      },
      items: [
        makeClaimWindowItem(),
        makeClaimWindowItem({
          obligationId: '22222222-2222-4222-8222-222222224001',
          folio: '4001',
          isCeded: false,
          linkedCreditNoteCount: 0,
          latestAssessment: {
            id: 'ass-cw-4001',
            result: 'clean',
            reasonCode: 'IRREVOCABLY_ACCEPTED_NO_CONFLICT',
            summary: 'Irrevocably accepted without post-cession credit note conflict.',
            cleanValidUntil: '2026-12-27T12:00:00.000Z',
            recordedAt: '2026-12-26T18:00:00.000Z',
          },
        }),
        makeClaimWindowItem({
          obligationId: '33333333-3333-4333-8333-333333330801',
          folio: '801',
          documentType: 'dte_61',
          siiReceivedAt: null,
          claimDeadlineAt: null,
          daysElapsed: null,
          daysRemaining: null,
          irrevocablyAccepted: false,
          isCeded: false,
          linkedCreditNoteCount: 0,
          latestAssessment: {
            id: 'ass-cw-801',
            result: 'not_applicable',
            reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
            summary: 'Document type dte_61 is not subject to Ley 19.983 8-day claim window.',
            cleanValidUntil: null,
            recordedAt: '2026-12-26T18:00:00.000Z',
          },
        }),
      ],
    };

    const parsed = ClaimWindowResponseSchema.parse(responsePayload);
    expect(parsed.count).toBe(3);
    expect(parsed.latestRcvSnapshot?.status).toBe('complete');
    expect(parsed.items[0]?.irrevocablyAccepted).toBe(true);
    expect(parsed.items[0]?.isCeded).toBe(true);
    expect(parsed.items[0]?.linkedCreditNoteCount).toBe(1);
    expect(parsed.items[2]?.claimDeadlineAt).toBeNull();

    const nullSnapshot = ClaimWindowResponseSchema.parse({
      count: 0,
      latestRcvSnapshot: null,
      items: [],
    });
    expect(nullSnapshot.latestRcvSnapshot).toBeNull();

    expect(
      ClaimWindowResponseSchema.safeParse({
        ...responsePayload,
        items: [{ ...makeClaimWindowItem(), linkedCreditNoteCount: -1 }],
      }).success,
    ).toBe(false);

    const scanPayload = {
      scannedCount: 5,
      exceptionCount: 2,
      cleanCount: 2,
      missingEvidenceCount: 0,
      notApplicableCount: 1,
      results: [
        {
          obligationId: 'obl-4002',
          folio: '4002',
          result: 'exception',
          reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
          daysRemaining: 0,
          irrevocablyAccepted: true,
          cleanValidUntil: null,
        },
        {
          obligationId: 'obl-4001',
          folio: '4001',
          result: 'clean',
          reasonCode: 'IRREVOCABLY_ACCEPTED_NO_CONFLICT',
          daysRemaining: 0,
          irrevocablyAccepted: true,
          cleanValidUntil: '2026-12-27T12:00:00.000Z',
        },
      ],
    };

    const parsedScan = ScanClaimWindowResponseSchema.parse(scanPayload);
    expect(parsedScan.scannedCount).toBe(5);
    expect(parsedScan.exceptionCount).toBe(2);
    expect(parsedScan.results[0]?.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_LEY_19983');

    expect(
      ScanClaimWindowResponseSchema.safeParse({
        ...scanPayload,
        results: [
          {
            obligationId: 'obl-bad',
            folio: '999',
            result: 'maybe_valid',
            reasonCode: 'UNKNOWN',
            cleanValidUntil: null,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('formats all Control #4 Spanish reason labels from evaluate-claim-window.ts', () => {
    expect(describeClaimWindowReason('CREDIT_NOTE_INOPONIBLE_LEY_19983').label).toContain(
      'Ley 19.983',
    );
    expect(describeClaimWindowReason('CLAIM_WINDOW_EXPIRING_URGENT').label).toContain('urgente');
    expect(describeClaimWindowReason('IRREVOCABLY_ACCEPTED_NO_CONFLICT').label).toContain(
      'irrevocablemente',
    );
    expect(describeClaimWindowReason('WITHIN_8_DAY_CLAIM_WINDOW').label).toContain('8 días');
    expect(describeClaimWindowReason('CLAIMED_WITHIN_8_DAYS').label).toContain('Reclamada');
    expect(describeClaimWindowReason('NON_APPLICABLE_DOCUMENT_TYPE').label).toContain('DTE 61/34');
    expect(describeClaimWindowReason('RCV_SNAPSHOT_MISSING').label).toContain('nunca falso clean');
    expect(describeClaimWindowReason('RCV_SNAPSHOT_INCOMPLETE').label).toContain('incompleto');
    expect(describeClaimWindowReason('RCV_SNAPSHOT_EXPIRED').label).toContain('expirado');
    expect(describeClaimWindowReason('SII_RECEIPT_TIMESTAMP_MISSING').label).toContain(
      'recepción SII',
    );
    expect(describeClaimWindowReason('NO_ASSESSMENT').label).toContain('Sin evaluación Control #4');
  });

  it('summarizes Control #4 KPI categories cleanly without double-counting inoponible conflicts', () => {
    const summary = summarizeClaimWindowItems([
      makeClaimWindowItem(),
      makeClaimWindowItem({
        obligationId: 'obl-urgent',
        folio: '4010',
        daysElapsed: 6.5,
        daysRemaining: 1.5,
        irrevocablyAccepted: false,
        isCeded: false,
        linkedCreditNoteCount: 0,
        latestAssessment: {
          id: 'ass-urgent',
          result: 'exception',
          reasonCode: 'CLAIM_WINDOW_EXPIRING_URGENT',
          summary: 'Expires in 1.5 days.',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T18:00:00.000Z',
        },
      }),
      makeClaimWindowItem({
        obligationId: 'obl-irrev-clean',
        folio: '4001',
        irrevocablyAccepted: true,
        isCeded: false,
        linkedCreditNoteCount: 0,
        latestAssessment: {
          id: 'ass-irrev',
          result: 'clean',
          reasonCode: 'IRREVOCABLY_ACCEPTED_NO_CONFLICT',
          summary: 'Irrevocably accepted with no conflict.',
          cleanValidUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T18:00:00.000Z',
        },
      }),
      makeClaimWindowItem({
        obligationId: 'obl-within',
        folio: '4011',
        daysElapsed: 2,
        daysRemaining: 6,
        irrevocablyAccepted: false,
        isCeded: false,
        linkedCreditNoteCount: 0,
        latestAssessment: {
          id: 'ass-within',
          result: 'clean',
          reasonCode: 'WITHIN_8_DAY_CLAIM_WINDOW',
          summary: 'Within 8-day window.',
          cleanValidUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T18:00:00.000Z',
        },
      }),
      makeClaimWindowItem({
        obligationId: 'obl-claimed',
        folio: '4012',
        daysElapsed: 3,
        daysRemaining: 5,
        irrevocablyAccepted: false,
        isCeded: false,
        linkedCreditNoteCount: 0,
        latestAssessment: {
          id: 'ass-claimed',
          result: 'clean',
          reasonCode: 'CLAIMED_WITHIN_8_DAYS',
          summary: 'Claimed in SII within 8 days.',
          cleanValidUntil: '2026-12-27T12:00:00.000Z',
          recordedAt: '2026-12-26T18:00:00.000Z',
        },
      }),
      makeClaimWindowItem({
        obligationId: 'obl-nc',
        folio: '801',
        documentType: 'dte_61',
        irrevocablyAccepted: false,
        isCeded: false,
        linkedCreditNoteCount: 0,
        latestAssessment: {
          id: 'ass-nc',
          result: 'not_applicable',
          reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
          summary: 'Not applicable.',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T18:00:00.000Z',
        },
      }),
      makeClaimWindowItem({
        obligationId: 'obl-missing',
        folio: '4013',
        irrevocablyAccepted: false,
        isCeded: false,
        linkedCreditNoteCount: 0,
        latestAssessment: {
          id: 'ass-missing',
          result: 'missing_evidence',
          reasonCode: 'RCV_SNAPSHOT_MISSING',
          summary: 'Missing RCV snapshot.',
          cleanValidUntil: null,
          recordedAt: '2026-12-26T18:00:00.000Z',
        },
      }),
      makeClaimWindowItem({
        obligationId: 'obl-null',
        folio: '4014',
        irrevocablyAccepted: false,
        isCeded: false,
        linkedCreditNoteCount: 0,
        latestAssessment: null,
      }),
    ]);

    expect(summary).toEqual({
      inoponibleCreditNotes: 1,
      expiringUrgent: 1,
      irrevocablyAccepted: 1,
      withinWindow: 2,
      claimedInWindow: 1,
      notApplicable: 1,
      missingEvidence: 2,
      clean: 3,
      exceptions: 2,
    });
  });

  it('calls GET /api/claim-window and POST /api/claim-window/scan with exact query and body', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 1,
            latestRcvSnapshot: null,
            items: [makeClaimWindowItem()],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 0,
            latestRcvSnapshot: null,
            items: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            scannedCount: 7,
            exceptionCount: 1,
            cleanCount: 5,
            missingEvidenceCount: 0,
            notApplicableCount: 1,
            results: [
              {
                obligationId: 'obl-4002',
                folio: '4002',
                result: 'exception',
                reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
                daysRemaining: 0,
                irrevocablyAccepted: true,
                cleanValidUntil: null,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            scannedCount: 7,
            exceptionCount: 1,
            cleanCount: 5,
            missingEvidenceCount: 0,
            notApplicableCount: 1,
            results: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const exceptions = await fetchClaimWindow('exceptions');
    expect(exceptions.count).toBe(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/claim-window?results=exception,missing_evidence',
      { credentials: 'include' },
    );

    await fetchClaimWindow('all');
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/claim-window', {
      credentials: 'include',
    });

    const scanned = await scanClaimWindow(3);
    expect(scanned.scannedCount).toBe(7);
    expect(scanned.exceptionCount).toBe(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/api/claim-window/scan',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ urgentThresholdDays: 3 }),
      }),
    );

    await scanClaimWindow();
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      '/api/claim-window/scan',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({}),
      }),
    );
  });
});

describe('Credential Vault (lock policy) Schemas & API Client', () => {
  const sampleCred = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    provider: 'banco_chile',
    label: 'Banco de Chile Prod',
    status: 'active' as const,
    createdBy: 'cfo@grupoandino.cl',
    createdAt: '2026-12-26T18:00:00.000Z',
    updatedAt: '2026-12-26T18:05:00.000Z',
    lock: {
      credentialId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      seq: 3,
      lastEventKind: 'widen_requested' as const,
      policy: {
        hosts: ['api.bancochile.cl'],
        operations: ['statements:read'],
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
      revoked: false,
      pendingWidenSeq: 3,
    },
  };

  it('validates VaultCredentialMetadataSchema and rejects invalid lock event kinds', () => {
    expect(VaultCredentialMetadataSchema.parse(sampleCred).lock.seq).toBe(3);
    expect(
      VaultCredentialListResponseSchema.parse({ count: 1, credentials: [sampleCred] })
        .credentials,
    ).toHaveLength(1);
    expect(
      VaultCredentialMetadataSchema.safeParse({
        ...sampleCred,
        lock: { ...sampleCred.lock, lastEventKind: 'magic_unlock' },
      }).success,
    ).toBe(false);
    expect(parseCommaSeparatedList('api.bancochile.cl, oauth.bancochile.cl, api.bancochile.cl')).toEqual([
      'api.bancochile.cl',
      'oauth.bancochile.cl',
    ]);
    expect(describeVaultError('VAULT_STALE_WIDEN_CAS')).toContain('CAS');
    expect(describeVaultError('VAULT_NOT_CONFIGURED')).toContain('503');
  });

  it('gracefully handles 503 VAULT_NOT_CONFIGURED and fetches metadata when configured', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, vaultConfigured: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'VAULT_NOT_CONFIGURED' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ count: 1, credentials: [sampleCred] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const health = await fetchServerHealth();
    expect(health?.vaultConfigured).toBe(false);

    const unconfigured = await fetchVaultCredentials();
    expect(unconfigured).toEqual({ configured: false, credentials: [] });

    const configured = await fetchVaultCredentials();
    expect(configured.configured).toBe(true);
    expect(configured.credentials).toHaveLength(1);
    expect(configured.credentials[0]?.provider).toBe('banco_chile');
  });

  it('invokes create, narrow, widen-request, widen-confirm (CAS), and revoke endpoints', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleCred), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...sampleCred, lock: { ...sampleCred.lock, seq: 4 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...sampleCred,
            lock: { ...sampleCred.lock, seq: 5, pendingWidenSeq: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'VAULT_STALE_WIDEN_CAS', detail: 'stale' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...sampleCred,
            status: 'revoked',
            lock: { ...sampleCred.lock, seq: 6, lastEventKind: 'revoked', revoked: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const created = await createVaultCredential({
      provider: 'banco_chile',
      label: 'Banco de Chile Prod',
      secretPayload: 'pem-body',
      policy: sampleCred.lock.policy,
    });
    expect(created.id).toBe(sampleCred.id);

    const narrowed = await narrowVaultCredential(sampleCred.id, {
      policy: sampleCred.lock.policy,
      reason: 'Narrow scope',
    });
    expect(narrowed.lock.seq).toBe(4);

    const reqWiden = await requestVaultWiden(sampleCred.id, {
      proposedPolicy: sampleCred.lock.policy,
      reason: 'Add OAuth host',
    });
    expect(reqWiden.lock.pendingWidenSeq).toBe(5);

    await expect(
      confirmVaultWiden(sampleCred.id, { baseSeq: 3 }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(409);
      expect(apiErr.code).toBe('VAULT_STALE_WIDEN_CAS');
      return true;
    });

    const revoked = await revokeVaultCredential(sampleCred.id, 'Rotate cert');
    expect(revoked.status).toBe('revoked');
    expect(revoked.lock.revoked).toBe(true);
  });

  it('aligns VAULT_PROVIDER_PRESETS exactly with live adapter manifests and operations', () => {
    const byProvider = new Map(VAULT_PROVIDER_PRESETS.map((p) => [p.value, p]));
    expect(Array.from(byProvider.keys())).toEqual(['banco_chile', 'sii_rcv_pull']);

    const bancoChile = byProvider.get('banco_chile');
    expect(bancoChile).toBeDefined();
    expect(bancoChile!.allowedHosts).toEqual([
      'api.bancochile.cl',
      'sandbox.api.bancochile.cl',
    ]);
    expect(parseCommaSeparatedList(bancoChile!.defaultHosts)).toEqual([
      'api.bancochile.cl',
      'sandbox.api.bancochile.cl',
    ]);
    expect(bancoChile!.operations).toEqual(['bank:pull_movements']);
    expect(parseCommaSeparatedList(bancoChile!.defaultOps)).toEqual([
      'bank:pull_movements',
    ]);

    const siiRcvPull = byProvider.get('sii_rcv_pull');
    expect(siiRcvPull).toBeDefined();
    expect(siiRcvPull!.allowedHosts).toEqual([
      'www.sii.cl',
      'www4.sii.cl',
      'palena.sii.cl',
      'maulin.sii.cl',
    ]);
    expect(parseCommaSeparatedList(siiRcvPull!.defaultHosts)).toEqual([
      'www.sii.cl',
      'www4.sii.cl',
      'palena.sii.cl',
      'maulin.sii.cl',
    ]);
    expect(siiRcvPull!.operations).toEqual(['sii:pull_rcv']);
    expect(parseCommaSeparatedList(siiRcvPull!.defaultOps)).toEqual([
      'sii:pull_rcv',
    ]);

    // Guard against legacy drifted hosts/provider IDs that fail manifest checks
    expect(byProvider.has('sii_rcv')).toBe(false);
    expect(byProvider.has('sii_rpetc')).toBe(false);
    for (const preset of VAULT_PROVIDER_PRESETS) {
      expect(preset.allowedHosts).not.toContain('oauth.bancochile.cl');
      expect(preset.allowedHosts).not.toContain('zeus.sii.cl');
    }
  });
});

describe('Idempotent Human Decision Retries & Derived Exception-First Filter', () => {
  it('generates a deterministic idempotencyKey with zero Date.now() drift across retries', async () => {
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1_700_000_000_000)
      .mockReturnValueOnce(1_700_000_060_000);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'GATEWAY_TIMEOUT' }), {
          status: 504,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'dec-1', recordedAt: '2026-12-27T00:00:00.000Z' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const input = {
      obligationId: '11111111-1111-4111-8111-111111111111',
      expectedAssessmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      action: 'redirect_to_cessionaire' as const,
      rationale: 'Cedida en RPETC a Factoring Austral S.A.',
    };

    const expectedKey = buildDecisionIdempotencyKey(input);
    expect(expectedKey).toBe(
      'ui-11111111-1111-4111-8111-111111111111-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa-redirect_to_cessionaire',
    );
    expect(expectedKey.length).toBeGreaterThanOrEqual(4);
    expect(expectedKey.length).toBeLessThanOrEqual(200);

    // First attempt fails (e.g. timeout), second attempt retries the same user intent
    await expect(submitHumanDecision(input)).rejects.toBeInstanceOf(ApiError);
    await expect(submitHumanDecision(input)).resolves.toEqual({
      id: 'dec-1',
      recordedAt: '2026-12-27T00:00:00.000Z',
    });

    expect(nowSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body1 = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      idempotencyKey: string;
    };
    const body2 = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      idempotencyKey: string;
    };
    expect(body1.idempotencyKey).toBe(expectedKey);
    expect(body2.idempotencyKey).toBe(expectedKey);
    expect(body1.idempotencyKey).toBe(body2.idempotencyKey);

    // Changing action, assessment, or obligation changes the deterministic key
    expect(
      buildDecisionIdempotencyKey({ ...input, action: 'hold_payment' }),
    ).not.toBe(expectedKey);
    expect(
      buildDecisionIdempotencyKey({
        ...input,
        expectedAssessmentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
    ).not.toBe(expectedKey);
    expect(
      buildDecisionIdempotencyKey({
        ...input,
        obligationId: '22222222-2222-4222-8222-222222222222',
      }),
    ).not.toBe(expectedKey);
  });

  it('respects an explicit idempotencyKey and falls back to deterministic key when blank', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'dec-explicit' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'dec-blank' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const base = {
      obligationId: '11111111-1111-4111-8111-111111111111',
      expectedAssessmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      action: 'approve_for_payment' as const,
      rationale: 'Aprobado tras validar snapshot complete',
    };

    await submitHumanDecision({ ...base, idempotencyKey: '  custom-intent-key-42  ' });
    await submitHumanDecision({ ...base, idempotencyKey: '   ' });

    const body1 = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      idempotencyKey: string;
    };
    const body2 = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      idempotencyKey: string;
    };
    expect(body1.idempotencyKey).toBe('custom-intent-key-42');
    expect(body2.idempotencyKey).toBe(buildDecisionIdempotencyKey(base));
  });

  it('derives exception-first items matching server results=exception,missing_evidence semantics', () => {
    const sample = [
      { id: 'exc', latestAssessment: { result: 'exception' as const } },
      { id: 'miss', latestAssessment: { result: 'missing_evidence' as const } },
      { id: 'none', latestAssessment: null },
      { id: 'clean', latestAssessment: { result: 'clean' as const } },
      { id: 'na', latestAssessment: { result: 'not_applicable' as const } },
    ];

    expect(sample.filter(isExceptionOrMissingEvidence).map((x) => x.id)).toEqual([
      'exc',
      'miss',
      'none',
    ]);
  });

  it('attaches X-Cotejo-Expected-Entity and X-Cotejo-Expected-Rut headers to all domain helpers (including policies, ingest, keys, scans, and vault)', async () => {
    setActiveEntityGuardScope({
      tenantId: '11111111-1111-4111-8111-111111111111',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      rut: '76.111.111-1',
    });

    const sampleRule = {
      id: '33333333-3333-4333-8333-333333333333',
      ruleKey: 'rule-guard-test',
      version: 1,
      mode: 'shadow',
      shadowMatches: 0,
      shadowConflicts: 0,
      definition: {
        recommendedAction: 'hold_payment',
        rationaleTemplate: 'Retener para revisión manual',
      },
      lastEventType: 'created',
      lastActorId: 'owner@test.cl',
      recordedAt: '2026-04-15T12:00:00.000Z',
    };
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/transition')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ...sampleRule,
              mode: 'enforce',
              reason: 'promoted_after_shadow',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      if (url.includes('/shadow-outcome') || url === '/api/policies') {
        return Promise.resolve(
          new Response(JSON.stringify(sampleRule), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      if (url.startsWith('/api/policies?')) {
        return Promise.resolve(
          new Response(JSON.stringify({ count: 1, policies: [sampleRule] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      if (url === '/api/ingest/rcv') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ingestedCount: 0,
              snapshotStatus: 'complete',
              warnings: [],
              payloadSha256: 'abc',
              results: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      if (url === '/api/duplicates/scan') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              windowDays: 30,
              scannedCount: 0,
              exceptionCount: 0,
              cleanCount: 0,
              missingEvidenceCount: 0,
              notApplicableCount: 0,
              results: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      if (url === '/api/claim-window/scan') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              scannedCount: 0,
              exceptionCount: 0,
              cleanCount: 0,
              missingEvidenceCount: 0,
              notApplicableCount: 0,
              results: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      if (url === '/api/vault/credentials') {
        return Promise.resolve(
          new Response(JSON.stringify({ count: 0, credentials: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ count: 0, apiKeys: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      await fetchPolicies(true);
      await createPolicy({
        ruleKey: 'rule-guard-test',
        definition: {
          recommendedAction: 'hold_payment',
          rationaleTemplate: 'Retener para revisión manual',
        },
      });
      await recordPolicyShadowOutcome('rule-guard-test', true);
      await transitionPolicyMode('rule-guard-test', 'enforce');
      await ingestRcv({ csv: 'Tipo Doc;RUT Proveedor;Folio\n' });
      await fetchMcpApiKeys();
      await scanDuplicates();
      await scanClaimWindow();
      await fetchVaultCredentials();

      expect(fetchMock).toHaveBeenCalledTimes(9);
      for (const call of fetchMock.mock.calls) {
        const init = call[1] as { headers?: Record<string, string> } | undefined;
        expect(init?.headers?.['x-cotejo-expected-entity']).toBe(
          '11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',
        );
        expect(init?.headers?.['x-cotejo-expected-rut']).toBe('76.111.111-1');
      }
    } finally {
      setActiveEntityGuardScope(null);
    }
  });
});
