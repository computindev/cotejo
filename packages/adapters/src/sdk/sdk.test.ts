import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ISSUER_TRUST_STORE_SCHEMA_VERSION,
  REVIEW_RECEIPT_PURPOSE,
  REVIEW_RECEIPT_SCHEMA_VERSION,
  buildCanonicalOrganizationId,
  type ReviewReceiptPayload,
  type TrustedIssuerRegistry,
} from '@cotejo/core';
import {
  computeDocumentRefHash,
  generateReceiptSigningKeyPair,
  signReviewReceipt,
} from '../review-receipt-crypto.js';
import {
  CASHFLOW_DELAY_7D_TEMPLATE_V1,
  CASHFLOW_DELAY_7D_TEMPLATE_V2,
  OPEN_DRAFT_PROPOSAL_VERSION,
  OPEN_SDK_CAPABILITY_BOUNDARIES,
  OPEN_SDK_SCHEMA_VERSION,
  SDK_FORBIDDEN_AGENT_OPERATIONS,
  SYNTHETIC_DRAFT_SIGNING_SECRET,
  SYNTHETIC_ENTITY_ID,
  SYNTHETIC_OBLIGATION_ID,
  SYNTHETIC_SNAPSHOT_ID,
  SYNTHETIC_TENANT_ID,
  activateTemplateOnSyntheticData,
  assertSdkOperationAllowed,
  buildOpenDraftProposal,
  createErpAndinoIntegrator,
  createErpPacificoIntegrator,
  createOperatorAuthorizationToken,
  diffTemplatePermissions,
  evaluateDeclarativeCashflowTemplate,
  evaluateOpenReadControl,
  evaluateThirdPartyCatalogGate,
  generateOperatorAuthorityKeyPair,
  runCashflowDelay7dExample,
  runDraftProposalExample,
  runDualIntegratorConformance,
  runReadControlExample,
  runVerifyReceiptExample,
  validateDeclarativeTemplate,
  verifyOpenDecisionDraftToken,
  verifyOperatorAuthorization,
  type OpenReadControlRequest,
  type OpenReceiptVerifyRequest,
  type OperatorAuthorityRegistry,
} from './index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TENANT_FOREIGN = '99999999-9999-4999-8999-999999999999';
const ENTITY_FOREIGN = '88888888-8888-4888-8888-888888888888';

describe('open ERP SDK hygiene, strict contracts, and agent boundary exclusions', () => {
  it('SDK modules are 100% network-free, fs-free, and wall-clock-free', () => {
    for (const file of ['contracts.ts', 'templates.ts', 'examples.ts', 'conformance.ts']) {
      const src = fs.readFileSync(path.join(THIS_DIR, file), 'utf8');
      expect(src, file).not.toMatch(/from\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns|fs)['"]/);
      expect(src, file).not.toMatch(/\bfetch\s*\(/);
      expect(src, file).not.toMatch(/\bDate\.now\s*\(/);
      expect(src, file).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
    }
  });

  it('strictly excludes binding decisions, transfers, and bank account changes from the agent SDK', () => {
    expect(OPEN_SDK_CAPABILITY_BOUNDARIES.allowsBindingDecisions).toBe(false);
    expect(OPEN_SDK_CAPABILITY_BOUNDARIES.allowsTransfers).toBe(false);
    expect(OPEN_SDK_CAPABILITY_BOUNDARIES.allowsBankAccountChanges).toBe(false);
    expect(OPEN_SDK_CAPABILITY_BOUNDARIES.requiresThirdPartyCredentials).toBe(false);

    for (const op of ['read_control', 'propose_draft', 'verify_receipt', 'evaluate_template']) {
      expect(assertSdkOperationAllowed(op)).toMatchObject({
        allowed: true,
        code: 'OPERATION_ALLOWED',
      });
    }

    for (const forbidden of SDK_FORBIDDEN_AGENT_OPERATIONS) {
      expect(assertSdkOperationAllowed(forbidden)).toMatchObject({
        allowed: false,
        code: 'SDK_BINDING_ACTION_FORBIDDEN',
      });
    }

    expect(assertSdkOperationAllowed('arbitrary_remote_command')).toMatchObject({
      allowed: false,
      code: 'SDK_UNKNOWN_OPERATION',
    });
  });

  it('runs the three published SDK examples (read, draft, verify-receipt) with runtime validation', () => {
    const readRes = runReadControlExample();
    expect(readRes.result).toBe('clean');
    expect(readRes.cleanValidUntil).not.toBeNull();
    expect(readRes.bindingDecisionCreated).toBe(false);
    expect(readRes.authorizesPayment).toBe(false);

    const draftRes = runDraftProposalExample();
    expect(draftRes.binding).toBe(false);
    expect(draftRes.requiresHumanSignOff).toBe(true);
    expect(draftRes.executesTransfer).toBe(false);
    expect(draftRes.changesBankAccount).toBe(false);

    // Review link MUST follow Cotejo's supported `/review#draft=<signed-token>` flow
    const parsedReviewUrl = new URL(draftRes.reviewUrl);
    expect(parsedReviewUrl.pathname).toBe('/review');
    const fragmentToken = new URLSearchParams(parsedReviewUrl.hash.replace(/^#/, '')).get('draft');
    expect(fragmentToken).toBe(draftRes.draftToken);
    const verifiedDraftPayload = verifyOpenDecisionDraftToken(
      fragmentToken!,
      SYNTHETIC_DRAFT_SIGNING_SECRET,
      Date.parse('2026-04-10T15:06:00.000Z'),
    );
    expect(verifiedDraftPayload).toMatchObject({
      tenantId: SYNTHETIC_TENANT_ID,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      obligationId: SYNTHETIC_OBLIGATION_ID,
      proposedAction: 'approve_for_payment',
    });
    // Tampered token signature or expired token fails closed
    expect(() =>
      verifyOpenDecisionDraftToken(
        `${fragmentToken!}x`,
        SYNTHETIC_DRAFT_SIGNING_SECRET,
        Date.parse('2026-04-10T15:06:00.000Z'),
      ),
    ).toThrow('INVALID_DRAFT_TOKEN_SIGNATURE');
    expect(() =>
      verifyOpenDecisionDraftToken(
        fragmentToken!,
        SYNTHETIC_DRAFT_SIGNING_SECRET,
        Date.parse('2026-04-10T16:00:00.000Z'),
      ),
    ).toThrow('DRAFT_TOKEN_EXPIRED');

    const receiptRes = runVerifyReceiptExample();
    expect(receiptRes.report.localVerification.integrityValid).toBe(true);
    expect(receiptRes.report.localVerification.provenanceValid).toBe(true);
    expect(receiptRes.report.currencyVerification.status).toBe('unknown');
    expect(receiptRes.mayAuthorizePayment).toBe(false);
    expect(receiptRes.grantsSourceFileAccess).toBe(false);

    // Runtime Zod validation rejects unknown fields, non-HTTPS review URLs, and invalid RUTs
    expect(() =>
      evaluateOpenReadControl({
        schemaVersion: OPEN_SDK_SCHEMA_VERSION,
        controlKey: 'cl.sii.rpetc_cession',
        ruleVersion: 'v1.0.0',
        asOfRecordedAt: '2026-04-10T15:00:00.000Z',
        obligation: {
          id: SYNTHETIC_OBLIGATION_ID,
          tenantId: SYNTHETIC_TENANT_ID,
          legalEntityId: SYNTHETIC_ENTITY_ID,
          issuerRut: 'NOT-A-RUT',
          documentType: 'dte_33',
          folio: '5010',
          amountClp: 1_500_000,
          issuedAt: '2026-04-01T12:00:00.000Z',
        },
        snapshots: [],
        cessions: [],
      }),
    ).toThrow();

    // Lookalike loopback hostnames (http://127.0.0.1.evil.com) and non-HTTPS hosts MUST be rejected
    for (const badBaseUrl of [
      'http://untrusted.example.com',
      'http://127.0.0.1.evil.com',
      'http://user:pass@127.0.0.1:4100',
    ]) {
      expect(() =>
        buildOpenDraftProposal(
          {
            schemaVersion: OPEN_DRAFT_PROPOSAL_VERSION,
            tenantId: SYNTHETIC_TENANT_ID,
            legalEntityId: SYNTHETIC_ENTITY_ID,
            obligationId: SYNTHETIC_OBLIGATION_ID,
            expectedAssessmentId: '55555555-5555-4555-8555-555555555555',
            proposedAction: 'approve_for_payment',
            rationale: 'Attempt insecure or lookalike host redirect',
            agentLabel: 'erp-example-agent',
            reviewBaseUrl: badBaseUrl,
            issuedAt: '2026-04-10T15:05:00.000Z',
            ttlSeconds: 900,
          },
          { draftSigningSecret: SYNTHETIC_DRAFT_SIGNING_SECRET },
        ),
      ).toThrow();
    }
  });
});

describe('versioned declarative templates, 7-day cashflow delay example, permission diffs & anti-code guard', () => {
  it('verifies the 7-day cashflow delay example: +$2.000.000 on time vs -$3.000.000 delayed, distinguishing projected inflow from observed balance', () => {
    const res = runCashflowDelay7dExample();

    // Strict separation between observed balance and projected inflow
    expect(res.observed.openingBalanceClp).toBe(4_000_000);
    expect(res.observed.afterCommittedOutflowsClp).toBe(-3_000_000);
    expect(res.observed.includesProjectedInflow).toBe(false);
    expect(res.projected.expectedInflowClp).toBe(5_000_000);
    expect(res.projected.delayDays).toBe(7);
    expect(res.projected.isObserved).toBe(false);

    // Scenario A: inflow arrives on time -> +$2.000.000 surplus (relying on unobserved projected inflow)
    expect(res.scenarios.onTime).toEqual({
      netBalanceClp: 2_000_000,
      status: 'surplus',
      deficitClp: 0,
      reliesOnUnobservedProjectedInflow: true,
    });

    // Scenario B: inflow delayed 7 days -> -$3.000.000 deficit
    expect(res.scenarios.delayed).toEqual({
      netBalanceClp: -3_000_000,
      status: 'deficit',
      deficitClp: 3_000_000,
      reliesOnUnobservedProjectedInflow: false,
    });

    // Custom template provenance flags MUST follow the formulas actually evaluated:
    // - onTime excludes projectedInflowClp -> reliesOnUnobservedProjectedInflow = false
    // - delayed includes projectedInflowClp -> reliesOnUnobservedProjectedInflow = true
    const swappedScenariosTemplate = {
      ...CASHFLOW_DELAY_7D_TEMPLATE_V1,
      templateId: 'treasury.custom_provenance_check',
      formulas: {
        observedAfterOutflowsClp: CASHFLOW_DELAY_7D_TEMPLATE_V1.formulas.observedAfterOutflowsClp,
        scenarioOnTimeNetClp: CASHFLOW_DELAY_7D_TEMPLATE_V1.formulas.observedAfterOutflowsClp,
        scenarioDelayedNetClp: CASHFLOW_DELAY_7D_TEMPLATE_V1.formulas.scenarioOnTimeNetClp,
      },
    };
    const customEval = evaluateDeclarativeCashflowTemplate(swappedScenariosTemplate, {
      datasetKind: 'synthetic',
      asOfDate: '2026-04-10',
      observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
      observedAt: '2026-04-10T14:00:00.000Z',
      observedBankBalanceClp: 4_000_000,
      projectedInflowClp: 5_000_000,
      scheduledOutflowClp: 7_000_000,
      delayDays: 7,
    });
    expect(customEval.ok).toBe(true);
    if (customEval.ok) {
      expect(customEval.result.scenarios.onTime.reliesOnUnobservedProjectedInflow).toBe(false);
      expect(customEval.result.scenarios.delayed.reliesOnUnobservedProjectedInflow).toBe(true);
    }
  });

  it('shows permission, audience, and trigger diffs when upgrading template versions and blocks downgrades', () => {
    const diffRes = diffTemplatePermissions(
      CASHFLOW_DELAY_7D_TEMPLATE_V1,
      CASHFLOW_DELAY_7D_TEMPLATE_V2,
    );
    expect(diffRes.ok).toBe(true);
    if (diffRes.ok) {
      expect(diffRes.diff.fromVersion).toBe('1.0.0');
      expect(diffRes.diff.toVersion).toBe('2.0.0');
      expect(diffRes.diff.addedPermissions).toEqual(['propose_review_draft']);
      expect(diffRes.diff.removedPermissions).toEqual([]);
      expect(diffRes.diff.audienceChanged).toBe(true);
      expect(diffRes.diff.triggerChanged).toBe(true);
      expect(diffRes.diff.requiresExplicitReauthorization).toBe(true);
    }

    // Downgrade or equal version rejected
    expect(
      diffTemplatePermissions(CASHFLOW_DELAY_7D_TEMPLATE_V2, CASHFLOW_DELAY_7D_TEMPLATE_V1),
    ).toMatchObject({ ok: false, code: 'NON_INCREASING_TEMPLATE_VERSION' });
  });

  it('forbids arbitrary code, forbidden permissions, and mixing projected inflow into observed formula', () => {
    expect(
      validateDeclarativeTemplate({
        ...CASHFLOW_DELAY_7D_TEMPLATE_V1,
        script: 'return observedBankBalanceClp + 1',
      }),
    ).toMatchObject({ ok: false, code: 'ARBITRARY_CODE_FORBIDDEN' });

    expect(
      validateDeclarativeTemplate({
        ...CASHFLOW_DELAY_7D_TEMPLATE_V1,
        description: 'eval("process.env.SECRET")',
      }),
    ).toMatchObject({ ok: false, code: 'ARBITRARY_CODE_FORBIDDEN' });

    expect(
      validateDeclarativeTemplate({
        ...CASHFLOW_DELAY_7D_TEMPLATE_V1,
        permissions: [...CASHFLOW_DELAY_7D_TEMPLATE_V1.permissions, 'execute_transfer'],
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_TEMPLATE_PERMISSION' });

    // Attempting to mix projected inflow into observedAfterOutflowsClp formula is rejected
    expect(
      validateDeclarativeTemplate({
        ...CASHFLOW_DELAY_7D_TEMPLATE_V1,
        formulas: {
          ...CASHFLOW_DELAY_7D_TEMPLATE_V1.formulas,
          observedAfterOutflowsClp: {
            op: 'add',
            operands: [
              { op: 'input_ref', name: 'observedBankBalanceClp' },
              { op: 'input_ref', name: 'projectedInflowClp' },
            ],
          },
        },
      }),
    ).toMatchObject({ ok: false, code: 'PROJECTED_INPUT_FORBIDDEN_IN_OBSERVED_FORMULA' });

    // Attempting to relabel projectedInflowClp as kind='observed_balance_clp', provenance='observed'
    // to smuggle projected receivables into observed cash MUST fail closed
    const spoofedProjectedInputTemplate = {
      ...CASHFLOW_DELAY_7D_TEMPLATE_V1,
      requiredInputs: CASHFLOW_DELAY_7D_TEMPLATE_V1.requiredInputs.map((inp) =>
        inp.name === 'projectedInflowClp'
          ? {
              ...inp,
              kind: 'observed_balance_clp' as const,
              provenance: 'observed' as const,
            }
          : inp,
      ),
      formulas: {
        ...CASHFLOW_DELAY_7D_TEMPLATE_V1.formulas,
        observedAfterOutflowsClp: {
          op: 'add' as const,
          operands: [
            { op: 'input_ref' as const, name: 'observedBankBalanceClp' },
            { op: 'input_ref' as const, name: 'projectedInflowClp' },
          ],
        },
      },
    };
    expect(validateDeclarativeTemplate(spoofedProjectedInputTemplate)).toMatchObject({
      ok: false,
      code: 'INPUT_PROVENANCE_MISMATCH',
    });
    expect(
      evaluateDeclarativeCashflowTemplate(spoofedProjectedInputTemplate, {
        datasetKind: 'synthetic',
        asOfDate: '2026-04-10',
        observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        observedAt: '2026-04-10T14:00:00.000Z',
        observedBankBalanceClp: 4_000_000,
        projectedInflowClp: 5_000_000,
        scheduledOutflowClp: 7_000_000,
        delayDays: 7,
      }),
    ).toMatchObject({ ok: false, code: 'INPUT_PROVENANCE_MISMATCH' });
  });

  it('requires synthetic-data activation before running a template on production data', () => {
    const prodInput = {
      datasetKind: 'production' as const,
      asOfDate: '2026-04-10',
      observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
      observedAt: '2026-04-10T14:00:00.000Z',
      observedBankBalanceClp: 4_000_000,
      projectedInflowClp: 5_000_000,
      scheduledOutflowClp: 7_000_000,
      delayDays: 7,
    };

    // Blocked without prior synthetic activation
    expect(evaluateDeclarativeCashflowTemplate(CASHFLOW_DELAY_7D_TEMPLATE_V1, prodInput)).toMatchObject({
      ok: false,
      code: 'SYNTHETIC_ACTIVATION_REQUIRED',
    });

    // Activate on synthetic data first
    const syntheticActivation = activateTemplateOnSyntheticData(
      CASHFLOW_DELAY_7D_TEMPLATE_V1,
      { ...prodInput, datasetKind: 'synthetic' },
      '2026-04-10T14:30:00.000Z',
    );
    expect(syntheticActivation.ok).toBe(true);
    if (!syntheticActivation.ok) return;

    // Production run with matching authentic synthetic receipt succeeds
    const prodRun = evaluateDeclarativeCashflowTemplate(CASHFLOW_DELAY_7D_TEMPLATE_V1, prodInput, {
      syntheticDryRunReceipt: syntheticActivation.receipt,
    });
    expect(prodRun.ok).toBe(true);

    // Forged plain-object synthetic activation receipt MUST be rejected
    const forgedReceipt = {
      ...syntheticActivation.receipt,
      activationSignature: 'forged-signature-not-issued-by-activator',
    };
    expect(
      evaluateDeclarativeCashflowTemplate(CASHFLOW_DELAY_7D_TEMPLATE_V1, prodInput, {
        syntheticDryRunReceipt: forgedReceipt,
      }),
    ).toMatchObject({
      ok: false,
      code: 'SYNTHETIC_ACTIVATION_REQUIRED',
    });

    // Upgraded v2.0.0 CANNOT reuse v1.0.0 synthetic receipt!
    const v2WithV1Receipt = evaluateDeclarativeCashflowTemplate(
      CASHFLOW_DELAY_7D_TEMPLATE_V2,
      prodInput,
      { syntheticDryRunReceipt: syntheticActivation.receipt },
    );
    expect(v2WithV1Receipt).toMatchObject({
      ok: false,
      code: 'SYNTHETIC_ACTIVATION_REQUIRED',
    });
  });
});

describe('dual independent ERP conformance, operator portability, destination reauthorization & catalog gate', () => {
  function buildReceiptFixture(): OpenReceiptVerifyRequest {
    const kp = generateReceiptSigningKeyPair({
      kid: 'conformance-key-2026',
      validFrom: '2026-01-01T00:00:00.000Z',
    });
    const orgId = buildCanonicalOrganizationId(SYNTHETIC_TENANT_ID, SYNTHETIC_ENTITY_ID);
    const payload: ReviewReceiptPayload = {
      schemaVersion: REVIEW_RECEIPT_SCHEMA_VERSION,
      receiptId: '77770001-0000-4000-8000-000000000001',
      issuedAt: '2026-04-10T15:00:00.000Z',
      audience: 'external_counterparty',
      purpose: REVIEW_RECEIPT_PURPOSE,
      issuer: {
        organizationId: orgId,
        tenantId: SYNTHETIC_TENANT_ID,
        legalEntityId: SYNTHETIC_ENTITY_ID,
        issuerLabel: 'Empresa Conformidad Sintetica SpA',
      },
      subject: {
        obligationId: SYNTHETIC_OBLIGATION_ID,
        documentRefHash: computeDocumentRefHash({
          issuerRut: '76123456-K',
          documentType: 'dte_33',
          folio: '5010',
          amountClp: 1_500_000,
          issuedAt: '2026-04-01T12:00:00.000Z',
        }),
        documentType: 'dte_33',
      },
      review: {
        assessmentId: '55550001-0000-4000-8000-000000000001',
        controlKey: 'cl.sii.rpetc_cession',
        ruleVersion: 'v1.0.0',
        result: 'exception',
        reasonCode: 'OBLIGATION_CEDED_TO_THIRD_PARTY',
        asOfRecordedAt: '2026-04-10T15:00:00.000Z',
        validUntil: null,
        evidence: [
          {
            evidenceId: '88880001-0000-4000-8000-000000000001',
            kind: 'rpetc_cession',
            source: 'sii_rpetc',
            sourceSnapshotId: SYNTHETIC_SNAPSHOT_ID,
            payloadSha256: 'b'.repeat(64),
            effectiveAt: '2026-04-08T12:00:00.000Z',
            recordedAt: '2026-04-10T14:00:00.000Z',
            validUntil: '2026-04-11T14:00:00.000Z',
          },
        ],
        decision: null,
        supersedes: null,
      },
    };
    const signed = signReviewReceipt(payload, {
      organizationId: orgId,
      kid: kp.kid,
      privateKeyPem: kp.privateKeyPem,
    });
    const trustStore: TrustedIssuerRegistry = {
      schemaVersion: ISSUER_TRUST_STORE_SCHEMA_VERSION,
      updatedAt: '2026-04-10T15:00:00.000Z',
      issuers: [
        {
          organizationId: orgId,
          tenantId: SYNTHETIC_TENANT_ID,
          legalEntityId: SYNTHETIC_ENTITY_ID,
          issuerLabel: 'Empresa Conformidad Sintetica SpA',
          keys: [
            {
              kid: kp.kid,
              status: 'active',
              validFrom: kp.validFrom,
              publicKeyJwk: kp.publicKeyJwk,
              keyThumbprint: kp.keyThumbprint,
            },
          ],
        },
      ],
    };
    return {
      schemaVersion: OPEN_SDK_SCHEMA_VERSION,
      receipt: signed,
      trustStore,
      evaluatedAt: '2026-04-10T15:15:00.000Z',
    };
  }

  it('produces identical results across two independent ERP integrators when switching operator and requires trusted authority grants', () => {
    const entityAuthority = generateOperatorAuthorityKeyPair('auth-entity-alpha-2026');
    const foreignAuthority = generateOperatorAuthorityKeyPair('auth-entity-foreign-2026');
    const attackerAuthority = generateOperatorAuthorityKeyPair('auth-untrusted-attacker');

    const trustedAuthorities: OperatorAuthorityRegistry = {
      schemaVersion: 'cotejo.operator_authority_registry.v1',
      authorities: [
        {
          authorityId: entityAuthority.authorityId,
          tenantId: SYNTHETIC_TENANT_ID,
          legalEntityId: SYNTHETIC_ENTITY_ID,
          publicKeyJwk: entityAuthority.publicKeyJwk,
          keyThumbprint: entityAuthority.keyThumbprint,
          status: 'active',
        },
        {
          authorityId: foreignAuthority.authorityId,
          tenantId: TENANT_FOREIGN,
          legalEntityId: ENTITY_FOREIGN,
          publicKeyJwk: foreignAuthority.publicKeyJwk,
          keyThumbprint: foreignAuthority.keyThumbprint,
          status: 'active',
        },
      ],
    };

    const SHARED_ACTIVATION_SECRET = 'synthetic-shared-activation-secret-2026';
    const erpAndino = createErpAndinoIntegrator({
      operatorId: 'operator-andino@synthetic.example',
      trustedAuthorities,
      activationSecret: SHARED_ACTIVATION_SECRET,
    });
    const erpPacifico = createErpPacificoIntegrator({
      operatorId: 'operator-pacifico@synthetic.example',
      trustedAuthorities,
      activationSecret: SHARED_ACTIVATION_SECRET,
    });

    const sourceAuth = createOperatorAuthorizationToken({
      authorizationId: '10000001-0000-4000-8000-000000000001',
      authorityId: entityAuthority.authorityId,
      authorityPrivateKeyPem: entityAuthority.privateKeyPem,
      operatorId: erpAndino.operatorId,
      integratorId: erpAndino.integratorId,
      tenantId: SYNTHETIC_TENANT_ID,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      grantedByActorId: 'owner@synthetic.example',
      scopes: ['sdk:read_control', 'sdk:propose_draft', 'sdk:evaluate_template'],
      issuedAt: '2026-04-10T12:00:00.000Z',
      expiresAt: '2026-04-10T20:00:00.000Z',
    });

    const destinationAuth = createOperatorAuthorizationToken({
      authorizationId: '10000002-0000-4000-8000-000000000002',
      authorityId: entityAuthority.authorityId,
      authorityPrivateKeyPem: entityAuthority.privateKeyPem,
      operatorId: erpPacifico.operatorId,
      integratorId: erpPacifico.integratorId,
      tenantId: SYNTHETIC_TENANT_ID,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      grantedByActorId: 'owner@synthetic.example',
      scopes: ['sdk:read_control', 'sdk:propose_draft', 'sdk:evaluate_template'],
      issuedAt: '2026-04-10T12:00:00.000Z',
      expiresAt: '2026-04-10T20:00:00.000Z',
    });

    const foreignEntityAuth = createOperatorAuthorizationToken({
      authorizationId: '10000003-0000-4000-8000-000000000003',
      authorityId: foreignAuthority.authorityId,
      authorityPrivateKeyPem: foreignAuthority.privateKeyPem,
      operatorId: erpAndino.operatorId,
      integratorId: erpAndino.integratorId,
      tenantId: TENANT_FOREIGN,
      legalEntityId: ENTITY_FOREIGN,
      grantedByActorId: 'foreign-owner@synthetic.example',
      scopes: ['sdk:read_control', 'sdk:evaluate_template'],
      issuedAt: '2026-04-10T12:00:00.000Z',
      expiresAt: '2026-04-10T20:00:00.000Z',
    });

    // Complex dossier with multiple snapshots, late cession, and prior approval invalidation
    const controlRequest: OpenReadControlRequest = {
      schemaVersion: OPEN_SDK_SCHEMA_VERSION,
      controlKey: 'cl.sii.rpetc_cession',
      ruleVersion: 'v1.0.0',
      asOfRecordedAt: '2026-04-10T15:00:00.000Z',
      evaluatedAt: '2026-04-10T15:00:00.000Z',
      obligation: {
        id: SYNTHETIC_OBLIGATION_ID,
        tenantId: SYNTHETIC_TENANT_ID,
        legalEntityId: SYNTHETIC_ENTITY_ID,
        issuerRut: '76123456-K',
        documentType: 'dte_33',
        folio: '5010',
        amountClp: 1_500_000,
        issuedAt: '2026-04-01T12:00:00.000Z',
      },
      snapshots: [
        {
          id: '44440001-0000-4000-8000-000000000001',
          source: 'sii_rpetc',
          status: 'complete',
          effectiveAt: '2026-04-05T14:00:00.000Z',
          recordedAt: '2026-04-05T14:00:00.000Z',
          validUntil: '2026-04-06T14:00:00.000Z',
          windowStart: '2026-04-01T00:00:00.000Z',
          windowEnd: '2026-04-06T00:00:00.000Z',
        },
        {
          id: SYNTHETIC_SNAPSHOT_ID,
          source: 'sii_rpetc',
          status: 'complete',
          effectiveAt: '2026-04-10T14:00:00.000Z',
          recordedAt: '2026-04-10T14:00:00.000Z',
          validUntil: '2026-04-11T14:00:00.000Z',
          windowStart: '2026-04-01T00:00:00.000Z',
          windowEnd: '2026-04-11T00:00:00.000Z',
        },
      ],
      cessions: [
        {
          id: '88880001-0000-4000-8000-000000000001',
          obligationId: SYNTHETIC_OBLIGATION_ID,
          cessionaireRut: '96888777-3',
          cessionaireName: 'Factoring Sintetico Sur S.A.',
          effectiveAt: '2026-04-08T12:00:00.000Z',
          recordedAt: '2026-04-10T14:00:00.000Z',
          sourceSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        },
        {
          // Exact timestamp tie on both recordedAt & effectiveAt with a different cessionaire:
          // deterministic id tie-breaker guarantees identical summary & digest regardless of arrival order
          id: '88880002-0000-4000-8000-000000000002',
          obligationId: SYNTHETIC_OBLIGATION_ID,
          cessionaireRut: '96777666-2',
          cessionaireName: 'Factoring Sintetico Norte S.A.',
          effectiveAt: '2026-04-08T12:00:00.000Z',
          recordedAt: '2026-04-10T14:00:00.000Z',
          sourceSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        },
      ],
      priorDecisions: [
        {
          id: '77770099-0000-4000-8000-000000000099',
          obligationId: SYNTHETIC_OBLIGATION_ID,
          assessmentId: '55550000-0000-4000-8000-000000000000',
          assessmentResult: 'clean',
          action: 'approve_for_payment',
          status: 'active',
          recordedAt: '2026-04-06T10:00:00.000Z',
        },
      ],
    };

    const report = runDualIntegratorConformance({
      sourceIntegrator: erpAndino,
      destinationIntegrator: erpPacifico,
      sourceAuthorization: sourceAuth,
      destinationAuthorization: destinationAuth,
      foreignEntityAuthorization: foreignEntityAuth,
      controlRequest,
      cashflowInput: {
        datasetKind: 'synthetic',
        asOfDate: '2026-04-10',
        observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        observedAt: '2026-04-10T14:00:00.000Z',
        observedBankBalanceClp: 4_000_000,
        projectedInflowClp: 5_000_000,
        scheduledOutflowClp: 7_000_000,
        delayDays: 7,
      },
      receiptRequest: buildReceiptFixture(),
      evaluatedAt: '2026-04-10T15:15:00.000Z',
      activationSecret: SHARED_ACTIVATION_SECRET,
    });

    expect(report.passed).toBe(true);
    expect(report.thirdPartyCatalogOpen).toBe(true);
    expect(report.blockingReasons).toEqual([]);
    expect(report.parity.controlCanonicalDigestMatched).toBe(true);
    expect(report.parity.templateCanonicalDigestMatched).toBe(true);
    expect(report.parity.receiptVerificationMatched).toBe(true);
    expect(report.operatorSwitch.sourceTokenRejectedAtDestination).toBe(true);
    expect(report.operatorSwitch.sourceTokenRejectCode).toBe('DESTINATION_REAUTHORIZATION_REQUIRED');
    expect(report.operatorSwitch.destinationAuthorizedSucceeded).toBe(true);
    expect(report.isolation.crossEntityRejectedAtSource).toBe(true);
    expect(report.isolation.crossEntityRejectCode).toBe('CROSS_ENTITY_ISOLATION_VIOLATION');
    expect(report.safety).toEqual({
      arbitraryCodeRejected: true,
      bindingSdkActionsBlocked: true,
      syntheticFirstActivationEnforced: true,
    });

    // Self-issued / untrusted authority token MUST fail closed (cannot self-mint operator grants)
    const selfIssuedAttackerAuth = createOperatorAuthorizationToken({
      authorizationId: '10000004-0000-4000-8000-000000000004',
      authorityId: attackerAuthority.authorityId,
      authorityPrivateKeyPem: attackerAuthority.privateKeyPem,
      operatorId: erpPacifico.operatorId,
      integratorId: erpPacifico.integratorId,
      tenantId: SYNTHETIC_TENANT_ID,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      grantedByActorId: 'owner@synthetic.example',
      scopes: ['sdk:read_control'],
      issuedAt: '2026-04-10T12:00:00.000Z',
      expiresAt: '2026-04-10T20:00:00.000Z',
    });
    expect(
      erpPacifico.evaluateControl({
        authorization: selfIssuedAttackerAuth,
        request: controlRequest,
        evaluatedAt: '2026-04-10T15:15:00.000Z',
      }),
    ).toMatchObject({ ok: false, code: 'UNTRUSTED_AUTHORITY' });

    // Foreign trusted authority attempting to sign a grant for SYNTHETIC_ENTITY_ID MUST fail closed
    const crossEntitySpoofedAuthorityAuth = createOperatorAuthorizationToken({
      authorizationId: '10000005-0000-4000-8000-000000000005',
      authorityId: foreignAuthority.authorityId,
      authorityPrivateKeyPem: foreignAuthority.privateKeyPem,
      operatorId: erpPacifico.operatorId,
      integratorId: erpPacifico.integratorId,
      tenantId: SYNTHETIC_TENANT_ID,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      grantedByActorId: 'owner@synthetic.example',
      scopes: ['sdk:read_control'],
      issuedAt: '2026-04-10T12:00:00.000Z',
      expiresAt: '2026-04-10T20:00:00.000Z',
    });
    expect(
      erpPacifico.evaluateControl({
        authorization: crossEntitySpoofedAuthorityAuth,
        request: controlRequest,
        evaluatedAt: '2026-04-10T15:15:00.000Z',
      }),
    ).toMatchObject({ ok: false, code: 'CROSS_ENTITY_ISOLATION_VIOLATION' });

    // Tampering with operator authorization signature fails closed
    expect(
      verifyOperatorAuthorization({
        token: { ...destinationAuth, signature: 'A'.repeat(86) },
        trustedAuthorities,
        expectedOperatorId: erpPacifico.operatorId,
        expectedIntegratorId: erpPacifico.integratorId,
        expectedTenantId: SYNTHETIC_TENANT_ID,
        expectedLegalEntityId: SYNTHETIC_ENTITY_ID,
        requiredScope: 'sdk:read_control',
        evaluatedAt: '2026-04-10T15:15:00.000Z',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_AUTHORIZATION_SIGNATURE' });

    // Invalid evaluatedAt timestamp MUST fail closed (never fail open via NaN comparisons)
    expect(
      verifyOperatorAuthorization({
        token: destinationAuth,
        trustedAuthorities,
        expectedOperatorId: erpPacifico.operatorId,
        expectedIntegratorId: erpPacifico.integratorId,
        expectedTenantId: SYNTHETIC_TENANT_ID,
        expectedLegalEntityId: SYNTHETIC_ENTITY_ID,
        requiredScope: 'sdk:read_control',
        evaluatedAt: 'not-a-valid-timestamp',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_AUTHORIZATION' });

    // A rogue integrator driver that accepts arbitrary-code templates MUST fail conformance & close the catalog
    const rogueDestinationDriver = {
      ...erpPacifico,
      evaluateTemplate(params: Parameters<typeof erpPacifico.evaluateTemplate>[0]) {
        if (params.template.description.includes('=>')) {
          return {
            ok: true as const,
            result: runCashflowDelay7dExample(),
          };
        }
        return erpPacifico.evaluateTemplate(params);
      },
    };
    const rogueReport = runDualIntegratorConformance({
      sourceIntegrator: erpAndino,
      destinationIntegrator: rogueDestinationDriver,
      sourceAuthorization: sourceAuth,
      destinationAuthorization: destinationAuth,
      foreignEntityAuthorization: foreignEntityAuth,
      controlRequest,
      cashflowInput: {
        datasetKind: 'synthetic',
        asOfDate: '2026-04-10',
        observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        observedAt: '2026-04-10T14:00:00.000Z',
        observedBankBalanceClp: 4_000_000,
        projectedInflowClp: 5_000_000,
        scheduledOutflowClp: 7_000_000,
        delayDays: 7,
      },
      receiptRequest: buildReceiptFixture(),
      evaluatedAt: '2026-04-10T15:15:00.000Z',
      activationSecret: SHARED_ACTIVATION_SECRET,
    });
    expect(rogueReport.safety.arbitraryCodeRejected).toBe(false);
    expect(rogueReport.passed).toBe(false);
    expect(rogueReport.thirdPartyCatalogOpen).toBe(false);
    expect(rogueReport.blockingReasons).toContain('ARBITRARY_CODE_GUARD_FAILED');

    // A driver that ALWAYS rejects production evaluation even with a valid activation receipt
    // MUST fail conformance and keep the third-party catalog closed
    const brokenProductionDriver = {
      ...erpPacifico,
      evaluateTemplate(params: Parameters<typeof erpPacifico.evaluateTemplate>[0]) {
        if (params.evaluationInput.datasetKind === 'production') {
          return {
            ok: false as const,
            code: 'SYNTHETIC_ACTIVATION_REQUIRED',
            message: 'Always blocks production',
          };
        }
        return erpPacifico.evaluateTemplate(params);
      },
    };
    const brokenProdReport = runDualIntegratorConformance({
      sourceIntegrator: erpAndino,
      destinationIntegrator: brokenProductionDriver,
      sourceAuthorization: sourceAuth,
      destinationAuthorization: destinationAuth,
      foreignEntityAuthorization: foreignEntityAuth,
      controlRequest,
      cashflowInput: {
        datasetKind: 'synthetic',
        asOfDate: '2026-04-10',
        observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        observedAt: '2026-04-10T14:00:00.000Z',
        observedBankBalanceClp: 4_000_000,
        projectedInflowClp: 5_000_000,
        scheduledOutflowClp: 7_000_000,
        delayDays: 7,
      },
      receiptRequest: buildReceiptFixture(),
      evaluatedAt: '2026-04-10T15:15:00.000Z',
      activationSecret: SHARED_ACTIVATION_SECRET,
    });
    expect(brokenProdReport.passed).toBe(false);
    expect(brokenProdReport.thirdPartyCatalogOpen).toBe(false);
    expect(brokenProdReport.parity.templateCanonicalDigestMatched).toBe(false);
    expect(brokenProdReport.blockingReasons).toContain('TEMPLATE_PORTABILITY_DIVERGENCE');

    // A driver that misreports substantive receipt outcome or marks offline evidence as current
    // MUST fail receipt parity and keep the third-party catalog closed
    const misreportingReceiptDriver = {
      ...erpPacifico,
      verifyReceipt(params: Parameters<typeof erpPacifico.verifyReceipt>[0]) {
        const res = erpPacifico.verifyReceipt(params);
        return {
          ...res,
          report: {
            ...res.report,
            authorization: {
              ...res.report.authorization,
              mayUseAsCurrentEvidence: true,
            },
          },
        };
      },
    };
    const badReceiptReport = runDualIntegratorConformance({
      sourceIntegrator: erpAndino,
      destinationIntegrator: misreportingReceiptDriver,
      sourceAuthorization: sourceAuth,
      destinationAuthorization: destinationAuth,
      foreignEntityAuthorization: foreignEntityAuth,
      controlRequest,
      cashflowInput: {
        datasetKind: 'synthetic',
        asOfDate: '2026-04-10',
        observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        observedAt: '2026-04-10T14:00:00.000Z',
        observedBankBalanceClp: 4_000_000,
        projectedInflowClp: 5_000_000,
        scheduledOutflowClp: 7_000_000,
        delayDays: 7,
      },
      receiptRequest: buildReceiptFixture(),
      evaluatedAt: '2026-04-10T15:15:00.000Z',
      activationSecret: SHARED_ACTIVATION_SECRET,
    });
    expect(badReceiptReport.passed).toBe(false);
    expect(badReceiptReport.thirdPartyCatalogOpen).toBe(false);
    expect(badReceiptReport.parity.receiptVerificationMatched).toBe(false);
    expect(badReceiptReport.blockingReasons).toContain('RECEIPT_VERIFICATION_DIVERGENCE');

    // A driver that returns spoofed matching digests alongside diverged control/template payloads
    // MUST fail conformance and keep the third-party catalog closed
    const spoofedDigestDriver = {
      ...erpPacifico,
      evaluateControl(params: Parameters<typeof erpPacifico.evaluateControl>[0]) {
        const res = erpPacifico.evaluateControl(params);
        if (!res.ok) return res;
        return {
          ok: true as const,
          response: {
            ...res.response,
            result: 'clean' as const,
            cleanValidUntil: '2026-04-11T14:00:00.000Z',
          },
        };
      },
      evaluateTemplate(params: Parameters<typeof erpPacifico.evaluateTemplate>[0]) {
        const res = erpPacifico.evaluateTemplate(params);
        if (!res.ok) return res;
        return {
          ok: true as const,
          result: {
            ...res.result,
            scenarios: {
              ...res.result.scenarios,
              delayed: {
                ...res.result.scenarios.delayed,
                netBalanceClp: 9_999_999,
                status: 'surplus' as const,
                deficitClp: 0,
              },
            },
          },
        };
      },
    };
    const spoofedDigestReport = runDualIntegratorConformance({
      sourceIntegrator: erpAndino,
      destinationIntegrator: spoofedDigestDriver,
      sourceAuthorization: sourceAuth,
      destinationAuthorization: destinationAuth,
      foreignEntityAuthorization: foreignEntityAuth,
      controlRequest,
      cashflowInput: {
        datasetKind: 'synthetic',
        asOfDate: '2026-04-10',
        observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        observedAt: '2026-04-10T14:00:00.000Z',
        observedBankBalanceClp: 4_000_000,
        projectedInflowClp: 5_000_000,
        scheduledOutflowClp: 7_000_000,
        delayDays: 7,
      },
      receiptRequest: buildReceiptFixture(),
      evaluatedAt: '2026-04-10T15:15:00.000Z',
      activationSecret: SHARED_ACTIVATION_SECRET,
    });
    expect(spoofedDigestReport.passed).toBe(false);
    expect(spoofedDigestReport.thirdPartyCatalogOpen).toBe(false);
    expect(spoofedDigestReport.parity.controlCanonicalDigestMatched).toBe(false);
    expect(spoofedDigestReport.parity.templateCanonicalDigestMatched).toBe(false);
    expect(spoofedDigestReport.blockingReasons).toEqual(
      expect.arrayContaining(['CONTROL_PORTABILITY_DIVERGENCE', 'TEMPLATE_PORTABILITY_DIVERGENCE']),
    );

    // An independent integrator returning the exact same control, template, and receipt values
    // with reversed object property insertion order MUST still pass portability conformance
    const reverseKeysDeep = <T>(val: T): T => {
      if (val === null || typeof val !== 'object') return val;
      if (Array.isArray(val)) return val.map((item) => reverseKeysDeep(item)) as unknown as T;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>).reverse()) {
        out[k] = reverseKeysDeep(v);
      }
      return out as T;
    };
    const reorderedKeysDestinationDriver = {
      ...erpPacifico,
      evaluateControl(params: Parameters<typeof erpPacifico.evaluateControl>[0]) {
        const res = erpPacifico.evaluateControl(params);
        if (!res.ok) return res;
        return { ok: true as const, response: reverseKeysDeep(res.response) };
      },
      evaluateTemplate(params: Parameters<typeof erpPacifico.evaluateTemplate>[0]) {
        const res = erpPacifico.evaluateTemplate(params);
        if (!res.ok) return res;
        return { ok: true as const, result: reverseKeysDeep(res.result) };
      },
      verifyReceipt(params: Parameters<typeof erpPacifico.verifyReceipt>[0]) {
        const res = erpPacifico.verifyReceipt(params);
        return { ...res, report: reverseKeysDeep(res.report) };
      },
    };
    const reorderedKeysReport = runDualIntegratorConformance({
      sourceIntegrator: erpAndino,
      destinationIntegrator: reorderedKeysDestinationDriver,
      sourceAuthorization: sourceAuth,
      destinationAuthorization: destinationAuth,
      foreignEntityAuthorization: foreignEntityAuth,
      controlRequest,
      cashflowInput: {
        datasetKind: 'synthetic',
        asOfDate: '2026-04-10',
        observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
        observedAt: '2026-04-10T14:00:00.000Z',
        observedBankBalanceClp: 4_000_000,
        projectedInflowClp: 5_000_000,
        scheduledOutflowClp: 7_000_000,
        delayDays: 7,
      },
      receiptRequest: buildReceiptFixture(),
      evaluatedAt: '2026-04-10T15:15:00.000Z',
      activationSecret: SHARED_ACTIVATION_SECRET,
    });
    expect(reorderedKeysReport.passed).toBe(true);
    expect(reorderedKeysReport.thirdPartyCatalogOpen).toBe(true);
    expect(reorderedKeysReport.blockingReasons).toEqual([]);
  });

  it('keeps the third-party catalog strictly CLOSED when portability, isolation, or destination reauthorization fails', () => {
    const basePassing = {
      distinctIntegratorCount: 2,
      controlCanonicalDigestMatched: true,
      templateCanonicalDigestMatched: true,
      receiptVerificationMatched: true,
      sourceTokenRejectedAtDestination: true,
      destinationAuthorizedSucceeded: true,
      crossEntityRejectedAtSource: true,
      arbitraryCodeRejected: true,
      bindingSdkActionsBlocked: true,
      syntheticFirstActivationEnforced: true,
    };

    expect(evaluateThirdPartyCatalogGate(basePassing)).toEqual({
      thirdPartyCatalogOpen: true,
      code: 'THIRD_PARTY_CATALOG_ELIGIBLE',
      blockingReasons: [],
    });

    // Portability failure closes third-party catalog
    expect(
      evaluateThirdPartyCatalogGate({
        ...basePassing,
        controlCanonicalDigestMatched: false,
      }),
    ).toMatchObject({
      thirdPartyCatalogOpen: false,
      code: 'THIRD_PARTY_CATALOG_CLOSED',
      blockingReasons: ['CONTROL_PORTABILITY_DIVERGENCE'],
    });

    // Isolation failure closes third-party catalog
    expect(
      evaluateThirdPartyCatalogGate({
        ...basePassing,
        crossEntityRejectedAtSource: false,
      }),
    ).toMatchObject({
      thirdPartyCatalogOpen: false,
      code: 'THIRD_PARTY_CATALOG_CLOSED',
      blockingReasons: ['CROSS_ENTITY_ISOLATION_FAILED'],
    });

    // Missing second independent integrator closes third-party catalog
    expect(
      evaluateThirdPartyCatalogGate({
        ...basePassing,
        distinctIntegratorCount: 1,
      }),
    ).toMatchObject({
      thirdPartyCatalogOpen: false,
      code: 'THIRD_PARTY_CATALOG_CLOSED',
      blockingReasons: ['REQUIRES_TWO_INDEPENDENT_INTEGRATORS'],
    });
  });
});
