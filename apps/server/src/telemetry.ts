import type { MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';
import {
  buildChannelOutputEvent,
  CotejoTelemetryEventSchema,
  parameterizeRoutePath,
  TelemetryHttpMethodSchema,
  type ChannelOutputBuildResult,
  type ChannelOutputEvent,
  type CotejoTelemetryEvent,
} from '@cotejo/core';

/**
 * Optional zero-dependency telemetry sink attached to `CreateServerOptions`
 * and `SyncDispatcher`.
 *
 * Implementations receive strictly validated, PII-free, route-template-only
 * events (`CotejoTelemetryEvent`). Any synchronous throw or async rejection
 * from this callback is safely swallowed so telemetry can never block or crash
 * financial control flows.
 */
export type TelemetrySink = (event: CotejoTelemetryEvent) => void | Promise<void>;

export type ChannelOutputSink = (event: ChannelOutputEvent) => void | Promise<void>;

/**
 * Normalizes a route template so it NEVER carries origins, query strings, fragments,
 * UUIDs, RUTs, emails, numeric IDs, tokens, or unbounded strings.
 */
export function sanitizeRouteTemplate(rawRoute: string | undefined | null): string {
  if (typeof rawRoute !== 'string') {
    return '/unmatched';
  }
  const normalized = parameterizeRoutePath(rawRoute);
  return normalized.length > 200 ? normalized.slice(0, 200) : normalized;
}

/**
 * Emits a governed technical channel event ONLY after strictly verifying its positive
 * field allowlist. Rejects unknown fields BEFORE creating or forwarding the event.
 */
export function emitChannelOutputEvent(
  onChannelEvent: ChannelOutputSink | undefined,
  rawEvent: unknown,
): ChannelOutputBuildResult {
  const built = buildChannelOutputEvent(rawEvent);
  if (!built.ok || !onChannelEvent) {
    return built;
  }
  try {
    const result = onChannelEvent(built.event);
    if (
      result !== null &&
      result !== undefined &&
      typeof (result as PromiseLike<unknown>).then === 'function'
    ) {
      void Promise.resolve(result).catch(() => {
        // Swallow async sink rejections so control flows never crash.
      });
    }
  } catch {
    // Swallow synchronous sink throws so control flows never crash.
  }
  return built;
}

/**
 * Picks only strictly allowlisted fields for each event variant so any
 * unexpected PII/secret properties (`rut`, `folio`, `amountClp`, `tenantId`,
 * `token`, `errorMessage`, etc.) are stripped prior to strict Zod validation.
 */
function pickAllowlistedTelemetryFields(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;

  if (type === 'http.request') {
    return {
      v: obj.v,
      at: obj.at,
      durationMs: obj.durationMs,
      type: 'http.request',
      route: sanitizeRouteTemplate(typeof obj.route === 'string' ? obj.route : undefined),
      method: obj.method,
      status: obj.status,
    };
  }

  if (type === 'sync.run') {
    return {
      v: obj.v,
      at: obj.at,
      durationMs: obj.durationMs,
      type: 'sync.run',
      provider: obj.provider,
      coverage: obj.coverage,
      reasonCode: obj.reasonCode,
    };
  }

  if (type === 'credential.access') {
    return {
      v: obj.v,
      at: obj.at,
      durationMs: obj.durationMs,
      type: 'credential.access',
      outcome: obj.outcome,
      reasonCode: obj.reasonCode,
    };
  }

  return null;
}

/**
 * Validates, redacts/strips unexpected fields, and emits a telemetry event
 * against the frozen `CotejoTelemetryEventSchema`.
 *
 * Guarantees:
 * - Route templates NEVER contain query strings or tokens (`?token=...` stripped).
 * - Unexpected fields (e.g. RUTs, folios, amounts, tenant IDs, error messages) are stripped.
 * - Both synchronous throws and rejected promises from `onEvent` are swallowed safely.
 */
export function emitTelemetryEvent(
  onEvent: TelemetrySink | undefined,
  event: CotejoTelemetryEvent | Record<string, unknown>,
): boolean {
  if (!onEvent) {
    return false;
  }

  const candidate = pickAllowlistedTelemetryFields(event);
  if (!candidate) {
    return false;
  }

  const parsed = CotejoTelemetryEventSchema.safeParse(candidate);
  if (!parsed.success) {
    return false;
  }

  try {
    const result = onEvent(parsed.data);
    if (
      result !== null &&
      result !== undefined &&
      typeof (result as PromiseLike<unknown>).then === 'function'
    ) {
      void Promise.resolve(result).catch(() => {
        // Swallow async telemetry rejections so requests/workers never crash.
      });
    }
    return true;
  } catch {
    // Swallow synchronous telemetry throws so requests/workers never crash.
    return false;
  }
}

/**
 * Lightweight zero-OTel Hono middleware emitting `http.request` telemetry events.
 * Uses `routePath(c)` from `hono/route` so only matched route templates
 * (e.g. `/api/obligations/:id/audit`, `/api/drafts/verify`) are ever recorded.
 */
export function httpTelemetryMiddleware(
  onEvent: TelemetrySink | undefined,
): MiddlewareHandler {
  return async (c, next) => {
    if (!onEvent) {
      await next();
      return;
    }

    const startedAt = performance.now();
    try {
      await next();
    } finally {
      const parsedMethod = TelemetryHttpMethodSchema.safeParse(
        c.req.method.toUpperCase(),
      );
      if (parsedMethod.success) {
        const durationMs = Math.max(
          0,
          Math.round((performance.now() - startedAt) * 1000) / 1000,
        );
        const template = sanitizeRouteTemplate(routePath(c));
        const status =
          typeof c.res?.status === 'number' && c.res.status >= 100 && c.res.status <= 599
            ? c.res.status
            : 500;

        emitTelemetryEvent(onEvent, {
          v: 1,
          at: new Date().toISOString(),
          durationMs,
          type: 'http.request',
          route: template,
          method: parsedMethod.data,
          status,
        });
      }
    }
  };
}
