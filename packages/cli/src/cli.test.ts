import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  computeCatalogDigest,
  computeGovernanceReviewDigest,
  type CapabilityCatalog,
} from '@cotejo/adapters';
import { CLI_VERSION, EXIT_CODES, canonicalizeJson, runCli, type FetchLike } from './index.js';

interface CapturedRun {
  code: number;
  stdout: string;
  stderr: string;
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function createMockFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): { fetchImpl: FetchLike; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headersObj: Record<string, string> = {};
    const h = new Headers(init?.headers);
    h.forEach((value, key) => {
      headersObj[key.toLowerCase()] = value;
    });
    const body = typeof init?.body === 'string' ? init.body : null;
    const rec: RecordedRequest = { url, method, headers: headersObj, body };
    requests.push(rec);
    return handler(rec);
  };
  return { fetchImpl, requests };
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...extraHeaders,
    },
  });
}

async function execCli(
  argv: string[],
  options: {
    env?: Record<string, string | undefined>;
    fetchImpl?: FetchLike;
  } = {},
): Promise<CapturedRun> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    env: options.env ?? {},
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

describe('@cotejo/cli — AX-First Robot CLI', () => {
  let tmpDir: string;
  let rcvCsvPath: string;
  let rpetcCsvPath: string;
  let rpetcXmlPath: string;
  let bankCsvPath: string;
  let bankOfxPath: string;
  let garbagePath: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cotejo-cli-test-'));

    rcvCsvPath = path.join(tmpDir, 'sii-rcv.csv');
    await fs.writeFile(
      rcvCsvPath,
      [
        'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
        '33;76.086.428-5;Logistica Austral SpA;5050;01/11/2026;8.900.000',
        '34;77.111.222-3;Servicios Cordillera Ltda;1024;02/11/2026;1.250.000',
      ].join('\n'),
      'utf8',
    );

    rpetcCsvPath = path.join(tmpDir, 'sii-rpetc.csv');
    await fs.writeFile(
      rpetcCsvPath,
      [
        'RUT Emisor;Tipo DTE;Folio;RUT Cesionario;Razon Social Cesionario;Fecha Cesion',
        '76.086.428-5;33;5050;96.888.777-K;Factoring Sur S.A.;01/11/2026',
      ].join('\n'),
      'utf8',
    );

    rpetcXmlPath = path.join(tmpDir, 'sii-rpetc.xml');
    await fs.writeFile(
      rpetcXmlPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<AEC>
  <Cesion>
    <IdDTE>
      <TipoDTE>33</TipoDTE>
      <RUTEmisor>76.086.428-5</RUTEmisor>
      <Folio>5050</Folio>
    </IdDTE>
    <Cesionario>
      <RUT>96.888.777-K</RUT>
      <RazonSocial>Factoring Sur S.A.</RazonSocial>
    </Cesionario>
    <FchCesion>2026-11-01</FchCesion>
  </Cesion>
</AEC>`,
      'utf8',
    );

    bankCsvPath = path.join(tmpDir, 'cartola-banco.csv');
    await fs.writeFile(
      bankCsvPath,
      [
        'Banco de Chile - Cartola Historica',
        'Fecha;Descripcion;Cargo;Abono;N Operacion',
        '03/11/2026;TEF Logistica Austral RUT 76.086.428-5 Folio 5050;8.900.000;;OP-9001',
        '04/11/2026;Abono Cliente Central;;12.000.000;OP-9002',
      ].join('\n'),
      'utf8',
    );

    bankOfxPath = path.join(tmpDir, 'cartola-banco.ofx');
    await fs.writeFile(
      bankOfxPath,
      [
        'OFXHEADER:100',
        'DATA:OFXSGML',
        '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>',
        '<STMTTRN>',
        '<TRNTYPE>DEBIT',
        '<DTPOSTED>20261103120000[-3:CLT]',
        '<TRNAMT>-8900000',
        '<FITID>FIT-5050-A',
        '<NAME>Logistica Austral SpA',
        '<MEMO>Pago factura 5050 RUT 76.086.428-5',
        '</STMTTRN>',
        '<STMTTRN>',
        '<TRNTYPE>DEBIT',
        '<DTPOSTED>20261103120000[-3:CLT]',
        '<TRNAMT>-8900000',
        '<FITID>FIT-5050-A',
        '<NAME>Logistica Austral SpA',
        '<MEMO>Duplicate FITID line',
        '</STMTTRN>',
        '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
      ].join('\n'),
      'utf8',
    );

    garbagePath = path.join(tmpDir, 'unrecognized.txt');
    await fs.writeFile(garbagePath, 'hello world not a financial export\n', 'utf8');
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('prints help text with --help / -h and version with --version', async () => {
    const helpRes = await execCli(['--help']);
    expect(helpRes.code).toBe(EXIT_CODES.OK);
    expect(helpRes.stderr).toBe('');
    expect(helpRes.stdout).toContain('cotejo v0.0.1');
    expect(helpRes.stdout).toContain('health');
    expect(helpRes.stdout).toContain('queue');
    expect(helpRes.stdout).toContain('reconciliation');
    expect(helpRes.stdout).toContain('duplicates');
    expect(helpRes.stdout).toContain('claim-window');
    expect(helpRes.stdout).toContain('mcp-call');
    expect(helpRes.stdout).toContain('check-file');

    const shortHelp = await execCli(['-h']);
    expect(shortHelp.code).toBe(EXIT_CODES.OK);
    expect(shortHelp.stdout).toContain('Exit Codes:');

    const versionRes = await execCli(['--version']);
    expect(versionRes.code).toBe(EXIT_CODES.OK);
    const parsedVersion = JSON.parse(versionRes.stdout) as { ok: boolean; version: string };
    expect(parsedVersion).toEqual({
      ok: true,
      name: '@cotejo/cli',
      version: CLI_VERSION,
    });
  });

  it('executes health in compact JSON and --pretty mode using COTEJO_URL / --url', async () => {
    const { fetchImpl, requests } = createMockFetch(() =>
      jsonResponse({ ok: true, service: 'cotejo-server', version: '0.0.1' }),
    );

    const compact = await execCli(['health'], {
      env: { COTEJO_URL: 'http://localhost:4199/' },
      fetchImpl,
    });
    expect(compact.code).toBe(EXIT_CODES.OK);
    expect(compact.stderr).toBe('');
    expect(requests[0]?.url).toBe('http://localhost:4199/api/health');
    expect(requests[0]?.method).toBe('GET');
    expect(compact.stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(compact.stdout)).toMatchObject({
      ok: true,
      command: 'health',
      service: 'cotejo-server',
      version: '0.0.1',
      url: 'http://localhost:4199',
    });

    const pretty = await execCli(['health', '--url', 'https://api.cotejo.cl', '--pretty'], {
      fetchImpl,
    });
    expect(pretty.code).toBe(EXIT_CODES.OK);
    expect(pretty.stdout).toContain('OK  cotejo-server v0.0.1 (https://api.cotejo.cl)');
  });

  it('returns exit 0 for clean queue and exit 2 when exception or missing_evidence items exist', async () => {
    const cleanMock = createMockFetch(() =>
      jsonResponse({
        count: 1,
        items: [
          {
            obligationId: '11111111-1111-4111-8111-111111111111',
            issuerRut: '76086428-5',
            documentType: 'dte_33',
            folio: '1001',
            amountClp: 500000,
            latestAssessment: {
              id: 'a-1',
              result: 'clean',
              reasonCode: 'RPETC_NO_CESSION_CLEAN',
            },
          },
        ],
      }),
    );

    const cleanRes = await execCli(['queue', '--all', '--cookie', 'better-auth.session_token=abc'], {
      fetchImpl: cleanMock.fetchImpl,
    });
    expect(cleanRes.code).toBe(EXIT_CODES.OK);
    expect(cleanMock.requests[0]?.url).toBe('http://127.0.0.1:4100/api/queue');
    expect(cleanMock.requests[0]?.headers['cookie']).toBe('better-auth.session_token=abc');
    const cleanBody = JSON.parse(cleanRes.stdout) as {
      filter: string;
      hasExceptions: boolean;
      cleanCount: number;
    };
    expect(cleanBody.filter).toBe('all');
    expect(cleanBody.hasExceptions).toBe(false);
    expect(cleanBody.cleanCount).toBe(1);

    const exceptionMock = createMockFetch(() =>
      jsonResponse({
        count: 2,
        items: [
          {
            obligationId: '22222222-2222-4222-8222-222222222222',
            issuerRut: '76086428-5',
            documentType: 'dte_33',
            folio: '5050',
            amountClp: 8900000,
            latestAssessment: {
              id: 'a-2',
              result: 'exception',
              reasonCode: 'CESSION_DETECTED',
            },
          },
          {
            obligationId: '33333333-3333-4333-8333-333333333333',
            issuerRut: '77111222-3',
            documentType: 'dte_34',
            folio: '1024',
            amountClp: 1250000,
            latestAssessment: {
              id: 'a-3',
              result: 'missing_evidence',
              reasonCode: 'RPETC_SNAPSHOT_MISSING',
            },
          },
        ],
      }),
    );

    const excRes = await execCli(['queue'], {
      env: { COTEJO_COOKIE: 'session=env-cookie' },
      fetchImpl: exceptionMock.fetchImpl,
    });
    expect(excRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(exceptionMock.requests[0]?.url).toBe(
      'http://127.0.0.1:4100/api/queue?results=exception%2Cmissing_evidence',
    );
    expect(exceptionMock.requests[0]?.headers['cookie']).toBe('session=env-cookie');
    const excBody = JSON.parse(excRes.stdout) as {
      exceptionCount: number;
      missingEvidenceCount: number;
      hasExceptions: boolean;
    };
    expect(excBody.exceptionCount).toBe(1);
    expect(excBody.missingEvidenceCount).toBe(1);
    expect(excBody.hasExceptions).toBe(true);

    const prettyExc = await execCli(['queue', '--pretty'], {
      fetchImpl: exceptionMock.fetchImpl,
    });
    expect(prettyExc.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(prettyExc.stdout).toContain('Cotejo Cession Queue [exceptions]');
    expect(prettyExc.stdout).toContain('CESSION_DETECTED');
    expect(prettyExc.stdout).toContain('RPETC_SNAPSHOT_MISSING');
  });

  it('inspects reconciliation and duplicates with --window-days and deterministic exit code 2', async () => {
    const reconMock = createMockFetch(() =>
      jsonResponse({
        count: 1,
        latestBankSnapshot: { id: 'snap-bank-1', status: 'complete' },
        items: [
          {
            obligationId: '44444444-4444-4444-8444-444444444444',
            issuerRut: '76086428-5',
            documentType: 'dte_33',
            folio: '4001',
            amountClp: 2000000,
            latestAssessment: {
              id: 'rec-1',
              result: 'exception',
              reasonCode: 'DUPLICATE_PAYMENT_SUSPECTED',
            },
          },
        ],
      }),
    );

    const reconRes = await execCli(['reconciliation'], { fetchImpl: reconMock.fetchImpl });
    expect(reconRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(reconMock.requests[0]?.url).toBe(
      'http://127.0.0.1:4100/api/reconciliation?results=exception%2Cmissing_evidence',
    );
    expect(JSON.parse(reconRes.stdout)).toMatchObject({
      ok: true,
      command: 'reconciliation',
      exceptionCount: 1,
      latestBankSnapshot: { id: 'snap-bank-1', status: 'complete' },
    });

    const dupMock = createMockFetch(() =>
      jsonResponse({
        count: 1,
        windowDays: 14,
        latestRcvSnapshot: { id: 'snap-rcv-1', status: 'complete' },
        items: [
          {
            obligationId: '55555555-5555-4555-8555-555555555555',
            issuerRut: '76086428-5',
            documentType: 'dte_33',
            folio: '4008',
            amountClp: 3250000,
            latestAssessment: {
              id: 'dup-1',
              result: 'exception',
              reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
            },
          },
        ],
      }),
    );

    const dupRes = await execCli(['duplicates', '--window-days', '14'], {
      fetchImpl: dupMock.fetchImpl,
    });
    expect(dupRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(dupMock.requests[0]?.url).toBe(
      'http://127.0.0.1:4100/api/duplicates?results=exception%2Cmissing_evidence&windowDays=14',
    );
    expect(JSON.parse(dupRes.stdout)).toMatchObject({
      ok: true,
      command: 'duplicates',
      windowDays: 14,
      exceptionCount: 1,
      hasExceptions: true,
    });

    const dupCleanMock = createMockFetch(() =>
      jsonResponse({ count: 0, windowDays: 7, latestRcvSnapshot: null, items: [] }),
    );
    const dupClean = await execCli(['duplicates', '--all'], { fetchImpl: dupCleanMock.fetchImpl });
    expect(dupClean.code).toBe(EXIT_CODES.OK);
    expect(dupCleanMock.requests[0]?.url).toBe('http://127.0.0.1:4100/api/duplicates');
  });

  it('inspects Control #4 claim-window with --all, --limit, --pretty, and deterministic exit codes (0 clean/NA, 2 exception/missing_evidence)', async () => {
    const exceptionMock = createMockFetch(() =>
      jsonResponse({
        count: 2,
        latestRcvSnapshot: { id: 'snap-rcv-1', status: 'complete' },
        items: [
          {
            obligationId: '66666666-6666-4666-8666-666666664002',
            issuerRut: '76555444-K',
            documentType: 'dte_33',
            folio: '4002',
            amountClp: 22900000,
            daysRemaining: 0,
            irrevocablyAccepted: true,
            isCeded: true,
            linkedCreditNoteCount: 1,
            latestAssessment: {
              id: 'cw-1',
              result: 'exception',
              reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
            },
          },
          {
            obligationId: '66666666-6666-4666-8666-666666664010',
            issuerRut: '77111222-3',
            documentType: 'dte_33',
            folio: '4010',
            amountClp: 1500000,
            daysRemaining: 1,
            irrevocablyAccepted: false,
            isCeded: false,
            linkedCreditNoteCount: 0,
            latestAssessment: {
              id: 'cw-2',
              result: 'exception',
              reasonCode: 'CLAIM_WINDOW_EXPIRING_URGENT',
            },
          },
        ],
      }),
    );

    const excRes = await execCli(['claim-window'], { fetchImpl: exceptionMock.fetchImpl });
    expect(excRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(excRes.stderr).toBe('');
    expect(exceptionMock.requests[0]?.url).toBe(
      'http://127.0.0.1:4100/api/claim-window?results=exception%2Cmissing_evidence',
    );
    expect(excRes.stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(excRes.stdout)).toMatchObject({
      ok: true,
      command: 'claim-window',
      filter: 'exceptions',
      count: 2,
      exceptionCount: 2,
      missingEvidenceCount: 0,
      hasExceptions: true,
      latestRcvSnapshot: { id: 'snap-rcv-1', status: 'complete' },
    });

    const prettyRes = await execCli(['claim-window', '--pretty'], {
      fetchImpl: exceptionMock.fetchImpl,
    });
    expect(prettyRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(prettyRes.stdout).toContain('Cotejo 8-Day SII Claim Window (Ley 19.983) [exceptions]');
    expect(prettyRes.stdout).toContain('CREDIT_NOTE_INOPONIBLE_LEY_19983');
    expect(prettyRes.stdout).toContain('CEDED,NC:1');
    expect(prettyRes.stdout).toContain('IRREVOCABLE');
    expect(prettyRes.stdout).toContain('1d');

    const cleanAndNaMock = createMockFetch(() =>
      jsonResponse({
        count: 2,
        latestRcvSnapshot: { id: 'snap-rcv-1', status: 'complete' },
        items: [
          {
            obligationId: '66666666-6666-4666-8666-666666664001',
            issuerRut: '76555444-K',
            documentType: 'dte_33',
            folio: '4001',
            amountClp: 5000000,
            daysRemaining: 0,
            irrevocablyAccepted: true,
            isCeded: false,
            linkedCreditNoteCount: 0,
            latestAssessment: {
              id: 'cw-3',
              result: 'clean',
              reasonCode: 'IRREVOCABLY_ACCEPTED_NO_CONFLICT',
            },
          },
          {
            obligationId: '66666666-6666-4666-8666-666666660801',
            issuerRut: '76555444-K',
            documentType: 'dte_61',
            folio: '801',
            amountClp: 500000,
            daysRemaining: null,
            irrevocablyAccepted: false,
            isCeded: false,
            linkedCreditNoteCount: 0,
            latestAssessment: {
              id: 'cw-4',
              result: 'not_applicable',
              reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
            },
          },
        ],
      }),
    );

    const cleanRes = await execCli(['claim-window', '--all', '--limit', '25'], {
      fetchImpl: cleanAndNaMock.fetchImpl,
    });
    expect(cleanRes.code).toBe(EXIT_CODES.OK);
    expect(cleanAndNaMock.requests[0]?.url).toBe('http://127.0.0.1:4100/api/claim-window?limit=25');
    expect(JSON.parse(cleanRes.stdout)).toMatchObject({
      ok: true,
      command: 'claim-window',
      filter: 'all',
      cleanCount: 1,
      notApplicableCount: 1,
      hasExceptions: false,
    });

    // Fail-closed: null latestAssessment must exit 2
    const nullAssMock = createMockFetch(() =>
      jsonResponse({
        count: 1,
        latestRcvSnapshot: null,
        items: [
          {
            obligationId: '66666666-6666-4666-8666-666666669999',
            issuerRut: '76555444-K',
            folio: '9999',
            latestAssessment: null,
          },
        ],
      }),
    );
    const nullRes = await execCli(['claim-window', '--all'], { fetchImpl: nullAssMock.fetchImpl });
    expect(nullRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(JSON.parse(nullRes.stdout)).toMatchObject({
      missingEvidenceCount: 1,
      hasExceptions: true,
    });

    // Invalid flag / invalid --limit -> exit 1
    const badLimit = await execCli(['claim-window', '--limit', '0']);
    expect(badLimit.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(badLimit.stderr)).toMatchObject({ ok: false, code: 'USAGE_ERROR' });
  });

  it('fetches bitemporal audit pack with --as-of and lists policies with --include-archived', async () => {
    const { fetchImpl, requests } = createMockFetch((req) => {
      if (req.url.includes('/audit')) {
        return jsonResponse({
          obligation: { id: 'obl-123', folio: '5050', amountClp: 8900000 },
          asOfRecordedAt: '2026-11-01T12:00:00Z',
          assessments: [{ id: 'ass-1', result: 'clean' }],
          decisions: [],
        });
      }
      return jsonResponse({
        count: 1,
        policies: [
          {
            ruleKey: 'redirect-factoring',
            version: 3,
            mode: 'enforce',
            shadowMatches: 5,
            shadowConflicts: 0,
            definition: { recommendedAction: 'redirect_to_cessionaire' },
          },
        ],
      });
    });

    const auditRes = await execCli(['audit', 'obl-123', '--as-of', '2026-11-01T12:00:00Z'], {
      fetchImpl,
    });
    expect(auditRes.code).toBe(EXIT_CODES.OK);
    expect(requests[0]?.url).toBe(
      'http://127.0.0.1:4100/api/obligations/obl-123/audit?asOf=2026-11-01T12%3A00%3A00Z',
    );
    expect(JSON.parse(auditRes.stdout)).toMatchObject({
      ok: true,
      command: 'audit',
      obligation: { id: 'obl-123', folio: '5050' },
    });

    const polDefault = await execCli(['policies'], { fetchImpl });
    expect(polDefault.code).toBe(EXIT_CODES.OK);
    expect(requests[1]?.url).toBe('http://127.0.0.1:4100/api/policies?includeArchived=false');

    const polArchived = await execCli(['policies', '--include-archived', '--pretty'], {
      fetchImpl,
    });
    expect(polArchived.code).toBe(EXIT_CODES.OK);
    expect(requests[2]?.url).toBe('http://127.0.0.1:4100/api/policies?includeArchived=true');
    expect(polArchived.stdout).toContain('redirect-factoring');
    expect(polArchived.stdout).toContain('enforce');
  });

  it('calls mcp-tools and mcp-call with Bearer ctk_... header and valid JSON-RPC 2.0 envelopes', async () => {
    const { fetchImpl, requests } = createMockFetch((req) => {
      const payload = JSON.parse(req.body ?? '{}') as {
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (payload.method === 'tools/list') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: {
            tools: [
              { name: 'check_cession', description: 'Check RPETC cession status' },
              { name: 'get_exception_queue', description: 'List exceptions' },
              { name: 'propose_decision_draft', description: 'Create signed review URL' },
            ],
          },
        });
      }
      if (payload.method === 'tools/call') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  binding: false,
                  reviewUrl: 'http://localhost:5173/review#draft=signed-token',
                  toolReceived: payload.params?.name,
                  argsReceived: payload.params?.arguments,
                }),
              },
            ],
          },
        });
      }
      return jsonResponse({ error: 'UNKNOWN_METHOD' }, 400);
    });

    const toolsRes = await execCli(['mcp-tools', '--api-key', 'ctk_live_test_secret_123'], {
      fetchImpl,
    });
    expect(toolsRes.code).toBe(EXIT_CODES.OK);
    expect(requests[0]?.url).toBe('http://127.0.0.1:4100/mcp');
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.headers['authorization']).toBe('Bearer ctk_live_test_secret_123');
    expect(requests[0]?.headers['accept']).toBe('application/json, text/event-stream');
    expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    expect(JSON.parse(toolsRes.stdout)).toMatchObject({
      ok: true,
      command: 'mcp-tools',
      count: 3,
    });

    const callRes = await execCli(
      [
        'mcp-call',
        'propose_decision_draft',
        '--args',
        '{"obligationId":"obl-1","proposedAction":"hold_payment"}',
      ],
      {
        env: { COTEJO_API_KEY: 'ctk_env_key_999' },
        fetchImpl,
      },
    );
    expect(callRes.code).toBe(EXIT_CODES.OK);
    expect(requests[1]?.headers['authorization']).toBe('Bearer ctk_env_key_999');
    expect(JSON.parse(requests[1]?.body ?? '{}')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'propose_decision_draft',
        arguments: {
          obligationId: 'obl-1',
          proposedAction: 'hold_payment',
        },
      },
    });
    expect(JSON.parse(callRes.stdout)).toMatchObject({
      ok: true,
      command: 'mcp-call',
      tool: 'propose_decision_draft',
      data: {
        binding: false,
        reviewUrl: 'http://localhost:5173/review#draft=signed-token',
      },
    });

    const prettyTools = await execCli(['mcp-tools', '--api-key', 'ctk_live_test_secret_123', '--pretty'], {
      fetchImpl,
    });
    expect(prettyTools.code).toBe(EXIT_CODES.OK);
    expect(prettyTools.stdout).toContain('propose_decision_draft');
  });

  it('runs 100% offline check-file on SII RCV CSV, RPETC CSV, RPETC XML, Bank CSV, and OFX fixtures', async () => {
    // 1. SII RCV CSV (auto-detect)
    const rcvRes = await execCli(['check-file', rcvCsvPath]);
    expect(rcvRes.code).toBe(EXIT_CODES.OK);
    expect(rcvRes.stderr).toBe('');
    const rcvJson = JSON.parse(rcvRes.stdout) as {
      ok: boolean;
      kind: string;
      rowCount: number;
      payloadSha256: string;
      warnings: string[];
      sampleRows: Array<{ issuerRut: string; folio: string; amountClp: number }>;
    };
    expect(rcvJson.ok).toBe(true);
    expect(rcvJson.kind).toBe('rcv');
    expect(rcvJson.rowCount).toBe(2);
    expect(rcvJson.payloadSha256).toHaveLength(64);
    expect(rcvJson.warnings).toEqual([]);
    expect(rcvJson.sampleRows[0]).toMatchObject({
      issuerRut: '76086428-5',
      folio: '5050',
      amountClp: 8900000,
    });

    // 2. SII RPETC CSV (auto-detect)
    const rpetcCsvRes = await execCli(['check-file', rpetcCsvPath]);
    // Readable, but it does not say which company or dates it covers: the upload refuses it.
    expect(rpetcCsvRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(JSON.parse(rpetcCsvRes.stdout)).toMatchObject({
      ok: false,
      reasonCode: 'RPETC_QUERY_MISSING',
      kind: 'rpetc-csv',
      rowCount: 1,
    });

    // 3. SII RPETC XML (auto-detect + --pretty)
    const rpetcXmlRes = await execCli(['check-file', rpetcXmlPath, '--kind', 'rpetc-xml']);
    expect(rpetcXmlRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    const xmlJson = JSON.parse(rpetcXmlRes.stdout) as {
      kind: string;
      rowCount: number;
      sampleRows: Array<{ cessionaireRut: string; cessionaireName: string; folio: string }>;
    };
    expect(xmlJson.kind).toBe('rpetc-xml');
    expect(xmlJson.rowCount).toBe(1);
    expect(xmlJson.sampleRows[0]).toMatchObject({
      cessionaireRut: '96888777-K',
      cessionaireName: 'Factoring Sur S.A.',
      folio: '5050',
    });

    const xmlPretty = await execCli(['check-file', rpetcXmlPath, '--pretty']);
    expect(xmlPretty.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(xmlPretty.stdout).toContain('Offline Check FAILED');
    expect(xmlPretty.stdout).toContain('RPETC_QUERY_MISSING');
    expect(xmlPretty.stdout).toContain('Kind:     rpetc-xml');
    expect(xmlPretty.stdout).toContain('Rows:     1');

    // 4. Chilean Bank CSV (auto-detect with bank preamble line)
    const bankCsvRes = await execCli(['check-file', bankCsvPath]);
    expect(bankCsvRes.code).toBe(EXIT_CODES.OK);
    const bankCsvJson = JSON.parse(bankCsvRes.stdout) as {
      kind: string;
      rowCount: number;
      sampleRows: Array<{ direction: string; amountClp: number; counterpartyRut: string | null; referenceFolio: string | null }>;
    };
    expect(bankCsvJson.kind).toBe('bank-csv');
    expect(bankCsvJson.rowCount).toBe(2);
    expect(bankCsvJson.sampleRows[0]).toMatchObject({
      direction: 'outflow',
      amountClp: 8900000,
      counterpartyRut: '76086428-5',
      referenceFolio: '5050',
    });

    // 5. OFX Bank Statement (auto-detect + FITID deduplication)
    const bankOfxRes = await execCli(['check-file', bankOfxPath, '--kind', 'bank']);
    expect(bankOfxRes.code).toBe(EXIT_CODES.OK);
    const ofxJson = JSON.parse(bankOfxRes.stdout) as {
      kind: string;
      rowCount: number;
      deduplicatedFitIds: string[];
      warnings: string[];
    };
    expect(ofxJson.kind).toBe('bank-ofx');
    expect(ofxJson.rowCount).toBe(1);
    expect(ofxJson.deduplicatedFitIds).toEqual(['FIT-5050-A']);
    expect(ofxJson.warnings.length).toBeGreaterThan(0);
  });

  it('check-file fails cessions files the upload would refuse, and reports company and dates', async () => {
    const check = async (name: string, lines: string[]) => {
      const filePath = path.join(tmpDir, name);
      await fs.writeFile(filePath, lines.join('\r\n'));
      const res = await execCli(['check-file', filePath]);
      return { code: res.code, json: JSON.parse(res.stdout) as Record<string, unknown> };
    };
    const header = 'VENDEDOR;ESTADO_CESION;DEUDOR;TIPO_DOC;FOLIO_DOC;CESIONARIO;RZ_CESIONARIO;FCH_CESION';
    const query = (role: string) =>
      `DATOS_CONSULTA; RUT=76111222-8;TIPO_CONSULTA=${role};DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=30112026`;
    const found = { coveredPeriod: { from: '2026-11-01', to: '2026-11-30' }, holderRut: '76111222-8' };

    expect(await check('deudor.txt', [query('DEUDOR'), header])).toMatchObject({
      code: EXIT_CODES.OK,
      json: { ok: true, reasonCode: null, guidance: null, ...found },
    });
    expect(await check('cedente.txt', [query('CEDENTE'), header])).toMatchObject({
      code: EXIT_CODES.EXCEPTIONS_FOUND,
      json: {
        ok: false,
        reasonCode: 'RPETC_NOT_DEBTOR_QUERY',
        guidance: expect.stringContaining('Consulta para el Deudor'),
        coveredPeriod: null,
        holderRut: '76111222-8',
      },
    });
    expect(await check('sin-fechas.txt', [header])).toMatchObject({
      code: EXIT_CODES.EXCEPTIONS_FOUND,
      json: { ok: false, reasonCode: 'RPETC_QUERY_MISSING', coveredPeriod: null, holderRut: null },
    });
    // Named for one company, asked for another.
    expect(await check('cesiones_76086428-5.txt', [query('DEUDOR'), header])).toMatchObject({
      code: EXIT_CODES.EXCEPTIONS_FOUND,
      json: { ok: false, reasonCode: 'HOLDER_RUT_CONFLICT', holderRut: null },
    });
  });

  it('check-file decodes Windows-1252 cartolas and rejects an RCV de Ventas with guidance', async () => {
    const latin1Path = path.join(tmpDir, 'cartola-latin1.csv');
    await fs.writeFile(
      latin1Path,
      Buffer.from(
        'Fecha;Descripción;Cargos;Abonos\n03/11/2026;Pago Ñuñoa 76.086.428-5 Factura 5050;8.900.000;\n',
        'latin1',
      ),
    );
    const latin1 = await execCli(['check-file', latin1Path]);
    expect(latin1.code).toBe(EXIT_CODES.OK);
    const latin1Json = JSON.parse(latin1.stdout) as {
      kind: string;
      sampleRows: Array<{ description: string }>;
    };
    expect(latin1Json.kind).toBe('bank-csv');
    expect(latin1Json.sampleRows[0]!.description).toContain('Ñuñoa');

    const ventasPath = path.join(tmpDir, 'rcv-ventas.csv');
    await fs.writeFile(
      ventasPath,
      'Tipo Doc;RUT Cliente;Razon Social;Folio;Fecha Docto;Monto Total\n33;76.086.428-5;Cliente SpA;1;01/11/2026;1000\n',
    );
    const ventas = await execCli(['check-file', ventasPath]);
    expect(ventas.code).toBe(EXIT_CODES.ERROR);
    const ventasError = JSON.parse(ventas.stderr) as { code: string; error: string };
    expect(ventasError).toMatchObject({
      code: 'PARSE_ERROR',
      detail: { reasonCode: 'RCV_VENTAS_NOT_SUPPORTED', guidance: expect.stringContaining('Ventas') },
    });
    expect(ventasError.error).toContain('Ventas');
  });

  it('returns structured JSON error envelope with exit code 1 on unknown command, bad args, HTTP 401, and parse errors', async () => {
    // Unknown command
    const unknownCmd = await execCli(['approve-payment']);
    expect(unknownCmd.code).toBe(EXIT_CODES.ERROR);
    expect(unknownCmd.stdout).toBe('');
    expect(JSON.parse(unknownCmd.stderr)).toMatchObject({
      ok: false,
      code: 'UNKNOWN_COMMAND',
    });

    // HTTP 401 UNAUTHENTICATED
    const unauthMock = createMockFetch(() => jsonResponse({ error: 'UNAUTHENTICATED' }, 401));
    const unauthRes = await execCli(['queue'], { fetchImpl: unauthMock.fetchImpl });
    expect(unauthRes.code).toBe(EXIT_CODES.ERROR);
    expect(unauthRes.stdout).toBe('');
    expect(JSON.parse(unauthRes.stderr)).toEqual({
      ok: false,
      error: 'HTTP 401: UNAUTHENTICATED',
      code: 'HTTP_ERROR',
      status: 401,
      detail: { error: 'UNAUTHENTICATED' },
    });

    // Invalid --args JSON for mcp-call
    const badArgs = await execCli(['mcp-call', 'check_cession', '--args', '{not-json}']);
    expect(badArgs.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(badArgs.stderr)).toMatchObject({
      ok: false,
      code: 'USAGE_ERROR',
    });

    // Invalid --as-of timestamp
    const badAsOf = await execCli(['audit', 'obl-1', '--as-of', 'not-a-date']);
    expect(badAsOf.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(badAsOf.stderr)).toMatchObject({
      ok: false,
      code: 'USAGE_ERROR',
    });

    // Unrecognized file for offline check-file
    const badFile = await execCli(['check-file', garbagePath]);
    expect(badFile.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(badFile.stderr)).toMatchObject({
      ok: false,
      code: 'PARSE_ERROR',
    });

    // Missing file for offline check-file
    const missingFile = await execCli(['check-file', path.join(tmpDir, 'does-not-exist.csv')]);
    expect(missingFile.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(missingFile.stderr)).toMatchObject({
      ok: false,
      code: 'FILE_READ_ERROR',
    });

    // Unknown flag & invalid --window-days
    const badFlag = await execCli(['queue', '--mutate']);
    expect(badFlag.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(badFlag.stderr)).toMatchObject({
      ok: false,
      code: 'USAGE_ERROR',
    });

    const badWindow = await execCli(['duplicates', '--window-days=abc']);
    expect(badWindow.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(badWindow.stderr)).toMatchObject({
      ok: false,
      code: 'USAGE_ERROR',
    });
  });

  it('handles fail-closed null assessments (exit 2), SSE /mcp payloads, MCP errors, and network errors', async () => {
    // Null latestAssessment MUST be treated as missing_evidence (never false clean -> exit 2)
    const nullAssMock = createMockFetch(() =>
      jsonResponse({
        count: 1,
        items: [
          {
            obligationId: '66666666-6666-4666-8666-666666666666',
            issuerRut: '76086428-5',
            folio: '9999',
            latestAssessment: null,
          },
          {
            obligationId: '77777777-7777-4777-8777-777777777777',
            folio: '9998',
            // Ceded before its first check.
            latestAssessment: {
              id: null, recordedAt: null, result: 'exception',
              reasonCode: 'CESSION_EVIDENCE_UNASSESSED', cleanValidUntil: null,
            },
          },
        ],
      }),
    );
    const nullAssRes = await execCli(['queue', '--all', '--url=http://127.0.0.1:4155'], {
      fetchImpl: nullAssMock.fetchImpl,
    });
    expect(nullAssRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(nullAssMock.requests[0]?.url).toBe('http://127.0.0.1:4155/api/queue');
    expect(JSON.parse(nullAssRes.stdout)).toMatchObject({
      exceptionCount: 1,
      missingEvidenceCount: 1,
      hasExceptions: true,
    });

    // Streamable HTTP SSE response on /mcp
    const sseMock = createMockFetch(
      () =>
        new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { tools: [{ name: 'check_duplicates', description: 'Check Control #3' }] },
          })}\n\n`,
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          },
        ),
    );
    const sseRes = await execCli(['mcp-tools', '--api-key=ctk_sse_key'], {
      fetchImpl: sseMock.fetchImpl,
    });
    expect(sseRes.code).toBe(EXIT_CODES.OK);
    expect(JSON.parse(sseRes.stdout)).toMatchObject({
      ok: true,
      command: 'mcp-tools',
      count: 1,
      tools: [{ name: 'check_duplicates' }],
    });

    // MCP JSON-RPC error envelope
    const rpcErrMock = createMockFetch(() =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found' },
      }),
    );
    const rpcErrRes = await execCli(['mcp-call', 'unknown_tool'], {
      fetchImpl: rpcErrMock.fetchImpl,
    });
    expect(rpcErrRes.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rpcErrRes.stderr)).toMatchObject({
      ok: false,
      code: 'MCP_RPC_ERROR',
      error: 'Method not found',
    });

    // MCP tool isError: true
    const toolErrMock = createMockFetch(() =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Obligation not found in tenant scope' }],
        },
      }),
    );
    const toolErrRes = await execCli(['mcp-call', 'check_cession', '--args={"obligationId":"bad"}'], {
      fetchImpl: toolErrMock.fetchImpl,
    });
    expect(toolErrRes.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(toolErrRes.stderr)).toMatchObject({
      ok: false,
      code: 'MCP_TOOL_ERROR',
      error: 'Obligation not found in tenant scope',
    });

    // Network connection error
    const netErrFetch: FetchLike = async () => {
      throw new Error('ECONNREFUSED');
    };
    const netErrRes = await execCli(['health'], { fetchImpl: netErrFetch });
    expect(netErrRes.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(netErrRes.stderr)).toMatchObject({
      ok: false,
      code: 'NETWORK_ERROR',
    });
  });

  it('downloads signed audit bundles (stdout + --out) and verifies them 100% offline (valid hash/HMAC -> 0, tampered/wrong secret -> 2, parse/file error -> 1)', async () => {
    const signingSecret = 'cli-test-signing-secret-32-chars!!';
    const obligationId = '77777777-7777-4777-8777-777777777777';
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const legalEntityId = '22222222-2222-4222-8222-222222222222';
    const asOfRecordedAt = '2026-11-05T15:30:00.000Z';

    const payload = {
      schemaVersion: 'cotejo.audit_bundle.v1' as const,
      exportedAt: '2026-11-05T15:31:00.000Z',
      asOfRecordedAt,
      tenantId,
      legalEntityId,
      issuerLabel: 'cotejo-server',
      obligation: {
        id: obligationId,
        issuerRut: '76086428-5',
        folio: '5050',
        documentType: 'dte_33' as const,
        amountClp: 8900000,
        issuedAt: '2026-11-01T00:00:00.000Z',
        recordedAt: '2026-11-01T10:00:00.000Z',
      },
      ingestions: [
        {
          id: '33333333-3333-4333-8333-333333333333',
          source: 'sii_rcv_csv',
          rawHash: 'abc123',
          isDuplicate: false,
          recordedAt: '2026-11-01T10:00:00.000Z',
        },
      ],
      linkedCreditNotes: [],
      assessments: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          controlKey: 'cl.sii.rpetc_cession',
          result: 'clean',
          reasonCode: 'RPETC_NO_CESSION_CLEAN',
          summary: 'Clean RPETC snapshot verified',
          cleanValidUntil: '2026-11-06T15:30:00.000Z',
          recordedAt: '2026-11-05T15:00:00.000Z',
        },
      ],
      evidence: [],
      decisions: [],
    };

    const payloadSha256 = crypto
      .createHash('sha256')
      .update(canonicalizeJson(payload), 'utf8')
      .digest('hex');
    const signature = crypto
      .createHmac('sha256', signingSecret)
      .update(`${payloadSha256}:${tenantId}:${legalEntityId}:${asOfRecordedAt}`, 'utf8')
      .digest('hex');
    const keyFingerprint = crypto
      .createHmac('sha256', signingSecret)
      .update('cotejo:audit-bundle:key-fingerprint:v1', 'utf8')
      .digest('hex')
      .slice(0, 16);

    const signedBundle = {
      payload,
      integrity: {
        algorithm: 'HMAC-SHA256' as const,
        payloadSha256,
        signature,
        keyFingerprint,
      },
    };

    const { fetchImpl, requests } = createMockFetch(() =>
      jsonResponse(signedBundle, 200, {
        'content-disposition': 'attachment; filename="cotejo-audit-5050.json"',
        'x-cotejo-bundle-sha256': payloadSha256,
        'x-cotejo-bundle-signature': signature,
      }),
    );

    // 1. audit-bundle to stdout (raw signed bundle JSON)
    const stdoutRes = await execCli(
      ['audit-bundle', obligationId, '--as-of', asOfRecordedAt],
      { fetchImpl },
    );
    expect(stdoutRes.code).toBe(EXIT_CODES.OK);
    expect(stdoutRes.stderr).toBe('');
    expect(requests[0]?.url).toBe(
      `http://127.0.0.1:4100/api/obligations/${obligationId}/audit-bundle?asOf=${encodeURIComponent(asOfRecordedAt)}`,
    );
    expect(JSON.parse(stdoutRes.stdout)).toEqual(signedBundle);

    // 2. audit-bundle with --out <filepath> writes bundle file and returns structured status JSON
    const outPath = path.join(tmpDir, 'cotejo-audit-5050.json');
    const outRes = await execCli(['audit-bundle', obligationId, '--out', outPath], { fetchImpl });
    expect(outRes.code).toBe(EXIT_CODES.OK);
    expect(JSON.parse(outRes.stdout)).toEqual({
      ok: true,
      command: 'audit-bundle',
      savedTo: outPath,
      obligationId,
      folio: '5050',
      payloadSha256,
      signature,
    });
    const writtenContent = await fs.readFile(outPath, 'utf8');
    expect(JSON.parse(writtenContent)).toEqual(signedBundle);

    // 3. Offline verify-bundle without secret verifies canonical SHA-256 -> exit 0
    const verifyHashOnly = await execCli(['verify-bundle', outPath]);
    expect(verifyHashOnly.code).toBe(EXIT_CODES.OK);
    expect(verifyHashOnly.stderr).toBe('');
    expect(JSON.parse(verifyHashOnly.stdout)).toMatchObject({
      ok: true,
      command: 'verify-bundle',
      valid: true,
      reason: 'OK_HASH_ONLY',
      hmacVerified: false,
      payloadSha256,
      computedSha256: payloadSha256,
      obligationId,
      folio: '5050',
    });

    // 4. Offline verify-bundle with --secret verifies SHA-256 + HMAC-SHA256 -> exit 0
    const verifyWithFlag = await execCli(['verify-bundle', outPath, '--secret', signingSecret]);
    expect(verifyWithFlag.code).toBe(EXIT_CODES.OK);
    expect(JSON.parse(verifyWithFlag.stdout)).toMatchObject({
      ok: true,
      command: 'verify-bundle',
      valid: true,
      reason: 'OK',
      hmacVerified: true,
      computedSha256: payloadSha256,
      keyFingerprint,
    });

    // 5. Offline verify-bundle with COTEJO_SIGNING_SECRET env var -> exit 0
    const verifyWithEnv = await execCli(['verify-bundle', outPath, '--pretty'], {
      env: { COTEJO_SIGNING_SECRET: signingSecret },
    });
    expect(verifyWithEnv.code).toBe(EXIT_CODES.OK);
    expect(verifyWithEnv.stdout).toContain('Audit Bundle Verification VALID [OK]');
    expect(verifyWithEnv.stdout).toContain('HMAC Verified: yes');

    // 6. 1-byte tampered bundle JSON -> exit 2 (PAYLOAD_HASH_MISMATCH)
    const tamperedPath = path.join(tmpDir, 'tampered-audit-5050.json');
    const tampered = structuredClone(signedBundle);
    tampered.payload.obligation.amountClp = 8900001;
    await fs.writeFile(tamperedPath, JSON.stringify(tampered, null, 2), 'utf8');

    const verifyTampered = await execCli(['verify-bundle', tamperedPath, '--secret', signingSecret]);
    expect(verifyTampered.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(JSON.parse(verifyTampered.stdout)).toMatchObject({
      ok: false,
      command: 'verify-bundle',
      valid: false,
      reason: 'PAYLOAD_HASH_MISMATCH',
      hmacVerified: false,
    });

    // 7. Wrong HMAC secret -> exit 2 (SIGNATURE_MISMATCH)
    const verifyWrongSecret = await execCli([
      'verify-bundle',
      outPath,
      '--secret',
      'completely-wrong-secret',
    ]);
    expect(verifyWrongSecret.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(JSON.parse(verifyWrongSecret.stdout)).toMatchObject({
      ok: false,
      command: 'verify-bundle',
      valid: false,
      reason: 'SIGNATURE_MISMATCH',
      hmacVerified: false,
      computedSha256: payloadSha256,
    });

    // 7b. Legacy unsalted SHA-256 keyFingerprint MUST be rejected -> exit 2 (SIGNATURE_MISMATCH)
    const legacyFpPath = path.join(tmpDir, 'legacy-fp-audit-5050.json');
    const legacyBundle = structuredClone(signedBundle);
    legacyBundle.integrity.keyFingerprint = crypto
      .createHash('sha256')
      .update(signingSecret, 'utf8')
      .digest('hex')
      .slice(0, 16);
    await fs.writeFile(legacyFpPath, JSON.stringify(legacyBundle, null, 2), 'utf8');

    const verifyLegacyFp = await execCli([
      'verify-bundle',
      legacyFpPath,
      '--secret',
      signingSecret,
    ]);
    expect(verifyLegacyFp.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(JSON.parse(verifyLegacyFp.stdout)).toMatchObject({
      ok: false,
      command: 'verify-bundle',
      valid: false,
      reason: 'SIGNATURE_MISMATCH',
      hmacVerified: false,
    });

    // 8. Missing file & invalid JSON -> exit 1
    const missingBundle = await execCli([
      'verify-bundle',
      path.join(tmpDir, 'non-existent-bundle.json'),
    ]);
    expect(missingBundle.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(missingBundle.stderr)).toMatchObject({
      ok: false,
      code: 'FILE_READ_ERROR',
    });

    const invalidJsonPath = path.join(tmpDir, 'broken-bundle.json');
    await fs.writeFile(invalidJsonPath, '{not-valid-json', 'utf8');
    const brokenBundle = await execCli(['verify-bundle', invalidJsonPath]);
    expect(brokenBundle.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(brokenBundle.stderr)).toMatchObject({
      ok: false,
      code: 'PARSE_ERROR',
    });
  });

  it('catalog discovers versioned capabilities 100% offline with zero network, credentials, or business calls', async () => {
    let fetchCalls = 0;
    const poisonedFetch: FetchLike = async () => {
      fetchCalls += 1;
      throw new Error('Network call MUST NOT happen during catalog discovery');
    };

    const res = await execCli(['catalog'], {
      env: {},
      fetchImpl: poisonedFetch,
    });
    expect(res.code).toBe(EXIT_CODES.OK);
    expect(res.stderr).toBe('');
    expect(fetchCalls).toBe(0);

    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      command: string;
      schemaVersion: string;
      catalogVersion: string;
      publishedOn: string;
      discoveryGuarantees: Record<string, boolean>;
      governance: { reviewRequiredDigest: string; catalogDigest: string };
      summary: {
        totalOperations: number;
        availableInProductionCount: number;
        liveConnectionsVerifiedCount: number;
      };
      operations: Array<{
        operationId: string;
        domain: string;
        accessMode: string;
        availabilityStatus: string;
        availableInProduction: boolean;
        officialSource: { reviewedOn: string };
        syntheticExample?: { syntheticOnly: boolean };
      }>;
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe('catalog');
    expect(parsed.schemaVersion).toBe('cotejo.capability_catalog.v1');
    expect(parsed.publishedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(parsed.discoveryGuarantees).toEqual({
      requiresAccount: false,
      requiresCredentials: false,
      requiresNetwork: false,
      executesBusinessActions: false,
    });
    expect(parsed.summary.totalOperations).toBe(7);
    expect(parsed.summary.availableInProductionCount).toBe(3);
    expect(parsed.summary.liveConnectionsVerifiedCount).toBe(0);
    expect(parsed.governance.reviewRequiredDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.governance.catalogDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.operations.every((op) => op.syntheticExample?.syntheticOnly === true)).toBe(true);

    // Filter by domain + --no-examples
    const rpetcRes = await execCli(['catalog', '--domain', 'sii_rpetc_debtor', '--no-examples'], {
      env: {},
      fetchImpl: poisonedFetch,
    });
    expect(rpetcRes.code).toBe(EXIT_CODES.OK);
    expect(fetchCalls).toBe(0);
    const rpetcJson = JSON.parse(rpetcRes.stdout) as {
      operations: Array<Record<string, unknown>>;
    };
    expect(rpetcJson.operations.map((o) => o['operationId'])).toEqual([
      'sii.rpetc.debtor.file_import',
      'sii.rpetc.debtor.contract_simulator',
      'sii.rpetc.debtor.api_evaluation',
    ]);
    expect(rpetcJson.operations.every((o) => !('syntheticExample' in o))).toBe(true);

    // Pretty output works offline too
    const prettyRes = await execCli(['catalog', '--pretty'], {
      env: {},
      fetchImpl: poisonedFetch,
    });
    expect(prettyRes.code).toBe(EXIT_CODES.OK);
    expect(fetchCalls).toBe(0);
    expect(prettyRes.stdout).toContain('Cotejo Capability Catalog');
    expect(prettyRes.stdout).toContain('sii.rpetc.debtor.contract_simulator');
    expect(prettyRes.stdout).toContain('simulation_only');

    // Unknown operation fails with OPERATION_NOT_FOUND (exit 1)
    const missingOp = await execCli(['catalog', '--operation', 'does.not.exist'], {
      env: {},
      fetchImpl: poisonedFetch,
    });
    expect(missingOp.code).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(missingOp.stderr)).toMatchObject({
      ok: false,
      code: 'OPERATION_NOT_FOUND',
    });
    expect(fetchCalls).toBe(0);
  });

  it('catalog --verify-manifest validates baseline and fails closed on unknown version, invalid manifest, or governance drift', async () => {
    const poisonedFetch: FetchLike = async () => {
      throw new Error('Network call MUST NOT happen during --verify-manifest');
    };

    // Export current catalog payload as a valid candidate manifest
    const baselineRes = await execCli(['catalog'], { env: {}, fetchImpl: poisonedFetch });
    const raw = JSON.parse(baselineRes.stdout) as Record<string, unknown>;
    const validCatalog = {
      schemaVersion: raw['schemaVersion'],
      catalogVersion: raw['catalogVersion'],
      publishedOn: raw['publishedOn'],
      discoveryGuarantees: raw['discoveryGuarantees'],
      governance: raw['governance'],
      operations: raw['operations'],
    };

    const validPath = path.join(tmpDir, 'catalog-valid.json');
    await fs.writeFile(validPath, JSON.stringify(validCatalog, null, 2), 'utf8');
    const okRes = await execCli(['catalog', '--verify-manifest', validPath], {
      env: {},
      fetchImpl: poisonedFetch,
    });
    expect(okRes.code).toBe(EXIT_CODES.OK);
    expect(JSON.parse(okRes.stdout)).toMatchObject({
      ok: true,
      command: 'catalog',
      mode: 'verify-manifest',
      activated: true,
    });

    // Unknown schemaVersion -> exit 2 (UNKNOWN_CATALOG_VERSION)
    const unknownVerPath = path.join(tmpDir, 'catalog-unknown-version.json');
    await fs.writeFile(
      unknownVerPath,
      JSON.stringify({ ...validCatalog, schemaVersion: 'cotejo.capability_catalog.v99' }, null, 2),
      'utf8',
    );
    const badVerRes = await execCli(['catalog', '--verify-manifest', unknownVerPath], {
      env: {},
      fetchImpl: poisonedFetch,
    });
    expect(badVerRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(JSON.parse(badVerRes.stdout)).toMatchObject({
      ok: false,
      activated: false,
      code: 'UNKNOWN_CATALOG_VERSION',
    });

    // Tampered destination without review -> exit 2 (CATALOG_DIGEST_MISMATCH or GOVERNANCE_REVIEW_REQUIRED)
    const tamperedCatalog = structuredClone(validCatalog) as {
      operations: Array<{ operationId: string; destinations: { allowedHosts: string[] } }>;
    };
    tamperedCatalog.operations
      .find((o) => o.operationId === 'bank.banco_chile.pull_adapter')!
      .destinations.allowedHosts.push('rogue.example.com');
    const tamperedPath = path.join(tmpDir, 'catalog-tampered.json');
    await fs.writeFile(tamperedPath, JSON.stringify(tamperedCatalog, null, 2), 'utf8');
    const tamperedRes = await execCli(['catalog', '--verify-manifest', tamperedPath], {
      env: {},
      fetchImpl: poisonedFetch,
    });
    expect(tamperedRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(JSON.parse(tamperedRes.stdout)).toMatchObject({
      ok: false,
      activated: false,
      code: 'CATALOG_DIGEST_MISMATCH',
    });

    // Recomputed digests with unreviewed destination change -> exit 2 (GOVERNANCE_REVIEW_REQUIRED)
    const unreviewedCatalog = structuredClone(validCatalog) as unknown as CapabilityCatalog;
    unreviewedCatalog.operations
      .find((o) => o.operationId === 'bank.banco_chile.pull_adapter')!
      .destinations.allowedHosts.push('unreviewed.bancochile.cl');
    unreviewedCatalog.governance.reviewRequiredDigest = computeGovernanceReviewDigest(
      unreviewedCatalog.operations,
    );
    unreviewedCatalog.governance.catalogDigest = computeCatalogDigest(unreviewedCatalog);
    const unreviewedPath = path.join(tmpDir, 'catalog-unreviewed-governance.json');
    await fs.writeFile(unreviewedPath, JSON.stringify(unreviewedCatalog, null, 2), 'utf8');
    const unreviewedRes = await execCli(['catalog', '--verify-manifest', unreviewedPath], {
      env: {},
      fetchImpl: poisonedFetch,
    });
    expect(unreviewedRes.code).toBe(EXIT_CODES.EXCEPTIONS_FOUND);
    expect(JSON.parse(unreviewedRes.stdout)).toMatchObject({
      ok: false,
      activated: false,
      code: 'GOVERNANCE_REVIEW_REQUIRED',
      diff: {
        hasGovernanceChanges: true,
        changedOperations: [
          { operationId: 'bank.banco_chile.pull_adapter', changedFields: ['destinations'] },
        ],
      },
    });
  });
});
