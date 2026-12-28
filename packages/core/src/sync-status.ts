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
