import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  checkCanaryLeakage,
  type ChannelOutputEvent,
  type CotejoTelemetryEvent,
} from '@cotejo/core';
import {
  emitChannelOutputEvent,
  httpTelemetryMiddleware,
  sanitizeRouteTemplate,
} from './telemetry.js';

const CANARIES = Object.freeze({
  rut: '76.000.001-9',
  legalName: 'Proveedor Señuelo Sintético SpA',
  folio: '99887766',
  amountClp: '4875123',
  siiSecret: 'clave-senuelo-sii-01',
  token: 'ctk_senuelo_secret_01',
  email: 'tesoreria@senuelo.invalid',
});

describe('Server telemetry & governed channel outputs — zero canary leakage (Issue #4)', () => {
  it('keeps canaries out of HTTP telemetry across success, parse error, cancelled/403 and retry responses', async () => {
    const capturedTelemetry: CotejoTelemetryEvent[] = [];
    const capturedChannel: ChannelOutputEvent[] = [];

    const app = new Hono();
    app.use('*', httpTelemetryMiddleware((ev) => {
      capturedTelemetry.push(ev);
    }));

    app.get('/api/obligations/:id/audit', (c) => c.json({ ok: true }, 200));
    app.post('/api/ingest/rcv', async (c) => {
      const raw = await c.req.text();
      try {
        JSON.parse(raw);
      } catch {
        emitChannelOutputEvent((ev) => {
          capturedChannel.push(ev);
        }, {
          v: 1,
          at: '2026-12-28T12:00:00.000Z',
          channel: 'support_views',
          correlationId: 'corr-http-parse-01',
          outcome: 'parse_error',
          stage: 'parse',
          reasonCode: 'INVALID_JSON',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          routeTemplate: sanitizeRouteTemplate(c.req.path),
          httpStatus: 400,
        });
        return c.json({ error: 'INVALID_JSON', correlationId: 'corr-http-parse-01' }, 400);
      }
      return c.json({ ok: true }, 200);
    });
    app.post('/api/jobs/cancel', () => new Response(JSON.stringify({ error: 'OPERATION_CANCELLED' }), { status: 403 }));
    app.post('/api/jobs/retry', () => new Response(JSON.stringify({ error: 'RETRY_SCHEDULED' }), { status: 503 }));

    // 1. Success with UUID + query token + RUT in query.
    const rOk = await app.request(
      `/api/obligations/12345678-1234-4123-8123-1234567890ab/audit?token=${CANARIES.token}&rut=${CANARIES.rut}`,
    );
    expect(rOk.status).toBe(200);

    // 2. Parse error with raw canary secrets in body and path query.
    const rParse = await app.request(`/api/ingest/rcv?email=${CANARIES.email}`, {
      method: 'POST',
      body: `{not-json ${CANARIES.legalName} ${CANARIES.siiSecret} ${CANARIES.amountClp}`,
    });
    expect(rParse.status).toBe(400);

    // 3. Cancelled / 403 and retry / 503 with canaries in query.
    const rCancel = await app.request(`/api/jobs/cancel?folio=${CANARIES.folio}`, { method: 'POST' });
    expect(rCancel.status).toBe(403);
    const rRetry = await app.request(`/api/jobs/retry?secret=${CANARIES.siiSecret}`, { method: 'POST' });
    expect(rRetry.status).toBe(503);

    // 4. Unmatched route containing raw RUT and UUID still gets parameterized cleanly.
    const rUnmatched = await app.request(
      `/api/unknown/${CANARIES.rut}/12345678-1234-4123-8123-1234567890ab?token=${CANARIES.token}`,
    );
    expect(rUnmatched.status).toBe(404);

    expect(capturedTelemetry).toHaveLength(5);
    expect(capturedChannel).toHaveLength(1);
    expect(capturedChannel[0]).toMatchObject({
      channel: 'support_views',
      correlationId: 'corr-http-parse-01',
      reasonCode: 'INVALID_JSON',
    });

    const allOutputs = JSON.stringify({
      telemetry: capturedTelemetry,
      channel: capturedChannel,
      parseBody: await rParse.text(),
    });
    expect(checkCanaryLeakage(allOutputs, CANARIES)).toEqual({ leaked: false, leakedKeys: [] });
  });

  it('rejects unknown fields containing canary data BEFORE emitting to any channel sink', () => {
    const emitted: ChannelOutputEvent[] = [];
    const rejected = emitChannelOutputEvent(
      (ev) => {
        emitted.push(ev);
      },
      {
        v: 1,
        at: '2026-12-28T12:00:00.000Z',
        channel: 'external_alerts',
        correlationId: 'corr-alert-0001',
        outcome: 'retry',
        stage: 'sync',
        reasonCode: 'UPSTREAM_UNAVAILABLE',
        severity: 'warning',
        routeTemplate: '/api/sync/rpetc',
        runbookCode: 'rb.sync.01',
        rawProviderError: `RUT ${CANARIES.rut} secret ${CANARIES.siiSecret}`,
      },
    );

    expect(rejected).toEqual({
      ok: false,
      errorCode: 'UNKNOWN_FIELD_REJECTED',
      rejectedFields: ['rawProviderError'],
    });
    expect(emitted).toHaveLength(0);
    expect(checkCanaryLeakage(JSON.stringify(rejected), CANARIES)).toEqual({
      leaked: false,
      leakedKeys: [],
    });
  });
});
