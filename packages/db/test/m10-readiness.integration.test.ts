import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  assignUnmatchedBankOutflow,
  createPool,
  evaluateAndPersistCession,
  getPaymentBatch,
  ingestBankStatementAndReconcile,
  ingestObligation,
  ingestObligationsBatchAtomic,
  linkCreditNoteToObligation,
  loadReadinessFactsInTx,
  loadSemaforo,
  recordDecision,
  recordPaymentBatch,
  recordRpetcBatchAtomic,
  recordSourceSnapshot,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_007 = path.resolve(__dirname, '../sql/007_m10_normie_ux.sql');

const DAY_MS = 24 * 60 * 60 * 1000;

function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Mimics `@cotejo/adapters` synthetic CSV FITIDs (row index baked in). */
function syntheticFitId(rowIndex: number, rawLine: string): string {
  return `csv-${sha256Hex(`${rowIndex}|${rawLine}`).slice(0, 16)}`;
}

describe('PostgreSQL 17 M10 Readiness (007, Semáforo, overlap dedup, batch detail) under FORCE RLS', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const entityA3 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
  const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
  const scopeA3 = { tenantId: tenantA, legalEntityId: entityA3 };
  const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    const role = await assertRuntimeRole(runtimePool, 'app_runtime');
    expect(role.currentUser).toBe('app_runtime');

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'M10 Tenant A'), ($2, 'M10 Tenant B')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'M10 Entity A1 SpA', 'CL'),
         ($1, $3, 'M10 Entity A2 Ltda', 'CL'),
         ($1, $4, 'M10 Entity A3 S.A.', 'CL'),
         ($5, $6, 'M10 Entity B1 SpA', 'CL')`,
      [tenantA, entityA1, entityA2, entityA3, tenantB, entityB1],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  async function freshRpetc(scope: typeof scopeA1, recordedBy = 'cfo@alfa.cl') {
    return recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:rpetc-${scope.legalEntityId}-${crypto.randomUUID()}`,
      recordedBy,
    });
  }

  async function seedObligation(
    scope: typeof scopeA1,
    folio: string,
    amountClp: number,
    opts: { documentType?: 'dte_33' | 'dte_61'; issuerRut?: string; issuerName?: string } = {},
  ) {
    return ingestObligation(runtimePool, scope, {
      issuerRut: opts.issuerRut ?? '76086428-5',
      folio,
      documentType: opts.documentType ?? 'dte_33',
      amountClp,
      issuedAt: new Date('2026-12-01T12:00:00Z'),
      effectiveAt: new Date('2026-12-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `sha256:m10-${scope.legalEntityId}-${folio}`,
      issuerName: opts.issuerName ?? `Proveedor ${folio} SpA`,
    });
  }

  it('007 is idempotent, adds nullable provenance columns, and keeps app_runtime SELECT/INSERT-only', async () => {
    const sql = fs.readFileSync(MIGRATION_007, 'utf8');
    // Re-apply twice: must be a clean no-op.
    await adminPool.query(sql);
    await adminPool.query(sql);

    const mig = await adminPool.query<{ sha256: string }>(
      `SELECT sha256 FROM schema_migrations WHERE filename = '007_m10_normie_ux.sql'`,
    );
    expect(mig.rows[0]?.sha256).toBe(sha256Hex(sql));

    const cols = await adminPool.query<{ table_name: string; column_name: string; is_nullable: string }>(
      `SELECT table_name, column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND ((table_name = 'obligation_ingestions' AND column_name = 'issuer_name')
            OR (table_name = 'source_snapshots' AND column_name = 'recorded_by'))
        ORDER BY table_name`,
    );
    expect(cols.rows).toEqual([
      { table_name: 'obligation_ingestions', column_name: 'issuer_name', is_nullable: 'YES' },
      { table_name: 'source_snapshots', column_name: 'recorded_by', is_nullable: 'YES' },
    ]);

    const idx = await adminPool.query<{ ok: boolean }>(
      `SELECT to_regclass('public.idx_ingestions_obl_issuer_name') IS NOT NULL AS ok`,
    );
    expect(idx.rows[0]?.ok).toBe(true);

    const privs = await adminPool.query<Record<string, boolean>>(
      `SELECT
         has_table_privilege('app_runtime', 'public.obligation_ingestions', 'SELECT') AS oi_select,
         has_table_privilege('app_runtime', 'public.obligation_ingestions', 'INSERT') AS oi_insert,
         has_table_privilege('app_runtime', 'public.obligation_ingestions', 'UPDATE') AS oi_update,
         has_table_privilege('app_runtime', 'public.obligation_ingestions', 'DELETE') AS oi_delete,
         has_table_privilege('app_runtime', 'public.source_snapshots', 'UPDATE') AS ss_update,
         has_table_privilege('app_runtime', 'public.source_snapshots', 'DELETE') AS ss_delete,
         has_column_privilege('app_runtime', 'public.obligation_ingestions', 'issuer_name', 'INSERT') AS col_issuer_insert,
         has_column_privilege('app_runtime', 'public.source_snapshots', 'recorded_by', 'INSERT') AS col_recorded_insert`,
    );
    expect(privs.rows[0]).toEqual({
      oi_select: true,
      oi_insert: true,
      oi_update: false,
      oi_delete: false,
      ss_update: false,
      ss_delete: false,
      col_issuer_insert: true,
      col_recorded_insert: true,
    });

    const rls = await adminPool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
        WHERE relname IN ('obligation_ingestions', 'source_snapshots')
          AND relnamespace = 'public'::regnamespace
        ORDER BY relname`,
    );
    expect(rls.rows.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
  });

  it('persists issuer_name and recorded_by across all write paths, isolated by FORCE RLS and immutable', async () => {
    await freshRpetc(scopeA1, '  tesoreria@alfa.cl \n');
    const single = await seedObligation(scopeA1, '501', 100_000, {
      issuerName: '  Servicios\n  Logística  Sur SpA ',
    });
    const batch = await ingestObligationsBatchAtomic(runtimePool, scopeA1, {
      source: 'sii_rcv',
      items: [
        {
          issuerRut: '76086428-5',
          folio: '502',
          documentType: 'dte_33',
          amountClp: 200_000,
          issuedAt: new Date('2026-12-02T12:00:00Z'),
          effectiveAt: new Date('2026-12-02T12:00:00Z'),
          rawHash: 'sha256:m10-batch-502',
          issuerName: 'Ferretería Ñuñoa Ltda',
        },
        {
          issuerRut: '76086428-5',
          folio: '503',
          documentType: 'dte_33',
          amountClp: 300_000,
          issuedAt: new Date('2026-12-02T12:00:00Z'),
          effectiveAt: new Date('2026-12-02T12:00:00Z'),
          rawHash: 'sha256:m10-batch-503',
          // issuerName omitted -> NULL (backwards compatible)
        },
      ],
    });
    expect(batch.ingestedCount).toBe(2);

    const rpetc = await recordRpetcBatchAtomic(runtimePool, scopeA1, {
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:rpetc-batch-${crypto.randomUUID()}`,
      recordedBy: 'upload:cfo@alfa.cl',
      cessions: [],
    });
    const bank = await ingestBankStatementAndReconcile(runtimePool, scopeA1, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:bank-${crypto.randomUUID()}`,
      recordedBy: 'cli',
      transactions: [],
    });

    const rows = await withTenantTx(runtimePool, scopeA1, async (client) => {
      const names = await client.query<{ folio: string; issuer_name: string | null }>(
        `SELECT o.folio, oi.issuer_name
           FROM obligation_ingestions oi
           JOIN obligations o ON o.tenant_id = oi.tenant_id AND o.legal_entity_id = oi.legal_entity_id AND o.id = oi.obligation_id
          ORDER BY o.folio`,
      );
      const snaps = await client.query<{ id: string; source: string; recorded_by: string | null }>(
        `SELECT id, source, recorded_by FROM source_snapshots ORDER BY recorded_at ASC`,
      );
      return { names: names.rows, snaps: snaps.rows };
    });
    expect(rows.names).toEqual([
      { folio: '501', issuer_name: 'Servicios Logística Sur SpA' },
      { folio: '502', issuer_name: 'Ferretería Ñuñoa Ltda' },
      { folio: '503', issuer_name: null },
    ]);
    expect(rows.snaps.map((s) => s.recorded_by)).toEqual([
      'tesoreria@alfa.cl',
      'upload:cfo@alfa.cl',
      'cli',
    ]);
    expect(rows.snaps.find((s) => s.id === rpetc.snapshotId)?.source).toBe('sii_rpetc');
    expect(rows.snaps.find((s) => s.id === bank.snapshotId)?.source).toBe('bank_feed');

    // FORCE RLS: other tenant and sibling entity see nothing.
    for (const other of [scopeB1, scopeA2]) {
      const count = await withTenantTx(runtimePool, other, async (client) => {
        const r = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM obligation_ingestions WHERE obligation_id = $1`,
          [single.obligationId],
        );
        return Number(r.rows[0]!.n);
      });
      expect(count).toBe(0);
    }

    // Immutability: app_runtime cannot UPDATE/DELETE the new columns.
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`UPDATE obligation_ingestions SET issuer_name = 'forged'`),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`UPDATE source_snapshots SET recorded_by = 'forged'`),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) => client.query(`DELETE FROM source_snapshots`)),
    ).rejects.toThrow(/permission denied/);
  });

  it('loadSemaforo returns exact whole-entity totals across all 4 lights before pagination', async () => {
    const o1 = await seedObligation(scopeA2, '1001', 1_000_000, { issuerName: 'Alfa Servicios SpA' });
    const o2 = await seedObligation(scopeA2, '1002', 2_000_000);
    const o3 = await seedObligation(scopeA2, '1003', 3_000_000);
    const o4 = await seedObligation(scopeA2, '1004', 400_000);
    const o5 = await seedObligation(scopeA2, '1005', 100_000, {
      documentType: 'dte_61',
      issuerRut: '55555555-5',
    });
    const o6 = await seedObligation(scopeA2, '1006', 500_000);

    // Complete RPETC with a cession for folio 1003 -> atomic re-eval to exception.
    await recordRpetcBatchAtomic(runtimePool, scopeA2, {
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:rpetc-a2-${crypto.randomUUID()}`,
      recordedBy: 'upload:tesoreria@beta.cl',
      cessions: [
        {
          issuerRut: '76086428-5',
          documentType: 'dte_33',
          folio: '1003',
          cessionaireRut: '88888888-8',
          cessionaireName: 'Factoring Andes S.A.',
          effectiveAt: new Date(),
        },
      ],
    });

    const a1 = await evaluateAndPersistCession(runtimePool, scopeA2, o1.obligationId);
    const a2 = await evaluateAndPersistCession(runtimePool, scopeA2, o2.obligationId);
    const a4 = await evaluateAndPersistCession(runtimePool, scopeA2, o4.obligationId);
    const a5 = await evaluateAndPersistCession(runtimePool, scopeA2, o5.obligationId);
    expect([a1, a2, a4].map((a) => a.assessment.result)).toEqual(['clean', 'clean', 'clean']);
    expect(a5.assessment.result).toBe('not_applicable');

    await recordDecision(runtimePool, scopeA2, {
      obligationId: o1.obligationId,
      expectedAssessmentId: a1.id,
      actorId: 'user-cfo',
      action: 'approve_for_payment',
      idempotencyKey: `m10-approve-${o1.obligationId}`,
      rationale: 'M10 semáforo verde/lista',
    });
    await recordDecision(runtimePool, scopeA2, {
      obligationId: o4.obligationId,
      expectedAssessmentId: a4.id,
      actorId: 'user-cfo',
      action: 'hold_payment',
      idempotencyKey: `m10-hold-${o4.obligationId}`,
      rationale: 'M10 retenida',
    });

    const full = await loadSemaforo(runtimePool, scopeA2);
    const byId = new Map(full.items.map((i) => [i.obligationId, i]));
    expect(byId.get(o1.obligationId)?.readiness).toMatchObject({ light: 'verde', state: 'lista', exportable: true });
    expect(byId.get(o1.obligationId)?.issuerName).toBe('Alfa Servicios SpA');
    expect(byId.get(o1.obligationId)?.cessionAssessmentId).toBe(a1.id);
    expect(byId.get(o2.obligationId)?.readiness).toMatchObject({ light: 'verde', state: 'por_aprobar', exportable: false });
    expect(byId.get(o3.obligationId)?.readiness).toMatchObject({ light: 'rojo', state: 'cedida', exportable: false });
    expect(byId.get(o4.obligationId)?.readiness).toMatchObject({ light: 'amarillo', state: 'retenida' });
    expect(byId.get(o5.obligationId)?.readiness).toMatchObject({ light: 'gris', state: 'no_aplica' });
    expect(byId.get(o6.obligationId)?.readiness).toMatchObject({ light: 'amarillo', state: 'sin_verificar' });

    expect(full.summary.totalCount).toBe(6);
    expect(full.summary.byLight).toEqual({
      verde: { count: 2, netClp: 3_000_000, outstandingClp: 3_000_000 },
      amarillo: { count: 2, netClp: 900_000, outstandingClp: 900_000 },
      rojo: { count: 1, netClp: 3_000_000, outstandingClp: 3_000_000 },
      gris: { count: 1, netClp: 0, outstandingClp: 0 },
    });
    expect(full.summary.approvedReadyCount).toBe(1);
    expect(full.summary.approvedReadyClp).toBe(1_000_000);
    expect(full.summary.pendingApprovalCount).toBe(1);
    expect(full.items.map((i) => i.readiness.light)).toEqual([
      'rojo',
      'amarillo',
      'amarillo',
      'verde',
      'verde',
      'gris',
    ]);
    expect(full.coverage.sii_rpetc).toMatchObject({
      status: 'complete',
      fresh: true,
      recordedBy: 'upload:tesoreria@beta.cl',
    });
    expect(full.coverage.bank_feed).toBeNull();
    expect(full.evaluatedAt).toBeInstanceOf(Date);

    // Pagination never changes whole-entity totals.
    const page1 = await loadSemaforo(runtimePool, scopeA2, { light: 'verde', limit: 1 });
    const page2 = await loadSemaforo(runtimePool, scopeA2, { light: 'verde', limit: 1, offset: 1 });
    expect(page1.totalFiltered).toBe(2);
    expect(page1.items).toHaveLength(1);
    expect(page2.items).toHaveLength(1);
    expect(page1.items[0]!.obligationId).not.toBe(page2.items[0]!.obligationId);
    expect(page1.summary).toEqual(full.summary);
    expect(page1.filter).toEqual({ light: 'verde', limit: 1, offset: 0 });

    // Filtered fact loading inside a caller transaction.
    const filtered = await withTenantTx(runtimePool, scopeA2, (client) =>
      loadReadinessFactsInTx(client, scopeA2, { obligationIds: [o3.obligationId] }),
    );
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]!.facts.confirmedCessionEvidenceCount).toBe(1);

    // A clean verdict from before files had to state their dates is not green.
    const undated = await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:undated-${crypto.randomUUID()}`,
    });
    const legacyId = crypto.randomUUID();
    await withTenantTx(
      runtimePool,
      scopeA2,
      async (client) => {
        await client.query(
          `INSERT INTO assessments
             (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at, recorded_at)
           VALUES ($1, $2, $3, $4, 'cl.sii.rpetc_cession', 'clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT', 'legacy', now() + interval '1 day', now(), clock_timestamp())`,
          [scopeA2.tenantId, scopeA2.legalEntityId, legacyId, o2.obligationId],
        );
        await client.query(
          `INSERT INTO assessment_evidence (tenant_id, legal_entity_id, assessment_id, source_snapshot_id)
           VALUES ($1, $2, $3, $4)`,
          [scopeA2.tenantId, scopeA2.legalEntityId, legacyId, undated.id],
        );
      },
      { serializeEntityWrites: true },
    );
    const afterLegacy = await loadSemaforo(runtimePool, scopeA2);
    expect(afterLegacy.items.find((i) => i.obligationId === o2.obligationId)).toMatchObject({
      cessionAssessmentId: legacyId,
      cessionReasonCode: 'RPETC_PERIOD_NOT_COVERED',
      readiness: { light: 'amarillo', exportable: false },
    });

    // FORCE RLS: sibling entity and other tenant never see A2's obligations.
    const other = await loadSemaforo(runtimePool, scopeB1);
    expect(other.summary.totalCount).toBe(0);
    const sibling = await loadSemaforo(runtimePool, scopeA1);
    expect(sibling.items.some((i) => byId.has(i.obligationId))).toBe(false);
  });

  it('paid invoice stays pagada after a later partial cartola; overlapping cartolas dedup while two genuine identical payments survive', async () => {
    await freshRpetc(scopeA3);
    const paid = await seedObligation(scopeA3, '7001', 1_190_000, { issuerRut: '76555444-6' });
    const twice = await seedObligation(scopeA3, '8001', 500_000, { issuerRut: '77888999-2' });
    for (const o of [paid, twice]) {
      const ass = await evaluateAndPersistCession(runtimePool, scopeA3, o.obligationId);
      expect(ass.assessment.result).toBe('clean');
      await recordDecision(runtimePool, scopeA3, {
        obligationId: o.obligationId,
        expectedAssessmentId: ass.id,
        actorId: 'user-cfo',
        action: 'approve_for_payment',
        idempotencyKey: `m10-a3-approve-${o.obligationId}`,
        rationale: 'approve',
      });
    }

    const lineX = '2026-12-10;Transferencia a Otro;-77000';
    const linePaid = '2026-12-11;Pago Factura Folio 7001 76555444-6;-1190000';
    const lineDup = '2026-12-12;Pago Factura Folio 8001 77888999-2;-500000';
    const txFor = (rowIndex: number, rawLine: string) => {
      const fitId = syntheticFitId(rowIndex, rawLine);
      const [date, description, amount] = rawLine.split(';') as [string, string, string];
      const folio = /Folio (\d+)/.exec(description)?.[1] ?? null;
      const rut = /(\d{7,8}-[\dK])/.exec(description)?.[1] ?? null;
      return {
        id: fitId,
        fitId,
        rawHash: sha256Hex(rawLine),
        direction: 'outflow' as const,
        amountClp: Math.abs(Number(amount)),
        postedAt: new Date(`${date}T15:00:00Z`),
        counterpartyRut: rut,
        description,
        referenceFolio: folio,
      };
    };

    // Statement 1 (complete): pays 7001 exactly.
    const s1 = await ingestBankStatementAndReconcile(runtimePool, scopeA3, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:s1-${crypto.randomUUID()}`,
      transactions: [txFor(0, lineX), txFor(1, linePaid)],
    });
    expect(s1.insertedEvidenceCount).toBe(1);
    let sem = await loadSemaforo(runtimePool, scopeA3);
    let byId = new Map(sem.items.map((i) => [i.obligationId, i.readiness]));
    expect(byId.get(paid.obligationId)).toMatchObject({ light: 'gris', state: 'pagada', exportable: false, outstandingClp: 0 });

    // Statement 2 (PARTIAL, overlapping): same movement at a different row index -> new synthetic FITID.
    const s2 = await ingestBankStatementAndReconcile(runtimePool, scopeA3, {
      status: 'partial',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:s2-${crypto.randomUUID()}`,
      transactions: [txFor(0, linePaid)],
    });
    expect(s2.insertedEvidenceCount).toBe(0);
    expect(s2.deduplicatedEvidenceCount).toBe(1);
    const paidC2 = s2.assessments.find((a) => a.obligationId === paid.obligationId)!.assessment;
    expect(paidC2.reasonCode).not.toBe('DUPLICATE_PAYMENT_DETECTED');
    expect(paidC2.result).toBe('missing_evidence');
    sem = await loadSemaforo(runtimePool, scopeA3);
    byId = new Map(sem.items.map((i) => [i.obligationId, i.readiness]));
    // Still paid: derived from bank_tx evidence, immune to the partial C2 verdict.
    expect(byId.get(paid.obligationId)).toMatchObject({ light: 'gris', state: 'pagada', paidClp: 1_190_000 });
    expect(sem.coverage.bank_feed).toMatchObject({ status: 'partial', fresh: false });

    // Statement 3 (complete): TWO genuine identical payments for 8001 in the same cartola.
    const s3 = await ingestBankStatementAndReconcile(runtimePool, scopeA3, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:s3-${crypto.randomUUID()}`,
      transactions: [txFor(0, linePaid), txFor(1, lineDup), txFor(2, lineDup)],
    });
    const twiceInserted = await withTenantTx(runtimePool, scopeA3, async (client) => {
      const r = await client.query<{ obligation_id: string; n: string }>(
        `SELECT obligation_id, count(*)::text AS n FROM evidence WHERE kind = 'bank_tx' GROUP BY obligation_id`,
      );
      return new Map(r.rows.map((row) => [row.obligation_id, Number(row.n)]));
    });
    expect(twiceInserted.get(paid.obligationId)).toBe(1);
    expect(twiceInserted.get(twice.obligationId)).toBe(2);
    expect(s3.assessments.find((a) => a.obligationId === twice.obligationId)!.assessment.reasonCode).toBe(
      'DUPLICATE_PAYMENT_DETECTED',
    );

    // Statement 4 (complete, overlapping, rows shifted): nothing new is inserted.
    const s4 = await ingestBankStatementAndReconcile(runtimePool, scopeA3, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:s4-${crypto.randomUUID()}`,
      transactions: [txFor(0, lineX), txFor(1, linePaid), txFor(2, lineDup), txFor(3, lineDup)],
    });
    expect(s4.insertedEvidenceCount).toBe(0);
    expect(s4.deduplicatedEvidenceCount).toBe(3);
    const afterS4 = await withTenantTx(runtimePool, scopeA3, async (client) => {
      const r = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM evidence WHERE kind = 'bank_tx'`,
      );
      return Number(r.rows[0]!.n);
    });
    expect(afterS4).toBe(3);

    sem = await loadSemaforo(runtimePool, scopeA3);
    byId = new Map(sem.items.map((i) => [i.obligationId, i.readiness]));
    expect(byId.get(paid.obligationId)).toMatchObject({ light: 'gris', state: 'pagada' });
    expect(byId.get(twice.obligationId)).toMatchObject({ light: 'rojo', state: 'duplicada', exportable: false });
    expect(sem.summary.approvedReadyCount).toBe(0);
  });

  it('getPaymentBatch returns header + enriched sorted items, en_nomina in the Semáforo, and null across tenants', async () => {
    const scope = scopeA1;
    const o = await seedObligation(scope, '9001', 2_500_000, { issuerName: 'Nómina Proveedor SpA' });
    const o2 = await seedObligation(scope, '9002', 700_000, { issuerName: 'Segundo Proveedor Ltda' });
    const ass = await evaluateAndPersistCession(runtimePool, scope, o.obligationId);
    const ass2 = await evaluateAndPersistCession(runtimePool, scope, o2.obligationId);
    const dec = await recordDecision(runtimePool, scope, {
      obligationId: o.obligationId,
      expectedAssessmentId: ass.id,
      actorId: 'user-cfo',
      action: 'approve_for_payment',
      idempotencyKey: `m10-batch-approve-${o.obligationId}`,
      rationale: 'batch',
    });
    const dec2 = await recordDecision(runtimePool, scope, {
      obligationId: o2.obligationId,
      expectedAssessmentId: ass2.id,
      actorId: 'user-cfo',
      action: 'approve_for_payment',
      idempotencyKey: `m10-batch-approve-${o2.obligationId}`,
      rationale: 'batch',
    });

    const csvSha = sha256Hex('m10-csv');
    const recorded = await withTenantTx(
      runtimePool,
      scope,
      (client) =>
        recordPaymentBatch(client, scope, {
          idempotencyKey: `m10-batch-${crypto.randomUUID()}`,
          bankFormat: 'cotejo_csv_v1',
          csvSha256: csvSha,
          exportedByUserId: 'user-cfo',
          exportedByEmail: 'cfo@alfa.cl',
          items: [
            {
              obligationId: o2.obligationId,
              decisionId: dec2.id,
              assessmentId: ass2.id,
              grossAmountClp: 700_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 700_000,
            },
            {
              obligationId: o.obligationId,
              decisionId: dec.id,
              assessmentId: ass.id,
              grossAmountClp: 2_500_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 2_500_000,
            },
          ],
        }),
      { serializeEntityWrites: true },
    );

    const detail = await getPaymentBatch(runtimePool, scope, recorded.id);
    expect(detail).not.toBeNull();
    expect(detail!).toMatchObject({
      id: recorded.id,
      rowCount: 2,
      totalAmountClp: 3_200_000,
      csvSha256: csvSha,
      bankFormat: 'cotejo_csv_v1',
      exportedByEmail: 'cfo@alfa.cl',
    });
    const sortedIds = [o.obligationId, o2.obligationId].sort();
    expect(detail!.items.map((i) => i.obligationId)).toEqual(sortedIds);
    const item = detail!.items.find((i) => i.obligationId === o.obligationId)!;
    expect(item).toMatchObject({
      issuerRut: '76086428-5',
      issuerName: 'Nómina Proveedor SpA',
      folio: '9001',
      documentType: 'dte_33',
      grossAmountClp: 2_500_000,
      creditNoteDeductionClp: 0,
      netAmountClp: 2_500_000,
      decisionId: dec.id,
      assessmentId: ass.id,
      assessmentResult: 'clean',
    });
    expect(item.assessmentCleanValidUntil).toBe(ass.assessment.cleanValidUntil!.toISOString());

    const sem = await loadSemaforo(runtimePool, scope);
    const exported = sem.items.find((i) => i.obligationId === o.obligationId)!;
    expect(exported.readiness).toMatchObject({ light: 'gris', state: 'en_nomina', exportable: false });
    expect(exported.latestBatchId).toBe(recorded.id);

    expect(await getPaymentBatch(runtimePool, scopeB1, recorded.id)).toBeNull();
    expect(await getPaymentBatch(runtimePool, scopeA2, recorded.id)).toBeNull();
    expect(await getPaymentBatch(runtimePool, scope, 'not-a-uuid')).toBeNull();
    expect(await getPaymentBatch(runtimePool, scope, crypto.randomUUID())).toBeNull();
  });

  it('016_unmatched_bank_outflows enforces FORCE RLS, append-only grants, statement-before-purchases rematching, ambiguous payment holds, unlinked CN holds, and live partial RPETC invalidation', async () => {
    // 1. Migration 016 grants & FORCE RLS
    const privs = await adminPool.query<Record<string, boolean>>(
      `SELECT
         has_table_privilege('app_runtime', 'public.unmatched_bank_outflows', 'SELECT') AS app_select,
         has_table_privilege('app_runtime', 'public.unmatched_bank_outflows', 'INSERT') AS app_insert,
         has_table_privilege('app_runtime', 'public.unmatched_bank_outflows', 'UPDATE') AS app_update,
         has_table_privilege('app_runtime', 'public.unmatched_bank_outflows', 'DELETE') AS app_delete,
         has_table_privilege('dispatcher_role', 'public.unmatched_bank_outflows', 'SELECT') AS disp_select`,
    );
    expect(privs.rows[0]).toEqual({
      app_select: true,
      app_insert: true,
      app_update: false,
      app_delete: false,
      disp_select: false,
    });
    const rls = await adminPool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relname = 'unmatched_bank_outflows' AND relnamespace = 'public'::regnamespace`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    // Create a clean entity for this test
    const entityA4 = crypto.randomUUID();
    const scopeA4 = { tenantId: tenantA, legalEntityId: entityA4 };
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'M10 Entity A4 SpA', 'CL')`,
      [tenantA, entityA4],
    );

    // 2. Statement BEFORE purchases: outflow for folio 905 arrives first, then purchase 905 arrives -> pagada
    await ingestBankStatementAndReconcile(runtimePool, scopeA4, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:pre-bank-${crypto.randomUUID()}`,
      transactions: [
        {
          id: 'fit-pre-905',
          fitId: 'fit-pre-905',
          direction: 'outflow',
          amountClp: 1_000_000,
          postedAt: new Date('2026-12-02T12:00:00Z'),
          counterpartyRut: '66666666-6',
          description: 'Pago Factura Folio 905',
          referenceFolio: '905',
        },
      ],
    });
    await freshRpetc(scopeA4);
    const inv905 = await seedObligation(scopeA4, '905', 1_000_000, { issuerRut: '66666666-6' });
    await evaluateAndPersistCession(runtimePool, scopeA4, inv905.obligationId);
    let sem = await loadSemaforo(runtimePool, scopeA4);
    expect(sem.items.find((i) => i.obligationId === inv905.obligationId)?.readiness).toMatchObject({
      light: 'gris',
      state: 'pagada',
      exportable: false,
    });

    // 3. Ambiguous payment holds both candidate invoices until a human assigns it
    const amb1 = await seedObligation(scopeA4, '9101', 1_000_000, { issuerRut: '44444444-4' });
    const amb2 = await seedObligation(scopeA4, '9102', 1_000_000, { issuerRut: '44444444-4' });
    const ambAss1 = await evaluateAndPersistCession(runtimePool, scopeA4, amb1.obligationId);
    await evaluateAndPersistCession(runtimePool, scopeA4, amb2.obligationId);

    await ingestBankStatementAndReconcile(runtimePool, scopeA4, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:amb-bank-${crypto.randomUUID()}`,
      transactions: [
        {
          id: 'fit-amb-no-folio',
          fitId: 'fit-amb-no-folio',
          direction: 'outflow',
          amountClp: 1_000_000,
          postedAt: new Date('2026-12-03T12:00:00Z'),
          counterpartyRut: '44444444-4',
          description: 'Transferencia proveedor sin folio',
          referenceFolio: null,
        },
      ],
    });

    sem = await loadSemaforo(runtimePool, scopeA4);
    for (const id of [amb1.obligationId, amb2.obligationId]) {
      expect(sem.items.find((i) => i.obligationId === id)?.readiness).toMatchObject({
        light: 'amarillo',
        state: 'retenida',
        exportable: false,
        blockers: ['AMBIGUOUS_BANK_PAYMENT'],
      });
    }
    await expect(
      recordDecision(runtimePool, scopeA4, {
        obligationId: amb1.obligationId,
        expectedAssessmentId: ambAss1.id,
        actorId: 'user-cfo',
        action: 'approve_for_payment',
        idempotencyKey: `amb-block-${amb1.obligationId}`,
        rationale: 'must be refused while ambiguous',
      }),
    ).rejects.toThrow(/APPROVAL_BLOCKED:AMBIGUOUS_BANK_PAYMENT/);

    // Once a human assigns the outflow to amb1, amb1 becomes pagada and amb2 is released to verde/por_aprobar.
    const pendingRow = await withTenantTx(runtimePool, scopeA4, (client) =>
      client.query<{ id: string }>(`SELECT id FROM unmatched_bank_outflows WHERE fit_id = 'fit-amb-no-folio'`),
    );
    await assignUnmatchedBankOutflow(runtimePool, scopeA4, {
      unmatchedOutflowId: pendingRow.rows[0]!.id,
      obligationId: amb1.obligationId,
    });
    sem = await loadSemaforo(runtimePool, scopeA4);
    expect(sem.items.find((i) => i.obligationId === amb1.obligationId)?.readiness).toMatchObject({
      light: 'gris',
      state: 'pagada',
    });
    expect(sem.items.find((i) => i.obligationId === amb2.obligationId)?.readiness).toMatchObject({
      light: 'verde',
      state: 'por_aprobar',
    });

    // 4. Unlinked dte_61 credit note from same supplier holds invoices until linked
    const inv903 = await seedObligation(scopeA4, '903', 1_000_000, { issuerRut: '33333333-3' });
    const inv903Peer = await seedObligation(scopeA4, '9032', 500_000, { issuerRut: '33333333-3' });
    const cn903 = await seedObligation(scopeA4, '6903', 1_000_000, {
      documentType: 'dte_61',
      issuerRut: '33333333-3',
    });
    const ass903 = await evaluateAndPersistCession(runtimePool, scopeA4, inv903.obligationId);
    await evaluateAndPersistCession(runtimePool, scopeA4, inv903Peer.obligationId);

    sem = await loadSemaforo(runtimePool, scopeA4);
    expect(sem.items.find((i) => i.obligationId === inv903.obligationId)?.readiness).toMatchObject({
      light: 'amarillo',
      state: 'retenida',
      blockers: ['UNLINKED_CREDIT_NOTE'],
    });
    await expect(
      recordDecision(runtimePool, scopeA4, {
        obligationId: inv903.obligationId,
        expectedAssessmentId: ass903.id,
        actorId: 'user-cfo',
        action: 'approve_for_payment',
        idempotencyKey: `unlinked-cn-${inv903.obligationId}`,
        rationale: 'must be refused while CN unlinked',
      }),
    ).rejects.toThrow(/APPROVAL_BLOCKED:UNLINKED_CREDIT_NOTE/);

    await linkCreditNoteToObligation(runtimePool, scopeA4, {
      creditNoteObligationId: cn903.obligationId,
      targetObligationId: inv903.obligationId,
    });
    sem = await loadSemaforo(runtimePool, scopeA4);
    expect(sem.items.find((i) => i.obligationId === inv903.obligationId)?.readiness).toMatchObject({
      light: 'gris',
      state: 'sin_saldo',
    });
    expect(sem.items.find((i) => i.obligationId === inv903Peer.obligationId)?.readiness).toMatchObject({
      light: 'verde',
      state: 'por_aprobar',
    });

    // 5. A newer partial RPETC snapshot immediately invalidates previously clean verdicts in readiness & approval
    const assPeer = await evaluateAndPersistCession(runtimePool, scopeA4, inv903Peer.obligationId);
    expect(assPeer.assessment.result).toBe('clean');
    await recordSourceSnapshot(runtimePool, scopeA4, {
      source: 'sii_rpetc',
      status: 'partial',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + DAY_MS),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + DAY_MS),
      payloadSha256: `sha256:partial-rpetc-${crypto.randomUUID()}`,
    });
    sem = await loadSemaforo(runtimePool, scopeA4);
    expect(sem.items.find((i) => i.obligationId === inv903Peer.obligationId)?.readiness).toMatchObject({
      light: 'amarillo',
      state: 'sin_verificar',
      exportable: false,
    });
    await expect(
      recordDecision(runtimePool, scopeA4, {
        obligationId: inv903Peer.obligationId,
        expectedAssessmentId: assPeer.id,
        actorId: 'user-cfo',
        action: 'approve_for_payment',
        idempotencyKey: `partial-rpetc-block-${inv903Peer.obligationId}`,
        rationale: 'must fail when newer partial RPETC snapshot exists',
      }),
    ).rejects.toThrow(/APPROVAL_REQUIRES_FRESH_CLEAN/);
  });
});
