import { z } from 'zod';
import type { CoverageProof, CoverageUpstreamError } from '@cotejo/core';
import { normalizeRut } from '../rut.js';
import {
  parseSiiRcvCsv,
  ParsedRcvObligationSchema,
  type ParsedRcvObligation,
} from '../sii-rcv-parser.js';
import {
  getHeaderCaseInsensitive,
  isHtmlLoginOrErrorPage,
  redactSensitiveText,
  sha256Hex,
  validateManifestUrl,
  type AuthorizedHttpClient,
  type AuthorizedHttpRequest,
  type AuthorizedHttpResponse,
  type PullAdapter,
  type PullAdapterManifest,
  type PullAdapterResult,
  type PullWindow,
} from './types.js';

export const SII_PULL_MANIFEST: PullAdapterManifest = Object.freeze({
  provider: 'sii_rcv_pull',
  source: 'sii_rcv',
  allowedHosts: Object.freeze([
    'www.sii.cl',
    'www4.sii.cl',
    'palena.sii.cl',
    'maulin.sii.cl',
  ]),
  readiness: 'fixture_only',
  allowRedirects: 'reauthorize_hop',
});

const DEFAULT_SII_SEED_URL = 'https://palena.sii.cl/DTEWS/CrSeed.jws';
const DEFAULT_SII_TOKEN_URL =
  'https://palena.sii.cl/DTEWS/GetTokenFromSeed.jws';
const DEFAULT_SII_RCV_URL =
  'https://www4.sii.cl/consdcvinternetui/services/data/facadeService/getDetalleCompraExport';

/**
 * Explicit separation between SOAP `.p12` certificate token exchange (`CrSeed` / `GetTokenFromSeed`)
 * and pre-authenticated `PortalSession` cookie fetching.
 *
 * HARD RULE: Zero automatic password fallback!
 */
export type SiiAuthStrategy =
  | {
      kind: 'soap_p12';
      /** Produces the XML-DSig signed `<getToken>` XML envelope for a given SII seed. */
      signSeedXml: (seed: string) => string | Promise<string>;
      seedEndpointUrl?: string | undefined;
      tokenEndpointUrl?: string | undefined;
    }
  | {
      kind: 'portal_session';
      /** Explicit pre-authenticated SII portal session cookie header value. */
      sessionCookie: string;
    };

export interface SiiPullAdapterConfig {
  /** Taxpayer company RUT (e.g. `76.123.456-K` or `76123456-K`). */
  companyRut: string;
  /** Explicitly selected authentication mode (`soap_p12` OR `portal_session`). */
  auth: SiiAuthStrategy;
  /** Optional override for the SII RCV endpoint (must match `SII_PULL_MANIFEST.allowedHosts`). */
  rcvEndpointUrl?: string | undefined;
  /** Maximum redirect hops allowed under `reauthorize_hop` policy (default 3). */
  maxRedirectHops?: number | undefined;
}

const SiiCamelDetailRowSchema = z.object({
  tipoDoc: z.union([z.string(), z.number()]),
  rutProveedor: z.string(),
  razonSocial: z.string().optional(),
  folio: z.union([z.string(), z.number()]),
  fechaDocto: z.string(),
  fechaRecepcion: z.string().nullable().optional(),
  fechaAcuse: z.string().nullable().optional(),
  montoTotal: z.union([z.number(), z.string()]),
});

const SiiFacadeDetailRowSchema = z.object({
  detTipoDoc: z.union([z.string(), z.number()]),
  detRutDoc: z.union([z.string(), z.number()]),
  detDvDoc: z.string().optional(),
  detRznSoc: z.string().optional(),
  detNroDoc: z.union([z.string(), z.number()]),
  detFchDoc: z.string(),
  detFecRecepcion: z.string().nullable().optional(),
  detFecAcuse: z.string().nullable().optional(),
  detMntTotal: z.union([z.number(), z.string()]),
});

const SiiJsonDetailRowSchema = z.union([
  SiiCamelDetailRowSchema,
  SiiFacadeDetailRowSchema,
]);

const SiiJsonEnvelopeSchema = z.object({
  csv: z.string().optional(),
  rows: z.array(z.unknown()).optional(),
  data: z.array(z.unknown()).optional(),
  totalRegistros: z.number().int().nonnegative().nullable().optional(),
  totalCount: z.number().int().nonnegative().nullable().optional(),
  totDoc: z.number().int().nonnegative().nullable().optional(),
  hasMore: z.boolean().optional(),
  periodo: z.string().optional(),
  rutEmpresa: z.string().optional(),
});

function buildSiiFailedResult(
  upstreamError: CoverageUpstreamError,
  window: PullWindow,
  warnings: string[],
  rawDigestInput: string,
): PullAdapterResult<ParsedRcvObligation> {
  const proof: CoverageProof = {
    paginationExhausted: false,
    pagesFetched: 0,
    expectedCount: null,
    receivedCount: 0,
    rejectedRowCount: 0,
    accountMatched: false,
    currencyMatched: true,
    windowMatched: false,
    windowStart: window.start.toISOString(),
    windowEnd: window.end.toISOString(),
    upstreamError,
  };
  return {
    rows: [],
    proof,
    payloadSha256: sha256Hex(rawDigestInput),
    warnings,
  };
}

function decodeXmlEntities(xml: string): string {
  return xml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
  const m = re.exec(xml);
  if (m?.[1] !== undefined) return m[1].trim();
  const decoded = decodeXmlEntities(xml);
  const m2 = re.exec(decoded);
  return m2?.[1] !== undefined ? m2[1].trim() : null;
}

function parseNonNegativeIntHeader(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function formatYearMonthUtc(d: Date): string | null {
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  return `${String(y).padStart(4, '0')}${String(m).padStart(2, '0')}`;
}

function isSingleMonthWindow(window: PullWindow): boolean {
  const startYm = formatYearMonthUtc(window.start);
  const endYm = formatYearMonthUtc(window.end);
  if (!startYm || !endYm) return false;
  return startYm === endYm;
}

function resolvePeriodCode(window: PullWindow): string | null {
  if (window.periodYear !== undefined && window.periodMonth !== undefined) {
    if (
      !Number.isInteger(window.periodYear) ||
      !Number.isInteger(window.periodMonth) ||
      window.periodMonth < 1 ||
      window.periodMonth > 12
    ) {
      return null;
    }
    return `${String(window.periodYear).padStart(4, '0')}${String(window.periodMonth).padStart(2, '0')}`;
  }
  return formatYearMonthUtc(window.start);
}

function buildCsvHeaderLineFromSiiJson(
  items: readonly unknown[],
): { csv: string | null; rejectedRows: number; warnings: string[] } {
  const warnings: string[] = [];
  let rejectedRows = 0;
  const lines: string[] = [
    'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
  ];

  for (let idx = 0; idx < items.length; idx += 1) {
    const parsed = SiiJsonDetailRowSchema.safeParse(items[idx]);
    if (!parsed.success) {
      rejectedRows += 1;
      warnings.push(
        `SII JSON row ${idx + 1} skipped: failed schema validation`,
      );
      continue;
    }
    const item = parsed.data;
    const sanitizeCell = (v: string | number) =>
      String(v).replace(/[\r\n;]+/g, ' ').trim();

    if ('tipoDoc' in item) {
      const receipt = item.fechaRecepcion ?? item.fechaAcuse ?? '';
      lines.push(
        [
          sanitizeCell(item.tipoDoc),
          sanitizeCell(item.rutProveedor),
          sanitizeCell(item.razonSocial ?? ''),
          sanitizeCell(item.folio),
          sanitizeCell(item.fechaDocto),
          sanitizeCell(receipt),
          sanitizeCell(item.montoTotal),
        ].join(';'),
      );
    } else {
      const rutCombined = item.detDvDoc
        ? `${item.detRutDoc}-${item.detDvDoc}`
        : String(item.detRutDoc);
      const receipt = item.detFecRecepcion ?? item.detFecAcuse ?? '';
      lines.push(
        [
          sanitizeCell(item.detTipoDoc),
          sanitizeCell(rutCombined),
          sanitizeCell(item.detRznSoc ?? ''),
          sanitizeCell(item.detNroDoc),
          sanitizeCell(item.detFchDoc),
          sanitizeCell(receipt),
          sanitizeCell(item.detMntTotal),
        ].join(';'),
      );
    }
  }

  return {
    csv: lines.join('\n'),
    rejectedRows,
    warnings,
  };
}

function hasValidSiiRcvHeader(firstLine: string): boolean {
  const clean = firstLine.replace(/^\uFEFF/, '').trim();
  if (!clean) return false;
  const delimiter = clean.includes(';') ? ';' : ',';
  const normalized = clean
    .split(delimiter)
    .map((h) =>
      h
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, ''),
    );
  const has = (aliases: string[]) =>
    normalized.some((h) => aliases.some((a) => h === a || h.includes(a)));

  return (
    has(['tipo_doc', 'tipo_dte', 'tipo_documento']) &&
    has(['rut_proveedor', 'rut_emisor', 'rut']) &&
    has(['folio']) &&
    has(['fecha_docto', 'fecha_emision', 'fecha_documento', 'fecha']) &&
    has(['monto_total', 'total'])
  );
}

/**
 * Experimental SII RCV pull adapter (`readiness: 'fixture_only'`).
 *
 * Fixes both traps identified during architecture review:
 * 1. Strictly separates SOAP `.p12` authentication (`CrSeed` / `GetTokenFromSeed`)
 *    from `PortalSession` cookie fetches (zero password fallback).
 * 2. Detects `200 OK` HTML login/error pages (`HTML_LOGIN_PAGE`) and malformed/truncated
 *    payloads (`SCHEMA_MISMATCH`), NEVER silently returning `[]` as `'complete'`.
 * 3. Reuses `parseSiiRcvCsv` (preserving `siiReceivedAt` when present), counts all
 *    parser warnings as `rejectedRowCount`, and requires explicit header/summary total
 *    counts for `expectedCount` (absent -> `null` -> `'partial'`, never false `'complete'`).
 */
export class SiiPullAdapter implements PullAdapter<ParsedRcvObligation> {
  readonly manifest: PullAdapterManifest = SII_PULL_MANIFEST;

  private readonly companyRut: string;
  private readonly auth: SiiAuthStrategy;
  private readonly rcvEndpointUrl: string;
  private readonly maxRedirectHops: number;

  constructor(config: SiiPullAdapterConfig) {
    this.companyRut = normalizeRut(config.companyRut);
    this.auth = config.auth;
    this.rcvEndpointUrl = config.rcvEndpointUrl ?? DEFAULT_SII_RCV_URL;
    this.maxRedirectHops = Math.max(
      0,
      Math.min(5, Math.trunc(config.maxRedirectHops ?? 3)),
    );

    const rcvCheck = validateManifestUrl(
      this.rcvEndpointUrl,
      SII_PULL_MANIFEST.allowedHosts,
    );
    if (!rcvCheck.ok) {
      throw new Error(`SII rcvEndpointUrl rejected: ${rcvCheck.reason}`);
    }

    if (config.auth.kind === 'soap_p12') {
      const seedUrl = config.auth.seedEndpointUrl ?? DEFAULT_SII_SEED_URL;
      const tokenUrl = config.auth.tokenEndpointUrl ?? DEFAULT_SII_TOKEN_URL;
      const seedCheck = validateManifestUrl(
        seedUrl,
        SII_PULL_MANIFEST.allowedHosts,
      );
      if (!seedCheck.ok) {
        throw new Error(`SII seedEndpointUrl rejected: ${seedCheck.reason}`);
      }
      const tokenCheck = validateManifestUrl(
        tokenUrl,
        SII_PULL_MANIFEST.allowedHosts,
      );
      if (!tokenCheck.ok) {
        throw new Error(`SII tokenEndpointUrl rejected: ${tokenCheck.reason}`);
      }
    }
  }

  private async requestWithReauthorizedRedirects(
    http: AuthorizedHttpClient,
    initialReq: AuthorizedHttpRequest,
    warnings: string[],
    secretsToRedact: readonly (string | undefined)[],
  ): Promise<
    | { ok: true; response: AuthorizedHttpResponse }
    | { ok: false; upstreamError: CoverageUpstreamError }
  > {
    let currentReq: AuthorizedHttpRequest = initialReq;

    for (let hop = 0; hop <= this.maxRedirectHops; hop += 1) {
      const urlCheck = validateManifestUrl(
        currentReq.url,
        SII_PULL_MANIFEST.allowedHosts,
      );
      if (!urlCheck.ok) {
        warnings.push(`SII request blocked: ${urlCheck.reason}`);
        return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
      }

      let response: AuthorizedHttpResponse;
      try {
        response = await http.request(currentReq);
      } catch (err) {
        warnings.push(
          redactSensitiveText(
            `SII transport error: ${err instanceof Error ? err.message : 'request failed'}`,
            secretsToRedact,
          ),
        );
        return { ok: false, upstreamError: 'TRANSPORT_ERROR' };
      }

      if (response.status >= 300 && response.status < 400) {
        if (hop >= this.maxRedirectHops) {
          warnings.push(
            `SII exceeded max reauthorize_hop redirects (${this.maxRedirectHops})`,
          );
          return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
        }
        const location = getHeaderCaseInsensitive(response.headers, 'location');
        if (!location) {
          warnings.push(
            `SII redirect HTTP ${response.status} missing Location header`,
          );
          return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
        }

        let resolvedTarget: URL;
        try {
          resolvedTarget = new URL(location, currentReq.url);
        } catch {
          warnings.push('SII redirect contained malformed Location header');
          return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
        }

        const hopCheck = validateManifestUrl(
          resolvedTarget.toString(),
          SII_PULL_MANIFEST.allowedHosts,
        );
        if (!hopCheck.ok) {
          warnings.push(
            `SII redirect target rejected (${hopCheck.reason}); blocked under reauthorize_hop`,
          );
          return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
        }

        if (response.status === 307 || response.status === 308) {
          currentReq = {
            ...currentReq,
            url: resolvedTarget.toString(),
          };
        } else {
          const { body: _droppedBody, ...rest } = currentReq;
          currentReq = {
            ...rest,
            url: resolvedTarget.toString(),
            method: 'GET',
          };
        }
        continue;
      }

      if (response.redirected === true) {
        if (!response.finalUrl) {
          warnings.push(
            'SII response reported implicit redirect without finalUrl; blocked',
          );
          return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
        }
        const finalCheck = validateManifestUrl(
          response.finalUrl,
          SII_PULL_MANIFEST.allowedHosts,
        );
        if (!finalCheck.ok) {
          warnings.push(
            `SII implicit redirect finalUrl rejected (${finalCheck.reason})`,
          );
          return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
        }
      }

      return { ok: true, response };
    }

    warnings.push('SII redirect loop blocked');
    return { ok: false, upstreamError: 'REDIRECT_BLOCKED' };
  }

  private async authenticate(
    http: AuthorizedHttpClient,
    warnings: string[],
  ): Promise<
    | { ok: true; cookieHeader: string; secretsToRedact: string[] }
    | { ok: false; upstreamError: CoverageUpstreamError }
  > {
    if (this.auth.kind === 'portal_session') {
      const cookie = this.auth.sessionCookie.trim();
      if (!cookie) {
        warnings.push('SII portal_session requires a non-empty sessionCookie');
        return { ok: false, upstreamError: 'AUTH_FAILED' };
      }
      return {
        ok: true,
        cookieHeader: cookie,
        secretsToRedact: [cookie],
      };
    }

    // Explicit SOAP .p12 authentication: CrSeed -> XML-DSig sign -> GetTokenFromSeed
    const seedUrl = this.auth.seedEndpointUrl ?? DEFAULT_SII_SEED_URL;
    const tokenUrl = this.auth.tokenEndpointUrl ?? DEFAULT_SII_TOKEN_URL;

    const getSeedEnvelope = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:def="http://DefaultNamespace">',
      '  <soapenv:Body><def:getSeed/></soapenv:Body>',
      '</soapenv:Envelope>',
    ].join('');

    const seedRes = await this.requestWithReauthorizedRedirects(
      http,
      {
        url: seedUrl,
        method: 'POST',
        headers: {
          'content-type': 'text/xml; charset=utf-8',
          soapaction: '""',
        },
        body: getSeedEnvelope,
        operation: 'sii.soap_cr_seed',
      },
      warnings,
      [],
    );
    if (!seedRes.ok) {
      return { ok: false, upstreamError: seedRes.upstreamError };
    }

    const seedHttp = seedRes.response;
    if (seedHttp.status === 401 || seedHttp.status === 403) {
      warnings.push(`SII CrSeed denied access (HTTP ${seedHttp.status})`);
      return { ok: false, upstreamError: 'AUTH_FAILED' };
    }
    if (seedHttp.status < 200 || seedHttp.status >= 300) {
      warnings.push(`SII CrSeed failed with HTTP ${seedHttp.status}`);
      return { ok: false, upstreamError: 'TRANSPORT_ERROR' };
    }
    if (
      isHtmlLoginOrErrorPage(
        seedHttp.body,
        getHeaderCaseInsensitive(seedHttp.headers, 'content-type'),
      )
    ) {
      warnings.push('SII CrSeed returned HTML login/error page');
      return { ok: false, upstreamError: 'HTML_LOGIN_PAGE' };
    }

    const seedEstado = extractXmlTag(seedHttp.body, 'ESTADO');
    const seedValue = extractXmlTag(seedHttp.body, 'SEMILLA');
    if (seedEstado !== '00' || !seedValue) {
      warnings.push(
        `SII CrSeed failed (estado=${seedEstado ?? 'missing'})`,
      );
      return { ok: false, upstreamError: 'AUTH_FAILED' };
    }

    let signedSeedXml: string;
    try {
      signedSeedXml = await this.auth.signSeedXml(seedValue);
    } catch (err) {
      warnings.push(
        redactSensitiveText(
          `SII .p12 seed signing failed: ${err instanceof Error ? err.message : 'signing error'}`,
          [seedValue],
        ),
      );
      return { ok: false, upstreamError: 'AUTH_FAILED' };
    }

    if (!signedSeedXml.trim()) {
      warnings.push('SII .p12 seed signer returned empty XML');
      return { ok: false, upstreamError: 'AUTH_FAILED' };
    }

    const escapedSignedSeed = signedSeedXml
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const getTokenEnvelope = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:def="http://DefaultNamespace">',
      `  <soapenv:Body><def:getToken><pszXml>${escapedSignedSeed}</pszXml></def:getToken></soapenv:Body>`,
      '</soapenv:Envelope>',
    ].join('');

    const tokenRes = await this.requestWithReauthorizedRedirects(
      http,
      {
        url: tokenUrl,
        method: 'POST',
        headers: {
          'content-type': 'text/xml; charset=utf-8',
          soapaction: '""',
        },
        body: getTokenEnvelope,
        operation: 'sii.soap_get_token',
      },
      warnings,
      [signedSeedXml],
    );
    if (!tokenRes.ok) {
      return { ok: false, upstreamError: tokenRes.upstreamError };
    }

    const tokenHttp = tokenRes.response;
    if (tokenHttp.status === 401 || tokenHttp.status === 403) {
      warnings.push(
        `SII GetTokenFromSeed denied access (HTTP ${tokenHttp.status})`,
      );
      return { ok: false, upstreamError: 'AUTH_FAILED' };
    }
    if (tokenHttp.status < 200 || tokenHttp.status >= 300) {
      warnings.push(
        `SII GetTokenFromSeed failed with HTTP ${tokenHttp.status}`,
      );
      return { ok: false, upstreamError: 'TRANSPORT_ERROR' };
    }
    if (
      isHtmlLoginOrErrorPage(
        tokenHttp.body,
        getHeaderCaseInsensitive(tokenHttp.headers, 'content-type'),
      )
    ) {
      warnings.push('SII GetTokenFromSeed returned HTML login/error page');
      return { ok: false, upstreamError: 'HTML_LOGIN_PAGE' };
    }

    const tokenEstado = extractXmlTag(tokenHttp.body, 'ESTADO');
    const tokenValue = extractXmlTag(tokenHttp.body, 'TOKEN');
    if (tokenEstado !== '00' || !tokenValue) {
      warnings.push(
        `SII GetTokenFromSeed failed (estado=${tokenEstado ?? 'missing'})`,
      );
      return { ok: false, upstreamError: 'AUTH_FAILED' };
    }

    return {
      ok: true,
      cookieHeader: `TOKEN=${tokenValue}`,
      secretsToRedact: [tokenValue, signedSeedXml],
    };
  }

  async pull(
    window: PullWindow,
    http: AuthorizedHttpClient,
  ): Promise<PullAdapterResult<ParsedRcvObligation>> {
    const warnings: string[] = [];
    const windowValid =
      !Number.isNaN(window.start.getTime()) &&
      !Number.isNaN(window.end.getTime()) &&
      window.start.getTime() <= window.end.getTime();
    const singleMonthWindow = windowValid && isSingleMonthWindow(window);
    if (windowValid && !singleMonthWindow) {
      warnings.push(
        'SII RCV pull window spans multiple calendar months; single-month YYYY-MM window required',
      );
    }
    const expectedPeriod = resolvePeriodCode(window);

    const authRes = await this.authenticate(http, warnings);
    if (!authRes.ok) {
      return buildSiiFailedResult(authRes.upstreamError, window, warnings, '');
    }

    const requestUrl = new URL(this.rcvEndpointUrl);
    requestUrl.searchParams.set('rut', this.companyRut);
    if (expectedPeriod) {
      requestUrl.searchParams.set('periodo', expectedPeriod);
    }

    const rcvRes = await this.requestWithReauthorizedRedirects(
      http,
      {
        url: requestUrl.toString(),
        method: 'GET',
        headers: {
          cookie: authRes.cookieHeader,
          accept: 'text/csv, application/json;q=0.9',
        },
        operation: 'sii.rcv_fetch',
      },
      warnings,
      authRes.secretsToRedact,
    );

    if (!rcvRes.ok) {
      return buildSiiFailedResult(rcvRes.upstreamError, window, warnings, '');
    }

    const response = rcvRes.response;
    const contentType = getHeaderCaseInsensitive(
      response.headers,
      'content-type',
    );

    if (response.status === 401 || response.status === 403) {
      warnings.push(`SII RCV endpoint denied access (HTTP ${response.status})`);
      return buildSiiFailedResult(
        'AUTH_FAILED',
        window,
        warnings,
        response.body,
      );
    }

    if (response.status < 200 || response.status >= 300) {
      warnings.push(`SII RCV endpoint failed with HTTP ${response.status}`);
      return buildSiiFailedResult(
        'TRANSPORT_ERROR',
        window,
        warnings,
        response.body,
      );
    }

    // Critical SII trap check: HTTP 200 HTML login/error page MUST fail, NEVER return [] as complete!
    if (isHtmlLoginOrErrorPage(response.body, contentType)) {
      warnings.push(
        'SII RCV endpoint returned HTTP 200 HTML login or error page',
      );
      return buildSiiFailedResult(
        'HTML_LOGIN_PAGE',
        window,
        warnings,
        response.body,
      );
    }

    const trimmedBody = response.body.replace(/^\uFEFF/, '').trim();
    if (!trimmedBody) {
      warnings.push('SII RCV endpoint returned empty body');
      return buildSiiFailedResult(
        'SCHEMA_MISMATCH',
        window,
        warnings,
        response.body,
      );
    }

    const headerExpectedCount =
      parseNonNegativeIntHeader(
        getHeaderCaseInsensitive(response.headers, 'x-sii-total-rows'),
      ) ??
      parseNonNegativeIntHeader(
        getHeaderCaseInsensitive(response.headers, 'x-sii-total-count'),
      ) ??
      parseNonNegativeIntHeader(
        getHeaderCaseInsensitive(response.headers, 'x-total-count'),
      );

    const headerRut = getHeaderCaseInsensitive(response.headers, 'x-sii-rut');
    const headerPeriodo = getHeaderCaseInsensitive(
      response.headers,
      'x-sii-periodo',
    );
    const headerHasMore = getHeaderCaseInsensitive(
      response.headers,
      'x-sii-has-more',
    );

    let expectedCount: number | null = headerExpectedCount;
    let rutVerified = false;
    let rutMismatch = false;
    let periodVerified = false;
    let periodMismatch = false;
    let paginationExhausted =
      headerHasMore?.trim().toLowerCase() === 'true' ? false : true;
    let rejectedRowCount = 0;
    let csvToParse: string | null = null;

    if (headerRut) {
      try {
        if (normalizeRut(headerRut) === this.companyRut) {
          rutVerified = true;
        } else {
          rutMismatch = true;
          warnings.push('SII response x-sii-rut does not match requested company RUT');
        }
      } catch {
        rutMismatch = true;
        warnings.push('SII response x-sii-rut is malformed');
      }
    }

    if (headerPeriodo) {
      if (expectedPeriod && headerPeriodo.trim() === expectedPeriod) {
        periodVerified = true;
      } else {
        periodMismatch = true;
        warnings.push('SII response x-sii-periodo does not match requested period');
      }
    }

    const looksLikeJson =
      (contentType && /\bapplication\/json\b/i.test(contentType)) ||
      trimmedBody.startsWith('{') ||
      trimmedBody.startsWith('[');

    if (looksLikeJson) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmedBody);
      } catch {
        warnings.push('SII RCV endpoint returned malformed JSON');
        return buildSiiFailedResult(
          'SCHEMA_MISMATCH',
          window,
          warnings,
          response.body,
        );
      }

      const envelope = SiiJsonEnvelopeSchema.safeParse(parsedJson);
      if (!envelope.success) {
        warnings.push('SII RCV JSON payload failed schema validation');
        return buildSiiFailedResult(
          'SCHEMA_MISMATCH',
          window,
          warnings,
          response.body,
        );
      }

      const env = envelope.data;
      if (env.hasMore === true) {
        paginationExhausted = false;
        warnings.push('SII RCV response indicates hasMore=true (truncated)');
      }

      const summaryCount =
        env.totalRegistros ?? env.totalCount ?? env.totDoc ?? null;
      if (summaryCount !== null) {
        expectedCount = summaryCount;
      }

      if (env.rutEmpresa) {
        try {
          if (normalizeRut(env.rutEmpresa) === this.companyRut) {
            rutVerified = true;
          } else {
            rutMismatch = true;
            warnings.push(
              'SII RCV JSON rutEmpresa does not match requested company RUT',
            );
          }
        } catch {
          rutMismatch = true;
          warnings.push('SII RCV JSON rutEmpresa is malformed');
        }
      }

      if (env.periodo) {
        if (expectedPeriod && env.periodo.trim() === expectedPeriod) {
          periodVerified = true;
        } else {
          periodMismatch = true;
          warnings.push(
            'SII RCV JSON periodo does not match requested pull period',
          );
        }
      }

      if (typeof env.csv === 'string') {
        if (!env.csv.trim()) {
          warnings.push('SII RCV JSON csv field is empty');
          return buildSiiFailedResult(
            'SCHEMA_MISMATCH',
            window,
            warnings,
            response.body,
          );
        }
        csvToParse = env.csv;
      } else {
        const list = env.rows ?? env.data;
        if (!Array.isArray(list)) {
          warnings.push(
            'SII RCV JSON payload missing both csv and rows/data fields',
          );
          return buildSiiFailedResult(
            'SCHEMA_MISMATCH',
            window,
            warnings,
            response.body,
          );
        }
        const converted = buildCsvHeaderLineFromSiiJson(list);
        rejectedRowCount += converted.rejectedRows;
        warnings.push(...converted.warnings);
        csvToParse = converted.csv;
      }
    } else {
      csvToParse = response.body;
    }

    if (!csvToParse) {
      warnings.push('SII RCV payload produced no parseable CSV content');
      return buildSiiFailedResult(
        'SCHEMA_MISMATCH',
        window,
        warnings,
        response.body,
      );
    }

    const csvLines = csvToParse
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (csvLines.length === 0 || !hasValidSiiRcvHeader(csvLines[0]!)) {
      warnings.push('SII RCV CSV missing required header columns');
      return buildSiiFailedResult(
        'SCHEMA_MISMATCH',
        window,
        warnings,
        response.body,
      );
    }

    let rows: ParsedRcvObligation[] = [];
    if (csvLines.length === 1) {
      // Header-only CSV (zero rows). Valid empty complete ONLY if expectedCount === 0!
      if (expectedCount !== 0) {
        warnings.push('SII RCV CSV has header only with no affirmative zero count');
      }
    } else {
      let parsedCsv;
      try {
        parsedCsv = parseSiiRcvCsv(csvToParse);
      } catch (err) {
        warnings.push(
          redactSensitiveText(
            `SII RCV CSV parse failed: ${err instanceof Error ? err.message : 'parse error'}`,
            authRes.secretsToRedact,
          ),
        );
        return buildSiiFailedResult(
          'SCHEMA_MISMATCH',
          window,
          warnings,
          response.body,
        );
      }

      rows = parsedCsv.rows;
      if (parsedCsv.warnings.length > 0) {
        rejectedRowCount += parsedCsv.warnings.length;
        warnings.push(...parsedCsv.warnings);
      }
    }

    // Sanity check parsed rows against schema (defense in depth)
    const validatedRows: ParsedRcvObligation[] = [];
    for (const row of rows) {
      const check = ParsedRcvObligationSchema.safeParse(row);
      if (check.success) {
        validatedRows.push(check.data);
      } else {
        rejectedRowCount += 1;
        warnings.push('SII RCV row failed ParsedRcvObligation validation');
      }
    }

    if (!rutVerified && !rutMismatch) {
      warnings.push('SII RCV response omitted affirmative company RUT metadata');
    }
    if (!periodVerified && !periodMismatch) {
      warnings.push('SII RCV response omitted affirmative period metadata');
    }

    const accountMatched = rutVerified && !rutMismatch;
    const windowMatched =
      windowValid &&
      singleMonthWindow &&
      expectedPeriod !== null &&
      periodVerified &&
      !periodMismatch;

    const proof: CoverageProof = {
      paginationExhausted,
      pagesFetched: 1,
      expectedCount,
      receivedCount: validatedRows.length,
      rejectedRowCount,
      accountMatched,
      currencyMatched: true,
      windowMatched,
      windowStart: window.start.toISOString(),
      windowEnd: window.end.toISOString(),
      upstreamError: null,
    };

    return {
      rows: validatedRows,
      proof,
      payloadSha256: sha256Hex(response.body),
      warnings,
    };
  }
}

export function createSiiPullAdapter(
  config: SiiPullAdapterConfig,
): SiiPullAdapter {
  return new SiiPullAdapter(config);
}
