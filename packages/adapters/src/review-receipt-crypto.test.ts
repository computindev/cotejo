import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RECEIPT_AUDIENCE_DISCLOSURE_POLICY,
  REVIEW_RECEIPT_PURPOSE,
  REVIEW_RECEIPT_SCHEMA_VERSION,
  ReviewReceiptPayloadSchema,
  buildCanonicalOrganizationId,
  type ReviewReceiptPayload,
} from '@cotejo/core';
import {
  applyReceiptCurrencyLookup,
  buildTrustedIssuerRegistry,
  computeDocumentRefHash,
  generateReceiptSigningKeyPair,
  signReviewReceipt,
  verifyReviewReceiptOffline,
} from './review-receipt-crypto.js';

const VECTORS_DIR = path.resolve(import.meta.dirname, '../../../docs/vectors/review-receipt-v1');
const EVAL_NOW = new Date('2026-12-28T15:00:00.000Z');

function readVector(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, name), 'utf8')) as unknown;
}

describe('Portable Ed25519 Review Receipt (cotejo.review_receipt.v1)', () => {
  it('enforces schema invariants (clean TTL, non-clean null TTL, external_counterparty minimal disclosure)', () => {
    expect(RECEIPT_AUDIENCE_DISCLOSURE_POLICY.external_counterparty.includesDecisionActorId).toBe(
      false,
    );
    expect(RECEIPT_AUDIENCE_DISCLOSURE_POLICY.external_counterparty.authorizesPayments).toBe(false);
    expect(RECEIPT_AUDIENCE_DISCLOSURE_POLICY.auditor.includesRawSourceFiles).toBe(false);

    const tenantId = '11111111-1111-4111-8111-111111111111';
    const legalEntityId = '22222222-2222-4222-8222-222222222222';
    const base: ReviewReceiptPayload = {
      schemaVersion: REVIEW_RECEIPT_SCHEMA_VERSION,
      receiptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
      issuedAt: '2026-12-28T14:00:00.000Z',
      audience: 'external_counterparty',
      purpose: REVIEW_RECEIPT_PURPOSE,
      issuer: {
        organizationId: buildCanonicalOrganizationId(tenantId, legalEntityId),
        tenantId,
        legalEntityId,
        issuerLabel: 'Empresa Sintetica SpA',
      },
      subject: {
        obligationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9',
        documentRefHash: computeDocumentRefHash({
          issuerRut: '66666666-6',
          documentType: 'dte_33',
          folio: '004001',
          amountClp: 1_500_000,
          issuedAt: '2026-12-01T00:00:00.000Z',
        }),
        documentType: 'dte_33',
      },
      review: {
        assessmentId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9',
        controlKey: 'cl.sii.rpetc_cession',
        ruleVersion: 'cl.sii.rpetc_cession@v1',
        result: 'clean',
        reasonCode: 'NO_CESSION_FOUND',
        asOfRecordedAt: '2026-12-28T13:55:00.000Z',
        validUntil: '2026-12-29T13:55:00.000Z',
        evidence: [],
        decision: null,
        supersedes: null,
      },
    };

    expect(ReviewReceiptPayloadSchema.safeParse(base).success).toBe(true);

    // Hard Invariant #1: clean without validUntil MUST fail
    expect(
      ReviewReceiptPayloadSchema.safeParse({
        ...base,
        review: { ...base.review, validUntil: null },
      }).success,
    ).toBe(false);

    // Non-clean with non-null validUntil MUST fail
    expect(
      ReviewReceiptPayloadSchema.safeParse({
        ...base,
        review: { ...base.review, result: 'exception', validUntil: '2026-12-29T13:55:00.000Z' },
      }).success,
    ).toBe(false);

    // external_counterparty MUST reject raw folio / issuerRut / amountClp / actorId
    expect(
      ReviewReceiptPayloadSchema.safeParse({
        ...base,
        subject: { ...base.subject, folio: '4001' },
      }).success,
    ).toBe(false);
    expect(
      ReviewReceiptPayloadSchema.safeParse({
        ...base,
        review: {
          ...base.review,
          decision: {
            decisionId: 'ffffffff-ffff-4fff-8fff-fffffffffff9',
            action: 'approve_for_payment',
            status: 'active',
            recordedAt: '2026-12-28T13:59:00.000Z',
            actorId: 'cfo@sintetico.test',
          },
        },
      }).success,
    ).toBe(false);

    // auditor audience MAY include bounded subject fields & actorId
    expect(
      ReviewReceiptPayloadSchema.safeParse({
        ...base,
        audience: 'auditor',
        subject: { ...base.subject, folio: '4001', issuerRut: '66666666-6', amountClp: 1_500_000 },
      }).success,
    ).toBe(true);
  });

  it('verifies all 9 committed portable synthetic vectors and confirms zero private keys in docs/vectors', () => {
    const files = fs.readdirSync(VECTORS_DIR).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const file of files) {
      const raw = fs.readFileSync(path.join(VECTORS_DIR, file), 'utf8');
      expect(raw).not.toMatch(/PRIVATE KEY/);
      expect(raw).not.toContain('"d":');
    }

    const trustStore = readVector('trust-store.synthetic.json');

    // 1. Valid receipt offline: integrity+provenance valid, but currency is unknown & blocked as current evidence
    const validReport = verifyReviewReceiptOffline(
      readVector('valid-receipt.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );
    expect(validReport.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: true,
      locallyExpired: false,
      keyStatus: 'active',
      reasonCode: 'OK',
    });
    expect(validReport.currencyVerification).toMatchObject({
      mode: 'offline_unconfirmed',
      status: 'unknown',
      reasonCode: 'CURRENCY_UNCONFIRMED_OFFLINE',
    });
    expect(validReport.authorization).toEqual({
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: false,
      blockedReason: 'CURRENCY_UNCONFIRMED_OFFLINE',
    });

    // 2. Tampered content
    const tampered = verifyReviewReceiptOffline(
      readVector('tampered-receipt.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );
    expect(tampered.localVerification).toMatchObject({
      integrityValid: false,
      provenanceValid: false,
      reasonCode: 'PAYLOAD_HASH_MISMATCH',
    });

    // 3. Unknown issuer
    const unknown = verifyReviewReceiptOffline(
      readVector('unknown-issuer-receipt.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );
    expect(unknown.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: false,
      reasonCode: 'UNKNOWN_ISSUER',
    });

    // 4. Cross-organization confusion (Org B key signing Org A claim)
    const crossOrg = verifyReviewReceiptOffline(
      readVector('cross-org-confusion-receipt.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );
    expect(crossOrg.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: false,
      reasonCode: 'ISSUER_ORGANIZATION_MISMATCH',
    });

    // 5. Revoked key
    const revoked = verifyReviewReceiptOffline(
      readVector('revoked-key-receipt.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );
    expect(revoked.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: false,
      keyStatus: 'revoked',
      reasonCode: 'KEY_REVOKED',
    });

    // 6. Rotated key before vs after retiredAt
    const rotatedValid = verifyReviewReceiptOffline(
      readVector('rotated-key-valid.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );
    expect(rotatedValid.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: true,
      keyStatus: 'rotated_grace',
      reasonCode: 'OK',
    });

    const rotatedTooLate = verifyReviewReceiptOffline(
      readVector('rotated-key-post-retirement.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );
    expect(rotatedTooLate.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: false,
      keyStatus: 'rotated_grace',
      reasonCode: 'KEY_RETIRED_BEFORE_ISSUANCE',
    });

    // 7. Locally expired receipt
    const expired = verifyReviewReceiptOffline(
      readVector('expired-receipt.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );
    expect(expired.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: true,
      locallyExpired: true,
      reasonCode: 'OK',
    });
    expect(expired.authorization).toMatchObject({
      mayAuthorizePayment: false,
      mayUseAsCurrentEvidence: false,
      blockedReason: 'RECEIPT_LOCALLY_EXPIRED',
    });
  });

  it('separates local verification from live currency confirmation and fails closed when disconnected or superseded', () => {
    const trustStore = readVector('trust-store.synthetic.json');
    const offline = verifyReviewReceiptOffline(
      readVector('valid-receipt.synthetic.json'),
      trustStore,
      { evaluatedAt: EVAL_NOW },
    );

    // Disconnected verifier -> unknown currency, blocked
    const disconnected = applyReceiptCurrencyLookup(offline, {
      kind: 'unreachable',
      error: 'ECONNREFUSED',
    });
    expect(disconnected.currencyVerification).toMatchObject({
      mode: 'online_unreachable',
      status: 'unknown',
      reasonCode: 'CURRENCY_LOOKUP_UNAVAILABLE',
    });
    expect(disconnected.authorization).toMatchObject({
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: false,
      blockedReason: 'CURRENCY_LOOKUP_UNAVAILABLE',
    });

    // Superseded online response -> blocked
    const superseded = applyReceiptCurrencyLookup(offline, {
      kind: 'response',
      response: {
        schemaVersion: 'cotejo.review_receipt_status.v1',
        checkedAt: EVAL_NOW.toISOString(),
        organizationId: offline.organizationId,
        obligationId: offline.obligationId,
        assessmentId: offline.assessmentId,
        controlKey: offline.controlKey,
        status: 'superseded',
        reasonCode: 'ASSESSMENT_SUPERSEDED',
        keyStatus: 'active',
        currentValidUntil: null,
        supersededByAssessmentId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9',
        supersededAt: '2026-12-28T14:30:00.000Z',
        decisionStatus: 'superseded_by_recheck',
        mayAuthorizePayment: false,
        grantsSourceFileAccess: false,
      },
    });
    expect(superseded.currencyVerification.status).toBe('superseded');
    expect(superseded.authorization.mayUseAsCurrentEvidence).toBe(false);
    expect(superseded.authorization.mayAuthorizePayment).toBe(false);

    // Current online response -> mayUseAsCurrentEvidence = true, STILL never authorizes payment or source file access
    const current = applyReceiptCurrencyLookup(offline, {
      kind: 'response',
      response: {
        schemaVersion: 'cotejo.review_receipt_status.v1',
        checkedAt: EVAL_NOW.toISOString(),
        organizationId: offline.organizationId,
        obligationId: offline.obligationId,
        assessmentId: offline.assessmentId,
        controlKey: offline.controlKey,
        status: 'current',
        reasonCode: 'RECEIPT_CURRENT',
        keyStatus: 'active',
        currentValidUntil: '2026-12-29T13:55:00.000Z',
        supersededByAssessmentId: null,
        supersededAt: null,
        decisionStatus: 'active',
        mayAuthorizePayment: false,
        grantsSourceFileAccess: false,
      },
    });
    expect(current.currencyVerification.status).toBe('current');
    expect(current.authorization).toEqual({
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: true,
      blockedReason: null,
    });

    // Signer refuses to sign a payload for a different organization
    const tenantA = '11111111-1111-4111-8111-111111111111';
    const entityA = '22222222-2222-4222-8222-222222222222';
    const key = generateReceiptSigningKeyPair({ kid: 'k1' });
    const reg = buildTrustedIssuerRegistry({
      updatedAt: EVAL_NOW.toISOString(),
      issuers: [
        {
          organizationId: buildCanonicalOrganizationId(tenantA, entityA),
          tenantId: tenantA,
          legalEntityId: entityA,
          issuerLabel: 'Alfa',
          keys: [
            {
              kid: key.kid,
              status: 'active',
              publicKeyJwk: key.publicKeyJwk,
              keyThumbprint: key.keyThumbprint,
              validFrom: key.validFrom,
            },
          ],
        },
      ],
    });
    expect(reg.issuers).toHaveLength(1);
    const validJson = readVector('valid-receipt.synthetic.json') as { payload: ReviewReceiptPayload };
    expect(() =>
      signReviewReceipt(validJson.payload, {
        kid: key.kid,
        organizationId: 'urn:cotejo:org:33333333-3333-4333-8333-333333333333:44444444-4444-4444-8444-444444444444',
        privateKeyPem: key.privateKeyPem,
      }),
    ).toThrow(/SIGNER_ORGANIZATION_MISMATCH/);
  });
});
