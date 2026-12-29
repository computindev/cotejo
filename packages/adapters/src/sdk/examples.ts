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
  OPEN_DRAFT_PROPOSAL_VERSION,
  OPEN_SDK_SCHEMA_VERSION,
  buildOpenDraftProposal,
  evaluateOpenReadControl,
  verifyOpenReceipt,
  type OpenDraftProposalResponse,
  type OpenReadControlResponse,
  type OpenReceiptVerifyResponse,
} from './contracts.js';
import {
  CASHFLOW_DELAY_7D_TEMPLATE_V1,
  activateTemplateOnSyntheticData,
  type CashflowDelayEvaluationResult,
} from './templates.js';

export const SYNTHETIC_TENANT_ID = '11111111-1111-4111-8111-111111111111';
export const SYNTHETIC_ENTITY_ID = '22222222-2222-4222-8222-222222222222';
export const SYNTHETIC_OBLIGATION_ID = '33333333-3333-4333-8333-333333333333';
export const SYNTHETIC_SNAPSHOT_ID = '44444444-4444-4444-8444-444444444444';
export const SYNTHETIC_ASSESSMENT_ID = '55555555-5555-4555-8555-555555555555';

/**
 * Published Example 1: Read-only bitemporal cession control evaluation.
 * Zero credentials, zero network calls, zero private Cotejo internals.
 */
export function runReadControlExample(): OpenReadControlResponse {
  return evaluateOpenReadControl({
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
      dueDate: '2026-05-01T12:00:00.000Z',
    },
    snapshots: [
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
    cessions: [],
  });
}

export const SYNTHETIC_DRAFT_SIGNING_SECRET = 'synthetic-local-draft-signing-secret-only';

/**
 * Published Example 2: Non-binding decision draft proposal producing a signed
 * `/review#draft=<token>` URL compatible with Cotejo's authenticated human sign-off flow.
 * Never approves payment, never executes transfers, never modifies bank accounts.
 */
export function runDraftProposalExample(
  draftSigningSecret: string = SYNTHETIC_DRAFT_SIGNING_SECRET,
): OpenDraftProposalResponse {
  return buildOpenDraftProposal(
    {
      schemaVersion: OPEN_DRAFT_PROPOSAL_VERSION,
      tenantId: SYNTHETIC_TENANT_ID,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      obligationId: SYNTHETIC_OBLIGATION_ID,
      expectedAssessmentId: SYNTHETIC_ASSESSMENT_ID,
      proposedAction: 'approve_for_payment',
      rationale: 'Synthetic invoice 5010 verified clean on RPETC snapshot; proposing human review.',
      agentLabel: 'erp-example-agent',
      reviewBaseUrl: 'http://127.0.0.1:4100',
      issuedAt: '2026-04-10T15:05:00.000Z',
      ttlSeconds: 900,
    },
    { draftSigningSecret },
  );
}

/**
 * Published Example 3: Offline Ed25519 verification of a portable review receipt.
 * Runs 100% locally without accounts, network, or source bank/SII files.
 */
export function runVerifyReceiptExample(): OpenReceiptVerifyResponse {
  const keyPair = generateReceiptSigningKeyPair({
    kid: 'synthetic-sdk-example-2026',
    validFrom: '2026-01-01T00:00:00.000Z',
  });
  const organizationId = buildCanonicalOrganizationId(SYNTHETIC_TENANT_ID, SYNTHETIC_ENTITY_ID);
  const payload: ReviewReceiptPayload = {
    schemaVersion: REVIEW_RECEIPT_SCHEMA_VERSION,
    receiptId: '77777777-7777-4777-8777-777777777777',
    issuedAt: '2026-04-10T15:00:00.000Z',
    audience: 'external_counterparty',
    purpose: REVIEW_RECEIPT_PURPOSE,
    issuer: {
      organizationId,
      tenantId: SYNTHETIC_TENANT_ID,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      issuerLabel: 'Empresa Sintetica Ejemplo SpA',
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
      assessmentId: SYNTHETIC_ASSESSMENT_ID,
      controlKey: 'cl.sii.rpetc_cession',
      ruleVersion: 'v1.0.0',
      result: 'clean',
      reasonCode: 'NO_VISIBLE_CESSION',
      asOfRecordedAt: '2026-04-10T15:00:00.000Z',
      validUntil: '2026-04-11T14:00:00.000Z',
      evidence: [
        {
          evidenceId: null,
          kind: 'rpetc_snapshot',
          source: 'sii_rpetc',
          sourceSnapshotId: SYNTHETIC_SNAPSHOT_ID,
          payloadSha256: 'a'.repeat(64),
          effectiveAt: '2026-04-10T14:00:00.000Z',
          recordedAt: '2026-04-10T14:00:00.000Z',
          validUntil: '2026-04-11T14:00:00.000Z',
        },
      ],
      decision: null,
      supersedes: null,
    },
  };
  const signed = signReviewReceipt(payload, {
    organizationId,
    kid: keyPair.kid,
    privateKeyPem: keyPair.privateKeyPem,
  });
  const trustStore: TrustedIssuerRegistry = {
    schemaVersion: ISSUER_TRUST_STORE_SCHEMA_VERSION,
    updatedAt: '2026-04-10T15:00:00.000Z',
    issuers: [
      {
        organizationId,
        tenantId: SYNTHETIC_TENANT_ID,
        legalEntityId: SYNTHETIC_ENTITY_ID,
        issuerLabel: 'Empresa Sintetica Ejemplo SpA',
        keys: [
          {
            kid: keyPair.kid,
            status: 'active',
            validFrom: keyPair.validFrom,
            publicKeyJwk: keyPair.publicKeyJwk,
            keyThumbprint: keyPair.keyThumbprint,
          },
        ],
      },
    ],
  };

  return verifyOpenReceipt({
    schemaVersion: OPEN_SDK_SCHEMA_VERSION,
    receipt: signed,
    trustStore,
    evaluatedAt: '2026-04-10T15:30:00.000Z',
  });
}

/**
 * Published Example 4: Synthetic activation of the 7-day cash-flow delay template
 * verifying +$2.000.000 surplus on time vs -$3.000.000 deficit on 7-day delay.
 */
export function runCashflowDelay7dExample(): CashflowDelayEvaluationResult {
  const activated = activateTemplateOnSyntheticData(
    CASHFLOW_DELAY_7D_TEMPLATE_V1,
    {
      datasetKind: 'synthetic',
      asOfDate: '2026-04-10',
      observedSnapshotId: SYNTHETIC_SNAPSHOT_ID,
      observedAt: '2026-04-10T14:00:00.000Z',
      observedBankBalanceClp: 4_000_000,
      projectedInflowClp: 5_000_000,
      scheduledOutflowClp: 7_000_000,
      delayDays: 7,
    },
    '2026-04-10T15:00:00.000Z',
  );
  if (!activated.ok) {
    throw new Error(`Cashflow example failed unexpectedly: ${activated.code}`);
  }
  return activated.evaluation;
}
