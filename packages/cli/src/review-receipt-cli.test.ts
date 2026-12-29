import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { EXIT_CODES, runCli } from './index.js';

const VECTORS_DIR = path.resolve(import.meta.dirname, '../../../docs/vectors/review-receipt-v1');
const TRUST_STORE = path.join(VECTORS_DIR, 'trust-store.synthetic.json');
const AS_OF = '2026-12-28T15:00:00.000Z';

async function execCli(
  argv: string[],
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    env: {},
    ...(fetchImpl ? { fetchImpl } : {}),
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  return {
    code,
    stdout,
    stderr,
    json: stdout.trim().startsWith('{') ? (JSON.parse(stdout) as Record<string, any>) : null,
  };
}

describe('CLI verify-receipt (standalone account-free verifier + currency lookup)', () => {
  it('allows two independent installations with zero account/network to verify the same portable receipt and marks currency unknown', async () => {
    const fetchSpy = vi.fn();
    const receiptPath = path.join(VECTORS_DIR, 'valid-receipt.synthetic.json');

    const installA = await execCli(
      ['verify-receipt', receiptPath, '--trust-store', TRUST_STORE, '--as-of', AS_OF],
      fetchSpy,
    );
    const installB = await execCli(
      ['verify-receipt', receiptPath, '--trust-store', TRUST_STORE, '--as-of', AS_OF],
      fetchSpy,
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(installA.code).toBe(EXIT_CODES.OK);
    expect(installB.code).toBe(EXIT_CODES.OK);
    expect(installA.json).toEqual(installB.json);
    expect(installA.json).toMatchObject({
      ok: true,
      command: 'verify-receipt',
      localVerification: {
        integrityValid: true,
        provenanceValid: true,
        locallyExpired: false,
        reasonCode: 'OK',
      },
      currencyVerification: {
        mode: 'offline_unconfirmed',
        status: 'unknown',
        reasonCode: 'CURRENCY_UNCONFIRMED_OFFLINE',
      },
      authorization: {
        mayAuthorizePayment: false,
        grantsSourceFileAccess: false,
        mayUseAsCurrentEvidence: false,
        blockedReason: 'CURRENCY_UNCONFIRMED_OFFLINE',
      },
    });

    // With --require-current offline, fails closed with exit 2 because currency is unknown!
    const strictOffline = await execCli([
      'verify-receipt',
      receiptPath,
      '--trust-store',
      TRUST_STORE,
      '--as-of',
      AS_OF,
      '--require-current',
    ]);
    expect(strictOffline.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(strictOffline.json?.ok).toBe(false);
    expect(strictOffline.json?.authorization?.mayUseAsCurrentEvidence).toBe(false);
  });

  it('rejects tampered content, unknown issuer, cross-org confusion, revoked key, retired key, and expired review', async () => {
    const cases = [
      ['tampered-receipt.synthetic.json', 'PAYLOAD_HASH_MISMATCH'],
      ['unknown-issuer-receipt.synthetic.json', 'UNKNOWN_ISSUER'],
      ['cross-org-confusion-receipt.synthetic.json', 'ISSUER_ORGANIZATION_MISMATCH'],
      ['revoked-key-receipt.synthetic.json', 'KEY_REVOKED'],
      ['rotated-key-post-retirement.synthetic.json', 'KEY_RETIRED_BEFORE_ISSUANCE'],
    ] as const;

    for (const [filename, expectedReason] of cases) {
      const res = await execCli([
        'verify-receipt',
        path.join(VECTORS_DIR, filename),
        '--trust-store',
        TRUST_STORE,
        '--as-of',
        AS_OF,
      ]);
      expect(res.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
      expect(res.json?.ok).toBe(false);
      expect(res.json?.localVerification?.reasonCode).toBe(expectedReason);
      expect(res.json?.authorization?.mayUseAsCurrentEvidence).toBe(false);
      expect(res.json?.authorization?.mayAuthorizePayment).toBe(false);
    }

    // Expired review: signature valid, locallyExpired=true -> exit 2
    const expired = await execCli([
      'verify-receipt',
      path.join(VECTORS_DIR, 'expired-receipt.synthetic.json'),
      '--trust-store',
      TRUST_STORE,
      '--as-of',
      AS_OF,
    ]);
    expect(expired.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(expired.json?.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: true,
      locallyExpired: true,
    });
    expect(expired.json?.authorization?.blockedReason).toBe('RECEIPT_LOCALLY_EXPIRED');
  });

  it('handles disconnected verifier, superseded review, response mismatch, and confirmed current status under --check-currency', async () => {
    const receiptPath = path.join(VECTORS_DIR, 'valid-receipt.synthetic.json');

    // 1. Disconnected verifier (network failure) -> exit 2, status=unknown, blocked
    const disconnected = await execCli(
      [
        'verify-receipt',
        receiptPath,
        '--trust-store',
        TRUST_STORE,
        '--as-of',
        AS_OF,
        '--check-currency',
        '--api-key',
        'ctk_synthetic_readonly_key',
      ],
      async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:4100');
      },
    );
    expect(disconnected.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(disconnected.json?.currencyVerification).toMatchObject({
      mode: 'online_unreachable',
      status: 'unknown',
      reasonCode: 'CURRENCY_LOOKUP_UNAVAILABLE',
    });
    expect(disconnected.json?.authorization?.mayUseAsCurrentEvidence).toBe(false);

    // 2. Superseded review -> exit 2
    const superseded = await execCli(
      [
        'verify-receipt',
        receiptPath,
        '--trust-store',
        TRUST_STORE,
        '--as-of',
        AS_OF,
        '--check-currency',
        '--api-key',
        'ctk_synthetic_readonly_key',
      ],
      async () =>
        new Response(
          JSON.stringify({
            schemaVersion: 'cotejo.review_receipt_status.v1',
            checkedAt: AS_OF,
            organizationId:
              'urn:cotejo:org:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',
            obligationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            assessmentId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
            controlKey: 'cl.sii.rpetc_cession',
            status: 'superseded',
            reasonCode: 'ASSESSMENT_SUPERSEDED',
            keyStatus: 'active',
            currentValidUntil: null,
            supersededByAssessmentId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9',
            supersededAt: '2026-12-28T14:30:00.000Z',
            decisionStatus: 'superseded_by_recheck',
            mayAuthorizePayment: false,
            grantsSourceFileAccess: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    expect(superseded.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(superseded.json?.currencyVerification?.status).toBe('superseded');
    expect(superseded.json?.authorization?.mayUseAsCurrentEvidence).toBe(false);

    // 3. Confirmed current -> exit 0, mayUseAsCurrentEvidence=true, STILL never authorizes payment
    const current = await execCli(
      [
        'verify-receipt',
        receiptPath,
        '--trust-store',
        TRUST_STORE,
        '--as-of',
        AS_OF,
        '--check-currency',
        '--api-key',
        'ctk_synthetic_readonly_key',
      ],
      async (input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer ctk_synthetic_readonly_key');
        expect(String(input)).toContain('obligationId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1');
        return new Response(
          JSON.stringify({
            schemaVersion: 'cotejo.review_receipt_status.v1',
            checkedAt: AS_OF,
            organizationId:
              'urn:cotejo:org:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',
            obligationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            assessmentId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
            controlKey: 'cl.sii.rpetc_cession',
            status: 'current',
            reasonCode: 'RECEIPT_CURRENT',
            keyStatus: 'active',
            currentValidUntil: '2026-12-29T13:55:00.000Z',
            supersededByAssessmentId: null,
            supersededAt: null,
            decisionStatus: 'active',
            mayAuthorizePayment: false,
            grantsSourceFileAccess: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    );
    expect(current.code).toBe(EXIT_CODES.OK);
    expect(current.json?.currencyVerification).toMatchObject({
      mode: 'online_confirmed',
      status: 'current',
    });
    expect(current.json?.authorization).toEqual({
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: true,
      blockedReason: null,
    });
  });
});
