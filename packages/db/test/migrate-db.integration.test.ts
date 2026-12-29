import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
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
    return { db, migrate, recorded };
  }

  const createTablesOnly = (file: Migration) =>
    sqlOf(file).split(`ALTER TABLE ${MIGRATION_TABLES[file][0]} ENABLE`)[0]!;

  it.each(Object.keys(MIGRATION_TABLES) as Migration[])(
    '%s: tables without safeguards are completed, never baselined',
    async (file) => {
      const { db, migrate, recorded } = await initdbStoppedAt(file, createTablesOnly(file));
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

  it('rechecks currency constraint and ledger safeguards on source_snapshots after 019', async () => {
    const { db, migrate } = await initdbStoppedAt('999', '');
    expect(await migrate()).toMatchObject({ code: 0 });
    for (const [damage, repair] of [
      [
        'ALTER TABLE source_snapshots DROP CONSTRAINT source_snapshots_currency_check',
        sqlOf('019_batch_bank_reconciliation.sql'),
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
