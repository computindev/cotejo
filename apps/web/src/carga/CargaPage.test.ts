import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildUploadCommitPayload } from './CargaPage';
import { commitUpload } from '../cockpit-api';

describe('CargaPage fresh-download attestation wiring (Issue #79)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const basePreview = (kind: string, requiresAttestation: boolean) => ({
    tenantId: '11111111-1111-4111-8111-111111111111',
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    requiresAttestation,
    file: { payloadSha256: 'a'.repeat(64), kind },
  });

  it('omits attestFreshDownload by default for RCV and bank uploads so expired bytes never silently renew', () => {
    for (const kind of ['sii_rcv_csv', 'bank_csv', 'bank_ofx']) {
      const payload = buildUploadCommitPayload({
        filename: 'archivo.csv',
        contentBase64: 'YWJj',
        preview: basePreview(kind, false),
        downloadedAt: '2026-12-28T14:00',
        attestComplete: false,
        attestFreshOther: false,
      });
      expect(payload).not.toHaveProperty('attestFreshDownload');
      expect(payload).not.toHaveProperty('attestComplete');
    }
  });

  it('sends attestFreshDownload=true for RCV and bank uploads only when explicitly checked by the user', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          kind: 'bank_csv',
          status: 'complete',
          recordCount: 2,
          validUntil: '2026-12-29T14:00:00.000Z',
          warnings: [],
          delta: {
            addedCount: 0,
            changedCount: 0,
            newlyRed: [],
            newlyGreen: [],
            newlyPaid: [],
            newlyHeld: [],
            supersededApprovals: [],
            summaryLinesEs: [],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const payload = buildUploadCommitPayload({
      filename: 'cartola.csv',
      contentBase64: 'YWJj',
      preview: basePreview('bank_csv', false),
      downloadedAt: '2026-12-28T14:00',
      attestComplete: false,
      attestFreshOther: true,
    });
    expect(payload.attestFreshDownload).toBe(true);

    await commitUpload(payload);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0]![1]?.body)) as Record<string, unknown>;
    expect(sentBody.attestFreshDownload).toBe(true);
  });

  it('keeps downloadedAt and attestComplete wired for RPETC uploads', () => {
    const payload = buildUploadCommitPayload({
      filename: 'cesiones.txt',
      contentBase64: 'YWJj',
      preview: basePreview('sii_rpetc_csv', true),
      downloadedAt: '2026-12-28T14:00:00.000Z',
      attestComplete: true,
      attestFreshOther: false,
    });
    expect(payload.attestComplete).toBe(true);
    expect(payload.downloadedAt).toBe('2026-12-28T14:00:00.000Z');
    expect(payload).not.toHaveProperty('attestFreshDownload');
  });
});
