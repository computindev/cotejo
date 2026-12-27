import crypto from 'node:crypto';
import { z } from 'zod';
import type { CoverageProof, CoverageUpstreamError } from '@cotejo/core';
import {
  extractChileanRut,
  extractFolioReference,
  ParsedBankTransactionSchema,
  type ParsedBankTransaction,
} from '../bank-statement-parser.js';
import {
  getHeaderCaseInsensitive,
  isHtmlLoginOrErrorPage,
  redactSensitiveText,
  sha256Hex,
  validateManifestUrl,
  type AuthorizedHttpClient,
  type PullAdapter,
  type PullAdapterManifest,
  type PullAdapterResult,
  type PullWindow,
} from './types.js';

export const BANCO_CHILE_MANIFEST: PullAdapterManifest = Object.freeze({
  provider: 'banco_chile',
  source: 'bank_feed',
  allowedHosts: Object.freeze([
    'api.bancochile.cl',
    'sandbox.api.bancochile.cl',
  ]),
  readiness: 'fixture_only',
  allowRedirects: 'deny',
});

const BANCO_CHILE_DEFAULT_URLS = {
  production: {
    baseUrl: 'https://api.bancochile.cl/banco-chile/v1',
    tokenUrl: 'https://api.bancochile.cl/oauth/token',
  },
  sandbox: {
    baseUrl: 'https://sandbox.api.bancochile.cl/banco-chile/sandbox/v1',
    tokenUrl: 'https://sandbox.api.bancochile.cl/oauth/token',
  },
} as const;

export const BancoChileTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});
export type BancoChileTokenResponse = z.infer<
  typeof BancoChileTokenResponseSchema
>;

export const BancoChileMovimientoSchema = z.object({
  secuencial: z.string().min(1),
  fechaTransaccion: z.string(),
  fechaContable: z.string().optional(),
  descripcionCorta: z.string().optional(),
  descripcionLarga: z.string().optional(),
  monto: z.number(),
  moneda: z.string().optional(),
  indicadorCreditoDebito: z.enum(['C', 'D']),
  saldoDisponible: z.number().optional(),
  numeroDocumento: z.string().optional(),
  codigoOperacion: z.string().optional(),
  sucursal: z.string().optional(),
  canal: z.string().optional(),
});
export type BancoChileMovimiento = z.infer<typeof BancoChileMovimientoSchema>;

export const BancoChilePaginacionSchema = z.object({
  totalRegistros: z.number().int().nonnegative().optional(),
  paginaActual: z.number().int().positive().optional(),
  totalPaginas: z.number().int().nonnegative().optional(),
  siguientePagina: z
    .union([z.number().int().positive(), z.string(), z.boolean(), z.null()])
    .optional(),
});
export type BancoChilePaginacion = z.infer<typeof BancoChilePaginacionSchema>;

export const BancoChileObtenerResponseSchema = z.object({
  cuenta: z.object({
    numeroCuenta: z.string().min(1),
    tipoCuenta: z.string().optional(),
    moneda: z.string().optional(),
  }),
  movimientos: z.array(BancoChileMovimientoSchema),
  paginacion: BancoChilePaginacionSchema.optional(),
});
export type BancoChileObtenerResponse = z.infer<
  typeof BancoChileObtenerResponseSchema
>;

export interface BancoChileProviderConfig {
  /** OAuth2 client identifier injected by caller/broker (never read from process.env). */
  clientId: string;
  /** RSA private key PEM for private_key_jwt RS256 assertion signing. */
  privateKeyPem: string;
  /** OAuth2 token audience claim (`aud`). */
  audience: string;
  /** Target bank account number to pull and verify against response metadata. */
  accountNumber: string;
  /** Expected ISO-4217 currency code. Defaults to `'CLP'`. */
  currency?: string | undefined;
  /** Optional JWT `kid` header claim. */
  keyId?: string | undefined;
  /** Use sandbox host (`sandbox.api.bancochile.cl`) instead of production (`api.bancochile.cl`). */
  sandbox?: boolean | undefined;
  /** Optional override base URL (must still match `BANCO_CHILE_MANIFEST.allowedHosts`). */
  baseUrl?: string | undefined;
  /** Optional override token URL (must still match `BANCO_CHILE_MANIFEST.allowedHosts`). */
  tokenUrl?: string | undefined;
  /** Requested page size (clamped to 1..500, default 100). */
  pageSize?: number | undefined;
  /** Hard safety page limit to prevent infinite pagination loops (default 50). */
  maxPages?: number | undefined;
  /** Injectable clock for deterministic testing. */
  now?: (() => Date) | undefined;
}

export interface Rs256ClientAssertionParams {
  clientId: string;
  privateKeyPem: string;
  audience: string;
  keyId?: string | undefined;
  now?: Date | undefined;
  ttlSeconds?: number | undefined;
  jti?: string | undefined;
}

/**
 * Signs a compact JWS (`RS256`) OAuth2 `private_key_jwt` client assertion
 * using Node.js built-in `node:crypto` (`RSA-SHA256`), with zero external JWT dependencies.
 */
export function signRs256ClientAssertion(
  params: Rs256ClientAssertionParams,
): string {
  const clientId = params.clientId.trim();
  const audience = params.audience.trim();
  if (!clientId) {
    throw new Error('BancoChile RS256 signing requires a non-empty clientId');
  }
  if (!audience) {
    throw new Error('BancoChile RS256 signing requires a non-empty audience');
  }
  if (!params.privateKeyPem || !params.privateKeyPem.includes('BEGIN')) {
    throw new Error('BancoChile RS256 signing requires a valid RSA privateKeyPem');
  }

  const nowSec = Math.floor((params.now ?? new Date()).getTime() / 1000);
  const ttlSeconds = Math.max(10, Math.min(300, Math.trunc(params.ttlSeconds ?? 60)));

  const header: Record<string, string> = {
    alg: 'RS256',
    typ: 'JWT',
  };
  if (params.keyId && params.keyId.trim().length > 0) {
    header.kid = params.keyId.trim();
  }

  const payload = {
    iss: clientId,
    sub: clientId,
    aud: audience,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
    jti: params.jti ?? crypto.randomUUID(),
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString(
    'base64url',
  );
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  let signature: Buffer;
  try {
    signature = crypto.sign(
      'RSA-SHA256',
      Buffer.from(signingInput, 'utf8'),
      params.privateKeyPem,
    );
  } catch {
    throw new Error('BancoChile RS256 assertion signing failed with provided key');
  }

  return `${signingInput}.${signature.toString('base64url')}`;
}

/**
 * Strictly parses Banco de Chile transaction dates.
 * NEVER falls back to `new Date()` — returns `null` on any malformed, missing,
 * out-of-range, or calendar-rollover date (e.g. `2026-02-30`).
 */
export function parseStrictBancoChileDate(raw: string): Date | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Date-only ISO: YYYY-MM-DD
  const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoDateOnly) {
    const year = Number(isoDateOnly[1]);
    const month = Number(isoDateOnly[2]);
    const day = Number(isoDateOnly[3]);
    return buildValidatedUtcDate(year, month, day, 12, 0, 0);
  }

  // Date-only Chilean: DD/MM/YYYY or DD-MM-YYYY
  const dmyDateOnly = /^(\d{2})[/-](\d{2})[/-](\d{4})$/.exec(trimmed);
  if (dmyDateOnly) {
    const day = Number(dmyDateOnly[1]);
    const month = Number(dmyDateOnly[2]);
    const year = Number(dmyDateOnly[3]);
    return buildValidatedUtcDate(year, month, day, 12, 0, 0);
  }

  // Full ISO-8601 datetime with explicit time and optional timezone
  const isoDateTime =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(
      trimmed,
    );
  if (isoDateTime) {
    const year = Number(isoDateTime[1]);
    const month = Number(isoDateTime[2]);
    const day = Number(isoDateTime[3]);
    const hour = Number(isoDateTime[4]);
    const minute = Number(isoDateTime[5]);
    const second = Number(isoDateTime[6]);
    if (
      buildValidatedUtcDate(year, month, day, hour, minute, second) === null
    ) {
      return null;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  return null;
}

function buildValidatedUtcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): Date | null {
  if (
    year < 1990 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

const CHILE_CALENDAR_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Santiago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function formatChileanCalendarDate(d: Date): string {
  return CHILE_CALENDAR_DATE_FORMATTER.format(d);
}

function isDateOnlyTransactionString(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ||
    /^\d{2}[/-]\d{2}[/-]\d{4}$/.test(trimmed)
  );
}

function formatIsoDate(d: Date): string {
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeAccountId(raw: string): string {
  return raw.replace(/[\s-]+/g, '').trim().toUpperCase();
}

function normalizeStructuredFolio(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^0+/, '');
  if (!trimmed || trimmed === '-' || trimmed === '0') return null;
  return trimmed;
}

function buildFailedResult(
  upstreamError: CoverageUpstreamError,
  window: PullWindow,
  warnings: string[],
  rawPayloadDigestInput: string,
  partialState?: {
    pagesFetched?: number;
    expectedCount?: number | null;
    receivedCount?: number;
    rejectedRowCount?: number;
    accountMatched?: boolean;
    currencyMatched?: boolean;
    windowMatched?: boolean;
  },
): PullAdapterResult<ParsedBankTransaction> {
  const proof: CoverageProof = {
    paginationExhausted: false,
    pagesFetched: partialState?.pagesFetched ?? 0,
    expectedCount: partialState?.expectedCount ?? null,
    receivedCount: partialState?.receivedCount ?? 0,
    rejectedRowCount: partialState?.rejectedRowCount ?? 0,
    accountMatched: partialState?.accountMatched ?? false,
    currencyMatched: partialState?.currencyMatched ?? false,
    windowMatched: partialState?.windowMatched ?? false,
    windowStart: window.start.toISOString(),
    windowEnd: window.end.toISOString(),
    upstreamError,
  };
  return {
    rows: [],
    proof,
    payloadSha256: sha256Hex(rawPayloadDigestInput),
    warnings,
  };
}

/**
 * Hardened, standalone Banco de Chile pull adapter implementing `PullAdapter<ParsedBankTransaction>`.
 *
 * Security & Honest-Coverage Guarantees:
 * - Zero `process.env` reads; credentials are injected explicitly via constructor config.
 * - Zero external JWT dependencies; signs `RS256` assertions with Node 22 `node:crypto`.
 * - Exhaustive pagination across `paginacion` up to a hard `maxPages` cap; missing
 *   pagination metadata or hitting `maxPages` before exhaustion leaves `paginationExhausted: false`.
 * - Strict currency & account verification; any mismatch yields `currencyMatched: false` / `accountMatched: false`.
 * - Strict date & integer amount validation; invalid rows increment `rejectedRowCount` (NEVER falls back to `new Date()`).
 * - Account-namespaced deterministic `fitId`: `bchile:${accountKey}:${secuencial}`.
 * - Strict error redaction: tokens, private keys, and raw bank error bodies are never surfaced.
 * - `3xx` redirects are strictly denied (`REDIRECT_BLOCKED`).
 */
export class BancoChileProvider implements PullAdapter<ParsedBankTransaction> {
  readonly manifest: PullAdapterManifest = BANCO_CHILE_MANIFEST;

  private readonly clientId: string;
  private readonly privateKeyPem: string;
  private readonly audience: string;
  private readonly accountNumber: string;
  private readonly expectedCurrency: string;
  private readonly keyId: string | undefined;
  private readonly baseUrl: string;
  private readonly tokenUrl: string;
  private readonly pageSize: number;
  private readonly maxPages: number;
  private readonly now: () => Date;

  constructor(config: BancoChileProviderConfig) {
    const defaults = config.sandbox
      ? BANCO_CHILE_DEFAULT_URLS.sandbox
      : BANCO_CHILE_DEFAULT_URLS.production;

    this.clientId = config.clientId.trim();
    this.privateKeyPem = config.privateKeyPem;
    this.audience = config.audience.trim();
    this.accountNumber = config.accountNumber.trim();
    this.expectedCurrency = (config.currency ?? 'CLP').trim().toUpperCase();
    this.keyId = config.keyId;
    this.baseUrl = (config.baseUrl ?? defaults.baseUrl).replace(/\/+$/, '');
    this.tokenUrl = config.tokenUrl ?? defaults.tokenUrl;
    this.pageSize = Math.max(1, Math.min(500, Math.trunc(config.pageSize ?? 100)));
    this.maxPages = Math.max(1, Math.min(500, Math.trunc(config.maxPages ?? 50)));
    this.now = config.now ?? (() => new Date());

    const baseCheck = validateManifestUrl(
      this.baseUrl,
      BANCO_CHILE_MANIFEST.allowedHosts,
    );
    if (!baseCheck.ok) {
      throw new Error(`BancoChile baseUrl rejected: ${baseCheck.reason}`);
    }
    const tokenCheck = validateManifestUrl(
      this.tokenUrl,
      BANCO_CHILE_MANIFEST.allowedHosts,
    );
    if (!tokenCheck.ok) {
      throw new Error(`BancoChile tokenUrl rejected: ${tokenCheck.reason}`);
    }
  }

  private async requestAccessToken(
    http: AuthorizedHttpClient,
    warnings: string[],
  ): Promise<
    | { ok: true; accessToken: string }
    | { ok: false; upstreamError: CoverageUpstreamError }
  > {
    let assertion: string;
    try {
      assertion = signRs256ClientAssertion({
        clientId: this.clientId,
        privateKeyPem: this.privateKeyPem,
        audience: this.audience,
        keyId: this.keyId,
        now: this.now(),
      });
    } catch (err) {
      warnings.push(
        redactSensitiveText(
          `BancoChile RS256 assertion error: ${err instanceof Error ? err.message : 'signing failed'}`,
          [this.privateKeyPem, this.clientId],
        ),
      );
      return { ok: false, upstreamError: 'AUTH_FAILED' };
    }

    const formBody = new URLSearchParams({
      grant_type: 'client_credentials',
      client_assertion_type:
        'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
      audience: this.audience,
    }).toString();

    let response;
    try {
      response = await http.request({
        url: this.tokenUrl,
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: formBody,
        operation: 'banco_chile.token',
      });
    } catch (err) {
      warnings.push(
        redactSensitiveText(
          `BancoChile token transport error: ${err instanceof Error ? err.message : 'request failed'}`,
          [this.privateKeyPem, assertion],
        ),
      );
      return { ok: false, upstreamError: 'TRANSPORT_ERROR' };
    }

    if (
      response.redirected === true ||
      (response.status >= 300 && response.status < 400)
    ) {
      warnings.push(
        `BancoChile token endpoint attempted redirect (HTTP ${response.status}); redirects are denied`,
      );
      return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
    }

    if (response.status === 401 || response.status === 403) {
      warnings.push(
        `BancoChile token endpoint denied authentication (HTTP ${response.status})`,
      );
      return { ok: false, upstreamError: 'AUTH_FAILED' };
    }

    if (response.status < 200 || response.status >= 300) {
      warnings.push(
        `BancoChile token endpoint failed with HTTP ${response.status}`,
      );
      return { ok: false, upstreamError: 'TRANSPORT_ERROR' };
    }

    const contentType = getHeaderCaseInsensitive(
      response.headers,
      'content-type',
    );
    if (isHtmlLoginOrErrorPage(response.body, contentType)) {
      warnings.push('BancoChile token endpoint returned HTML login/error page');
      return { ok: false, upstreamError: 'HTML_LOGIN_PAGE' };
    }

    let json: unknown;
    try {
      json = JSON.parse(response.body);
    } catch {
      warnings.push('BancoChile token endpoint returned invalid JSON');
      return { ok: false, upstreamError: 'SCHEMA_MISMATCH' };
    }

    const parsed = BancoChileTokenResponseSchema.safeParse(json);
    if (!parsed.success) {
      warnings.push('BancoChile token response failed schema validation');
      return { ok: false, upstreamError: 'SCHEMA_MISMATCH' };
    }

    return { ok: true, accessToken: parsed.data.access_token };
  }

  async pull(
    window: PullWindow,
    http: AuthorizedHttpClient,
  ): Promise<PullAdapterResult<ParsedBankTransaction>> {
    const warnings: string[] = [];
    const windowValid =
      !Number.isNaN(window.start.getTime()) &&
      !Number.isNaN(window.end.getTime()) &&
      window.start.getTime() <= window.end.getTime();

    const tokenRes = await this.requestAccessToken(http, warnings);
    if (!tokenRes.ok) {
      return buildFailedResult(tokenRes.upstreamError, window, warnings, '');
    }

    let accessToken = tokenRes.accessToken;
    const movementsUrl = `${this.baseUrl}/movimientos-cuenta/obtener-periodo`;
    const urlCheck = validateManifestUrl(
      movementsUrl,
      BANCO_CHILE_MANIFEST.allowedHosts,
    );
    if (!urlCheck.ok) {
      warnings.push(`BancoChile movements URL rejected: ${urlCheck.reason}`);
      return buildFailedResult('TRANSPORT_ERROR', window, warnings, '');
    }

    const accountKey = (window.accountKey ?? this.accountNumber).trim();
    const expectedNormalizedAccount = normalizeAccountId(this.accountNumber);
    const fechaDesde = formatIsoDate(window.start);
    const fechaHasta = formatIsoDate(window.end);
    const windowStartChileDay = windowValid
      ? formatChileanCalendarDate(window.start)
      : '';
    const windowEndChileDay = windowValid
      ? formatChileanCalendarDate(window.end)
      : '';

    const rows: ParsedBankTransaction[] = [];
    const seenFitIds = new Set<string>();
    const pageDigests: string[] = [];

    let page = 1;
    let pagesFetched = 0;
    let paginationExhausted = false;
    let expectedCount: number | null = null;
    let rejectedRowCount = 0;
    let accountMatched = true;
    let currencyMatched = true;
    let windowMatched = windowValid;
    let refreshedAfter401 = false;

    while (pagesFetched < this.maxPages) {
      const requestPayload = JSON.stringify({
        numeroCuenta: this.accountNumber,
        fechaDesde,
        fechaHasta,
        pagina: page,
        registrosPorPagina: this.pageSize,
      });

      let response;
      try {
        response = await http.request({
          url: movementsUrl,
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'client-id': this.clientId,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: requestPayload,
          operation: 'banco_chile.movimientos',
        });
      } catch (err) {
        warnings.push(
          redactSensitiveText(
            `BancoChile movements transport error on page ${page}: ${err instanceof Error ? err.message : 'request failed'}`,
            [accessToken, this.privateKeyPem],
          ),
        );
        return buildFailedResult(
          'TRANSPORT_ERROR',
          window,
          warnings,
          pageDigests.join('\n'),
          {
            pagesFetched,
            expectedCount,
            receivedCount: rows.length,
            rejectedRowCount,
            accountMatched,
            currencyMatched,
            windowMatched,
          },
        );
      }

      if (
        response.redirected === true ||
        (response.status >= 300 && response.status < 400)
      ) {
        warnings.push(
          `BancoChile movements endpoint attempted redirect on page ${page} (HTTP ${response.status}); redirects are denied`,
        );
        return buildFailedResult(
          'REDIRECT_BLOCKED',
          window,
          warnings,
          pageDigests.join('\n'),
          {
            pagesFetched,
            expectedCount,
            receivedCount: rows.length,
            rejectedRowCount,
            accountMatched,
            currencyMatched,
            windowMatched,
          },
        );
      }

      if (response.status === 401 && !refreshedAfter401) {
        refreshedAfter401 = true;
        const refreshed = await this.requestAccessToken(http, warnings);
        if (!refreshed.ok) {
          return buildFailedResult(
            refreshed.upstreamError,
            window,
            warnings,
            pageDigests.join('\n'),
            {
              pagesFetched,
              expectedCount,
              receivedCount: rows.length,
              rejectedRowCount,
              accountMatched,
              currencyMatched,
              windowMatched,
            },
          );
        }
        accessToken = refreshed.accessToken;
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        warnings.push(
          `BancoChile movements endpoint denied access on page ${page} (HTTP ${response.status})`,
        );
        return buildFailedResult(
          'AUTH_FAILED',
          window,
          warnings,
          pageDigests.join('\n'),
          {
            pagesFetched,
            expectedCount,
            receivedCount: rows.length,
            rejectedRowCount,
            accountMatched,
            currencyMatched,
            windowMatched,
          },
        );
      }

      if (response.status < 200 || response.status >= 300) {
        warnings.push(
          `BancoChile movements endpoint failed on page ${page} with HTTP ${response.status}`,
        );
        return buildFailedResult(
          'TRANSPORT_ERROR',
          window,
          warnings,
          pageDigests.join('\n'),
          {
            pagesFetched,
            expectedCount,
            receivedCount: rows.length,
            rejectedRowCount,
            accountMatched,
            currencyMatched,
            windowMatched,
          },
        );
      }

      const contentType = getHeaderCaseInsensitive(
        response.headers,
        'content-type',
      );
      if (isHtmlLoginOrErrorPage(response.body, contentType)) {
        warnings.push(
          `BancoChile movements endpoint returned HTML login/error page on page ${page}`,
        );
        return buildFailedResult(
          'HTML_LOGIN_PAGE',
          window,
          warnings,
          pageDigests.join('\n'),
          {
            pagesFetched,
            expectedCount,
            receivedCount: rows.length,
            rejectedRowCount,
            accountMatched,
            currencyMatched,
            windowMatched,
          },
        );
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(response.body);
      } catch {
        warnings.push(`BancoChile movements page ${page} returned invalid JSON`);
        return buildFailedResult(
          'SCHEMA_MISMATCH',
          window,
          warnings,
          pageDigests.join('\n'),
          {
            pagesFetched,
            expectedCount,
            receivedCount: rows.length,
            rejectedRowCount,
            accountMatched,
            currencyMatched,
            windowMatched,
          },
        );
      }

      const parsedResp = BancoChileObtenerResponseSchema.safeParse(rawJson);
      if (!parsedResp.success) {
        warnings.push(
          `BancoChile movements page ${page} failed schema validation`,
        );
        return buildFailedResult(
          'SCHEMA_MISMATCH',
          window,
          warnings,
          pageDigests.join('\n'),
          {
            pagesFetched,
            expectedCount,
            receivedCount: rows.length,
            rejectedRowCount,
            accountMatched,
            currencyMatched,
            windowMatched,
          },
        );
      }

      pagesFetched += 1;
      pageDigests.push(sha256Hex(response.body));

      const data = parsedResp.data;

      // Verify returned account number matches requested account
      if (
        normalizeAccountId(data.cuenta.numeroCuenta) !==
        expectedNormalizedAccount
      ) {
        accountMatched = false;
        warnings.push(
          `BancoChile page ${page}: returned account does not match expected account`,
        );
      }

      // Verify currency at account level (and every movement below)
      const accountCurrency = data.cuenta.moneda?.trim().toUpperCase();
      if (accountCurrency) {
        if (accountCurrency !== this.expectedCurrency) {
          currencyMatched = false;
          warnings.push(
            `BancoChile page ${page}: currency mismatch (expected ${this.expectedCurrency}, got ${accountCurrency})`,
          );
        }
      } else if (data.movimientos.length === 0) {
        // Without account-level currency or any row currency, fail closed on currency match
        currencyMatched = false;
        warnings.push(
          `BancoChile page ${page}: missing cuenta.moneda currency declaration`,
        );
      }

      for (let i = 0; i < data.movimientos.length; i += 1) {
        const mov = data.movimientos[i]!;

        const rowCurrency = mov.moneda?.trim().toUpperCase();
        if (rowCurrency && rowCurrency !== this.expectedCurrency) {
          currencyMatched = false;
          warnings.push(
            `BancoChile page ${page} row ${i + 1}: movement currency mismatch (expected ${this.expectedCurrency}, got ${rowCurrency})`,
          );
        } else if (!accountCurrency && !rowCurrency) {
          currencyMatched = false;
          warnings.push(
            `BancoChile page ${page} row ${i + 1}: missing currency on both account and movement`,
          );
        }

        const postedAt = parseStrictBancoChileDate(mov.fechaTransaccion);
        if (!postedAt) {
          rejectedRowCount += 1;
          warnings.push(
            `BancoChile page ${page} row ${i + 1}: rejected movement due to invalid fechaTransaccion`,
          );
          continue;
        }

        if (
          !Number.isFinite(mov.monto) ||
          !Number.isSafeInteger(mov.monto) ||
          mov.monto < 0
        ) {
          rejectedRowCount += 1;
          warnings.push(
            `BancoChile page ${page} row ${i + 1}: rejected movement due to invalid integer CLP monto`,
          );
          continue;
        }

        if (windowValid) {
          if (isDateOnlyTransactionString(mov.fechaTransaccion)) {
            const txDay = formatIsoDate(postedAt);
            if (txDay < windowStartChileDay || txDay > windowEndChileDay) {
              windowMatched = false;
              warnings.push(
                `BancoChile page ${page} row ${i + 1}: date-only movement (${txDay}) outside requested Chilean calendar window [${windowStartChileDay}..${windowEndChileDay}]`,
              );
            }
          } else if (
            postedAt.getTime() < window.start.getTime() ||
            postedAt.getTime() > window.end.getTime()
          ) {
            windowMatched = false;
            warnings.push(
              `BancoChile page ${page} row ${i + 1}: movement postedAt outside requested pull window`,
            );
          }
        }

        const fitId = `bchile:${accountKey}:${mov.secuencial.trim()}`;
        if (seenFitIds.has(fitId)) {
          rejectedRowCount += 1;
          warnings.push(
            `BancoChile page ${page} row ${i + 1}: duplicate namespaced fitId detected across response`,
          );
          continue;
        }
        seenFitIds.add(fitId);

        const direction =
          mov.indicadorCreditoDebito === 'C' ? 'inflow' : 'outflow';
        const description = (
          mov.descripcionLarga ||
          mov.descripcionCorta ||
          ''
        ).trim();
        const counterpartyRut = extractChileanRut(description);
        const referenceFolio =
          normalizeStructuredFolio(mov.numeroDocumento) ??
          extractFolioReference(description);
        const rawHash = sha256Hex(
          `${accountKey}|${mov.secuencial}|${mov.fechaTransaccion}|${mov.monto}|${mov.indicadorCreditoDebito}|${description}`,
        );

        const validated = ParsedBankTransactionSchema.safeParse({
          id: fitId,
          fitId,
          direction,
          amountClp: mov.monto,
          postedAt,
          counterpartyRut,
          counterpartyName: '',
          description,
          referenceFolio,
          trnType: direction === 'inflow' ? 'CREDIT' : 'DEBIT',
          rawHash,
        });

        if (!validated.success) {
          rejectedRowCount += 1;
          warnings.push(
            `BancoChile page ${page} row ${i + 1}: failed ParsedBankTransaction validation`,
          );
          continue;
        }

        rows.push(validated.data);
      }

      // Evaluate pagination exhaustion strictly (never assume complete if paginacion is missing!)
      const pag = data.paginacion;
      if (!pag) {
        paginationExhausted = false;
        expectedCount = null;
        warnings.push(
          `BancoChile page ${page}: missing paginacion metadata; marking coverage incomplete`,
        );
        break;
      }

      if (pag.totalRegistros !== undefined) {
        if (expectedCount === null) {
          expectedCount = pag.totalRegistros;
        } else if (expectedCount !== pag.totalRegistros) {
          paginationExhausted = false;
          warnings.push(
            `BancoChile page ${page}: totalRegistros drifted mid-pull (${expectedCount} -> ${pag.totalRegistros})`,
          );
          break;
        }
      }

      let nextPage: number | null = null;
      let exhaustedNow = false;

      const hasExplicitNextSignal =
        pag.siguientePagina !== undefined &&
        pag.siguientePagina !== null &&
        pag.siguientePagina !== false &&
        pag.siguientePagina !== '';

      if (hasExplicitNextSignal) {
        if (typeof pag.siguientePagina === 'number') {
          nextPage = pag.siguientePagina;
        } else if (
          typeof pag.siguientePagina === 'string' &&
          /^\d+$/.test(pag.siguientePagina.trim())
        ) {
          nextPage = Number.parseInt(pag.siguientePagina.trim(), 10);
        } else {
          nextPage = page + 1;
        }
      } else if (
        pag.paginaActual !== undefined &&
        pag.totalPaginas !== undefined
      ) {
        if (pag.paginaActual !== page) {
          paginationExhausted = false;
          warnings.push(
            `BancoChile page ${page}: paginaActual (${pag.paginaActual}) did not match requested page`,
          );
          break;
        }
        if (pag.totalPaginas === 0) {
          exhaustedNow =
            pag.totalRegistros === 0 && data.movimientos.length === 0;
        } else if (pag.paginaActual < pag.totalPaginas) {
          nextPage = page + 1;
        } else if (pag.paginaActual === pag.totalPaginas) {
          exhaustedNow = true;
        }
      } else if (
        pag.siguientePagina === null ||
        pag.siguientePagina === false
      ) {
        exhaustedNow = true;
      } else {
        paginationExhausted = false;
        warnings.push(
          `BancoChile page ${page}: paginacion lacks exhaustive termination signal`,
        );
        break;
      }

      if (exhaustedNow) {
        paginationExhausted = true;
        break;
      }

      if (nextPage === null || nextPage <= page) {
        paginationExhausted = false;
        warnings.push(
          `BancoChile page ${page}: non-advancing pagination cursor detected`,
        );
        break;
      }

      if (pagesFetched >= this.maxPages) {
        paginationExhausted = false;
        warnings.push(
          `BancoChile reached hard maxPages limit (${this.maxPages}) before pagination exhaustion`,
        );
        break;
      }

      page = nextPage;
    }

    const proof: CoverageProof = {
      paginationExhausted,
      pagesFetched,
      expectedCount,
      receivedCount: rows.length,
      rejectedRowCount,
      accountMatched,
      currencyMatched,
      windowMatched,
      windowStart: window.start.toISOString(),
      windowEnd: window.end.toISOString(),
      upstreamError: null,
    };

    return {
      rows,
      proof,
      payloadSha256: sha256Hex(pageDigests.join('\n')),
      warnings,
    };
  }
}

export function createBancoChileProvider(
  config: BancoChileProviderConfig,
): BancoChileProvider {
  return new BancoChileProvider(config);
}
