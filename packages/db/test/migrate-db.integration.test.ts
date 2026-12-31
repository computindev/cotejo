import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { assertRuntimeRole, createPool, withTenantTx, type TenantScope } from '../src/client.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, '../../../scripts/migrate-db.mjs');
const SQL_DIR = path.resolve(__dirname, '../sql');
const files = fs.readdirSync(SQL_DIR).filter((name) => name.endsWith('.sql')).sort();
const sqlOf = (name: string) => fs.readFileSync(path.join(SQL_DIR, name), 'utf8');

const MIGRATION_TABLES = {
  '014_scoped_permissions.sql': [
    'scoped_permissions',
    'scoped_permission_events',
    'permission_deliveries',
    'permission_delivery_events',
  ],
  '016_unmatched_bank_outflows.sql': ['unmatched_bank_outflows'],
  '017_approval_version_binding.sql': [
    'payees',
    'payee_accounts',
    'payee_account_events',
    'approval_step_up_challenges',
    'approval_bindings',
    'approval_binding_events',
  ],
  '018_batch_revalidation_and_receipts.sql': [
    'payment_batch_receipts',
    'payment_batch_lifecycle_events',
    'payment_batch_alerts',
    'payment_batch_proposals',
    'payment_batch_proposal_events',
  ],
  '019_batch_bank_reconciliation.sql': [
    'bank_statement_movements',
    'reconciliation_allocations',
    'reconciliation_runs',
  ],
  '020_multicompany_firm_isolation.sql': [
    'entity_invitations',
    'entity_invitation_events',
    'routine_templates',
    'entity_sync_heartbeats',
    'external_notice_dispatches',
  ],
  '20261229120000_reconciliation_unification_and_rcv_reading.sql': [
    'bank_payment_reviews',
    'bank_payment_dismissals',
  ],
  '20261230150000_bank_movement_account_claims.sql': [
    'bank_movement_account_claims',
  ],
} as const;
type Migration = keyof typeof MIGRATION_TABLES;
const ALL_LEDGER_TABLES = Object.values(MIGRATION_TABLES).flat();

describe('db:migrate on a database that initdb left unfinished (PG17)', () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** A throwaway database holding every migration before `file`, then only what `last` runs. */
  async function initdbStoppedAt(file: string, last: string) {
    const name = `cotejo_migrate_${crypto.randomUUID().replaceAll('-', '')}`;
    const server = new pg.Client({ connectionString: ADMIN_URL });
    await server.connect();
    cleanups.push(() => server.end());
    const quoted = server.escapeIdentifier(name);
    await server.query('CREATE DATABASE ' + quoted);
    cleanups.push(() => server.query('DROP DATABASE ' + quoted + ' WITH (FORCE)'));
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    cleanups.push(() => db.end());

    const runtimeUrl = new URL(RUNTIME_URL);
    runtimeUrl.hostname = url.hostname;
    runtimeUrl.port = url.port;
    runtimeUrl.pathname = `/${name}`;
    const runtimePool = createPool(runtimeUrl.href);
    cleanups.push(() => runtimePool.end());

    for (const earlier of files.filter((each) => each < file)) await db.query(sqlOf(earlier));
    await db.query(last);

    // Only these variables: a role password in the environment would be changed for the whole server.
    const env = { PATH: process.env.PATH, DATABASE_ADMIN_URL: url.href };
    const migrate = () =>
      new Promise<{ code: number; output: string }>((resolve) => {
        execFile(process.execPath, [SCRIPT], { env }, (error, stdout, stderr) =>
          resolve({ code: error ? 1 : 0, output: stdout + stderr }),
        );
      });
    const recorded = async () =>
      (await db.query<{ filename: string }>('SELECT filename FROM schema_migrations ORDER BY 1')).rows.map(
        (row) => row.filename,
      );
    return { db, runtimePool, migrate, recorded };
  }

  /**
   * Proves against the migrated throwaway DB that a non-superuser `app_runtime` session inside
   * `withTenantTx` can INSERT/SELECT its own tenant's rows, cannot read or write another tenant's
   * rows (FORCE RLS), and cannot UPDATE or DELETE any append-only ledger row (42501).
   */
  async function verifyRuntimeLedgerBehavior(db: pg.Client, runtimePool: pg.Pool) {
    await assertRuntimeRole(runtimePool, 'app_runtime');

    const scopeA: TenantScope = { tenantId: crypto.randomUUID(), legalEntityId: crypto.randomUUID() };
    const scopeB: TenantScope = { tenantId: crypto.randomUUID(), legalEntityId: crypto.randomUUID() };
    for (const [scope, label] of [
      [scopeA, 'Tenant A'],
      [scopeB, 'Tenant B'],
    ] as const) {
      await db.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [scope.tenantId, label]);
      await db.query(
        `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code) VALUES ($1, $2, $3, 'CL')`,
        [scope.tenantId, scope.legalEntityId, `${label} SpA`],
      );
    }

    const expectPgCode = async (
      scope: TenantScope,
      sql: string,
      params: unknown[],
      expectedCode: string,
    ) => {
      let caught: { code?: string } | undefined;
      try {
        await withTenantTx(runtimePool, scope, (client) => client.query(sql, params));
      } catch (err) {
        caught = err as { code?: string };
      }
      expect(caught?.code, `${sql} should fail with ${expectedCode}`).toBe(expectedCode);
    };

    const snapshotId = crypto.randomUUID();
    const sha = 'a'.repeat(64);
    const now = new Date('2026-11-15T12:00:00Z');
    const validUntil = new Date('2026-11-16T12:00:00Z');

    // 019 currency CHECK enforced at runtime, and valid CLP snapshot succeeds under scopeA.
    await expectPgCode(
      scopeA,
      `INSERT INTO source_snapshots
         (tenant_id, legal_entity_id, id, source, status, effective_at, valid_until, payload_sha256, currency)
       VALUES ($1, $2, $3, 'bank_feed', 'complete', $4, $5, $6, 'bad!')`,
      [scopeA.tenantId, scopeA.legalEntityId, crypto.randomUUID(), now, validUntil, sha],
      '23514',
    );
    await withTenantTx(runtimePool, scopeA, (client) =>
      client.query(
        `INSERT INTO source_snapshots
           (tenant_id, legal_entity_id, id, source, status, effective_at, valid_until, payload_sha256, currency)
         VALUES ($1, $2, $3, 'bank_feed', 'complete', $4, $5, $6, 'CLP')`,
        [scopeA.tenantId, scopeA.legalEntityId, snapshotId, now, validUntil, sha],
      ),
    );

    // Insert one row in a representative ledger table from each migration 014–020 as app_runtime.
    const ids = {
      scoped_permissions: crypto.randomUUID(),
      unmatched_bank_outflows: crypto.randomUUID(),
      payees: crypto.randomUUID(),
      payment_batch_proposals: crypto.randomUUID(),
      reconciliation_runs: crypto.randomUUID(),
      entity_sync_heartbeats: crypto.randomUUID(),
    };
    const revA = `batch_${'b'.repeat(64)}`;
    const revB = `batch_${'c'.repeat(64)}`;
    const oblId = crypto.randomUUID();

    const inserts: Array<{ table: keyof typeof ids; sql: string; params: unknown[] }> = [
      {
        table: 'scoped_permissions',
        sql: `INSERT INTO scoped_permissions
                (id, tenant_id, legal_entity_id, entity_rut, subject_person_id, application_id,
                 device_id, environment, purpose, operations, allowed_fields, granted_by_actor_id,
                 valid_from, valid_until)
              VALUES ($1, $2, $3, '76111222-8', 'subj-1', 'app-1', 'dev-1', 'local',
                      'review_obligations', ARRAY['start_review']::text[], ARRAY['status']::text[],
                      'owner-1', $4, $5)`,
        params: [ids.scoped_permissions, scopeA.tenantId, scopeA.legalEntityId, now, validUntil],
      },
      {
        table: 'unmatched_bank_outflows',
        sql: `INSERT INTO unmatched_bank_outflows
                (tenant_id, legal_entity_id, id, source_snapshot_id, fit_id, amount_clp, posted_at)
              VALUES ($1, $2, $3, $4, 'fit-1', 100000, $5)`,
        params: [scopeA.tenantId, scopeA.legalEntityId, ids.unmatched_bank_outflows, snapshotId, now],
      },
      {
        table: 'payees',
        sql: `INSERT INTO payees
                (id, tenant_id, legal_entity_id, issuer_rut, legal_name, provenance_source,
                 provenance_ref, created_by_actor_id)
              VALUES ($1, $2, $3, '76086428-5', 'Proveedor Test SpA', 'sii_registry', 'ref-1', 'cfo-1')`,
        params: [ids.payees, scopeA.tenantId, scopeA.legalEntityId],
      },
      {
        table: 'payment_batch_proposals',
        sql: `INSERT INTO payment_batch_proposals
                (id, tenant_id, legal_entity_id, previous_batch_revision_id, proposed_batch_revision_id,
                 bank_format, requested_obligation_ids, proposed_obligation_ids, excluded_obligation_ids,
                 proposed_row_count, proposed_total_amount_clp, blocking_causes, created_by_actor_id)
              VALUES ($1, $2, $3, $4, $5, 'bci_csv', ARRAY[$6::uuid], ARRAY[$6::uuid], ARRAY[$6::uuid],
                      1, 500000, '[]'::jsonb, 'cfo-1')`,
        params: [ids.payment_batch_proposals, scopeA.tenantId, scopeA.legalEntityId, revA, revB, oblId],
      },
      {
        table: 'reconciliation_runs',
        sql: `INSERT INTO reconciliation_runs
                (tenant_id, legal_entity_id, id, source_snapshot_id, trigger_kind, inserted_movements,
                 deduplicated_movements, auto_allocations_count, ambiguous_holds_count, control_totals, actor_id)
              VALUES ($1, $2, $3, $4, 'statement_import', 0, 0, 0, 0, '{}'::jsonb, 'cfo-1')`,
        params: [scopeA.tenantId, scopeA.legalEntityId, ids.reconciliation_runs, snapshotId],
      },
      {
        table: 'entity_sync_heartbeats',
        sql: `INSERT INTO entity_sync_heartbeats
                (id, tenant_id, legal_entity_id, device_id, device_state, reported_by_actor_id)
              VALUES ($1, $2, $3, 'dev-1', 'online', 'cfo-1')`,
        params: [ids.entity_sync_heartbeats, scopeA.tenantId, scopeA.legalEntityId],
      },
    ];

    for (const { table, sql, params } of inserts) {
      // Cross-tenant INSERT under scopeB using scopeA's IDs must fail with RLS violation (42501).
      await expectPgCode(scopeB, sql, params, '42501');

      // Scoped INSERT under scopeA succeeds.
      await withTenantTx(runtimePool, scopeA, (client) => client.query(sql, params));

      // Scoped SELECT under scopeA sees its row; scopeB sees 0 rows.
      const ownCount = await withTenantTx(runtimePool, scopeA, async (client) => {
        const res = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} WHERE id = $1`,
          [ids[table]],
        );
        return res.rows[0]!.n;
      });
      expect(ownCount, `${table}: scopeA read`).toBe(1);

      const crossCount = await withTenantTx(runtimePool, scopeB, async (client) => {
        const res = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} WHERE id = $1`,
          [ids[table]],
        );
        return res.rows[0]!.n;
      });
      expect(crossCount, `${table}: scopeB cross-tenant read`).toBe(0);

      // Append-only: UPDATE and DELETE must be denied (42501) even for the owning tenant.
      await expectPgCode(
        scopeA,
        `UPDATE ${table} SET recorded_at = clock_timestamp() WHERE id = $1`,
        [ids[table]],
        '42501',
      );
      await expectPgCode(scopeA, `DELETE FROM ${table} WHERE id = $1`, [ids[table]], '42501');
    }

    // Also verify source_snapshots cross-tenant isolation and append-only enforcement at runtime.
    const snapCross = await withTenantTx(runtimePool, scopeB, async (client) => {
      const res = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM source_snapshots WHERE id = $1',
        [snapshotId],
      );
      return res.rows[0]!.n;
    });
    expect(snapCross, 'source_snapshots: scopeB cross-tenant read').toBe(0);
    await expectPgCode(
      scopeA,
      `UPDATE source_snapshots SET currency = 'USD' WHERE id = $1`,
      [snapshotId],
      '42501',
    );
    await expectPgCode(scopeA, 'DELETE FROM source_snapshots WHERE id = $1', [snapshotId], '42501');
  }

  const createTablesOnly = (file: Migration) =>
    sqlOf(file).split(`ALTER TABLE ${MIGRATION_TABLES[file][0]} ENABLE`)[0]!;

  it.each(Object.keys(MIGRATION_TABLES) as Migration[])(
    '%s: tables without safeguards are completed, never baselined',
    async (file) => {
      const { db, runtimePool, migrate, recorded } = await initdbStoppedAt(file, createTablesOnly(file));
      expect(await migrate()).toMatchObject({ code: 0 });
      expect(await recorded()).toEqual(files);
      for (const table of ALL_LEDGER_TABLES) {
        const { rows } = await db.query(
          `SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced,
                  (SELECT array_agg(policyname::text) FROM pg_policies WHERE tablename = relname) AS policies,
                  array(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
                         WHERE has_table_privilege('app_runtime', oid, p)) AS granted
             FROM pg_class WHERE oid = $1::regclass`,
          [table],
        );
        expect.soft(rows, table).toEqual([
          { enabled: true, forced: true, policies: [`${table}_rls_app_runtime`], granted: ['SELECT', 'INSERT'] },
        ]);
      }
      await verifyRuntimeLedgerBehavior(db, runtimePool);
      expect((await migrate()).output).toContain(`0 applied, 0 baselined, ${files.length} skipped`);
    },
  );

  it.each([
    [
      'wide-open replacement policy',
      (table: string) =>
        `CREATE POLICY ${table}_rls_app_runtime ON ${table} FOR ALL TO app_runtime USING (true) WITH CHECK (true)`,
    ],
    [
      'extra permissive policy',
      (table: string) => `CREATE POLICY extra ON ${table} FOR SELECT TO app_runtime USING (true)`,
    ],
  ])('refuses, and does not record, a migration whose table has a %s', async (_label, damage) => {
    for (const [file, tables] of Object.entries(MIGRATION_TABLES) as [Migration, readonly string[]][]) {
      const table = tables[0]!;
      const { migrate, recorded } = await initdbStoppedAt(file, `${createTablesOnly(file)}; ${damage(table)}`);
      const { code, output } = await migrate();
      expect.soft(code, file).toBe(1);
      expect.soft(output).toContain(table);
      expect.soft(output).toContain('tenant policy');
      expect.soft(await recorded()).toEqual(files.filter((each) => each < file));
    }
  });

  it.each([
    ['column UPDATE grant', 'GRANT UPDATE (tenant_id) ON unmatched_bank_outflows TO app_runtime'],
    ['DELETE grant', 'GRANT DELETE ON unmatched_bank_outflows TO app_runtime'],
  ])('refuses, and does not record, 016 when unmatched_bank_outflows already has a %s', async (_label, damage) => {
    const file: Migration = '016_unmatched_bank_outflows.sql';
    const { migrate, recorded } = await initdbStoppedAt(file, `${createTablesOnly(file)}; ${damage}`);
    const { code, output } = await migrate();
    expect(code).toBe(1);
    expect(output).toContain('unmatched_bank_outflows');
    expect(output).toContain('append-only grants');
    expect(await recorded()).toEqual(files.filter((each) => each < file));
  });

  it('refuses, and does not record, 019 when source_snapshots_currency_check was weakened to CHECK (true)', async () => {
    const file: Migration = '019_batch_bank_reconciliation.sql';
    const preDamaged = `
      ALTER TABLE source_snapshots ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'CLP';
      ALTER TABLE source_snapshots ADD CONSTRAINT source_snapshots_currency_check CHECK (true);
    `;
    const { migrate, recorded } = await initdbStoppedAt(file, preDamaged);
    const { code, output } = await migrate();
    expect(code).toBe(1);
    expect(output).toContain('source_snapshots');
    expect(output).toContain('currency constraint');
    expect(await recorded()).toEqual(files.filter((each) => each < file));
  });

  it('rechecks currency constraint and ledger safeguards on source_snapshots after 019', async () => {
    const { db, runtimePool, migrate } = await initdbStoppedAt('999', '');
    expect(await migrate()).toMatchObject({ code: 0 });
    for (const [damage, repair] of [
      [
        'ALTER TABLE source_snapshots DROP CONSTRAINT source_snapshots_currency_check',
        sqlOf('019_batch_bank_reconciliation.sql'),
      ],
      [
        `ALTER TABLE source_snapshots DROP CONSTRAINT source_snapshots_currency_check;
         ALTER TABLE source_snapshots ADD CONSTRAINT source_snapshots_currency_check CHECK (true)`,
        `ALTER TABLE source_snapshots DROP CONSTRAINT source_snapshots_currency_check;
         ${sqlOf('019_batch_bank_reconciliation.sql')}`,
      ],
      [
        'GRANT UPDATE ON source_snapshots TO app_runtime',
        'REVOKE UPDATE ON source_snapshots FROM app_runtime',
      ],
      [
        'ALTER TABLE source_snapshots NO FORCE ROW LEVEL SECURITY',
        'ALTER TABLE source_snapshots FORCE ROW LEVEL SECURITY',
      ],
    ] as const) {
      await db.query(damage);
      expect.soft(await migrate(), damage).toMatchObject({
        code: 1,
        output: expect.stringContaining('source_snapshots'),
      });
      await db.query(repair);
    }
    expect(await migrate()).toMatchObject({ code: 0 });
    await verifyRuntimeLedgerBehavior(db, runtimePool);
  });

  it('refuses any recorded ledger table from 014–020 whose safeguards were weakened later', async () => {
    const { db, migrate } = await initdbStoppedAt('999', '');
    expect(await migrate()).toMatchObject({ code: 0 });
    const samples = [
      'scoped_permissions',
      'unmatched_bank_outflows',
      'approval_bindings',
      'payment_batch_receipts',
      'bank_statement_movements',
      'entity_invitations',
    ] as const;
    for (const table of samples) {
      for (const [problem, damage, repair] of [
        [
          'forced row security',
          `ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`,
          `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
        ],
        [
          'append-only grants',
          `GRANT UPDATE (tenant_id) ON ${table} TO app_runtime`,
          `REVOKE UPDATE (tenant_id) ON ${table} FROM app_runtime`,
        ],
        [
          'append-only grants',
          `GRANT DELETE ON ${table} TO app_runtime`,
          `REVOKE DELETE ON ${table} FROM app_runtime`,
        ],
        [
          'tenant policy',
          `CREATE POLICY extra ON ${table} FOR SELECT TO app_runtime USING (true)`,
          `DROP POLICY extra ON ${table}`,
        ],
      ] as const) {
        await db.query(damage);
        const res = await migrate();
        expect.soft(res.code, `${table}: ${damage}`).toBe(1);
        expect.soft(res.output, `${table}: ${damage}`).toContain(table);
        expect.soft(res.output, `${table}: ${damage}`).toContain(problem);
        await db.query(repair);
      }
    }
    expect(await migrate()).toMatchObject({ code: 0 });
  });
});
