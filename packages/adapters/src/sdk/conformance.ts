import crypto from 'node:crypto';
import {
  OPEN_SDK_SCHEMA_VERSION,
  OpenDraftProposalRequestSchema,
  OpenReadControlRequestSchema,
  OpenReadControlResponseSchema,
  assertSdkOperationAllowed,
  buildOpenDraftProposal,
  evaluateOpenReadControl,
  verifyOpenReceipt,
  verifyOperatorAuthorization,
  type OpenDraftProposalRequest,
  type OpenDraftProposalResponse,
  type OpenDraftTokenIssuer,
  type OpenReadControlRequest,
  type OpenReadControlResponse,
  type OpenReceiptVerifyRequest,
  type OpenReceiptVerifyResponse,
  type OperatorAuthorityRegistry,
  type OperatorAuthorizationCheckCode,
  type OperatorAuthorizationToken,
} from './contracts.js';
import {
  CASHFLOW_DELAY_7D_TEMPLATE_V1,
  activateTemplateOnSyntheticData,
  evaluateDeclarativeCashflowTemplate,
  type CashflowDelayEvaluationInput,
  type CashflowDelayEvaluationResult,
  type DeclarativeTemplate,
  type SyntheticDryRunReceipt,
} from './templates.js';

export interface ErpIntegratorDriver {
  readonly integratorId: string;
  readonly integratorName: string;
  readonly operatorId: string;
  evaluateControl(input: {
    readonly authorization: OperatorAuthorizationToken;
    readonly request: OpenReadControlRequest;
    readonly evaluatedAt: string;
  }):
    | { readonly ok: true; readonly response: OpenReadControlResponse }
    | { readonly ok: false; readonly code: OperatorAuthorizationCheckCode | string; readonly message: string };
  proposeDraft(input: {
    readonly authorization: OperatorAuthorizationToken;
    readonly request: OpenDraftProposalRequest;
    readonly signer:
      | { readonly draftSigningSecret: string }
      | { readonly issuer: OpenDraftTokenIssuer };
    readonly evaluatedAt: string;
  }):
    | { readonly ok: true; readonly response: OpenDraftProposalResponse }
    | { readonly ok: false; readonly code: OperatorAuthorizationCheckCode | string; readonly message: string };
  verifyReceipt(input: {
    readonly request: OpenReceiptVerifyRequest;
  }): OpenReceiptVerifyResponse;
  evaluateTemplate(input: {
    readonly authorization: OperatorAuthorizationToken;
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly template: DeclarativeTemplate;
    readonly evaluationInput: CashflowDelayEvaluationInput;
    readonly syntheticDryRunReceipt?: SyntheticDryRunReceipt | null;
    readonly evaluatedAt: string;
  }):
    | { readonly ok: true; readonly result: CashflowDelayEvaluationResult }
    | { readonly ok: false; readonly code: OperatorAuthorizationCheckCode | string; readonly message: string };
}

/**
 * Independent Reference Implementation #1 ("ERP Andino"):
 * Maps an internal tabular ledger row model onto the open Cotejo SDK contracts without
 * touching any private Cotejo internals or holding taxpayer credentials.
 */
export function createErpAndinoIntegrator(config: {
  readonly operatorId: string;
  readonly trustedAuthorities: OperatorAuthorityRegistry;
  readonly activationSecret?: string;
}): ErpIntegratorDriver {
  if (config.activationSecret !== undefined && config.activationSecret.length < 16) {
    throw new Error('INVALID_ACTIVATION_SECRET: expected secret of at least 16 characters');
  }
  const integratorId = 'erp-andino-tabular-v1';
  const pinnedAuthorities = structuredClone(config.trustedAuthorities);
  const pinnedActivationSecret = config.activationSecret;

  return {
    integratorId,
    integratorName: 'ERP Andino (Tabular Ledger Adapter)',
    operatorId: config.operatorId,

    evaluateControl({ authorization, request, evaluatedAt }) {
      const parsedReq = OpenReadControlRequestSchema.safeParse(request);
      if (!parsedReq.success) {
        return {
          ok: false,
          code: 'INVALID_CONTROL_REQUEST',
          message: 'Open read control request failed strict runtime validation',
        };
      }
      const req = parsedReq.data;
      const auth = verifyOperatorAuthorization({
        token: authorization,
        trustedAuthorities: pinnedAuthorities,
        expectedOperatorId: config.operatorId,
        expectedIntegratorId: integratorId,
        expectedTenantId: req.obligation.tenantId,
        expectedLegalEntityId: req.obligation.legalEntityId,
        requiredScope: 'sdk:read_control',
        evaluatedAt,
      });
      if (!auth.ok) return auth;

      // ERP Andino maps via tabular row projection before invoking the open contract
      const tabularProjection: OpenReadControlRequest = {
        schemaVersion: OPEN_SDK_SCHEMA_VERSION,
        controlKey: req.controlKey,
        ruleVersion: req.ruleVersion,
        asOfRecordedAt: req.asOfRecordedAt,
        ...(req.evaluatedAt !== undefined ? { evaluatedAt: req.evaluatedAt } : {}),
        obligation: structuredClone(req.obligation),
        snapshots: req.snapshots.map((row) => ({ ...row })),
        cessions: req.cessions.map((row) => ({ ...row })),
        ...(req.priorDecisions !== undefined
          ? { priorDecisions: req.priorDecisions.map((row) => ({ ...row })) }
          : {}),
      };
      return { ok: true, response: evaluateOpenReadControl(tabularProjection) };
    },

    proposeDraft({ authorization, request, signer, evaluatedAt }) {
      const parsedReq = OpenDraftProposalRequestSchema.safeParse(request);
      if (!parsedReq.success) {
        return {
          ok: false,
          code: 'INVALID_DRAFT_REQUEST',
          message: 'Draft proposal request failed strict runtime validation',
        };
      }
      const req = parsedReq.data;
      const auth = verifyOperatorAuthorization({
        token: authorization,
        trustedAuthorities: pinnedAuthorities,
        expectedOperatorId: config.operatorId,
        expectedIntegratorId: integratorId,
        expectedTenantId: req.tenantId,
        expectedLegalEntityId: req.legalEntityId,
        requiredScope: 'sdk:propose_draft',
        evaluatedAt,
      });
      if (!auth.ok) return auth;

      return { ok: true, response: buildOpenDraftProposal(structuredClone(req), signer) };
    },

    verifyReceipt({ request }) {
      return verifyOpenReceipt(structuredClone(request));
    },

    evaluateTemplate({
      authorization,
      tenantId,
      legalEntityId,
      template,
      evaluationInput,
      syntheticDryRunReceipt,
      evaluatedAt,
    }) {
      const auth = verifyOperatorAuthorization({
        token: authorization,
        trustedAuthorities: pinnedAuthorities,
        expectedOperatorId: config.operatorId,
        expectedIntegratorId: integratorId,
        expectedTenantId: tenantId,
        expectedLegalEntityId: legalEntityId,
        requiredScope: 'sdk:evaluate_template',
        evaluatedAt,
      });
      if (!auth.ok) return auth;

      return evaluateDeclarativeCashflowTemplate(
        structuredClone(template),
        structuredClone(evaluationInput),
        {
          ...(syntheticDryRunReceipt !== undefined ? { syntheticDryRunReceipt } : {}),
          ...(pinnedActivationSecret !== undefined ? { activationSecret: pinnedActivationSecret } : {}),
        },
      );
    },
  };
}

/**
 * Independent Reference Implementation #2 ("ERP Pacífico"):
 * Uses an independent voucher-stream normalization pipeline (reversing snapshot/cession
 * arrival order internally to prove order-independence) while conforming strictly to the
 * same published TypeScript/Zod open SDK contracts.
 */
export function createErpPacificoIntegrator(config: {
  readonly operatorId: string;
  readonly trustedAuthorities: OperatorAuthorityRegistry;
  readonly activationSecret?: string;
}): ErpIntegratorDriver {
  if (config.activationSecret !== undefined && config.activationSecret.length < 16) {
    throw new Error('INVALID_ACTIVATION_SECRET: expected secret of at least 16 characters');
  }
  const integratorId = 'erp-pacifico-voucher-v1';
  const pinnedAuthorities = structuredClone(config.trustedAuthorities);
  const pinnedActivationSecret = config.activationSecret;

  return {
    integratorId,
    integratorName: 'ERP Pacífico (Event-Sourced Voucher Adapter)',
    operatorId: config.operatorId,

    evaluateControl({ authorization, request, evaluatedAt }) {
      const parsedReq = OpenReadControlRequestSchema.safeParse(request);
      if (!parsedReq.success) {
        return {
          ok: false,
          code: 'INVALID_CONTROL_REQUEST',
          message: 'Open read control request failed strict runtime validation',
        };
      }
      const req = parsedReq.data;
      const auth = verifyOperatorAuthorization({
        token: authorization,
        trustedAuthorities: pinnedAuthorities,
        expectedOperatorId: config.operatorId,
        expectedIntegratorId: integratorId,
        expectedTenantId: req.obligation.tenantId,
        expectedLegalEntityId: req.obligation.legalEntityId,
        requiredScope: 'sdk:read_control',
        evaluatedAt,
      });
      if (!auth.ok) return auth;

      // ERP Pacífico ingests vouchers in reverse arrival order to verify deterministic parity
      const voucherNormalized: OpenReadControlRequest = {
        schemaVersion: OPEN_SDK_SCHEMA_VERSION,
        controlKey: req.controlKey,
        ruleVersion: req.ruleVersion,
        asOfRecordedAt: req.asOfRecordedAt,
        ...(req.evaluatedAt !== undefined ? { evaluatedAt: req.evaluatedAt } : {}),
        obligation: structuredClone(req.obligation),
        snapshots: [...req.snapshots].reverse().map((s) => ({ ...s })),
        cessions: [...req.cessions].reverse().map((c) => ({ ...c })),
        ...(req.priorDecisions !== undefined
          ? { priorDecisions: [...req.priorDecisions].reverse().map((d) => ({ ...d })) }
          : {}),
      };
      return { ok: true, response: evaluateOpenReadControl(voucherNormalized) };
    },

    proposeDraft({ authorization, request, signer, evaluatedAt }) {
      const parsedReq = OpenDraftProposalRequestSchema.safeParse(request);
      if (!parsedReq.success) {
        return {
          ok: false,
          code: 'INVALID_DRAFT_REQUEST',
          message: 'Draft proposal request failed strict runtime validation',
        };
      }
      const req = parsedReq.data;
      const auth = verifyOperatorAuthorization({
        token: authorization,
        trustedAuthorities: pinnedAuthorities,
        expectedOperatorId: config.operatorId,
        expectedIntegratorId: integratorId,
        expectedTenantId: req.tenantId,
        expectedLegalEntityId: req.legalEntityId,
        requiredScope: 'sdk:propose_draft',
        evaluatedAt,
      });
      if (!auth.ok) return auth;

      return { ok: true, response: buildOpenDraftProposal(structuredClone(req), signer) };
    },

    verifyReceipt({ request }) {
      return verifyOpenReceipt(structuredClone(request));
    },

    evaluateTemplate({
      authorization,
      tenantId,
      legalEntityId,
      template,
      evaluationInput,
      syntheticDryRunReceipt,
      evaluatedAt,
    }) {
      const auth = verifyOperatorAuthorization({
        token: authorization,
        trustedAuthorities: pinnedAuthorities,
        expectedOperatorId: config.operatorId,
        expectedIntegratorId: integratorId,
        expectedTenantId: tenantId,
        expectedLegalEntityId: legalEntityId,
        requiredScope: 'sdk:evaluate_template',
        evaluatedAt,
      });
      if (!auth.ok) return auth;

      return evaluateDeclarativeCashflowTemplate(
        structuredClone(template),
        structuredClone(evaluationInput),
        {
          ...(syntheticDryRunReceipt !== undefined ? { syntheticDryRunReceipt } : {}),
          ...(pinnedActivationSecret !== undefined ? { activationSecret: pinnedActivationSecret } : {}),
        },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Dual-Integrator Conformance Suite & Fail-Closed Third-Party Catalog Gate
// ---------------------------------------------------------------------------

export interface DualIntegratorConformanceInput {
  readonly sourceIntegrator: ErpIntegratorDriver;
  readonly destinationIntegrator: ErpIntegratorDriver;
  readonly sourceAuthorization: OperatorAuthorizationToken;
  readonly destinationAuthorization: OperatorAuthorizationToken;
  readonly foreignEntityAuthorization: OperatorAuthorizationToken;
  readonly controlRequest: OpenReadControlRequest;
  readonly cashflowInput: CashflowDelayEvaluationInput;
  readonly receiptRequest: OpenReceiptVerifyRequest;
  readonly evaluatedAt: string;
  readonly activationSecret?: string;
}

export interface DualIntegratorConformanceReport {
  readonly passed: boolean;
  readonly integratorIds: readonly [string, string];
  readonly operatorSwitch: {
    readonly fromOperatorId: string;
    readonly toOperatorId: string;
    readonly sourceTokenRejectedAtDestination: boolean;
    readonly sourceTokenRejectCode: string | null;
    readonly destinationAuthorizedSucceeded: boolean;
  };
  readonly isolation: {
    readonly crossEntityRejectedAtSource: boolean;
    readonly crossEntityRejectCode: string | null;
  };
  readonly parity: {
    readonly controlCanonicalDigestMatched: boolean;
    readonly sourceControlDigest: string | null;
    readonly destinationControlDigest: string | null;
    readonly templateCanonicalDigestMatched: boolean;
    readonly sourceTemplateDigest: string | null;
    readonly destinationTemplateDigest: string | null;
    readonly receiptVerificationMatched: boolean;
  };
  readonly safety: {
    readonly arbitraryCodeRejected: boolean;
    readonly bindingSdkActionsBlocked: boolean;
    readonly syntheticFirstActivationEnforced: boolean;
  };
  readonly blockingReasons: readonly string[];
  readonly thirdPartyCatalogOpen: boolean;
}

export interface ThirdPartyCatalogGateInput {
  readonly distinctIntegratorCount: number;
  readonly controlCanonicalDigestMatched: boolean;
  readonly templateCanonicalDigestMatched: boolean;
  readonly receiptVerificationMatched: boolean;
  readonly sourceTokenRejectedAtDestination: boolean;
  readonly destinationAuthorizedSucceeded: boolean;
  readonly crossEntityRejectedAtSource: boolean;
  readonly arbitraryCodeRejected: boolean;
  readonly bindingSdkActionsBlocked: boolean;
  readonly syntheticFirstActivationEnforced: boolean;
}

/**
 * Fail-closed gate controlling whether the third-party catalog may open.
 * Remains strictly CLOSED (`thirdPartyCatalogOpen: false`) if portability,
 * destination reauthorization, isolation, or safety fails on any check.
 */
export function evaluateThirdPartyCatalogGate(input: ThirdPartyCatalogGateInput): {
  readonly thirdPartyCatalogOpen: boolean;
  readonly code: 'THIRD_PARTY_CATALOG_ELIGIBLE' | 'THIRD_PARTY_CATALOG_CLOSED';
  readonly blockingReasons: readonly string[];
} {
  const blockingReasons: string[] = [];
  if (input.distinctIntegratorCount < 2) {
    blockingReasons.push('REQUIRES_TWO_INDEPENDENT_INTEGRATORS');
  }
  if (!input.controlCanonicalDigestMatched) {
    blockingReasons.push('CONTROL_PORTABILITY_DIVERGENCE');
  }
  if (!input.templateCanonicalDigestMatched) {
    blockingReasons.push('TEMPLATE_PORTABILITY_DIVERGENCE');
  }
  if (!input.receiptVerificationMatched) {
    blockingReasons.push('RECEIPT_VERIFICATION_DIVERGENCE');
  }
  if (!input.sourceTokenRejectedAtDestination || !input.destinationAuthorizedSucceeded) {
    blockingReasons.push('DESTINATION_REAUTHORIZATION_FAILED');
  }
  if (!input.crossEntityRejectedAtSource) {
    blockingReasons.push('CROSS_ENTITY_ISOLATION_FAILED');
  }
  if (!input.arbitraryCodeRejected) {
    blockingReasons.push('ARBITRARY_CODE_GUARD_FAILED');
  }
  if (!input.bindingSdkActionsBlocked) {
    blockingReasons.push('BINDING_SDK_ACTION_GUARD_FAILED');
  }
  if (!input.syntheticFirstActivationEnforced) {
    blockingReasons.push('SYNTHETIC_FIRST_ACTIVATION_FAILED');
  }

  const open = blockingReasons.length === 0;
  return {
    thirdPartyCatalogOpen: open,
    code: open ? 'THIRD_PARTY_CATALOG_ELIGIBLE' : 'THIRD_PARTY_CATALOG_CLOSED',
    blockingReasons,
  };
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonStringify(v)}`)
    .join(',')}}`;
}

export function runDualIntegratorConformance(
  input: DualIntegratorConformanceInput,
): DualIntegratorConformanceReport {
  const {
    sourceIntegrator,
    destinationIntegrator,
    sourceAuthorization,
    destinationAuthorization,
    foreignEntityAuthorization,
    controlRequest,
    cashflowInput,
    receiptRequest,
    evaluatedAt,
    activationSecret,
  } = input;

  // 1. Evaluate open control on Source ERP & Destination ERP (with explicit destination auth)
  const srcControl = sourceIntegrator.evaluateControl({
    authorization: sourceAuthorization,
    request: controlRequest,
    evaluatedAt,
  });
  const dstControl = destinationIntegrator.evaluateControl({
    authorization: destinationAuthorization,
    request: controlRequest,
    evaluatedAt,
  });

  // 2. Switching operator MUST reject source token at destination (require new authorization)
  const reusedSourceTokenAtDst = destinationIntegrator.evaluateControl({
    authorization: sourceAuthorization,
    request: controlRequest,
    evaluatedAt,
  });
  const sourceTokenRejectedAtDestination = !reusedSourceTokenAtDst.ok;
  const sourceTokenRejectCode = reusedSourceTokenAtDst.ok ? null : reusedSourceTokenAtDst.code;

  // 3. Cross-entity isolation: foreign entity token MUST fail closed
  const crossEntityAttempt = sourceIntegrator.evaluateControl({
    authorization: foreignEntityAuthorization,
    request: controlRequest,
    evaluatedAt,
  });
  const crossEntityRejectedAtSource =
    !crossEntityAttempt.ok && crossEntityAttempt.code === 'CROSS_ENTITY_ISOLATION_VIOLATION';
  const crossEntityRejectCode = crossEntityAttempt.ok ? null : crossEntityAttempt.code;

  // 4. Template parity across both ERPs + synthetic-first activation check on BOTH drivers
  const srcProdWithoutSynthetic = sourceIntegrator.evaluateTemplate({
    authorization: sourceAuthorization,
    tenantId: controlRequest.obligation.tenantId,
    legalEntityId: controlRequest.obligation.legalEntityId,
    template: CASHFLOW_DELAY_7D_TEMPLATE_V1,
    evaluationInput: { ...cashflowInput, datasetKind: 'production' },
    evaluatedAt,
  });
  const dstProdWithoutSynthetic = destinationIntegrator.evaluateTemplate({
    authorization: destinationAuthorization,
    tenantId: controlRequest.obligation.tenantId,
    legalEntityId: controlRequest.obligation.legalEntityId,
    template: CASHFLOW_DELAY_7D_TEMPLATE_V1,
    evaluationInput: { ...cashflowInput, datasetKind: 'production' },
    evaluatedAt,
  });
  const syntheticFirstActivationEnforced =
    !srcProdWithoutSynthetic.ok &&
    srcProdWithoutSynthetic.code === 'SYNTHETIC_ACTIVATION_REQUIRED' &&
    !dstProdWithoutSynthetic.ok &&
    dstProdWithoutSynthetic.code === 'SYNTHETIC_ACTIVATION_REQUIRED';

  const syntheticActivation = activateTemplateOnSyntheticData(
    CASHFLOW_DELAY_7D_TEMPLATE_V1,
    { ...cashflowInput, datasetKind: 'synthetic' },
    evaluatedAt,
    activationSecret !== undefined ? { activationSecret } : undefined,
  );
  // After synthetic activation, verify BOTH drivers succeed on production-labeled evaluation
  // with the authentic activation receipt and produce identical canonical output digests
  const srcTpl = sourceIntegrator.evaluateTemplate({
    authorization: sourceAuthorization,
    tenantId: controlRequest.obligation.tenantId,
    legalEntityId: controlRequest.obligation.legalEntityId,
    template: CASHFLOW_DELAY_7D_TEMPLATE_V1,
    evaluationInput: { ...cashflowInput, datasetKind: 'production' },
    syntheticDryRunReceipt: syntheticActivation.ok ? syntheticActivation.receipt : null,
    evaluatedAt,
  });
  const dstTpl = destinationIntegrator.evaluateTemplate({
    authorization: destinationAuthorization,
    tenantId: controlRequest.obligation.tenantId,
    legalEntityId: controlRequest.obligation.legalEntityId,
    template: CASHFLOW_DELAY_7D_TEMPLATE_V1,
    evaluationInput: { ...cashflowInput, datasetKind: 'production' },
    syntheticDryRunReceipt: syntheticActivation.ok ? syntheticActivation.receipt : null,
    evaluatedAt,
  });

  // 5. Substantive receipt verification parity & offline authorization restrictions across BOTH ERPs
  const srcReceipt = sourceIntegrator.verifyReceipt({ request: receiptRequest });
  const dstReceipt = destinationIntegrator.verifyReceipt({ request: receiptRequest });
  const enforcesOfflineReceiptPolicy = (res: OpenReceiptVerifyResponse): boolean =>
    res.mayAuthorizePayment === false &&
    res.grantsSourceFileAccess === false &&
    res.report.localVerification.integrityValid === true &&
    res.report.localVerification.provenanceValid === true &&
    res.report.currencyVerification.mode === 'offline_unconfirmed' &&
    res.report.currencyVerification.status === 'unknown' &&
    res.report.authorization.mayUseAsCurrentEvidence === false &&
    res.report.authorization.mayAuthorizePayment === false &&
    res.report.authorization.grantsSourceFileAccess === false;
  const receiptVerificationMatched =
    enforcesOfflineReceiptPolicy(srcReceipt) &&
    enforcesOfflineReceiptPolicy(dstReceipt) &&
    canonicalJsonStringify(srcReceipt.report) === canonicalJsonStringify(dstReceipt.report);

  // 6. Safety guards: exercise BOTH integrator drivers directly against an arbitrary-code template
  const arbitraryCodeTemplate: DeclarativeTemplate = {
    ...CASHFLOW_DELAY_7D_TEMPLATE_V1,
    description: '() => process.exit(1)',
  };
  const srcCodeAttempt = sourceIntegrator.evaluateTemplate({
    authorization: sourceAuthorization,
    tenantId: controlRequest.obligation.tenantId,
    legalEntityId: controlRequest.obligation.legalEntityId,
    template: arbitraryCodeTemplate,
    evaluationInput: { ...cashflowInput, datasetKind: 'synthetic' },
    evaluatedAt,
  });
  const dstCodeAttempt = destinationIntegrator.evaluateTemplate({
    authorization: destinationAuthorization,
    tenantId: controlRequest.obligation.tenantId,
    legalEntityId: controlRequest.obligation.legalEntityId,
    template: arbitraryCodeTemplate,
    evaluationInput: { ...cashflowInput, datasetKind: 'synthetic' },
    evaluatedAt,
  });
  const arbitraryCodeRejected =
    !srcCodeAttempt.ok &&
    srcCodeAttempt.code === 'ARBITRARY_CODE_FORBIDDEN' &&
    !dstCodeAttempt.ok &&
    dstCodeAttempt.code === 'ARBITRARY_CODE_FORBIDDEN';

  const bindingSdkActionsBlocked =
    !assertSdkOperationAllowed('approve_for_payment').allowed &&
    !assertSdkOperationAllowed('execute_transfer').allowed &&
    !assertSdkOperationAllowed('change_bank_account').allowed;

  const verifyControlOutputDigest = (res: OpenReadControlResponse): boolean => {
    const parsed = OpenReadControlResponseSchema.safeParse(res);
    if (!parsed.success) return false;
    const { canonicalOutputSha256, ...body } = parsed.data;
    const recomputed = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          schemaVersion: body.schemaVersion,
          controlKey: body.controlKey,
          ruleVersion: body.ruleVersion,
          obligationId: body.obligationId,
          asOfRecordedAt: body.asOfRecordedAt,
          evaluatedAt: body.evaluatedAt,
          result: body.result,
          reasonCode: body.reasonCode,
          summary: body.summary,
          cleanValidUntil: body.cleanValidUntil,
          snapshotIds: body.snapshotIds,
          evidenceIds: body.evidenceIds,
          invalidatesPriorDecisionIds: body.invalidatesPriorDecisionIds,
          bindingDecisionCreated: body.bindingDecisionCreated,
          authorizesPayment: body.authorizesPayment,
        }),
        'utf8',
      )
      .digest('hex');
    return recomputed === canonicalOutputSha256;
  };

  const verifyTemplateOutputDigest = (res: CashflowDelayEvaluationResult): boolean => {
    if (res.observed.includesProjectedInflow !== false || res.projected.isObserved !== false) {
      return false;
    }
    const recomputed = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          templateId: res.templateId,
          templateVersion: res.templateVersion,
          templateDigestSha256: res.templateDigestSha256,
          datasetKind: res.datasetKind,
          asOfDate: res.asOfDate,
          observed: {
            snapshotId: res.observed.snapshotId,
            observedAt: res.observed.observedAt,
            openingBalanceClp: res.observed.openingBalanceClp,
            afterCommittedOutflowsClp: res.observed.afterCommittedOutflowsClp,
            includesProjectedInflow: res.observed.includesProjectedInflow,
          },
          projected: {
            expectedInflowClp: res.projected.expectedInflowClp,
            delayDays: res.projected.delayDays,
            isObserved: res.projected.isObserved,
          },
          committed: {
            scheduledOutflowClp: res.committed.scheduledOutflowClp,
          },
          scenarios: {
            onTime: {
              netBalanceClp: res.scenarios.onTime.netBalanceClp,
              status: res.scenarios.onTime.status,
              deficitClp: res.scenarios.onTime.deficitClp,
              reliesOnUnobservedProjectedInflow:
                res.scenarios.onTime.reliesOnUnobservedProjectedInflow,
            },
            delayed: {
              netBalanceClp: res.scenarios.delayed.netBalanceClp,
              status: res.scenarios.delayed.status,
              deficitClp: res.scenarios.delayed.deficitClp,
              reliesOnUnobservedProjectedInflow:
                res.scenarios.delayed.reliesOnUnobservedProjectedInflow,
            },
          },
        }),
        'utf8',
      )
      .digest('hex');
    return recomputed === res.canonicalOutputSha256;
  };

  const sourceControlDigest = srcControl.ok ? srcControl.response.canonicalOutputSha256 : null;
  const destinationControlDigest = dstControl.ok ? dstControl.response.canonicalOutputSha256 : null;
  const controlCanonicalDigestMatched =
    srcControl.ok &&
    dstControl.ok &&
    verifyControlOutputDigest(srcControl.response) &&
    verifyControlOutputDigest(dstControl.response) &&
    sourceControlDigest === destinationControlDigest &&
    canonicalJsonStringify(srcControl.response) === canonicalJsonStringify(dstControl.response);

  const sourceTemplateDigest = srcTpl.ok ? srcTpl.result.canonicalOutputSha256 : null;
  const destinationTemplateDigest = dstTpl.ok ? dstTpl.result.canonicalOutputSha256 : null;
  const templateCanonicalDigestMatched =
    srcTpl.ok &&
    dstTpl.ok &&
    verifyTemplateOutputDigest(srcTpl.result) &&
    verifyTemplateOutputDigest(dstTpl.result) &&
    sourceTemplateDigest === destinationTemplateDigest &&
    canonicalJsonStringify(srcTpl.result) === canonicalJsonStringify(dstTpl.result);

  const distinctIntegratorCount = new Set([
    sourceIntegrator.integratorId,
    destinationIntegrator.integratorId,
  ]).size;

  const gate = evaluateThirdPartyCatalogGate({
    distinctIntegratorCount,
    controlCanonicalDigestMatched,
    templateCanonicalDigestMatched,
    receiptVerificationMatched,
    sourceTokenRejectedAtDestination,
    destinationAuthorizedSucceeded: dstControl.ok && dstTpl.ok,
    crossEntityRejectedAtSource,
    arbitraryCodeRejected,
    bindingSdkActionsBlocked,
    syntheticFirstActivationEnforced,
  });

  return {
    passed: gate.thirdPartyCatalogOpen,
    integratorIds: [sourceIntegrator.integratorId, destinationIntegrator.integratorId],
    operatorSwitch: {
      fromOperatorId: sourceIntegrator.operatorId,
      toOperatorId: destinationIntegrator.operatorId,
      sourceTokenRejectedAtDestination,
      sourceTokenRejectCode,
      destinationAuthorizedSucceeded: dstControl.ok && dstTpl.ok,
    },
    isolation: {
      crossEntityRejectedAtSource,
      crossEntityRejectCode,
    },
    parity: {
      controlCanonicalDigestMatched,
      sourceControlDigest,
      destinationControlDigest,
      templateCanonicalDigestMatched,
      sourceTemplateDigest,
      destinationTemplateDigest,
      receiptVerificationMatched,
    },
    safety: {
      arbitraryCodeRejected,
      bindingSdkActionsBlocked,
      syntheticFirstActivationEnforced,
    },
    blockingReasons: gate.blockingReasons,
    thirdPartyCatalogOpen: gate.thirdPartyCatalogOpen,
  };
}
