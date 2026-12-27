import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { deriveCoverage } from '@cotejo/core';
import * as defaultAdaptersIndex from '../index.js';
import {
  BANCO_CHILE_MANIFEST,
  BancoChileProvider,
  PullAdapterRegistry,
  SII_PULL_MANIFEST,
  SiiPullAdapter,
  createDefaultPullAdapterRegistry,
  defaultPullAdapterRegistry,
  redactSensitiveText,
  signRs256ClientAssertion,
  type AuthorizedHttpClient,
  type AuthorizedHttpRequest,
  type AuthorizedHttpResponse,
  type PullWindow,
} from './index.js';

const { privateKey: TEST_RSA_PRIVATE_PEM, publicKey: TEST_RSA_PUBLIC_PEM } =
  crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

const DEFAULT_WINDOW: PullWindow = {
  start: new Date('2026-11-01T00:00:00Z'),
  end: new Date('2026-11-30T23:59:59Z'),
  accountKey: 'acct-clp-main',
  periodYear: 2026,
  periodMonth: 11,
};

function makeJsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): AuthorizedHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

function makeBancoChileClient(
  handler: (
    req: AuthorizedHttpRequest,
    callIndex: number,
  ) => AuthorizedHttpResponse | Promise<AuthorizedHttpResponse>,
): { http: AuthorizedHttpClient; calls: AuthorizedHttpRequest[] } {
  const calls: AuthorizedHttpRequest[] = [];
  return {
    calls,
    http: {
      async request(req) {
        const idx = calls.length;
        calls.push(req);
        return handler(req, idx);
      },
    },
  };
}

describe('Live Pull Adapter SPI, Registry & Structural Guardrails', () => {
  it('registers banco_chile and sii_rcv_pull as fixture_only with exact host/redirect manifests', () => {
    expect(defaultPullAdapterRegistry.has('banco_chile')).toBe(true);
    expect(defaultPullAdapterRegistry.has('sii_rcv_pull')).toBe(true);

    const bch = defaultPullAdapterRegistry.getManifest('banco_chile');
    expect(bch).toEqual({
      provider: 'banco_chile',
      source: 'bank_feed',
      allowedHosts: ['api.bancochile.cl', 'sandbox.api.bancochile.cl'],
      readiness: 'fixture_only',
      allowRedirects: 'deny',
    });

    const sii = defaultPullAdapterRegistry.getManifest('sii_rcv_pull');
    expect(sii).toEqual({
      provider: 'sii_rcv_pull',
      source: 'sii_rcv',
      allowedHosts: [
        'www.sii.cl',
        'www4.sii.cl',
        'palena.sii.cl',
        'maulin.sii.cl',
      ],
      readiness: 'fixture_only',
      allowRedirects: 'reauthorize_hop',
    });

    const freshRegistry = createDefaultPullAdapterRegistry();
    expect(freshRegistry).toBeInstanceOf(PullAdapterRegistry);
    expect(freshRegistry.listManifests()).toHaveLength(2);
    expect(() => freshRegistry.create('nonexistent', {})).toThrow(
      /Unknown pull adapter provider/,
    );
  });

  it('does NOT re-export live adapters from default @cotejo/adapters index', () => {
    const exportedKeys = Object.keys(defaultAdaptersIndex);
    expect(exportedKeys).not.toContain('BancoChileProvider');
    expect(exportedKeys).not.toContain('SiiPullAdapter');
    expect(exportedKeys).not.toContain('PullAdapterRegistry');
    expect(exportedKeys).not.toContain('defaultPullAdapterRegistry');
  });

  it('contains zero process.env credential reads in packages/adapters/src/live production files', () => {
    const liveDir = path.dirname(fileURLToPath(import.meta.url));
    const files = fs
      .readdirSync(liveDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThanOrEqual(4);

    for (const file of files) {
      const content = fs.readFileSync(path.join(liveDir, file), 'utf8');
      const codeWithoutComments = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      expect(codeWithoutComments).not.toMatch(/\bprocess\.env\b/);
    }
  });
});

describe('RS256 Compact JWS Client Assertion (node:crypto, zero jsonwebtoken)', () => {
  it('signs a valid RS256 JWT assertion that verifies cleanly with crypto.verify', () => {
    const fixedNow = new Date('2026-11-15T12:00:00Z');
    const token = signRs256ClientAssertion({
      clientId: 'cotejo-bch-client-01',
      privateKeyPem: TEST_RSA_PRIVATE_PEM,
      audience: 'https://api.bancochile.cl/oauth/token',
      keyId: 'kid-2026-11',
      now: fixedNow,
      ttlSeconds: 60,
      jti: 'jti-deterministic-001',
    });

    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    const [encodedHeader, encodedPayload, encodedSig] = parts as [
      string,
      string,
      string,
    ];

    const header = JSON.parse(
      Buffer.from(encodedHeader, 'base64url').toString('utf8'),
    );
    const payload = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8'),
    );

    expect(header).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'kid-2026-11',
    });
    expect(payload).toEqual({
      iss: 'cotejo-bch-client-01',
      sub: 'cotejo-bch-client-01',
      aud: 'https://api.bancochile.cl/oauth/token',
      iat: Math.floor(fixedNow.getTime() / 1000),
      exp: Math.floor(fixedNow.getTime() / 1000) + 60,
      jti: 'jti-deterministic-001',
    });

    const verified = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8'),
      TEST_RSA_PUBLIC_PEM,
      Buffer.from(encodedSig, 'base64url'),
    );
    expect(verified).toBe(true);
  });

  it('rejects malformed PEM keys without leaking key contents', () => {
    const fakeSecret = 'SUPER_SECRET_KEY_MATERIAL_999';
    expect(() =>
      signRs256ClientAssertion({
        clientId: 'client-1',
        privateKeyPem: `-----BEGIN PRIVATE KEY-----\n${fakeSecret}\n-----END PRIVATE KEY-----`,
        audience: 'https://api.bancochile.cl/oauth/token',
      }),
    ).toThrow(/RS256 assertion signing failed/);

    try {
      signRs256ClientAssertion({
        clientId: 'client-1',
        privateKeyPem: `-----BEGIN PRIVATE KEY-----\n${fakeSecret}\n-----END PRIVATE KEY-----`,
        audience: 'https://api.bancochile.cl/oauth/token',
      });
    } catch (err) {
      expect((err as Error).message).not.toContain(fakeSecret);
    }
  });
});

describe('BancoChileProvider — Hardened Honest-Coverage Bank Feed Pull', () => {
  const baseConfig = {
    clientId: 'cotejo-client-prod',
    privateKeyPem: TEST_RSA_PRIVATE_PEM,
    audience: 'https://api.bancochile.cl/oauth/token',
    accountNumber: '00-123-45678-09',
    currency: 'CLP',
    keyId: 'bch-key-1',
    now: () => new Date('2026-11-15T10:00:00Z'),
  };

  it('verifies RS256 OAuth assertion, exhausts multi-page pagination, and yields complete coverage', async () => {
    const provider = new BancoChileProvider(baseConfig);
    expect(provider.manifest).toEqual(BANCO_CHILE_MANIFEST);

    const { http, calls } = makeBancoChileClient((req) => {
      if (req.url.endsWith('/oauth/token')) {
        const params = new URLSearchParams(req.body ?? '');
        const assertion = params.get('client_assertion') ?? '';
        const [h, p, s] = assertion.split('.');
        const ok = crypto.verify(
          'RSA-SHA256',
          Buffer.from(`${h}.${p}`, 'utf8'),
          TEST_RSA_PUBLIC_PEM,
          Buffer.from(s ?? '', 'base64url'),
        );
        expect(ok).toBe(true);
        return makeJsonResponse({
          access_token: 'tok-live-secret-abc123',
          token_type: 'Bearer',
          expires_in: 300,
        });
      }

      const body = JSON.parse(req.body ?? '{}') as { pagina: number };
      if (body.pagina === 1) {
        return makeJsonResponse({
          cuenta: { numeroCuenta: '00-123-45678-09', moneda: 'CLP' },
          movimientos: [
            {
              secuencial: '0001',
              fechaTransaccion: '2026-11-05',
              descripcionLarga: 'TEF PROVEEDOR 76.086.428-5 FACTURA 1042',
              monto: 4_500_000,
              indicadorCreditoDebito: 'D',
              numeroDocumento: '1042',
            },
            {
              secuencial: '0002',
              fechaTransaccion: '2026-11-08',
              descripcionLarga: 'ABONO CLIENTE',
              monto: 1_200_000,
              indicadorCreditoDebito: 'C',
            },
          ],
          paginacion: {
            totalRegistros: 3,
            paginaActual: 1,
            totalPaginas: 2,
            siguientePagina: 2,
          },
        });
      }

      return makeJsonResponse({
        cuenta: { numeroCuenta: '00-123-45678-09', moneda: 'CLP' },
        movimientos: [
          {
            secuencial: '0003',
            fechaTransaccion: '2026-11-20',
            descripcionLarga: 'PAGO SERVICIOS RUT 76.086.428-5 FOLIO 1043',
            monto: 850_000,
            indicadorCreditoDebito: 'D',
          },
        ],
        paginacion: {
          totalRegistros: 3,
          paginaActual: 2,
          totalPaginas: 2,
          siguientePagina: null,
        },
      });
    });

    const res = await provider.pull(DEFAULT_WINDOW, http);
    expect(calls).toHaveLength(3); // 1 token + 2 movement pages
    expect(res.rows).toHaveLength(3);
    expect(res.warnings).toEqual([]);
    expect(res.payloadSha256).toHaveLength(64);
    expect('status' in res).toBe(false); // Adapters NEVER self-report status!

    // Account-namespaced deterministic fitId prevents multi-account collisions
    expect(res.rows[0]).toMatchObject({
      fitId: 'bchile:acct-clp-main:0001',
      direction: 'outflow',
      amountClp: 4_500_000,
      counterpartyRut: '76086428-5',
      referenceFolio: '1042',
    });
    expect(res.rows[1]?.fitId).toBe('bchile:acct-clp-main:0002');
    expect(res.rows[2]?.fitId).toBe('bchile:acct-clp-main:0003');

    const derived = deriveCoverage(res.proof);
    expect(derived).toEqual({
      status: 'complete',
      reasonCode: 'COMPLETE_VERIFIED',
    });
  });

  it('namespaces fitId by accountKey so identical secuencial across two accounts never collide', async () => {
    const makeSinglePageHttp = (accountNumber: string) =>
      makeBancoChileClient((req) => {
        if (req.url.endsWith('/oauth/token')) {
          return makeJsonResponse({
            access_token: 'tok-abc',
            token_type: 'Bearer',
            expires_in: 300,
          });
        }
        return makeJsonResponse({
          cuenta: { numeroCuenta: accountNumber, moneda: 'CLP' },
          movimientos: [
            {
              secuencial: 'SEQ-77',
              fechaTransaccion: '2026-11-10',
              descripcionLarga: 'PAGO',
              monto: 100_000,
              indicadorCreditoDebito: 'D',
            },
          ],
          paginacion: {
            totalRegistros: 1,
            paginaActual: 1,
            totalPaginas: 1,
          },
        });
      }).http;

    const p1 = new BancoChileProvider({ ...baseConfig, accountNumber: 'ACCT-A' });
    const p2 = new BancoChileProvider({ ...baseConfig, accountNumber: 'ACCT-B' });

    const r1 = await p1.pull(
      { ...DEFAULT_WINDOW, accountKey: 'acct-a' },
      makeSinglePageHttp('ACCT-A'),
    );
    const r2 = await p2.pull(
      { ...DEFAULT_WINDOW, accountKey: 'acct-b' },
      makeSinglePageHttp('ACCT-B'),
    );

    expect(r1.rows[0]?.fitId).toBe('bchile:acct-a:SEQ-77');
    expect(r2.rows[0]?.fitId).toBe('bchile:acct-b:SEQ-77');
    expect(r1.rows[0]?.fitId).not.toBe(r2.rows[0]?.fitId);
  });

  it('never returns complete on missing paginacion, truncated page, maxPages cap, USD mismatch, invalid date, HTTP 500, or 3xx redirect', async () => {
    const tokenOk = makeJsonResponse({
      access_token: 'tok-secret-never-leak-xyz',
      token_type: 'Bearer',
      expires_in: 300,
    });

    // 1. Missing paginacion metadata
    {
      const provider = new BancoChileProvider(baseConfig);
      const { http } = makeBancoChileClient((req) =>
        req.url.endsWith('/oauth/token')
          ? tokenOk
          : makeJsonResponse({
              cuenta: { numeroCuenta: baseConfig.accountNumber, moneda: 'CLP' },
              movimientos: [
                {
                  secuencial: '1',
                  fechaTransaccion: '2026-11-10',
                  descripcionLarga: 'MOV',
                  monto: 50_000,
                  indicadorCreditoDebito: 'D',
                },
              ],
            }),
      );
      const res = await provider.pull(DEFAULT_WINDOW, http);
      expect(res.proof.paginationExhausted).toBe(false);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'partial',
        reasonCode: 'PAGINATION_INCOMPLETE',
      });
    }

    // 2. Truncated page (totalRegistros: 3, received 1)
    {
      const provider = new BancoChileProvider(baseConfig);
      const { http } = makeBancoChileClient((req) =>
        req.url.endsWith('/oauth/token')
          ? tokenOk
          : makeJsonResponse({
              cuenta: { numeroCuenta: baseConfig.accountNumber, moneda: 'CLP' },
              movimientos: [
                {
                  secuencial: '1',
                  fechaTransaccion: '2026-11-10',
                  descripcionLarga: 'MOV',
                  monto: 50_000,
                  indicadorCreditoDebito: 'D',
                },
              ],
              paginacion: {
                totalRegistros: 3,
                paginaActual: 1,
                totalPaginas: 1,
              },
            }),
      );
      const res = await provider.pull(DEFAULT_WINDOW, http);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'partial',
        reasonCode: 'COUNT_MISMATCH',
      });
    }

    // 3. Hard maxPages cap hit before exhaustion
    {
      const provider = new BancoChileProvider({ ...baseConfig, maxPages: 2 });
      const { http } = makeBancoChileClient((req) => {
        if (req.url.endsWith('/oauth/token')) return tokenOk;
        const body = JSON.parse(req.body ?? '{}') as { pagina: number };
        return makeJsonResponse({
          cuenta: { numeroCuenta: baseConfig.accountNumber, moneda: 'CLP' },
          movimientos: [
            {
              secuencial: `S-${body.pagina}`,
              fechaTransaccion: '2026-11-10',
              descripcionLarga: 'MOV',
              monto: 50_000,
              indicadorCreditoDebito: 'D',
            },
          ],
          paginacion: {
            totalRegistros: 5,
            paginaActual: body.pagina,
            totalPaginas: 5,
          },
        });
      });
      const res = await provider.pull(DEFAULT_WINDOW, http);
      expect(res.proof.pagesFetched).toBe(2);
      expect(res.proof.paginationExhausted).toBe(false);
      expect(deriveCoverage(res.proof).status).toBe('partial');
    }

    // 4. USD currency mismatch
    {
      const provider = new BancoChileProvider(baseConfig);
      const { http } = makeBancoChileClient((req) =>
        req.url.endsWith('/oauth/token')
          ? tokenOk
          : makeJsonResponse({
              cuenta: { numeroCuenta: baseConfig.accountNumber, moneda: 'USD' },
              movimientos: [
                {
                  secuencial: '1',
                  fechaTransaccion: '2026-11-10',
                  descripcionLarga: 'WIRE',
                  monto: 1000,
                  moneda: 'USD',
                  indicadorCreditoDebito: 'D',
                },
              ],
              paginacion: {
                totalRegistros: 1,
                paginaActual: 1,
                totalPaginas: 1,
              },
            }),
      );
      const res = await provider.pull(DEFAULT_WINDOW, http);
      expect(res.proof.currencyMatched).toBe(false);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'partial',
        reasonCode: 'ACCOUNT_OR_CURRENCY_MISMATCH',
      });
    }

    // 5. Invalid date row (NEVER falls back to new Date()!)
    {
      const provider = new BancoChileProvider(baseConfig);
      const { http } = makeBancoChileClient((req) =>
        req.url.endsWith('/oauth/token')
          ? tokenOk
          : makeJsonResponse({
              cuenta: { numeroCuenta: baseConfig.accountNumber, moneda: 'CLP' },
              movimientos: [
                {
                  secuencial: '1',
                  fechaTransaccion: '2026-02-30', // impossible calendar date
                  descripcionLarga: 'BAD DATE',
                  monto: 100_000,
                  indicadorCreditoDebito: 'D',
                },
                {
                  secuencial: '2',
                  fechaTransaccion: '', // missing date
                  descripcionLarga: 'EMPTY DATE',
                  monto: 200_000,
                  indicadorCreditoDebito: 'D',
                },
              ],
              paginacion: {
                totalRegistros: 2,
                paginaActual: 1,
                totalPaginas: 1,
              },
            }),
      );
      const res = await provider.pull(DEFAULT_WINDOW, http);
      expect(res.rows).toHaveLength(0);
      expect(res.proof.rejectedRowCount).toBe(2);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'partial',
        reasonCode: 'ROWS_REJECTED',
      });
    }

    // 6. HTTP 500 + strict error redaction (must never leak raw bank error body or tokens)
    {
      const provider = new BancoChileProvider(baseConfig);
      const rawBankSecret = 'RAW_BANK_ACCOUNT_TRACE_987654321';
      const { http } = makeBancoChileClient((req) =>
        req.url.endsWith('/oauth/token')
          ? tokenOk
          : {
              status: 500,
              headers: { 'content-type': 'text/plain' },
              body: `Internal error ${rawBankSecret} Bearer tok-secret-never-leak-xyz`,
            },
      );
      const res = await provider.pull(DEFAULT_WINDOW, http);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'TRANSPORT_ERROR',
      });
      const joinedWarnings = res.warnings.join('\n');
      expect(joinedWarnings).not.toContain(rawBankSecret);
      expect(joinedWarnings).not.toContain('tok-secret-never-leak-xyz');
    }

    // 7. HTTP 302 redirect denied
    {
      const provider = new BancoChileProvider(baseConfig);
      const { http } = makeBancoChileClient((req) =>
        req.url.endsWith('/oauth/token')
          ? tokenOk
          : {
              status: 302,
              headers: { location: 'https://evil.example.com/steal' },
              body: '',
            },
      );
      const res = await provider.pull(DEFAULT_WINDOW, http);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'REDIRECT_BLOCKED',
      });
    }
  });

  it('rejects non-allowlisted baseUrl/tokenUrl in constructor and redacts sensitive text', () => {
    expect(
      () =>
        new BancoChileProvider({
          ...baseConfig,
          baseUrl: 'https://evil.bancochile.attacker.test/v1',
        }),
    ).toThrow(/not in manifest allowedHosts/);

    const redacted = redactSensitiveText(
      'Authorization: Bearer abcdef1234567890 token=mysecret999 eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig_value_123456',
      ['mysecret999'],
    );
    expect(redacted).not.toContain('abcdef1234567890');
    expect(redacted).not.toContain('mysecret999');
    expect(redacted).not.toContain('eyJhbGciOiJSUzI1NiJ9');
  });

  it('refreshes token once on 401 and supports affirmative empty period (COMPLETE_EMPTY_VERIFIED)', async () => {
    const provider = new BancoChileProvider(baseConfig);
    let tokenCalls = 0;
    let movCalls = 0;

    const { http } = makeBancoChileClient((req) => {
      if (req.url.endsWith('/oauth/token')) {
        tokenCalls += 1;
        return makeJsonResponse({
          access_token: `tok-v${tokenCalls}`,
          token_type: 'Bearer',
          expires_in: 300,
        });
      }
      movCalls += 1;
      if (movCalls === 1) {
        return { status: 401, headers: {}, body: 'expired token' };
      }
      expect(req.headers?.authorization).toBe('Bearer tok-v2');
      return makeJsonResponse({
        cuenta: { numeroCuenta: baseConfig.accountNumber, moneda: 'CLP' },
        movimientos: [],
        paginacion: {
          totalRegistros: 0,
          paginaActual: 1,
          totalPaginas: 1,
        },
      });
    });

    const res = await provider.pull(DEFAULT_WINDOW, http);
    expect(tokenCalls).toBe(2);
    expect(movCalls).toBe(2);
    expect(res.rows).toEqual([]);
    expect(deriveCoverage(res.proof)).toEqual({
      status: 'complete',
      reasonCode: 'COMPLETE_EMPTY_VERIFIED',
    });
  });

  it('compares date-only transactions by Chilean calendar date so same-day mid-day windows never fail windowMatched', async () => {
    const provider = new BancoChileProvider(baseConfig);
    const { http } = makeBancoChileClient((req) => {
      if (req.url.endsWith('/oauth/token')) {
        return makeJsonResponse({
          access_token: 'tok-same-day',
          token_type: 'Bearer',
          expires_in: 300,
        });
      }
      return makeJsonResponse({
        cuenta: { numeroCuenta: baseConfig.accountNumber, moneda: 'CLP' },
        movimientos: [
          {
            secuencial: 'SAME-DAY-1',
            fechaTransaccion: '2026-11-15',
            descripcionLarga: 'TEF 76.086.428-5 FACTURA 1042',
            monto: 500_000,
            indicadorCreditoDebito: 'D',
          },
        ],
        paginacion: {
          totalRegistros: 1,
          paginaActual: 1,
          totalPaginas: 1,
        },
      });
    });

    // Mid-day window in UTC (11:00..17:00 CLT on 2026-11-15): start > 12:00Z!
    const sameDayWindow: PullWindow = {
      start: new Date('2026-11-15T14:00:00Z'),
      end: new Date('2026-11-15T20:00:00Z'),
      accountKey: 'acct-clp-main',
    };
    const res = await provider.pull(sameDayWindow, http);
    expect(res.rows).toHaveLength(1);
    expect(res.proof.windowMatched).toBe(true);
    expect(deriveCoverage(res.proof)).toEqual({
      status: 'complete',
      reasonCode: 'COMPLETE_VERIFIED',
    });
  });
});

describe('SiiPullAdapter — Experimental Honest-Coverage SII RCV Pull', () => {
  const validRcvCsv = [
    'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
    '33;76.086.428-5;Servicios Logistica Sur SpA;1042;02/11/2026;03/11/2026 09:30:00;4500000',
    '61;76.086.428-5;Servicios Logistica Sur SpA;88;05/11/2026;06/11/2026 11:00:00;595000',
  ].join('\n');

  it('executes explicit SOAP .p12 CrSeed -> GetTokenFromSeed -> RCV CSV fetch and preserves siiReceivedAt', async () => {
    const adapter = new SiiPullAdapter({
      companyRut: '76.123.456-K',
      auth: {
        kind: 'soap_p12',
        signSeedXml: (seed) =>
          `<getToken><item><Semilla>${seed}</Semilla></item><Signature>SIG_OK</Signature></getToken>`,
      },
    });
    expect(adapter.manifest).toEqual(SII_PULL_MANIFEST);

    const { http, calls } = makeBancoChileClient((req) => {
      if (req.url.includes('CrSeed.jws')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/xml' },
          body: '<RESPUESTA><RESP_BODY><SEMILLA>00000123456789</SEMILLA></RESP_BODY><RESP_HDR><ESTADO>00</ESTADO></RESP_HDR></RESPUESTA>',
        };
      }
      if (req.url.includes('GetTokenFromSeed.jws')) {
        expect(req.body).toContain('00000123456789');
        return {
          status: 200,
          headers: { 'content-type': 'text/xml' },
          body: '<RESPUESTA><RESP_BODY><TOKEN>SII_SOAP_TOKEN_XYZ</TOKEN></RESP_BODY><RESP_HDR><ESTADO>00</ESTADO></RESP_HDR></RESPUESTA>',
        };
      }
      expect(req.headers?.cookie).toBe('TOKEN=SII_SOAP_TOKEN_XYZ');
      return {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'x-sii-total-rows': '2',
          'x-sii-rut': '76.123.456-K',
          'x-sii-periodo': '202611',
        },
        body: validRcvCsv,
      };
    });

    const res = await adapter.pull(DEFAULT_WINDOW, http);
    expect(calls).toHaveLength(3);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]?.siiReceivedAt).toEqual(new Date('2026-11-03T09:30:00Z'));
    expect(res.rows[1]?.documentType).toBe('dte_61');
    expect(res.warnings).toEqual([]);
    expect(deriveCoverage(res.proof)).toEqual({
      status: 'complete',
      reasonCode: 'COMPLETE_VERIFIED',
    });
  });

  it('supports portal_session JSON facade payload with explicit totalRegistros', async () => {
    const adapter = new SiiPullAdapter({
      companyRut: '76123456-K',
      auth: {
        kind: 'portal_session',
        sessionCookie: 'TOKEN=PORTAL_COOKIE_SECRET_123; JSESSIONID=ABC',
      },
    });

    const { http } = makeBancoChileClient((req) => {
      expect(req.headers?.cookie).toContain('PORTAL_COOKIE_SECRET_123');
      return makeJsonResponse({
        rutEmpresa: '76.123.456-K',
        periodo: '202611',
        totalRegistros: 1,
        data: [
          {
            detTipoDoc: 33,
            detRutDoc: '76086428',
            detDvDoc: '5',
            detRznSoc: 'Proveedor Andes SpA',
            detNroDoc: 9012,
            detFchDoc: '10/11/2026',
            detFecRecepcion: '11/11/2026 08:15:00',
            detMntTotal: 2_380_000,
          },
        ],
      });
    });

    const res = await adapter.pull(DEFAULT_WINDOW, http);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      issuerRut: '76086428-5',
      folio: '9012',
      amountClp: 2_380_000,
    });
    expect(res.rows[0]?.siiReceivedAt).toEqual(new Date('2026-11-11T08:15:00Z'));
    expect(deriveCoverage(res.proof)).toEqual({
      status: 'complete',
      reasonCode: 'COMPLETE_VERIFIED',
    });
  });

  it('fails closed on HTTP 200 HTML login pages, malformed JSON/CSV, and missing total count', async () => {
    const makePortalAdapter = () =>
      new SiiPullAdapter({
        companyRut: '76123456-K',
        auth: { kind: 'portal_session', sessionCookie: 'TOKEN=SESSION_1' },
      });

    // 1. HTTP 200 HTML login page -> failed / HTML_LOGIN_PAGE (NEVER [] + complete!)
    {
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<!DOCTYPE html><html><body><h1>Ingrese su Clave Tributaria</h1></body></html>',
      }));
      const res = await makePortalAdapter().pull(DEFAULT_WINDOW, http);
      expect(res.rows).toEqual([]);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'HTML_LOGIN_PAGE',
      });
    }

    // 2. HTTP 200 HTML login disguised as text/plain
    {
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: '<html><form action="j_security_check">Clave Tributaria</form></html>',
      }));
      const res = await makePortalAdapter().pull(DEFAULT_WINDOW, http);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'HTML_LOGIN_PAGE',
      });
    }

    // 3. Malformed JSON -> failed / SCHEMA_MISMATCH
    {
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"data": [truncated...',
      }));
      const res = await makePortalAdapter().pull(DEFAULT_WINDOW, http);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'SCHEMA_MISMATCH',
      });
    }

    // 4. Malformed CSV (missing required headers) -> failed / SCHEMA_MISMATCH
    {
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: { 'content-type': 'text/csv' },
        body: 'col_a;col_b\n1;2',
      }));
      const res = await makePortalAdapter().pull(DEFAULT_WINDOW, http);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'SCHEMA_MISMATCH',
      });
    }

    // 5. Valid RCV CSV WITHOUT explicit total count -> partial / MISSING_TOTAL_COUNT
    {
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: { 'content-type': 'text/csv' },
        body: validRcvCsv,
      }));
      const res = await makePortalAdapter().pull(DEFAULT_WINDOW, http);
      expect(res.rows).toHaveLength(2);
      expect(res.proof.expectedCount).toBeNull();
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'partial',
        reasonCode: 'MISSING_TOTAL_COUNT',
      });
    }

    // 6. Valid RCV CSV with one malformed row -> partial / ROWS_REJECTED
    {
      const csvWithBadRow = [
        'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
        '33;76.086.428-5;Proveedor OK;1042;02/11/2026;4500000',
        '33;BAD-RUT;Proveedor Roto;1043;NOT_A_DATE;-500',
      ].join('\n');
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: { 'content-type': 'text/csv', 'x-sii-total-rows': '2' },
        body: csvWithBadRow,
      }));
      const res = await makePortalAdapter().pull(DEFAULT_WINDOW, http);
      expect(res.proof.rejectedRowCount).toBeGreaterThan(0);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'partial',
        reasonCode: 'ROWS_REJECTED',
      });
    }
  });

  it('reauthorizes allowed SII redirect hops and blocks redirects to disallowed hosts', async () => {
    const adapter = new SiiPullAdapter({
      companyRut: '76123456-K',
      auth: { kind: 'portal_session', sessionCookie: 'TOKEN=SESSION_OK' },
      rcvEndpointUrl: 'https://www.sii.cl/rcv/download',
    });

    // Allowed hop: www.sii.cl -> www4.sii.cl
    {
      const { http, calls } = makeBancoChileClient((req) => {
        if (req.url.startsWith('https://www.sii.cl/')) {
          return {
            status: 302,
            headers: { location: 'https://www4.sii.cl/rcv/export.csv' },
            body: '',
          };
        }
        return {
          status: 200,
          headers: {
            'content-type': 'text/csv',
            'x-sii-total-rows': '2',
            'x-sii-rut': '76.123.456-K',
            'x-sii-periodo': '202611',
          },
          body: validRcvCsv,
        };
      });
      const res = await adapter.pull(DEFAULT_WINDOW, http);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.url).toBe('https://www4.sii.cl/rcv/export.csv');
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'complete',
        reasonCode: 'COMPLETE_VERIFIED',
      });
    }

    // Disallowed hop: www.sii.cl -> zeusr.sii.cl (login host not in allowedHosts)
    {
      const { http, calls } = makeBancoChileClient(() => ({
        status: 302,
        headers: { location: 'https://zeusr.sii.cl/cgi_AUT2000/CAutInicio.cgi' },
        body: '',
      }));
      const res = await adapter.pull(DEFAULT_WINDOW, http);
      expect(calls).toHaveLength(1);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'REDIRECT_BLOCKED',
      });
    }
  });

  it('supports affirmative empty SII period and enforces zero password fallback on auth failure', async () => {
    // Affirmative empty period (header-only CSV + explicit x-sii-total-rows: 0)
    {
      const adapter = new SiiPullAdapter({
        companyRut: '76123456-K',
        auth: { kind: 'portal_session', sessionCookie: 'TOKEN=VALID' },
      });
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'x-sii-total-rows': '0',
          'x-sii-rut': '76.123.456-K',
          'x-sii-periodo': '202611',
        },
        body: 'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total\n',
      }));
      const res = await adapter.pull(DEFAULT_WINDOW, http);
      expect(res.rows).toEqual([]);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'complete',
        reasonCode: 'COMPLETE_EMPTY_VERIFIED',
      });
    }

    // Empty portal session cookie fails immediately with AUTH_FAILED (zero fallback)
    {
      const adapter = new SiiPullAdapter({
        companyRut: '76123456-K',
        auth: { kind: 'portal_session', sessionCookie: '   ' },
      });
      const { http, calls } = makeBancoChileClient(() => ({
        status: 200,
        headers: {},
        body: '',
      }));
      const res = await adapter.pull(DEFAULT_WINDOW, http);
      expect(calls).toHaveLength(0);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'AUTH_FAILED',
      });
    }

    // Failed CrSeed SOAP estado != 00 fails immediately with AUTH_FAILED (zero password fallback)
    {
      const adapter = new SiiPullAdapter({
        companyRut: '76123456-K',
        auth: {
          kind: 'soap_p12',
          signSeedXml: () => '<signed/>',
        },
      });
      const { http, calls } = makeBancoChileClient(() => ({
        status: 200,
        headers: { 'content-type': 'text/xml' },
        body: '<RESPUESTA><RESP_HDR><ESTADO>11</ESTADO></RESP_HDR></RESPUESTA>',
      }));
      const res = await adapter.pull(DEFAULT_WINDOW, http);
      expect(calls).toHaveLength(1);
      expect(deriveCoverage(res.proof)).toEqual({
        status: 'failed',
        reasonCode: 'AUTH_FAILED',
      });
    }
  });

  it('rejects multi-month windows and requires affirmative RUT and period metadata (never defaults to true)', async () => {
    const adapter = new SiiPullAdapter({
      companyRut: '76123456-K',
      auth: { kind: 'portal_session', sessionCookie: 'TOKEN=VALID' },
    });

    // 1. Omitted x-sii-rut / x-sii-periodo headers -> accountMatched & windowMatched MUST be false
    {
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'x-sii-total-rows': '2',
        },
        body: validRcvCsv,
      }));
      const res = await adapter.pull(DEFAULT_WINDOW, http);
      expect(res.proof.accountMatched).toBe(false);
      expect(res.proof.windowMatched).toBe(false);
      expect(deriveCoverage(res.proof).status).toBe('partial');
    }

    // 2. Multi-month pull window (Oct -> Nov) -> windowMatched MUST be false
    {
      const { http } = makeBancoChileClient(() => ({
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'x-sii-total-rows': '2',
          'x-sii-rut': '76.123.456-K',
          'x-sii-periodo': '202610',
        },
        body: validRcvCsv,
      }));
      const multiMonthWindow: PullWindow = {
        start: new Date('2026-10-15T00:00:00Z'),
        end: new Date('2026-11-15T23:59:59Z'),
      };
      const res = await adapter.pull(multiMonthWindow, http);
      expect(res.proof.windowMatched).toBe(false);
      expect(res.warnings.some((w) => w.includes('multiple calendar months'))).toBe(true);
      expect(deriveCoverage(res.proof).status).toBe('partial');
    }
  });
});

describe('fast-check Fault-Injection Properties (300 runs each — Zero False complete)', () => {
  type BancoChileFault =
    | 'missing_paginacion'
    | 'truncated_page'
    | 'hit_max_pages'
    | 'mismatched_total'
    | 'usd_account_currency'
    | 'usd_row_currency'
    | 'account_mismatch'
    | 'invalid_date_row'
    | 'negative_amount_row'
    | 'out_of_window_date'
    | 'http_401'
    | 'http_429'
    | 'http_500'
    | 'http_302'
    | 'html_login_body'
    | 'malformed_json'
    | 'transport_throw';

  const bchFaultArb = fc.constantFrom<BancoChileFault>(
    'missing_paginacion',
    'truncated_page',
    'hit_max_pages',
    'mismatched_total',
    'usd_account_currency',
    'usd_row_currency',
    'account_mismatch',
    'invalid_date_row',
    'negative_amount_row',
    'out_of_window_date',
    'http_401',
    'http_429',
    'http_500',
    'http_302',
    'html_login_body',
    'malformed_json',
    'transport_throw',
  );

  it('BancoChileProvider (300 runs): ANY injected fault combination NEVER yields deriveCoverage === complete and NEVER leaks tokens', async () => {
    const secretToken = 'bch-super-secret-token-fc-98765';

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 4 }),
        fc.uniqueArray(bchFaultArb, { minLength: 1, maxLength: 4 }),
        async (numPages, rowsPerPage, faults) => {
          const faultSet = new Set(faults);
          const maxPages = faultSet.has('hit_max_pages')
            ? Math.max(1, numPages)
            : 10;
          const totalPages = faultSet.has('hit_max_pages')
            ? maxPages + 2
            : numPages;
          const baseTotal = totalPages * rowsPerPage;

          const provider = new BancoChileProvider({
            clientId: 'fc-client',
            privateKeyPem: TEST_RSA_PRIVATE_PEM,
            audience: 'https://api.bancochile.cl/oauth/token',
            accountNumber: '00-555-888-01',
            currency: 'CLP',
            maxPages,
            now: () => new Date('2026-11-15T12:00:00Z'),
          });

          const { http } = makeBancoChileClient((req) => {
            if (req.url.endsWith('/oauth/token')) {
              return makeJsonResponse({
                access_token: secretToken,
                token_type: 'Bearer',
                expires_in: 300,
              });
            }

            if (faultSet.has('transport_throw')) {
              throw new Error(`Socket reset with Bearer ${secretToken}`);
            }
            if (faultSet.has('http_302')) {
              return {
                status: 302,
                headers: { location: 'https://evil.example.com' },
                body: '',
              };
            }
            if (faultSet.has('http_401')) {
              return { status: 401, headers: {}, body: `Denied ${secretToken}` };
            }
            if (faultSet.has('http_429')) {
              return { status: 429, headers: {}, body: 'Rate limited' };
            }
            if (faultSet.has('http_500')) {
              return { status: 500, headers: {}, body: 'Internal server error' };
            }
            if (faultSet.has('html_login_body')) {
              return {
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<!DOCTYPE html><html><body>Login required</body></html>',
              };
            }
            if (faultSet.has('malformed_json')) {
              return {
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: '{broken-json',
              };
            }

            const body = JSON.parse(req.body ?? '{}') as { pagina: number };
            const pageNum = body.pagina;
            const countOnPage =
              faultSet.has('truncated_page') && pageNum === totalPages
                ? Math.max(0, rowsPerPage - 1)
                : rowsPerPage;

            const movimientos = Array.from({ length: countOnPage }, (_, idx) => {
              const isFirst = pageNum === 1 && idx === 0;
              return {
                secuencial: `P${pageNum}-R${idx}`,
                fechaTransaccion:
                  isFirst && faultSet.has('invalid_date_row')
                    ? '2026-02-30'
                    : isFirst && faultSet.has('out_of_window_date')
                      ? '2026-09-15'
                      : '2026-11-12',
                descripcionLarga: `MOV ${pageNum}-${idx}`,
                monto:
                  isFirst && faultSet.has('negative_amount_row')
                    ? -5000
                    : 10_000 + idx,
                ...(isFirst && faultSet.has('usd_row_currency')
                  ? { moneda: 'USD' }
                  : {}),
                indicadorCreditoDebito: 'D' as const,
              };
            });

            const payload: Record<string, unknown> = {
              cuenta: {
                numeroCuenta: faultSet.has('account_mismatch')
                  ? '99-999-999-99'
                  : '00-555-888-01',
                moneda: faultSet.has('usd_account_currency') ? 'USD' : 'CLP',
              },
              movimientos,
            };

            if (!faultSet.has('missing_paginacion')) {
              payload.paginacion = {
                totalRegistros: faultSet.has('mismatched_total')
                  ? baseTotal + 1
                  : baseTotal,
                paginaActual: pageNum,
                totalPaginas: totalPages,
              };
            }

            return makeJsonResponse(payload);
          });

          const res = await provider.pull(DEFAULT_WINDOW, http);
          const derived = deriveCoverage(res.proof);
          expect(derived.status).not.toBe('complete');

          const allWarnings = res.warnings.join('\n');
          expect(allWarnings).not.toContain(secretToken);
          expect(allWarnings).not.toContain('BEGIN PRIVATE KEY');
        },
      ),
      { numRuns: 300 },
    );
  });

  type SiiFault =
    | 'missing_total_count'
    | 'mismatched_total_count'
    | 'has_more_true'
    | 'bad_row_date'
    | 'bad_row_rut'
    | 'rut_empresa_mismatch'
    | 'periodo_mismatch'
    | 'http_401'
    | 'http_429'
    | 'http_500'
    | 'redirect_disallowed_host'
    | 'html_login_200'
    | 'malformed_json'
    | 'truncated_csv_header'
    | 'transport_throw';

  const siiFaultArb = fc.constantFrom<SiiFault>(
    'missing_total_count',
    'mismatched_total_count',
    'has_more_true',
    'bad_row_date',
    'bad_row_rut',
    'rut_empresa_mismatch',
    'periodo_mismatch',
    'http_401',
    'http_429',
    'http_500',
    'redirect_disallowed_host',
    'html_login_200',
    'malformed_json',
    'truncated_csv_header',
    'transport_throw',
  );

  it('SiiPullAdapter (300 runs): ANY injected fault combination NEVER yields deriveCoverage === complete and NEVER leaks session cookies', async () => {
    const secretCookie = 'TOKEN=SII_SECRET_COOKIE_FC_55555';

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.uniqueArray(siiFaultArb, { minLength: 1, maxLength: 4 }),
        async (rowCount, faults) => {
          const faultSet = new Set(faults);
          const adapter = new SiiPullAdapter({
            companyRut: '76123456-K',
            auth: { kind: 'portal_session', sessionCookie: secretCookie },
          });

          const { http } = makeBancoChileClient(() => {
            if (faultSet.has('transport_throw')) {
              throw new Error(`ECONNRESET cookie=${secretCookie}`);
            }
            if (faultSet.has('redirect_disallowed_host')) {
              return {
                status: 302,
                headers: { location: 'https://zeusr.sii.cl/login' },
                body: '',
              };
            }
            if (faultSet.has('http_401')) {
              return { status: 401, headers: {}, body: 'Unauthorized' };
            }
            if (faultSet.has('http_429')) {
              return { status: 429, headers: {}, body: 'Too Many Requests' };
            }
            if (faultSet.has('http_500')) {
              return { status: 500, headers: {}, body: 'Upstream 500' };
            }
            if (faultSet.has('html_login_200')) {
              return {
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><body>Autenticacion Clave Tributaria</body></html>',
              };
            }
            if (faultSet.has('malformed_json')) {
              return {
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: '{"rows":[',
              };
            }
            if (faultSet.has('truncated_csv_header')) {
              return {
                status: 200,
                headers: { 'content-type': 'text/csv', 'x-sii-total-rows': '1' },
                body: 'UnknownCol1;UnknownCol2\nfoo;bar',
              };
            }

            const lines = [
              'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
            ];
            for (let i = 0; i < rowCount; i += 1) {
              const rut =
                i === 0 && faultSet.has('bad_row_rut')
                  ? 'NOT-A-RUT'
                  : '76.086.428-5';
              const fecha =
                i === 0 && faultSet.has('bad_row_date')
                  ? 'BAD_DATE'
                  : '05/11/2026';
              lines.push(
                `33;${rut};Proveedor ${i};${1000 + i};${fecha};06/11/2026 10:00:00;${500_000 + i * 1000}`,
              );
            }

            const headers: Record<string, string> = {
              'content-type': 'text/csv; charset=utf-8',
              'x-sii-rut': faultSet.has('rut_empresa_mismatch')
                ? '76.086.428-5'
                : '76.123.456-K',
              'x-sii-periodo': faultSet.has('periodo_mismatch')
                ? '202610'
                : '202611',
            };

            if (!faultSet.has('missing_total_count')) {
              headers['x-sii-total-rows'] = String(
                faultSet.has('mismatched_total_count')
                  ? rowCount + 1
                  : rowCount,
              );
            }
            if (faultSet.has('has_more_true')) {
              headers['x-sii-has-more'] = 'true';
            }

            return {
              status: 200,
              headers,
              body: lines.join('\n'),
            };
          });

          const res = await adapter.pull(DEFAULT_WINDOW, http);
          const derived = deriveCoverage(res.proof);
          expect(derived.status).not.toBe('complete');

          const allWarnings = res.warnings.join('\n');
          expect(allWarnings).not.toContain(secretCookie);
        },
      ),
      { numRuns: 300 },
    );
  });
});
