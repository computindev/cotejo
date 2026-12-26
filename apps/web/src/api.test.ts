import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  AuditPackSchema,
  DraftVerifyResponseSchema,
  IngestRcvResponseSchema,
  IngestRpetcResponseSchema,
  PaymentBatchBlockedSchema,
  PolicyListResponseSchema,
  PolicyRuleSchema,
  PolicyTransitionResponseSchema,
  QueueResponseSchema,
  SessionResponseSchema,
  classifyBlockedReason,
  createPolicy,
  describePolicyReason,
  exportPaymentBatch,
  fetchObligationAudit,
  fetchPolicies,
  fetchSession,
  isUnauthenticatedError,
  matchPoliciesForItem,
  normalizeRutClient,
  recordPolicyShadowOutcome,
  signInWithEmail,
  signOut,
  switchActiveEntity,
  transitionPolicyMode,
  type PolicyRule,
  type QueueItem,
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

describe('Ingest & Draft schemas', () => {
  it('validates RCV, RPETC, and draft verification responses', () => {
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

    const draft = DraftVerifyResponseSchema.parse({
      valid: true,
      draft: {
        obligationId: 'obl-1',
        expectedAssessmentId: 'ass-1',
        proposedAction: 'redirect_to_cessionaire',
        rationale: 'Cesión verificada en RPETC',
        agentLabel: 'claude-desktop',
        expiresAtEpochMs: 1798300000000,
      },
    });
    expect(draft.draft.proposedAction).toBe('redirect_to_cessionaire');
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
    expect(updated?.activeScope.legalName).toBe('Andino Inmobiliaria Ltda');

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
