import { describe, expect, it } from 'vitest';
import {
  OUTPUT_CHANNEL_CONTRACTS,
  OutputChannelSchema,
  buildChannelOutputEvent,
  checkCanaryLeakage,
  evaluateOriginalRetention,
  parameterizeRoutePath,
  type ExecutionOutcome,
  type OutputChannel,
} from './privacy-outputs.js';

const CANARIES = Object.freeze({
  rut: '76.000.001-9',
  rutCompact: '76000001-9',
  legalName: 'Proveedor Señuelo Sintético SpA',
  folio: '99887766',
  amountClp: '4875123',
  bankAccount: '00-123-45678-90',
  siiSecret: 'clave-senuelo-sii-01',
  sessionToken: 'ctk_senuelo_secret_01',
  email: 'tesoreria@senuelo.invalid',
  xmlSnippet: '<RUTEmisor>76000001-9</RUTEmisor>',
});

const CORRELATION_ID = 'corr-20261228-0001';
const CASE_REF_HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const AT = '2026-12-28T12:00:00.000Z';

function makeValidChannelPayload(
  channel: OutputChannel,
  outcome: ExecutionOutcome,
): Record<string, unknown> {
  const reasonByOutcome = {
    success: 'OK',
    parse_error: 'INVALID_JSON',
    cancelled: 'OPERATION_CANCELLED',
    retry: 'RETRY_SCHEDULED',
  } as const;
  const base = {
    v: 1,
    at: AT,
    correlationId: CORRELATION_ID,
    outcome,
    stage: 'ingest',
    reasonCode: reasonByOutcome[outcome],
  };
  const safeRoute = parameterizeRoutePath(
    `https://host.invalid/api/obligations/12345678-1234-4123-8123-1234567890ab/rut/${CANARIES.rut}?token=${CANARIES.sessionToken}&email=${CANARIES.email}#frag`,
  );

  switch (channel) {
    case 'provider_errors':
      return { ...base, channel, providerCode: 'sii_rpetc', httpStatus: outcome === 'success' ? 200 : 503, retryable: outcome === 'retry', attempt: 1 };
    case 'traces':
      return { ...base, channel, spanCode: 'http.ingest', routeTemplate: safeRoute, durationMs: 12.5 };
    case 'metrics':
      return { ...base, channel, metricName: 'cotejo.ingest.duration', routeTemplate: safeRoute, value: 12.5, unit: 'ms' };
    case 'analytics':
      return { ...base, channel, eventCode: 'upload.completed', routeTemplate: safeRoute, actorKind: 'human' };
    case 'dead_letter_queue':
      return { ...base, channel, jobKind: 'rpetc.pull', caseRefHash: CASE_REF_HASH, attempt: 2, retryable: outcome === 'retry' };
    case 'operational_backups':
      return { ...base, channel, backupId: 'bkp-20261228-01', archiveSha256: CASE_REF_HASH, retentionClass: 'audit_only', sizeBytes: 4096 };
    case 'mcp_output':
      return { ...base, channel, toolName: 'get_semaforo', caseRefHash: CASE_REF_HASH, scopeCode: 'mcp:read' };
    case 'assistant_prompts':
      return { ...base, channel, intentCode: 'explain_blocked_payment', promptTemplateVersion: 'v1', containsClientDocuments: false };
    case 'external_alerts':
      return { ...base, channel, severity: outcome === 'success' ? 'info' : 'warning', routeTemplate: safeRoute, runbookCode: 'rb.ingest.01' };
    case 'support_views':
      return { ...base, channel, caseRefHash: CASE_REF_HASH, routeTemplate: safeRoute, httpStatus: outcome === 'parse_error' ? 400 : 200 };
    case 'ci_artifacts':
      return { ...base, channel, jobCode: 'ci.verify', commitSha: 'abcdef123456', artifactDigest: CASE_REF_HASH, syntheticOnly: true };
  }
}

describe('Privacy output contracts (Issue #4)', () => {
  it('registers positive-list governance metadata for all 11 mandatory channels and excludes private data', () => {
    expect(OutputChannelSchema.options).toHaveLength(11);
    for (const channel of OutputChannelSchema.options) {
      const contract = OUTPUT_CHANNEL_CONTRACTS[channel];
      expect(contract.domain).toBe('technical_output');
      expect(contract.allowsPrivateData).toBe(false);
      expect(contract.retentionDays).toBeGreaterThan(0);
      expect(contract.purpose.length).toBeGreaterThan(10);
      expect(contract.audience.length).toBeGreaterThan(3);
      expect(contract.location.length).toBeGreaterThan(3);
      expect(contract.ownerRole.length).toBeGreaterThan(3);
      expect(contract.allowedFields).toContain('correlationId');
      expect(contract.allowedFields).toContain('reasonCode');
      expect(contract.allowedFields).toContain('outcome');
    }
  });

  it('parameterizes URLs containing UUIDs, RUTs, numeric IDs, emails, query tokens and fragments', () => {
    const raw = `https://api.example.invalid/api/obligations/12345678-1234-4123-8123-1234567890ab/entity/${CANARIES.rut}/folio/${CANARIES.folio}/user/${CANARIES.email}?token=${CANARIES.sessionToken}#${CANARIES.siiSecret}`;
    const route = parameterizeRoutePath(raw);
    expect(route).toBe('/api/obligations/:id/entity/:rut/folio/:num/user/:email');
    expect(checkCanaryLeakage(route, CANARIES)).toEqual({ leaked: false, leakedKeys: [] });
  });

  it('runs the same transversal canary suite across all 11 channels x 4 outcomes (success, parse_error, cancelled, retry)', () => {
    const outcomes: ExecutionOutcome[] = ['success', 'parse_error', 'cancelled', 'retry'];

    for (const channel of OutputChannelSchema.options) {
      for (const outcome of outcomes) {
        // 1. Valid event passes, preserves correlationId & reasonCode, and leaks ZERO canaries.
        const payload = makeValidChannelPayload(channel, outcome);
        const built = buildChannelOutputEvent(payload);
        expect(built.ok).toBe(true);
        if (!built.ok) continue;
        expect(built.event.correlationId).toBe(CORRELATION_ID);
        expect(built.event.outcome).toBe(outcome);

        const serialized = JSON.stringify(built.event);
        expect(checkCanaryLeakage(serialized, CANARIES)).toEqual({ leaked: false, leakedKeys: [] });

        // 2. Injecting any unknown field carrying canary data is REJECTED BEFORE event creation.
        for (const [canaryKey, canaryVal] of Object.entries(CANARIES)) {
          const rejected = buildChannelOutputEvent({ ...payload, [canaryKey]: canaryVal });
          expect(rejected).toEqual({
            ok: false,
            errorCode: 'UNKNOWN_FIELD_REJECTED',
            rejectedFields: [canaryKey],
          });
          expect(checkCanaryLeakage(JSON.stringify(rejected), CANARIES).leaked).toBe(false);
        }
      }
    }
  });

  it('rejects raw URLs, query parameters, UUIDs, RUTs and free text placed inside allowed fields', () => {
    for (const badRoute of [
      `https://host.invalid/api/queue?token=${CANARIES.sessionToken}`,
      `/api/obligations/12345678-1234-4123-8123-1234567890ab`,
      `/api/entity/${CANARIES.rut}`,
      `/api/queue?rut=${CANARIES.rut}`,
      `/api/queue#${CANARIES.siiSecret}`,
    ]) {
      // Repeated validation of the same unparameterized route must NEVER alternate due to regex state.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const res = buildChannelOutputEvent({
          ...makeValidChannelPayload('traces', 'parse_error'),
          routeTemplate: badRoute,
        });
        expect(res.ok).toBe(false);
        expect(checkCanaryLeakage(JSON.stringify(res), CANARIES).leaked).toBe(false);
      }
    }

    // Free text in reasonCode is rejected.
    const freeText = buildChannelOutputEvent({
      ...makeValidChannelPayload('provider_errors', 'parse_error'),
      reasonCode: `Failed for ${CANARIES.legalName}`,
    });
    expect(freeText.ok).toBe(false);
    expect(checkCanaryLeakage(JSON.stringify(freeText), CANARIES).leaked).toBe(false);
  });

  it('detects canary leakage across raw, base64, base64url, URL-encoded and JSON-escaped forms', () => {
    const b64 = Buffer.from(CANARIES.siiSecret, 'utf8').toString('base64');
    const b64url = Buffer.from(CANARIES.sessionToken, 'utf8').toString('base64url');
    const urlEnc = encodeURIComponent(CANARIES.legalName);

    expect(checkCanaryLeakage(`err=${b64}`, CANARIES)).toEqual({ leaked: true, leakedKeys: ['siiSecret'] });
    expect(checkCanaryLeakage(`tok=${b64url}`, CANARIES)).toEqual({ leaked: true, leakedKeys: ['sessionToken'] });
    expect(checkCanaryLeakage(`q=${urlEnc}`, CANARIES)).toEqual({ leaked: true, leakedKeys: ['legalName'] });
  });

  it('separates immutable audit references from deletable originals and enforces authorized domain + expiry window', () => {
    const storedAt = new Date('2026-01-01T00:00:00.000Z');
    const base = {
      storageDomain: 'entity_local_dossier' as const,
      auditReferenceHash: CASE_REF_HASH,
      deletableOriginalRef: 'orig-202601-0001',
      storedAt,
      retentionDays: 30,
      ledgerMutatedOnPurge: false as const,
    };

    // 1 ms before retention expiry -> retain.
    expect(
      evaluateOriginalRetention(base, new Date(storedAt.getTime() + 30 * 86_400_000 - 1)),
    ).toMatchObject({ decision: 'retain', preservesAuditLedger: true });

    // At retention expiry -> eligible_for_purge without mutating ledger.
    expect(
      evaluateOriginalRetention(base, new Date(storedAt.getTime() + 30 * 86_400_000)),
    ).toMatchObject({ decision: 'eligible_for_purge', preservesAuditLedger: true });

    // Unauthorized domains rejected fail-closed.
    for (const domain of ['external_cloud', 'technical_logs', 'support_bucket'] as const) {
      expect(
        evaluateOriginalRetention({ ...base, storageDomain: domain }, storedAt),
      ).toMatchObject({ decision: 'unauthorized_domain', preservesAuditLedger: true });
    }
  });
});
