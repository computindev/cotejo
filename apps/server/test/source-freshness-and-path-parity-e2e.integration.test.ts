import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { assertRuntimeRole, createPool, withTenantTx } from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const ORIGIN = 'http://localhost:5173';
const DRAFT_SECRET = 'synthetic-source-freshness-parity-32b!';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const RCV_HEADER =
  'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total';
const BANK_HEADER = 'Fecha;Descripcion;Cargo;Abono;RUT;Referencia;N° Operacion';
const RPETC_HEADER =
  'VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;MNT_CESION;FCH_VENCIMIENTO';

const SUPPLIER_RUT = '76.086.428-5';

function toDdMmYyyy(d: Date): string {
  const iso = d.toISOString().slice(0, 10);
  const [y, m, day] = iso.split('-');
  return `${day}${m}${y}`;
}

function toDdSlashMmSlashYyyy(d: Date): string {
  const iso = d.toISOString().slice(0, 10);
  const [y, m, day] = iso.split('-');
  return `${day}/${m}/${y}`;
}

function buildRcvCsv(folio: string, amountClp: number, issuedDate: Date): string {
  const ddmm = toDdSlashMmSlashYyyy(issuedDate);
  return [
    RCV_HEADER,
    `33;${SUPPLIER_RUT};Proveedor Sintetico Frescura SpA;${folio};${ddmm};${ddmm};${amountClp}`,
  ].join('\r\n');
}

function buildRpetcTxt(opts: { holderRut: string; from: Date; to: Date; extra?: string }): string {
  return [
    `DATOS_CONSULTA; RUT=${opts.holderRut};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=${toDdMmYyyy(opts.from)};HASTA_DDMMAAAA=${toDdMmYyyy(opts.to)}`,
    RPETC_HEADER,
    ...(opts.extra ? [opts.extra] : []),
  ].join('\r\n');
}

function buildBankCsv(day1: Date, day2: Date, opSuffix = '01'): string {
  return [
    BANK_HEADER,
    `${toDdSlashMmSlashYyyy(day1)};Abono Cliente Sintetico;;5.000.000;;REF-A;OP-FRESH-${opSuffix}A`,
    `${toDdSlashMmSlashYyyy(day2)};Comision Mantencion;15.000;;;REF-B;OP-FRESH-${opSuffix}B`,
  ].join('\r\n');
}

describe('Source Freshness Policy, Non-Renewal Regression & Guided-vs-API Parity E2E (Issue #79)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let app: ReturnType<typeof createCotejoApp>;

  const tenantId = crypto.randomUUID();
  const entities = new Map<string, { id: string; rut: string }>();

  async function createSyntheticCompany(label: string, rut: string) {
    const id = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, $3, 'CL')`,
      [tenantId, id, label],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, id, crypto.randomUUID(), rut],
    );
    entities.set(id, { id, rut });
    const scope = { tenantId, legalEntityId: id };

    const req = (routePath: string, opts: { method?: string; body?: unknown } = {}) => {
      const headers: Record<string, string> = {
        'x-test-entity-id': id,
        origin: ORIGIN,
      };
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      return app.request(routePath, {
        method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    };

    const guidedUpload = async (
      filename: string,
      contentText: string,
      opts: {
        downloadedAt?: string;
        attestComplete?: boolean;
        attestFreshDownload?: boolean;
      } = {},
    ) => {
      const contentBase64 = Buffer.from(contentText, 'utf8').toString('base64');
      const prevRes = await req('/api/uploads/preview', { body: { filename, contentBase64 } });
      const prev = (await prevRes.json()) as {
        tenantId: string;
        legalEntityId: string;
        canCommit: boolean;
        file: { payloadSha256: string; kind: string };
      };
      expect(prevRes.status).toBe(200);
      expect(prev.canCommit).toBe(true);
      const commitRes = await req('/api/uploads/commit', {
        body: {
          filename,
          contentBase64,
          expectedSha256: prev.file.payloadSha256,
          expectedKind: prev.file.kind,
          expectedTenantId: prev.tenantId,
          expectedLegalEntityId: prev.legalEntityId,
          ...(opts.downloadedAt !== undefined ? { downloadedAt: opts.downloadedAt } : {}),
          ...(opts.attestComplete !== undefined ? { attestComplete: opts.attestComplete } : {}),
          ...(opts.attestFreshDownload !== undefined
            ? { attestFreshDownload: opts.attestFreshDownload }
            : {}),
        },
      });
      return { status: commitRes.status, json: (await commitRes.json()) as Record<string, unknown> };
    };

    const semaforo = async () =>
      (await (await req('/api/semaforo?limit=50')).json()) as {
        coverage: {
          sii_rcv: {
            status: string;
            fresh: boolean;
            effectiveAt: string;
            validUntil: string;
            coveredPeriod: { from: string; to: string } | null;
          } | null;
          sii_rpetc: {
            status: string;
            fresh: boolean;
            effectiveAt: string;
            validUntil: string;
            coveredPeriod: { from: string; to: string } | null;
          } | null;
          bank_feed: {
            status: string;
            fresh: boolean;
            effectiveAt: string;
            validUntil: string;
            coveredPeriod: { from: string; to: string } | null;
          } | null;
        };
        summary: { approvedReadyCount: number; pendingApprovalCount: number };
        items: Array<{
          obligationId: string;
          folio: string;
          cessionAssessmentId: string | null;
          cessionReasonCode: string | null;
          readiness: {
            light: string;
            state: string;
            exportable: boolean;
            blockers: string[];
            validUntil: string | null;
          };
        }>;
      };

    const approveFolio = async (folio: string) => {
      const sem = await semaforo();
      const item = sem.items.find((i) => i.folio === folio);
      expect(item?.cessionAssessmentId).toBeTruthy();
      const res = await req('/api/decisions', {
        body: {
          obligationId: item!.obligationId,
          expectedAssessmentId: item!.cessionAssessmentId,
          action: 'approve_for_payment',
          idempotencyKey: `approve-${folio}-${crypto.randomUUID()}`,
          rationale: 'Synthetic approval for freshness & parity verification',
        },
      });
      expect(res.status).toBe(201);
      return item!.obligationId;
    };

    const countSnapshots = () =>
      withTenantTx(runtimePool, scope, async (client) => {
        const res = await client.query<{ c: string }>('SELECT count(*)::text AS c FROM source_snapshots');
        return Number(res.rows[0]!.c);
      });

    return { id, rut, scope, req, guidedUpload, semaforo, approveFolio, countSnapshots };
  }

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    const verifiedRole = await assertRuntimeRole(runtimePool, 'app_runtime');
    expect(verifiedRole.currentUser).toBe('app_runtime');
    expect(verifiedRole.sessionUser).toBe('app_runtime');

    // AGENTS.md Hard Invariant #3: verify PostgreSQL 17+, non-superuser/non-BYPASSRLS role, and FORCE RLS
    const roleFlags = await adminPool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_runtime'`,
    );
    expect(roleFlags.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const verRes = await adminPool.query<{ v: number }>(
      `SELECT current_setting('server_version_num')::int AS v`,
    );
    expect(verRes.rows[0]!.v).toBeGreaterThanOrEqual(170000);

    const rlsRes = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
        WHERE relname = ANY($1::text[])
          AND relnamespace = 'public'::regnamespace`,
      [['source_snapshots', 'obligations', 'assessments', 'decisions', 'payment_batches']],
    );
    expect(rlsRes.rows).toHaveLength(5);
    for (const row of rlsRes.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
    }

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Source Freshness Parity Org')`,
      [tenantId],
    );

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async (request) => {
        const entityId = request.headers.get('x-test-entity-id');
        if (!entityId || !entities.has(entityId)) return null;
        return {
          actorId: 'cfo@freshness-parity.test',
          role: 'admin',
          scope: { tenantId, legalEntityId: entityId },
        };
      },
    });
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('reaches the EXACT same conclusion across guided upload (/api/uploads/commit) and direct API (/api/ingest/*) for initial upload, idempotent re-import, missing gap, and Chile timezone clamping', async () => {
    const now = new Date();
    const issuedDate = new Date(now.getTime() - 3 * DAY_MS);
    const fromDate = new Date(now.getTime() - 10 * DAY_MS);
    const toDate = new Date(now.getTime() + 1 * DAY_MS);
    const bankDay1 = new Date(now.getTime() - 2 * DAY_MS);
    const bankDay2 = new Date(now.getTime() - 1 * DAY_MS);
    const rcvMonth = issuedDate.toISOString().slice(0, 7).replace('-', '');

    const guided = await createSyntheticCompany('Guided Parity SpA', '77.510.001-K');
    const apiCo = await createSyntheticCompany('API Parity SpA', '77.510.002-8');

    const rcvCsv = buildRcvCsv('7901', 1_250_000, issuedDate);
    const rcvFileGuided = `RCV_COMPRA_REGISTRO_77510001-K_${rcvMonth}.csv`;
    const rcvFileApi = `RCV_COMPRA_REGISTRO_77510002-8_${rcvMonth}.csv`;
    const rpetcGuided = buildRpetcTxt({ holderRut: '77510001-K', from: fromDate, to: toDate });
    const rpetcApi = buildRpetcTxt({ holderRut: '77510002-8', from: fromDate, to: toDate });
    const bankCsv = buildBankCsv(bankDay1, bankDay2, '01');
    const downloadedAt = new Date(now.getTime() - 30 * 60 * 1000).toISOString();

    // 1. Rejects missing RPETC download time and future download times (> +5m) with ZERO DB writes on BOTH paths
    const futureTs = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
    expect(
      (await guided.guidedUpload('cesiones.txt', rpetcGuided, { attestComplete: true })).json.error,
    ).toBe('RPETC_DOWNLOAD_TIME_REQUIRED');
    expect(
      (
        (await (
          await apiCo.req('/api/ingest/rpetc', {
            body: { format: 'csv', content: rpetcApi, status: 'complete' },
          })
        ).json()) as { error: string }
      ).error,
    ).toBe('RPETC_DOWNLOAD_TIME_REQUIRED');

    expect(
      (
        await guided.guidedUpload(rcvFileGuided, rcvCsv, { downloadedAt: futureTs })
      ).json.error,
    ).toBe('RCV_DOWNLOAD_TIME_IN_FUTURE');
    expect(
      (
        (await (
          await apiCo.req('/api/ingest/rcv', {
            body: { csv: rcvCsv, filename: rcvFileApi, downloadedAt: futureTs },
          })
        ).json()) as { error: string }
      ).error,
    ).toBe('RCV_DOWNLOAD_TIME_IN_FUTURE');

    expect(
      (await guided.guidedUpload('cartola.csv', bankCsv, { downloadedAt: futureTs })).json.error,
    ).toBe('BANK_DOWNLOAD_TIME_IN_FUTURE');
    expect(
      (
        (await (
          await apiCo.req('/api/ingest/bank-statement', {
            body: { format: 'csv', content: bankCsv, downloadedAt: futureTs },
          })
        ).json()) as { error: string }
      ).error,
    ).toBe('BANK_DOWNLOAD_TIME_IN_FUTURE');

    expect(await guided.countSnapshots()).toBe(0);
    expect(await apiCo.countSnapshots()).toBe(0);

    // 2. Initial upload across all 3 sources on BOTH paths with identical downloadedAt
    const gRcv = await guided.guidedUpload(rcvFileGuided, rcvCsv, { downloadedAt });
    const aRcvRes = await apiCo.req('/api/ingest/rcv', {
      body: { csv: rcvCsv, filename: rcvFileApi, downloadedAt },
    });
    const aRcv = (await aRcvRes.json()) as Record<string, unknown>;
    expect(gRcv.status).toBe(200);
    expect(aRcvRes.status).toBe(200);
    expect(gRcv.json.status).toBe('complete');
    expect(aRcv.snapshotStatus).toBe('complete');
    expect(gRcv.json.coveredPeriod).toEqual(aRcv.coveredPeriod);
    expect(gRcv.json.coveredPeriod).not.toBeNull();
    expect(gRcv.json.downloadTimestampOrigin).toBe('attested_download');
    expect(aRcv.downloadTimestampOrigin).toBe('attested_download');

    const gRpetc = await guided.guidedUpload('cesiones.txt', rpetcGuided, {
      downloadedAt,
      attestComplete: true,
    });
    const aRpetcRes = await apiCo.req('/api/ingest/rpetc', {
      body: { format: 'csv', content: rpetcApi, status: 'complete', downloadedAt },
    });
    const aRpetc = (await aRpetcRes.json()) as Record<string, unknown>;
    expect(gRpetc.status).toBe(200);
    expect(aRpetcRes.status).toBe(200);
    expect(gRpetc.json.status).toBe('complete');
    expect(aRpetc.status).toBe('complete');
    expect(gRpetc.json.coveredPeriod).toEqual(aRpetc.coveredPeriod);
    expect(gRpetc.json.validUntil).toBe(aRpetc.validUntil);

    const gBank = await guided.guidedUpload('cartola.csv', bankCsv, { downloadedAt });
    const aBankRes = await apiCo.req('/api/ingest/bank-statement', {
      body: { format: 'csv', content: bankCsv, status: 'complete', downloadedAt },
    });
    const aBank = (await aBankRes.json()) as Record<string, unknown>;
    expect(gBank.status).toBe(200);
    expect(aBankRes.status).toBe(200);
    expect(gBank.json.status).toBe('complete');
    expect(aBank.status).toBe('complete');
    expect(gBank.json.coveredPeriod).toEqual(aBank.coveredPeriod);
    expect(gBank.json.validUntil).toBe(aBank.validUntil);

    const [semG, semA] = await Promise.all([guided.semaforo(), apiCo.semaforo()]);
    expect(semG.coverage.sii_rcv?.coveredPeriod).toEqual(semA.coverage.sii_rcv?.coveredPeriod);
    expect(semG.coverage.sii_rpetc?.coveredPeriod).toEqual(semA.coverage.sii_rpetc?.coveredPeriod);
    expect(semG.coverage.bank_feed?.coveredPeriod).toEqual(semA.coverage.bank_feed?.coveredPeriod);
    expect(semG.items[0]!.readiness.state).toBe('por_aprobar');
    expect(semA.items[0]!.readiness.state).toBe('por_aprobar');

    // 3. Idempotent re-import of still-fresh RCV & bank statement (newer downloadedAt, attestFreshDownload=false)
    //    MUST clamp validUntil to the original deadline (never extending TTL!)
    const laterTs = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    const gBankReplay = await guided.guidedUpload('cartola.csv', bankCsv, {
      downloadedAt: laterTs,
      attestFreshDownload: false,
    });
    const aBankReplay = (await (
      await apiCo.req('/api/ingest/bank-statement', {
        body: {
          format: 'csv',
          content: bankCsv,
          status: 'complete',
          downloadedAt: laterTs,
          attestFreshDownload: false,
        },
      })
    ).json()) as Record<string, unknown>;
    expect(gBankReplay.json.status).toBe('complete');
    expect(aBankReplay.status).toBe('complete');
    expect(gBankReplay.json.validUntil).toBe(gBank.json.validUntil);
    expect(aBankReplay.validUntil).toBe(aBank.validUntil);

    // 4. Missing gap / range (`tramo ausente`) on RPETC yields identical RPETC_PERIOD_NOT_COVERED on BOTH paths
    const gapGuided = await createSyntheticCompany('Gap Guided SpA', '77.510.003-6');
    const gapApi = await createSyntheticCompany('Gap API SpA', '77.510.004-4');
    const oldIssued = new Date(now.getTime() - 12 * DAY_MS);
    const gapCsv = buildRcvCsv('7902', 500_000, oldIssued);
    const gapRpetcG = buildRpetcTxt({
      holderRut: '77510003-6',
      from: new Date(now.getTime() - 5 * DAY_MS),
      to: toDate,
    });
    const gapRpetcA = buildRpetcTxt({
      holderRut: '77510004-4',
      from: new Date(now.getTime() - 5 * DAY_MS),
      to: toDate,
    });

    await gapGuided.guidedUpload('compras.csv', gapCsv);
    await gapGuided.guidedUpload('cesiones.txt', gapRpetcG, {
      downloadedAt,
      attestComplete: true,
    });
    await gapApi.req('/api/ingest/rcv', { body: { csv: gapCsv } });
    await gapApi.req('/api/ingest/rpetc', {
      body: { format: 'csv', content: gapRpetcA, status: 'complete', downloadedAt },
    });

    const [semGapG, semGapA] = await Promise.all([gapGuided.semaforo(), gapApi.semaforo()]);
    expect(semGapG.items[0]!.cessionReasonCode).toBe('RPETC_PERIOD_NOT_COVERED');
    expect(semGapA.items[0]!.cessionReasonCode).toBe('RPETC_PERIOD_NOT_COVERED');
    expect(semGapG.items[0]!.readiness.exportable).toBe(false);
    expect(semGapA.items[0]!.readiness.exportable).toBe(false);

    // 5. Chile timezone boundary (`America/Santiago`, UTC-3/UTC-4):
    //    At 02:30Z on UTC day D it is still 23:30 CLST / 22:30 CLT on day D-1 in Santiago,
    //    so BOTH paths clamp `coveredPeriod.to` to D-1 even when HASTA asks for D+1!
    const candidateToday0230Z = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 2, 30, 0),
    );
    const chileBoundaryTs =
      candidateToday0230Z.getTime() <= now.getTime()
        ? candidateToday0230Z
        : new Date(candidateToday0230Z.getTime() - DAY_MS);
    const expectedChileDay = new Date(chileBoundaryTs.getTime() - DAY_MS).toISOString().slice(0, 10);

    const tzGuided = await createSyntheticCompany('Chile TZ Guided SpA', '77.510.005-2');
    const tzApi = await createSyntheticCompany('Chile TZ API SpA', '77.510.006-0');
    const tzRpetcG = buildRpetcTxt({
      holderRut: '77510005-2',
      from: fromDate,
      to: toDate,
    });
    const tzRpetcA = buildRpetcTxt({
      holderRut: '77510006-0',
      from: fromDate,
      to: toDate,
    });
    const tzG = await tzGuided.guidedUpload('cesiones-tz.txt', tzRpetcG, {
      downloadedAt: chileBoundaryTs.toISOString(),
      attestComplete: true,
    });
    const tzARes = await tzApi.req('/api/ingest/rpetc', {
      body: {
        format: 'csv',
        content: tzRpetcA,
        status: 'complete',
        downloadedAt: chileBoundaryTs.toISOString(),
      },
    });
    const tzA = (await tzARes.json()) as { coveredPeriod: { from: string; to: string } | null };
    expect(tzG.status).toBe(200);
    expect(tzARes.status).toBe(200);
    expect((tzG.json.coveredPeriod as { to: string } | null)?.to).toBe(expectedChileDay);
    expect(tzA.coveredPeriod?.to).toBe(expectedChileDay);
  });

  it('proves re-uploading an expired file WITHOUT fresh attestation NEVER renews validity or unblocks payment CSV (0 bytes) for RPETC, RCV, and bank statements on BOTH paths', async () => {
    const now = new Date();
    const issuedDate = new Date(now.getTime() - 3 * DAY_MS);
    const fromDate = new Date(now.getTime() - 10 * DAY_MS);
    const toDate = new Date(now.getTime() + 1 * DAY_MS);
    const bankDay1 = new Date(now.getTime() - 2 * DAY_MS);
    const bankDay2 = new Date(now.getTime() - 1 * DAY_MS);
    const expired26hAgo = new Date(now.getTime() - 26 * HOUR_MS).toISOString();
    const freshNow = now.toISOString();

    const issuedMonth = issuedDate.toISOString().slice(0, 7).replace('-', '');

    // --- A. RPETC expired -> re-upload old bytes without fresh attestation -> 409 (0 bytes CSV) on BOTH paths ---
    for (const mode of ['guided', 'api'] as const) {
      const rut = mode === 'guided' ? '77.520.001-4' : '77.520.002-2';
      const rutPlain = rut.replace(/\./g, '');
      const co = await createSyntheticCompany(`Expired RPETC ${mode}`, rut);
      const rcvCsv = buildRcvCsv('7910', 800_000, issuedDate);
      const rcvFile = `RCV_COMPRA_REGISTRO_${rutPlain}_${issuedMonth}.csv`;
      const rpetcTxt = buildRpetcTxt({ holderRut: rutPlain, from: fromDate, to: toDate });

      if (mode === 'guided') {
        await co.guidedUpload(rcvFile, rcvCsv, { downloadedAt: freshNow });
        await co.guidedUpload('cesiones.txt', rpetcTxt, {
          downloadedAt: expired26hAgo,
          attestComplete: true,
        });
        // Re-upload identical expired bytes claiming downloadedAt = now, attestFreshDownload = false
        const reupload = await co.guidedUpload('cesiones.txt', rpetcTxt, {
          downloadedAt: freshNow,
          attestComplete: true,
          attestFreshDownload: false,
        });
        expect(reupload.status).toBe(200);
        expect(reupload.json.status).toBe('partial');
        expect(
          (reupload.json.warnings as string[]).some((w) => w.startsWith('RPETC_REIMPORTED_PAYLOAD')),
        ).toBe(true);
      } else {
        await co.req('/api/ingest/rcv', {
          body: { csv: rcvCsv, filename: rcvFile, downloadedAt: freshNow },
        });
        await co.req('/api/ingest/rpetc', {
          body: { format: 'csv', content: rpetcTxt, status: 'complete', downloadedAt: expired26hAgo },
        });
        const reuploadRes = await co.req('/api/ingest/rpetc', {
          body: {
            format: 'csv',
            content: rpetcTxt,
            status: 'complete',
            downloadedAt: freshNow,
            attestFreshDownload: false,
          },
        });
        const reupload = (await reuploadRes.json()) as { status: string; warnings: string[] };
        expect(reuploadRes.status).toBe(200);
        expect(reupload.status).toBe('partial');
        expect(reupload.warnings.some((w) => w.startsWith('RPETC_REIMPORTED_PAYLOAD'))).toBe(true);
      }

      const sem = await co.semaforo();
      expect(sem.items[0]!.readiness.exportable).toBe(false);
      expect(sem.items[0]!.readiness.light).toBe('amarillo');

      const expRes = await co.req('/api/export/payment-batch', {
        body: { obligationIds: [sem.items[0]!.obligationId] },
      });
      expect(expRes.status).toBe(409);
      expect(expRes.headers.get('content-disposition')).toBeNull();
      expect(expRes.headers.get('content-type')).toContain('application/json');

      // Now supply a fresh attested download -> restores green/por_aprobar and allows approval + CSV export!
      if (mode === 'guided') {
        const freshRes = await co.guidedUpload('cesiones.txt', rpetcTxt, {
          downloadedAt: freshNow,
          attestComplete: true,
          attestFreshDownload: true,
        });
        expect(freshRes.json.status).toBe('complete');
      } else {
        const freshRes = await co.req('/api/ingest/rpetc', {
          body: {
            format: 'csv',
            content: rpetcTxt,
            status: 'complete',
            downloadedAt: freshNow,
            attestFreshDownload: true,
          },
        });
        expect(((await freshRes.json()) as { status: string }).status).toBe('complete');
      }
      const oblId = await co.approveFolio('7910');
      const okExport = await co.req('/api/export/payment-batch', {
        body: { obligationIds: [oblId] },
      });
      expect(okExport.status).toBe(200);
      expect(okExport.headers.get('content-type')).toContain('text/csv');
    }

    // --- B. Bank statement expired -> blocks already-approved invoice (0 CSV bytes), re-upload old bytes CANNOT renew ---
    for (const mode of ['guided', 'api'] as const) {
      const rut = mode === 'guided' ? '77.520.003-0' : '77.520.004-9';
      const rutPlain = rut.replace(/\./g, '');
      const co = await createSyntheticCompany(`Expired Bank ${mode}`, rut);
      const rcvCsv = buildRcvCsv('7920', 950_000, issuedDate);
      const rpetcTxt = buildRpetcTxt({ holderRut: rutPlain, from: fromDate, to: toDate });
      const bankCsv = buildBankCsv(bankDay1, bankDay2, mode === 'guided' ? '02' : '03');

      // Start with fresh RCV + fresh RPETC and approve Folio 7920
      const bankRcvFile = `RCV_COMPRA_REGISTRO_${rutPlain}_${issuedMonth}.csv`;
      await co.req('/api/ingest/rcv', {
        body: { csv: rcvCsv, filename: bankRcvFile, downloadedAt: freshNow },
      });
      await co.req('/api/ingest/rpetc', {
        body: { format: 'csv', content: rpetcTxt, status: 'complete', downloadedAt: freshNow },
      });
      const oblId = await co.approveFolio('7920');

      // Upload expired bank statement (downloaded 26h ago) -> blocks export with 0 CSV bytes!
      if (mode === 'guided') {
        await co.guidedUpload('cartola.csv', bankCsv, { downloadedAt: expired26hAgo });
      } else {
        await co.req('/api/ingest/bank-statement', {
          body: { format: 'csv', content: bankCsv, status: 'complete', downloadedAt: expired26hAgo },
        });
      }
      const semExpired = await co.semaforo();
      expect(semExpired.coverage.bank_feed?.fresh).toBe(false);
      expect(semExpired.items[0]!.readiness.exportable).toBe(false);
      expect(semExpired.items[0]!.readiness.blockers).toContain('BANK_STATEMENT_EXPIRED');

      const blocked1 = await co.req('/api/export/payment-batch', {
        body: { obligationIds: [oblId] },
      });
      expect(blocked1.status).toBe(409);
      expect(blocked1.headers.get('content-disposition')).toBeNull();

      // Re-upload EXACT SAME expired bank CSV claiming downloadedAt=now WITHOUT fresh attestation -> MUST NOT renew!
      if (mode === 'guided') {
        const reBank = await co.guidedUpload('cartola.csv', bankCsv, {
          downloadedAt: freshNow,
          attestFreshDownload: false,
        });
        expect(reBank.json.status).toBe('partial');
        expect(
          (reBank.json.warnings as string[]).some((w) => w.startsWith('BANK_REIMPORTED_PAYLOAD')),
        ).toBe(true);
      } else {
        const reBankRes = await co.req('/api/ingest/bank-statement', {
          body: {
            format: 'csv',
            content: bankCsv,
            status: 'complete',
            downloadedAt: freshNow,
            attestFreshDownload: false,
          },
        });
        const reBank = (await reBankRes.json()) as { status: string; warnings: string[] };
        expect(reBank.status).toBe('partial');
        expect(reBank.warnings.some((w) => w.startsWith('BANK_REIMPORTED_PAYLOAD'))).toBe(true);
      }

      const blocked2 = await co.req('/api/export/payment-batch', {
        body: { obligationIds: [oblId] },
      });
      expect(blocked2.status).toBe(409);
      expect(blocked2.headers.get('content-disposition')).toBeNull();
      expect(blocked2.headers.get('content-type')).toContain('application/json');

      // Fresh attested bank download restores exportability
      const freshBankCsv = buildBankCsv(bankDay1, bankDay2, mode === 'guided' ? '04' : '05');
      if (mode === 'guided') {
        expect(
          (await co.guidedUpload('cartola-nueva.csv', freshBankCsv, { downloadedAt: freshNow }))
            .json.status,
        ).toBe('complete');
      } else {
        expect(
          (
            (await (
              await co.req('/api/ingest/bank-statement', {
                body: { format: 'csv', content: freshBankCsv, status: 'complete', downloadedAt: freshNow },
              })
            ).json()) as { status: string }
          ).status,
        ).toBe('complete');
      }
      const unblocked = await co.req('/api/export/payment-batch', {
        body: { obligationIds: [oblId] },
      });
      expect(unblocked.status).toBe(200);
      expect(unblocked.headers.get('content-type')).toContain('text/csv');
    }

    // --- C. RCV expired -> blocks export (0 CSV bytes), re-upload old bytes CANNOT renew ---
    const rcvCo = await createSyntheticCompany('Expired RCV SpA', '77.520.005-7');
    const rcvMonth = issuedDate.toISOString().slice(0, 7).replace('-', '');
    const rcvFilename = `RCV_COMPRA_REGISTRO_77520005-7_${rcvMonth}.csv`;
    const rcvCsv = buildRcvCsv('7930', 600_000, issuedDate);
    const rpetcTxt = buildRpetcTxt({ holderRut: '77520005-7', from: fromDate, to: toDate });

    await rcvCo.guidedUpload(rcvFilename, rcvCsv, { downloadedAt: expired26hAgo });
    await rcvCo.guidedUpload('cesiones.txt', rpetcTxt, {
      downloadedAt: freshNow,
      attestComplete: true,
    });
    const semRcvExp = await rcvCo.semaforo();
    expect(semRcvExp.coverage.sii_rcv?.fresh).toBe(false);
    expect(semRcvExp.items[0]!.readiness.exportable).toBe(false);
    expect(semRcvExp.items[0]!.readiness.blockers).toContain('PURCHASES_MONTH_MISSING');

    // Re-upload identical expired RCV bytes claiming downloadedAt=now WITHOUT fresh attestation -> MUST NOT renew!
    const reRcv = await rcvCo.guidedUpload(rcvFilename, rcvCsv, {
      downloadedAt: freshNow,
      attestFreshDownload: false,
    });
    expect(reRcv.json.status).toBe('partial');
    expect(
      (reRcv.json.warnings as string[]).some((w) => w.startsWith('RCV_REIMPORTED_PAYLOAD')),
    ).toBe(true);
    const semAfterReRcv = await rcvCo.semaforo();
    expect(semAfterReRcv.items[0]!.readiness.exportable).toBe(false);

    const blockedRcvExport = await rcvCo.req('/api/export/payment-batch', {
      body: { obligationIds: [semAfterReRcv.items[0]!.obligationId] },
    });
    expect(blockedRcvExport.status).toBe(409);
    expect(blockedRcvExport.headers.get('content-disposition')).toBeNull();
  });

  it('enforces PG17 FORCE RLS inside withTenantTx, reconciles legacy account_key=NULL expired bank snapshots, and honors closed-month vs open-month RCV freshness in runtime readiness', async () => {
    const now = new Date();
    const issuedRecent = new Date(now.getTime() - 3 * DAY_MS);
    const fromDate = new Date(now.getTime() - 10 * DAY_MS);
    const toDate = new Date(now.getTime() + 1 * DAY_MS);
    const freshNow = now.toISOString();

    // 1. Legacy account_key=NULL expired complete bank snapshot is cleanly superseded once a fresh
    //    named-account bank statement is uploaded (preventing permanent BANK_STATEMENT_EXPIRED lockout)
    const legacyCo = await createSyntheticCompany('Legacy Bank Null Key SpA', '77.520.006-5');
    const otherCo = await createSyntheticCompany('RLS Isolation Peer SpA', '77.520.007-3');
    const rcvCsv = buildRcvCsv('7940', 700_000, issuedRecent);
    const currMonthYyyyMm = issuedRecent.toISOString().slice(0, 7).replace('-', '');
    const legacyRcvFile = `RCV_COMPRA_REGISTRO_77520006-5_${currMonthYyyyMm}.csv`;
    const rpetcTxt = buildRpetcTxt({ holderRut: '77520006-5', from: fromDate, to: toDate });

    await legacyCo.req('/api/ingest/rcv', {
      body: { csv: rcvCsv, filename: legacyRcvFile, downloadedAt: freshNow },
    });
    await legacyCo.req('/api/ingest/rpetc', {
      body: { format: 'csv', content: rpetcTxt, status: 'complete', downloadedAt: freshNow },
    });
    const oblId = await legacyCo.approveFolio('7940');

    // Verify withTenantTx sets app.tenant_id + app.legal_entity_id and FORCE RLS isolates otherCo
    const rlsCheck = await withTenantTx(runtimePool, otherCo.scope, async (client) => {
      const cfg = await client.query<{ t: string; e: string }>(
        `SELECT current_setting('app.tenant_id', true) AS t, current_setting('app.legal_entity_id', true) AS e`,
      );
      const visible = await client.query<{ c: string }>(
        'SELECT count(*)::text AS c FROM source_snapshots',
      );
      return { cfg: cfg.rows[0]!, visibleCount: Number(visible.rows[0]!.c) };
    });
    expect(rlsCheck.cfg.t).toBe(otherCo.scope.tenantId);
    expect(rlsCheck.cfg.e).toBe(otherCo.scope.legalEntityId);
    expect(rlsCheck.visibleCount).toBe(0);

    // Insert a pre-upgrade legacy complete bank_feed snapshot with account_key = NULL that expired 2h ago
    const legacyEffective = new Date(now.getTime() - 26 * HOUR_MS);
    const legacyValidUntil = new Date(now.getTime() - 2 * HOUR_MS);
    await adminPool.query(
      `INSERT INTO source_snapshots
        (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, account_key, currency)
       VALUES ($1, $2, $3, 'bank_feed', 'complete', $4, $4, $5, $6, NULL, 'CLP')`,
      [
        legacyCo.scope.tenantId,
        legacyCo.scope.legalEntityId,
        crypto.randomUUID(),
        legacyEffective,
        legacyValidUntil,
        crypto.createHash('sha256').update('legacy-null-account-bank').digest('hex'),
      ],
    );

    const semBeforeUpgrade = await legacyCo.semaforo();
    expect(semBeforeUpgrade.coverage.bank_feed?.fresh).toBe(false);
    expect(semBeforeUpgrade.items[0]!.readiness.blockers).toContain('BANK_STATEMENT_EXPIRED');

    // Upload a fresh named-account bank statement (preamble declares account number -> non-null account_key)
    const namedBankCsv = [
      'Banco de Chile - Cuenta Corriente N° 00-123-45678-90',
      BANK_HEADER,
      `${toDdSlashMmSlashYyyy(new Date(now.getTime() - 2 * DAY_MS))};Abono Cliente;;3.000.000;;REF-L;OP-LEG-01`,
      `${toDdSlashMmSlashYyyy(new Date(now.getTime() - 1 * DAY_MS))};Comision;12.000;;;REF-M;OP-LEG-02`,
    ].join('\r\n');
    const namedBankRes = await legacyCo.guidedUpload('cartola-cta.csv', namedBankCsv, {
      downloadedAt: freshNow,
    });
    expect(namedBankRes.status).toBe(200);
    expect(namedBankRes.json.status).toBe('complete');

    const semAfterUpgrade = await legacyCo.semaforo();
    expect(semAfterUpgrade.coverage.bank_feed?.fresh).toBe(true);
    expect(semAfterUpgrade.items[0]!.readiness.exportable).toBe(true);
    const expAfterUpgrade = await legacyCo.req('/api/export/payment-batch', {
      body: { obligationIds: [oblId] },
    });
    expect(expAfterUpgrade.status).toBe(200);
    expect(expAfterUpgrade.headers.get('content-type')).toContain('text/csv');

    // 2. Closed historical RCV month (downloaded >= day 9 of next Chilean month, > 24h ago) stays fresh & exportable,
    //    while open current-month RCV (> 24h ago) expires and blocks export!
    const closedRcvCo = await createSyntheticCompany('Closed Month RCV SpA', '77.520.008-1');
    // Pick a calendar month 2 months before `now` so `now - 48h` is guaranteed >= day 9 of the following month!
    const closedMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 10));
    const closedYyyyMm = closedMonthDate.toISOString().slice(0, 7).replace('-', '');
    const closedFilename = `RCV_COMPRA_REGISTRO_77520008-1_${closedYyyyMm}.csv`;
    const closedRcvCsv = buildRcvCsv('7950', 450_000, closedMonthDate);
    const downloaded48hAgo = new Date(now.getTime() - 48 * HOUR_MS).toISOString();

    const closedRcvUpload = await closedRcvCo.guidedUpload(closedFilename, closedRcvCsv, {
      downloadedAt: downloaded48hAgo,
    });
    expect(closedRcvUpload.status).toBe(200);
    expect(closedRcvUpload.json.status).toBe('complete');

    // Cover subsequent months (after closedYyyyMm through today) with fresh empty SII RCV CSVs
    // so contiguous purchases coverage is satisfied while closedYyyyMm itself remains 48h old
    // (>24h, proving permanent closure!).
    const coverSubsequentMonths = async (
      co: Awaited<ReturnType<typeof createSyntheticCompany>>,
      rutPlain: string,
      skipMonths: ReadonlySet<string> = new Set(),
    ) => {
      let mc = new Date(Date.UTC(closedMonthDate.getUTCFullYear(), closedMonthDate.getUTCMonth() + 1, 1));
      while (mc.getTime() <= now.getTime()) {
        const ym = mc.toISOString().slice(0, 7).replace('-', '');
        if (!skipMonths.has(ym)) {
          const emptyRes = await co.guidedUpload(
            `RCV_COMPRA_REGISTRO_${rutPlain}_${ym}.csv`,
            RCV_HEADER,
            { downloadedAt: freshNow },
          );
          expect(emptyRes.status).toBe(200);
        }
        mc = new Date(Date.UTC(mc.getUTCFullYear(), mc.getUTCMonth() + 1, 1));
      }
    };
    await coverSubsequentMonths(closedRcvCo, '77520008-1');

    // Provide contiguous fresh RPETC covering from closedMonthDate through today (split by month if needed)
    let cursor = new Date(Date.UTC(closedMonthDate.getUTCFullYear(), closedMonthDate.getUTCMonth(), 1));
    while (cursor.getTime() <= now.getTime()) {
      const monthEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0));
      const chunkTo = monthEnd.getTime() < toDate.getTime() ? monthEnd : toDate;
      const chunkTxt = buildRpetcTxt({ holderRut: '77520008-1', from: cursor, to: chunkTo });
      const res = await closedRcvCo.guidedUpload(`cesiones-${cursor.toISOString().slice(0, 7)}.txt`, chunkTxt, {
        downloadedAt: freshNow,
        attestComplete: true,
      });
      expect(res.status).toBe(200);
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    }

    const semClosed = await closedRcvCo.semaforo();
    expect(semClosed.coverage.sii_rcv?.fresh).toBe(true);
    expect(semClosed.items[0]!.readiness.state).toBe('por_aprobar');
    const closedOblId = await closedRcvCo.approveFolio('7950');
    const closedExport = await closedRcvCo.req('/api/export/payment-batch', {
      body: { obligationIds: [closedOblId] },
    });
    expect(closedExport.status).toBe(200);
    expect(closedExport.headers.get('content-type')).toContain('text/csv');

    // 3. Per-month RCV isolation (Codex Round 2 P1):
    //    Uploading a complete closed historical month MUST NOT clear an expired current-month RCV!
    const perMonthCo = await createSyntheticCompany('Per-Month RCV Isolation SpA', '77.520.009-K');
    const expired26hAgo = new Date(now.getTime() - 26 * HOUR_MS).toISOString();
    const currRcvCsvPm = buildRcvCsv('7960', 300_000, issuedRecent);

    await perMonthCo.guidedUpload(
      `RCV_COMPRA_REGISTRO_77520009-K_${currMonthYyyyMm}.csv`,
      currRcvCsvPm,
      { downloadedAt: expired26hAgo },
    );
    await perMonthCo.guidedUpload(
      `RCV_COMPRA_REGISTRO_77520009-K_${closedYyyyMm}.csv`,
      buildRcvCsv('7961', 420_000, closedMonthDate),
      { downloadedAt: downloaded48hAgo },
    );
    await coverSubsequentMonths(perMonthCo, '77520009-K', new Set([currMonthYyyyMm]));
    let mCursor = new Date(Date.UTC(closedMonthDate.getUTCFullYear(), closedMonthDate.getUTCMonth(), 1));
    while (mCursor.getTime() <= now.getTime()) {
      const mEnd = new Date(Date.UTC(mCursor.getUTCFullYear(), mCursor.getUTCMonth() + 1, 0));
      const chunkTo = mEnd.getTime() < toDate.getTime() ? mEnd : toDate;
      const chunkTxt = buildRpetcTxt({ holderRut: '77520009-K', from: mCursor, to: chunkTo });
      expect(
        (
          await perMonthCo.guidedUpload(`cesiones-pm-${mCursor.toISOString().slice(0, 7)}.txt`, chunkTxt, {
            downloadedAt: freshNow,
            attestComplete: true,
          })
        ).status,
      ).toBe(200);
      mCursor = new Date(Date.UTC(mCursor.getUTCFullYear(), mCursor.getUTCMonth() + 1, 1));
    }

    const semPerMonth = await perMonthCo.semaforo();
    expect(semPerMonth.coverage.sii_rcv?.fresh).toBe(false);
    const currItem = semPerMonth.items.find((i) => i.folio === '7960')!;
    expect(currItem.readiness.exportable).toBe(false);
    expect(currItem.readiness.blockers).toContain('PURCHASES_MONTH_MISSING');

    // Current-month obligation remains blocked with 0 CSV bytes even after closed historical upload
    const blockedCurr = await perMonthCo.req('/api/export/payment-batch', {
      body: { obligationIds: [currItem.obligationId] },
    });
    expect(blockedCurr.status).toBe(409);
    expect(blockedCurr.headers.get('content-disposition')).toBeNull();

    // Once current-month RCV is refreshed (attested), BOTH current-month AND 48h-old closed-month
    // obligations unblock and export cleanly without ever re-uploading the closed historical month!
    const refreshedCurrPm = await perMonthCo.guidedUpload(
      `RCV_COMPRA_REGISTRO_77520009-K_${currMonthYyyyMm}.csv`,
      currRcvCsvPm,
      { downloadedAt: freshNow, attestFreshDownload: true },
    );
    expect(refreshedCurrPm.status).toBe(200);
    expect(refreshedCurrPm.json.status).toBe('complete');
    const histOblId = await perMonthCo.approveFolio('7961');
    const okHist = await perMonthCo.req('/api/export/payment-batch', {
      body: { obligationIds: [histOblId] },
    });
    expect(okHist.status).toBe(200);
    expect(okHist.headers.get('content-type')).toContain('text/csv');

    // 4. Attested renewal preserved on subsequent unattested duplicate imports (Codex Round 2 P2):
    //    Expired -> attested renewal (fresh) -> unattested duplicate MUST keep attested deadline
    //    (never extend past it AND never revert back to the older expired snapshot)!
    const renewCo = await createSyntheticCompany('Attested Renewal Preserve SpA', '77.520.010-3');
    const renewRcvFile = `RCV_COMPRA_REGISTRO_77520010-3_${currMonthYyyyMm}.csv`;
    const renewRcvCsv = buildRcvCsv('7970', 550_000, issuedRecent);
    const renewBankCsv = buildBankCsv(
      new Date(now.getTime() - 2 * DAY_MS),
      new Date(now.getTime() - 1 * DAY_MS),
      '79',
    );
    const renewRpetc = buildRpetcTxt({ holderRut: '77520010-3', from: fromDate, to: toDate });
    const renewedAt = new Date(now.getTime() - 10 * 60 * 1000).toISOString();

    // Initial expired uploads for RCV + Bank
    await renewCo.guidedUpload(renewRcvFile, renewRcvCsv, { downloadedAt: expired26hAgo });
    await renewCo.guidedUpload('cesiones-renew.txt', renewRpetc, {
      downloadedAt: freshNow,
      attestComplete: true,
    });
    await renewCo.guidedUpload('cartola-renew.csv', renewBankCsv, { downloadedAt: expired26hAgo });

    // Attested renewals of identical bytes at `renewedAt`
    const renewedRcv = await renewCo.guidedUpload(renewRcvFile, renewRcvCsv, {
      downloadedAt: renewedAt,
      attestFreshDownload: true,
    });
    const renewedBank = await renewCo.guidedUpload('cartola-renew.csv', renewBankCsv, {
      downloadedAt: renewedAt,
      attestFreshDownload: true,
    });
    expect(renewedRcv.json.status).toBe('complete');
    expect(renewedBank.json.status).toBe('complete');

    // Subsequent unattested duplicate imports at `freshNow` MUST preserve `renewedAt + 24h` (not extend & not revert!)
    const dupRcv = await renewCo.guidedUpload(renewRcvFile, renewRcvCsv, {
      downloadedAt: freshNow,
      attestFreshDownload: false,
    });
    const dupBank = await renewCo.guidedUpload('cartola-renew.csv', renewBankCsv, {
      downloadedAt: freshNow,
      attestFreshDownload: false,
    });
    expect(dupRcv.json.status).toBe('complete');
    expect(dupRcv.json.validUntil).toBe(renewedRcv.json.validUntil);
    expect(dupBank.json.status).toBe('complete');
    expect(dupBank.json.validUntil).toBe(renewedBank.json.validUntil);

    const semRenewed = await renewCo.semaforo();
    expect(semRenewed.coverage.sii_rcv?.fresh).toBe(true);
    expect(semRenewed.coverage.bank_feed?.fresh).toBe(true);
    const renewOblId = await renewCo.approveFolio('7970');
    const okRenewed = await renewCo.req('/api/export/payment-batch', {
      body: { obligationIds: [renewOblId] },
    });
    expect(okRenewed.status).toBe(200);
    expect(okRenewed.headers.get('content-type')).toContain('text/csv');

    // 5. Cross-month invoice unscoped fallback per unmatched month (Codex Round 3 P1):
    //    Invoice emitted in closed historical month (e.g. Oct) and received by SII in current month
    //    (e.g. Dec), loaded via an EXPIRED unscoped RCV. Uploading a closed historical RCV for Oct
    //    MUST NOT mask the expired unscoped fallback for Dec; export stays blocked (0 CSV bytes)
    //    until Dec is covered by a fresh RCV!
    const crossCo = await createSyntheticCompany('Cross-Month RCV Fallback SpA', '77.520.011-1');
    const crossIssuedStr = toDdSlashMmSlashYyyy(closedMonthDate);
    const crossReceivedStr = toDdSlashMmSlashYyyy(issuedRecent);
    const crossRcvCsv = [
      RCV_HEADER,
      `33;${SUPPLIER_RUT};Proveedor Sintetico SpA;7980;${crossIssuedStr};${crossReceivedStr};610000`,
    ].join('\r\n');

    // Step 1: Expired unscoped RCV (`compras.csv` -> month_key = 'unscoped')
    expect(
      (await crossCo.guidedUpload('compras.csv', crossRcvCsv, { downloadedAt: expired26hAgo }))
        .status,
    ).toBe(200);

    // Fresh contiguous RPETC covering from closedMonthDate through today
    let cCursor = new Date(Date.UTC(closedMonthDate.getUTCFullYear(), closedMonthDate.getUTCMonth(), 1));
    while (cCursor.getTime() <= now.getTime()) {
      const cEnd = new Date(Date.UTC(cCursor.getUTCFullYear(), cCursor.getUTCMonth() + 1, 0));
      const chunkTo = cEnd.getTime() < toDate.getTime() ? cEnd : toDate;
      const chunkTxt = buildRpetcTxt({ holderRut: '77520011-1', from: cCursor, to: chunkTo });
      expect(
        (
          await crossCo.guidedUpload(`cesiones-cm-${cCursor.toISOString().slice(0, 7)}.txt`, chunkTxt, {
            downloadedAt: freshNow,
            attestComplete: true,
          })
        ).status,
      ).toBe(200);
      cCursor = new Date(Date.UTC(cCursor.getUTCFullYear(), cCursor.getUTCMonth() + 1, 1));
    }

    // Step 2: Upload complete closed historical RCV ONLY for the emission month (`closedYyyyMm`)
    expect(
      (
        await crossCo.guidedUpload(
          `RCV_COMPRA_REGISTRO_77520011-1_${closedYyyyMm}.csv`,
          buildRcvCsv('7981', 220_000, closedMonthDate),
          { downloadedAt: downloaded48hAgo },
        )
      ).status,
    ).toBe(200);

    // Cross-month invoice 7980 MUST STILL be blocked because its received month (`currMonthYyyyMm`)
    // has no scoped snapshot and independently falls back to the expired `unscoped` bucket!
    const semCrossBlocked = await crossCo.semaforo();
    const crossItemBlocked = semCrossBlocked.items.find((i) => i.folio === '7980')!;
    expect(crossItemBlocked.readiness.exportable).toBe(false);
    expect(crossItemBlocked.readiness.blockers).toContain('PURCHASES_MONTH_MISSING');
    const blockedCrossExport = await crossCo.req('/api/export/payment-batch', {
      body: { obligationIds: [crossItemBlocked.obligationId] },
    });
    expect(blockedCrossExport.status).toBe(409);
    expect(blockedCrossExport.headers.get('content-disposition')).toBeNull();

    // Step 3: Upload a genuinely fresh scoped RCV for the received month (`currMonthYyyyMm`)
    // and cover any intervening month -> unblocks 7980!
    await coverSubsequentMonths(crossCo, '77520011-1', new Set([currMonthYyyyMm]));
    const freshCurrMonthRcv = await crossCo.guidedUpload(
      `RCV_COMPRA_REGISTRO_77520011-1_${currMonthYyyyMm}.csv`,
      crossRcvCsv,
      { downloadedAt: freshNow, attestFreshDownload: true },
    );
    expect(freshCurrMonthRcv.status).toBe(200);
    expect(freshCurrMonthRcv.json.status).toBe('complete');
    const semCrossOk = await crossCo.semaforo();
    const crossItemOk = semCrossOk.items.find((i) => i.folio === '7980')!;
    expect(crossItemOk.readiness.state).toBe('por_aprobar');
    const crossOblId = await crossCo.approveFolio('7980');
    const okCrossExport = await crossCo.req('/api/export/payment-batch', {
      body: { obligationIds: [crossOblId] },
    });
    expect(okCrossExport.status).toBe(200);
    expect(okCrossExport.headers.get('content-type')).toContain('text/csv');

    // 6. Multi-account bank coverage persisted per individual account key (Codex Round 3 P2):
    //    Uploading a multi-account bank statement persists distinct snapshots per constituent account
    //    (NEVER a synthetic comma-joined key). When it expires, refreshing only 1 of 2 accounts
    //    keeps BANK_STATEMENT_EXPIRED active (409, 0 CSV bytes), and refreshing the 2nd account
    //    clears the blocker and enables CSV export!
    const multiAcctCo = await createSyntheticCompany('Multi-Account Bank SpA', '77.520.012-K');
    await multiAcctCo.guidedUpload(
      `RCV_COMPRA_REGISTRO_77520012-K_${currMonthYyyyMm}.csv`,
      buildRcvCsv('7990', 880_000, issuedRecent),
      { downloadedAt: freshNow },
    );
    await multiAcctCo.guidedUpload(
      'cesiones-ma.txt',
      buildRpetcTxt({ holderRut: '77520012-K', from: fromDate, to: toDate }),
      { downloadedAt: freshNow, attestComplete: true },
    );
    const multiOblId = await multiAcctCo.approveFolio('7990');

    const day2YyyyMmDd = new Date(now.getTime() - 2 * DAY_MS).toISOString().slice(0, 10).replace(/-/g, '');
    const day1YyyyMmDd = new Date(now.getTime() - 1 * DAY_MS).toISOString().slice(0, 10).replace(/-/g, '');
    const multiAccountOfx = [
      '<OFX>',
      '<BANKMSGSRSV1>',
      `<STMTTRNRS><STMTRS><CURDEF>CLP<BANKACCTFROM><ACCTID>11110001</BANKACCTFROM><BANKTRANLIST><DTSTART>${day2YyyyMmDd}000000[0:GMT]<DTEND>${day1YyyyMmDd}235959[0:GMT]<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>${day2YyyyMmDd}<TRNAMT>500000<FITID>MA-A1<MEMO>Abono Cta 1</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS>`,
      `<STMTTRNRS><STMTRS><CURDEF>CLP<BANKACCTFROM><ACCTID>22220002</BANKACCTFROM><BANKTRANLIST><DTSTART>${day2YyyyMmDd}000000[0:GMT]<DTEND>${day1YyyyMmDd}235959[0:GMT]<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>${day1YyyyMmDd}<TRNAMT>750000<FITID>MA-B1<MEMO>Abono Cta 2</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS>`,
      '</BANKMSGSRSV1>',
      '</OFX>',
    ].join('\n');

    // Step 1: Expired multi-account OFX
    const multiUpload = await multiAcctCo.guidedUpload('cartola-multi.ofx', multiAccountOfx, {
      downloadedAt: expired26hAgo,
    });
    expect(multiUpload.status).toBe(200);
    expect(multiUpload.json.status).toBe('complete');

    // Confirm two individual account_key rows were persisted (zero comma-joined synthetic keys)
    const persistedAcctKeys = await withTenantTx(runtimePool, multiAcctCo.scope, async (client) => {
      const res = await client.query<{ account_key: string | null }>(
        `SELECT account_key FROM source_snapshots WHERE source = 'bank_feed' ORDER BY account_key ASC`,
      );
      return res.rows.map((r) => r.account_key);
    });
    expect(persistedAcctKeys).toHaveLength(2);
    expect(persistedAcctKeys.every((k) => typeof k === 'string' && !k.includes(','))).toBe(true);

    const semMultiExpired = await multiAcctCo.semaforo();
    expect(semMultiExpired.coverage.bank_feed?.fresh).toBe(false);
    expect(semMultiExpired.items[0]!.readiness.blockers).toContain('BANK_STATEMENT_EXPIRED');

    // Step 2: Refresh ONLY Account 1 (`11110001`) -> Account 2 is still expired -> export MUST stay blocked!
    const acct1Csv = [
      'Cuenta: 11110001',
      BANK_HEADER,
      `${toDdSlashMmSlashYyyy(new Date(now.getTime() - 1 * DAY_MS))};Abono Renovado Cta 1;;900.000;;REF-A1;OP-MA-A2`,
    ].join('\r\n');
    expect(
      (await multiAcctCo.guidedUpload('cartola-cta1.csv', acct1Csv, { downloadedAt: freshNow }))
        .status,
    ).toBe(200);

    const semOnlyOneRefreshed = await multiAcctCo.semaforo();
    expect(semOnlyOneRefreshed.coverage.bank_feed?.fresh).toBe(false);
    expect(semOnlyOneRefreshed.items[0]!.readiness.blockers).toContain('BANK_STATEMENT_EXPIRED');
    const blockedPartialRefresh = await multiAcctCo.req('/api/export/payment-batch', {
      body: { obligationIds: [multiOblId] },
    });
    expect(blockedPartialRefresh.status).toBe(409);
    expect(blockedPartialRefresh.headers.get('content-disposition')).toBeNull();

    // Step 3: Refresh Account 2 (`22220002`) -> BOTH constituent accounts are fresh -> export succeeds!
    const acct2Csv = [
      'Cuenta: 22220002',
      BANK_HEADER,
      `${toDdSlashMmSlashYyyy(new Date(now.getTime() - 1 * DAY_MS))};Abono Renovado Cta 2;;950.000;;REF-B1;OP-MA-B2`,
    ].join('\r\n');
    expect(
      (await multiAcctCo.guidedUpload('cartola-cta2.csv', acct2Csv, { downloadedAt: freshNow }))
        .status,
    ).toBe(200);

    const semBothRefreshed = await multiAcctCo.semaforo();
    expect(semBothRefreshed.coverage.bank_feed?.fresh).toBe(true);
    expect(semBothRefreshed.items[0]!.readiness.exportable).toBe(true);
    const okMultiExport = await multiAcctCo.req('/api/export/payment-batch', {
      body: { obligationIds: [multiOblId] },
    });
    expect(okMultiExport.status).toBe(200);
    expect(okMultiExport.headers.get('content-type')).toContain('text/csv');
  });
});
