import { z } from 'zod';
import { CoverageReasonCodeSchema } from './derive-coverage.js';
import { SourceCoverageStatusSchema } from './types.js';

/**
 * Provider readiness tier for external pull connectors.
 * - `fixture_only`: verified solely against deterministic local fixtures; disabled for live ledger mutation by default.
 * - `live_verified`: verified against an authorized live canary run.
 */
export const ProviderReadinessSchema = z.enum(['fixture_only', 'live_verified']);
export type ProviderReadiness = z.infer<typeof ProviderReadinessSchema>;

/**
 * Append-only Kody-style monotonic credential lock event kinds.
 */
export const VaultLockEventKindSchema = z.enum([
  'created',
  'narrowed',
  'widen_requested',
  'widen_confirmed',
  'revoked',
]);
export type VaultLockEventKind = z.infer<typeof VaultLockEventKindSchema>;

/**
 * Scope policy governing which hosts, operations, and expiry bound a vaulted credential.
 */
export const VaultLockPolicySchema = z.object({
  hosts: z.array(z.string().min(1).max(255)),
  operations: z.array(z.string().min(1).max(128)),
  expiresAt: z.string().datetime().nullable(),
});
export type VaultLockPolicy = z.infer<typeof VaultLockPolicySchema>;

export const VaultLockStateSchema = z.object({
  credentialId: z.string().uuid(),
  seq: z.number().int().nonnegative(),
  lastEventKind: VaultLockEventKindSchema,
  policy: VaultLockPolicySchema,
  revoked: z.boolean(),
  pendingWidenSeq: z.number().int().positive().nullable().optional(),
});
export type VaultLockState = z.infer<typeof VaultLockStateSchema>;

export const TelemetryHttpMethodSchema = z.enum([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);
export type TelemetryHttpMethod = z.infer<typeof TelemetryHttpMethodSchema>;

export const TelemetryCredentialOutcomeSchema = z.enum(['allowed', 'denied']);
export type TelemetryCredentialOutcome = z.infer<
  typeof TelemetryCredentialOutcomeSchema
>;

export const TelemetryCredentialReasonCodeSchema = z.enum([
  'AUTHORIZED',
  'CREDENTIAL_NOT_FOUND',
  'CREDENTIAL_REVOKED',
  'CREDENTIAL_EXPIRED',
  'HOST_NOT_ALLOWED',
  'OPERATION_NOT_ALLOWED',
  'REDIRECT_BLOCKED',
  'PRIVATE_IP_BLOCKED',
  'AUDIT_LOG_FAILED',
  'DECRYPT_FAILED',
]);
export type TelemetryCredentialReasonCode = z.infer<
  typeof TelemetryCredentialReasonCodeSchema
>;

const TelemetryBaseFields = {
  v: z.literal(1),
  at: z.string().datetime(),
  durationMs: z.number().nonnegative(),
};

export const HttpRequestTelemetryEventSchema = z
  .object({
    ...TelemetryBaseFields,
    type: z.literal('http.request'),
    /** Route template only (e.g. '/api/obligations/:id/audit'); NEVER raw URLs or query strings. */
    route: z
      .string()
      .min(1)
      .max(200)
      .refine((r) => !r.includes('?') && !r.includes('#'), {
        message:
          'Telemetry route must be a route template without query parameters or fragments',
      }),
    method: TelemetryHttpMethodSchema,
    status: z.number().int().min(100).max(599),
  })
  .strict();

export const SyncRunTelemetryEventSchema = z
  .object({
    ...TelemetryBaseFields,
    type: z.literal('sync.run'),
    provider: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9_.-]+$/),
    coverage: SourceCoverageStatusSchema,
    reasonCode: CoverageReasonCodeSchema,
  })
  .strict();

export const CredentialAccessTelemetryEventSchema = z
  .object({
    ...TelemetryBaseFields,
    type: z.literal('credential.access'),
    outcome: TelemetryCredentialOutcomeSchema,
    reasonCode: TelemetryCredentialReasonCodeSchema,
  })
  .strict();

/**
 * Zero-OTel redacted telemetry event contract.
 * Strictly route templates, allowlisted reason codes, and zero PII/secrets.
 */
export const CotejoTelemetryEventSchema = z.discriminatedUnion('type', [
  HttpRequestTelemetryEventSchema,
  SyncRunTelemetryEventSchema,
  CredentialAccessTelemetryEventSchema,
]);
export type CotejoTelemetryEvent = z.infer<typeof CotejoTelemetryEventSchema>;
