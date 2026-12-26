import crypto from 'node:crypto';
import { z } from 'zod';
import {
  ProviderReadinessSchema,
  type CoverageProof,
  type ProviderReadiness,
} from '@cotejo/core';

export const AuthorizedHttpMethodSchema = z.enum([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
]);
export type AuthorizedHttpMethod = z.infer<typeof AuthorizedHttpMethodSchema>;

/**
 * Outbound HTTP request passed to an injected `AuthorizedHttpClient`.
 * Adapters NEVER read `process.env` for credentials or perform raw network I/O directly.
 */
export interface AuthorizedHttpRequest {
  /** Validated HTTPS URL (or relative path resolved by an authorized broker). */
  url: string;
  method: AuthorizedHttpMethod;
  headers?: Record<string, string>;
  body?: string;
  /** Semantic operation name for broker lock-policy enforcement and redacted audit logging. */
  operation?: string;
  timeoutMs?: number;
}

export interface AuthorizedHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  finalUrl?: string;
  redirected?: boolean;
}

/**
 * Capability-scoped HTTP client injected by the caller or egress broker.
 */
export interface AuthorizedHttpClient {
  request(req: AuthorizedHttpRequest): Promise<AuthorizedHttpResponse>;
}

export const PullWindowSchema = z.object({
  start: z.date(),
  end: z.date(),
  accountKey: z.string().min(1).optional(),
  periodYear: z.number().int().min(2000).max(2100).optional(),
  periodMonth: z.number().int().min(1).max(12).optional(),
});

export interface PullWindow {
  start: Date;
  end: Date;
  accountKey?: string | undefined;
  periodYear?: number | undefined;
  periodMonth?: number | undefined;
}

export const PullAdapterSourceSchema = z.enum(['bank_feed', 'sii_rcv']);
export type PullAdapterSource = z.infer<typeof PullAdapterSourceSchema>;

export const PullAdapterRedirectPolicySchema = z.enum([
  'deny',
  'reauthorize_hop',
]);
export type PullAdapterRedirectPolicy = z.infer<
  typeof PullAdapterRedirectPolicySchema
>;

export const PullAdapterManifestSchema = z.object({
  provider: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9_.-]+$/),
  source: PullAdapterSourceSchema,
  allowedHosts: z.array(z.string().min(1)).min(1),
  readiness: ProviderReadinessSchema,
  allowRedirects: PullAdapterRedirectPolicySchema,
});

export interface PullAdapterManifest {
  readonly provider: string;
  readonly source: PullAdapterSource;
  readonly allowedHosts: readonly string[];
  readonly readiness: ProviderReadiness;
  readonly allowRedirects: PullAdapterRedirectPolicy;
}

/**
 * Honest-coverage pull result.
 *
 * HARD RULE: Adapters NEVER self-report `'complete' | 'partial' | 'failed'`.
 * They return `proof: CoverageProof` and callers ALWAYS derive authoritative
 * coverage status via pure `deriveCoverage(result.proof)` from `@cotejo/core`.
 */
export interface PullAdapterResult<T> {
  rows: T[];
  proof: CoverageProof;
  payloadSha256: string;
  warnings: string[];
}

export interface PullAdapter<T> {
  readonly manifest: PullAdapterManifest;
  pull(
    window: PullWindow,
    http: AuthorizedHttpClient,
  ): Promise<PullAdapterResult<T>>;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}

/**
 * Validates that a target URL is HTTPS and its hostname is explicitly allowlisted
 * by the adapter's code-pinned manifest.
 */
export function validateManifestUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'Malformed URL' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `Disallowed scheme: ${parsed.protocol}` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL credentials are forbidden' };
  }

  const host = parsed.hostname.toLowerCase();
  const allowed = allowedHosts.some((h) => h.toLowerCase() === host);
  if (!allowed) {
    return { ok: false, reason: `Host '${host}' is not in manifest allowedHosts` };
  }

  return { ok: true, url: parsed };
}

const HTML_LOGIN_OR_ERROR_RE =
  /<\s*!doctype\s+html\b|<\s*html\b|clave\s+tributaria|j_security_check|misiir\.sii\.cl|<form[^>]+login/i;

/**
 * Detects HTML login/error pages returned with HTTP 200 OK (a classic trap
 * with Chilean SII portal and banking OAuth gateways).
 */
export function isHtmlLoginOrErrorPage(
  body: string,
  contentType?: string,
): boolean {
  if (contentType && /\btext\/html\b/i.test(contentType)) {
    return true;
  }
  const sample = body.slice(0, 4096);
  return HTML_LOGIN_OR_ERROR_RE.test(sample);
}

/**
 * Redacts Bearer tokens, compact JWTs, PEM blocks, Cookie/Authorization values,
 * and explicit caller-supplied secret strings before emitting errors or warnings.
 */
export function redactSensitiveText(
  input: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let out = input;

  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  // PEM blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
    '[REDACTED_PEM]',
  );

  // Compact JWS/JWT tokens (header.payload.signature)
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
    '[REDACTED_JWT]',
  );

  // Bearer / Basic tokens
  out = out.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    '$1 [REDACTED]',
  );

  // Key-value secrets in form/query/header fragments
  out = out.replace(
    /\b(access_token|refresh_token|client_assertion|client_secret|token|cookie|authorization|password)\s*[:=]\s*[^\s&;,}"']+/gi,
    '$1=[REDACTED]',
  );

  return out;
}
