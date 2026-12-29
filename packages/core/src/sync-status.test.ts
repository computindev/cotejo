import { describe, expect, it } from 'vitest';
import {
  SyncStatusSchema,
  parseCanonicalSyncStatus,
  serializeCanonicalSyncStatus,
} from './sync-status.js';

const status = {
  version: 1 as const,
  caseId: '00000000-0000-4000-8000-000000000001',
  state: 'held' as const,
  revision: 1,
  validUntil: '2026-12-01T10:00:00.000Z',
};

describe('limited synchronization: status only', () => {
  it('accepts a bounded status, not a document or a command', () => {
    expect(SyncStatusSchema.parse(status)).toEqual(status);
    for (const field of ['url', 'destination', 'file', 'amount', 'rut', 'credential', 'headers', 'command']) {
      expect(SyncStatusSchema.safeParse({ ...status, [field]: 'synthetic-marker' }).success).toBe(false);
    }
  });

  it('rejects unknown versions, nested objects and unbounded values', () => {
    for (const change of [
      { version: 2 }, { state: 'approve' }, { state: { text: 'synthetic-marker' } },
      { caseId: 'https://example.invalid' }, { revision: 0 }, { revision: 1.5 },
      { revision: Number.MAX_SAFE_INTEGER + 1 }, { validUntil: '2026-02-30T12:00:00.000Z' },
      { validUntil: '2026-01-01T12:00:00.000000000Z' },
    ]) expect(SyncStatusSchema.safeParse({ ...status, ...change }).success).toBe(false);
  });

  it('requires canonical JSON bytes and rejects duplicate keys, rounded numbers and hidden content', () => {
    const canonical = serializeCanonicalSyncStatus(status);
    expect(parseCanonicalSyncStatus(canonical)).toEqual(status);

    for (const raw of [
      '{"caseId":"clave: texto-sintetico","version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":"held","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}',
      '{"version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":{"password":"synthetic-marker"},"state":"held","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}',
      '{"version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":"held","revision":1.00000000000000000000761112228,"validUntil":"2026-12-01T10:00:00.000Z"}',
      '{"version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":"\\u0068eld","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}',
      '{"caseId":"00000000-0000-4000-8000-000000000001","version":1,"state":"held","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}',
      `\uFEFF${canonical}`,
      ` ${canonical}`,
      `${canonical}\n`,
      '',
    ]) {
      expect(parseCanonicalSyncStatus(raw)).toBeNull();
    }
  });
});
