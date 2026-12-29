import { z } from 'zod';

// A projection, not a payment decision. No payload, destination or free-text extension.
export const SyncStatusSchema = z.object({
  version: z.literal(1),
  caseId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  state: z.enum(['held', 'ready']),
  revision: z.number().int().safe().positive(),
  validUntil: z.string().length(24).datetime({ precision: 3 }),
}).strict();
export type SyncStatus = z.infer<typeof SyncStatusSchema>;

export function serializeCanonicalSyncStatus(status: SyncStatus): string {
  const parsed = SyncStatusSchema.parse(status);
  return JSON.stringify({
    version: parsed.version,
    caseId: parsed.caseId,
    state: parsed.state,
    revision: parsed.revision,
    validUntil: parsed.validUntil,
  });
}

// Reject duplicate keys, rounded numbers, unicode escapes, BOM, whitespace or reordered keys.
export function parseCanonicalSyncStatus(raw: string): SyncStatus | null {
  if (raw.length === 0) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = SyncStatusSchema.safeParse(decoded);
  if (!parsed.success) return null;
  if (raw !== serializeCanonicalSyncStatus(parsed.data)) return null;
  return parsed.data;
}
