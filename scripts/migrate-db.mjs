#!/usr/bin/env node
/**
 * Cotejo Idempotent SQL Migration Runner (zero external dependencies beyond workspace `pg`).
 * Works cleanly on Node 22+ (CI / Docker) and Node 24+ (local).
 *
 * Behavior:
 * - Connects via DATABASE_ADMIN_URL (default: local dev PG17 on 127.0.0.1:5439).
 * - Acquires a PostgreSQL session advisory lock to serialize concurrent runners.
 * - Ensures `schema_migrations(filename, sha256, applied_at)` exists.
 * - Scans `packages/db/sql/*.sql` in deterministic lexicographical order.
 * - Accepts BOTH legacy numbered migrations (`^\d{3}_[a-z0-9][a-z0-9_]*\.sql$`, e.g.
 *   `001_`–`020_`) AND collision-free UTC timestamped migrations
 *   (`^\d{14}_[a-z0-9][a-z0-9_]*\.sql$`, e.g. `20261229100000_feature_name.sql`).
 *   Note: `YYYYMMDDHHMMSS_<slug>.sql` sorts lexicographically after `001_`–`099_` in
 *   ASCII order, eliminating parallel PR migration number collisions.
 * - Fails closed on any malformed `.sql` filename in `packages/db/sql/`.
 * - Skips migrations already recorded with a matching SHA-256 checksum.
 * - Fails closed if a recorded migration's SHA-256 checksum has drifted.
 * - Cleanly baselines migrations already applied by Docker `/docker-entrypoint-initdb.d`
 *   before `schema_migrations` existed (e.g. `001_init_bitemporal_rls.sql` and
 *   `002_auth_sessions.sql`), refusing partial/corrupt states.
 * - Never baselines `008` or later: their idempotent SQL runs again, and every run checks that
 *   their tables keep forced RLS, the tenant policy and append-only grants.
 * - Optionally rotates least-privilege role passwords (`app_runtime`, `auth_runtime`,
 *   `dispatcher_role`) when `APP_RUNTIME_PASSWORD`, `AUTH_RUNTIME_PASSWORD`, or
 *   `DISPATCHER_PASSWORD` are provided (used by `docker-compose.prod.yml`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SQL_DIR = path.join(REPO_ROOT, 'packages/db/sql');

const DEFAULT_ADMIN_URL = 'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const MIGRATION_LOCK_KEY = 'cotejo:schema_migrations:v1';
const MIGRATION_FILENAME_RE = /^(?:\d{3}|\d{14})_[a-z0-9][a-z0-9_]*\.sql$/;

/**
 * Resolve `pg` directly from `@cotejo/db` (or `@cotejo/server` fallback) without
 * requiring hoisted root dependencies or adding any npm package.
 */
function loadPg() {
  const candidates = [
    path.join(REPO_ROOT, 'packages/db/package.json'),
    path.join(REPO_ROOT, 'apps/server/package.json'),
  ];
  for (const manifest of candidates) {
    if (!fs.existsSync(manifest)) continue;
    try {
      const req = createRequire(manifest);
      return req('pg');
    } catch {
      // Try next workspace manifest
    }
  }
  throw new Error(
    '[db:migrate] Could not resolve `pg` from packages/db or apps/server. Run `pnpm install` first.',
  );
}

function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function listSqlMigrations() {
  if (!fs.existsSync(SQL_DIR)) {
    throw new Error(`[db:migrate] SQL directory not found: ${SQL_DIR}`);
  }
  const files = fs
    .readdirSync(SQL_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const invalid = files.filter((name) => !MIGRATION_FILENAME_RE.test(name));
  if (invalid.length > 0) {
    throw new Error(
      `[db:migrate] INVALID MIGRATION FILENAME(S) in ${SQL_DIR}: ${invalid.join(', ')}.\n` +
        '  Expected either legacy 3-digit (NNN_slug.sql) or UTC timestamped (YYYYMMDDHHMMSS_slug.sql) format:\n' +
        `  ${MIGRATION_FILENAME_RE}`,
    );
  }

  // Fail closed on duplicate numeric prefixes (e.g. two `021_*` or two identical 14-digit timestamps).
  const seenPrefixes = new Map();
  const collisions = [];
  for (const name of files) {
    const prefix = name.split('_')[0];
    const prior = seenPrefixes.get(prefix);
    if (prior !== undefined) {
      collisions.push(`${prior} vs ${name}`);
    } else {
      seenPrefixes.set(prefix, name);
    }
  }
  if (collisions.length > 0) {
    throw new Error(
      `[db:migrate] MIGRATION PREFIX COLLISION(S) in ${SQL_DIR}: ${collisions.join('; ')}.\n` +
        '  Every SQL migration must have a unique numeric/timestamp prefix.',
    );
  }

  return files;
}

/** Ledger tables from 008 on. A migration missing here still runs in full; it is just not checked. */
const LEDGER_TABLES = {
  '014_scoped_permissions.sql': [
    'public.scoped_permissions',
    'public.scoped_permission_events',
    'public.permission_deliveries',
    'public.permission_delivery_events',
  ],
  '015_scoped_permission_event_seq.sql': [
    'public.scoped_permission_events',
    'public.permission_delivery_events',
  ],
  '016_unmatched_bank_outflows.sql': ['public.unmatched_bank_outflows'],
  '017_approval_version_binding.sql': [
    'public.payees',
    'public.payee_accounts',
    'public.payee_account_events',
    'public.approval_step_up_challenges',
    'public.approval_bindings',
    'public.approval_binding_events',
  ],
  '018_batch_revalidation_and_receipts.sql': [
    'public.payment_batch_receipts',
    'public.payment_batch_lifecycle_events',
    'public.payment_batch_alerts',
    'public.payment_batch_proposals',
    'public.payment_batch_proposal_events',
  ],
  '019_batch_bank_reconciliation.sql': [
    'public.source_snapshots',
    'public.bank_statement_movements',
    'public.reconciliation_allocations',
    'public.reconciliation_runs',
  ],
  '020_multicompany_firm_isolation.sql': [
    'public.entity_invitations',
    'public.entity_invitation_events',
    'public.routine_templates',
    'public.entity_sync_heartbeats',
    'public.external_notice_dispatches',
  ],
  '20261229120000_reconciliation_unification_and_rcv_reading.sql': [
    'public.bank_payment_reviews',
    'public.bank_payment_dismissals',
  ],
  '20261230150000_bank_movement_account_claims.sql': [
    'public.bank_movement_account_claims',
  ],
};

const TENANT_CHECK =
  '((tenant_id = app_current_tenant_id()) AND (legal_entity_id = app_current_legal_entity_id())';

const SOURCE_SNAPSHOTS_CURRENCY_CHECK = "CHECK ((currency ~ '^[A-Z]{2,5}$'::text))";

/** Fails closed: `IF NOT EXISTS` keeps whatever was already there, even a policy open to everyone. */
async function assertLedgerSafeguards(client, filename) {
  const tables = LEDGER_TABLES[filename];
  if (!tables) return;

  if (filename === '019_batch_bank_reconciliation.sql') {
    const { rows: checks } = await client.query(
      `SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.source_snapshots'::regclass
          AND conname = 'source_snapshots_currency_check'
          AND contype = 'c'
          AND convalidated
          AND pg_get_constraintdef(oid) = $1`,
      [SOURCE_SNAPSHOTS_CURRENCY_CHECK],
    );
    if (checks.length === 0) {
      throw new Error(
        `[db:migrate] UNSAFE TABLE public.source_snapshots: check its currency constraint.\n` +
          `  Refusing to continue (fail-closed). Compare it with packages/db/sql/${filename}, whose SQL can be run again.`,
      );
    }
  }

  for (const table of tables) {
    const { rows } = await client.query(
      `SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              has_table_privilege('app_runtime', c.oid, 'SELECT')
                AND has_table_privilege('app_runtime', c.oid, 'INSERT')
                AND NOT has_table_privilege('app_runtime', c.oid, 'DELETE, TRUNCATE, TRIGGER')
                AND NOT has_any_column_privilege('app_runtime', c.oid, 'UPDATE, REFERENCES') AS append_only,
              (SELECT count(*) = 1 AND bool_and(
                        p.permissive = 'PERMISSIVE' AND p.roles = '{app_runtime}' AND p.cmd = 'ALL'
                        AND p.qual = $2 || ')'
                        AND (p.with_check = $2 || ')' OR starts_with(p.with_check, $2 || ' AND ')))
                 FROM pg_policies p
                WHERE p.schemaname = n.nspname AND p.tablename = c.relname
                  -- From 001. This role can only read a few columns, never financial payloads.
                  AND NOT (c.relname = 'source_snapshots' AND p.policyname = 'source_snapshots_dispatcher_read' AND p.roles = '{dispatcher_role}' AND p.cmd = 'SELECT')) AS tenant_policy
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid = to_regclass($1)`,
      [table, TENANT_CHECK],
    );
    const found = rows[0] ?? {};
    const missing = [
      found.enabled ? null : 'row security',
      found.forced ? null : 'forced row security',
      found.tenant_policy ? null : 'tenant policy',
      found.append_only ? null : 'append-only grants',
    ].filter((name) => name !== null);
    if (missing.length > 0) {
      throw new Error(
        `[db:migrate] UNSAFE TABLE ${table}: check its ${missing.join(', ')}.\n` +
          `  Refusing to continue (fail-closed). Compare it with packages/db/sql/${filename}, whose SQL can be run again.`,
      );
    }
  }
}

/**
 * Detect whether a pre-existing database initialized via Docker entrypoint
 * already has the full schema for a known initial migration.
 * Returns:
 *   'all'     -> all sentinel tables & roles exist (safe to baseline)
 *   'none'    -> none exist (fresh database; execute SQL normally)
 *   'partial' -> mixed state (fail closed rather than guessing)
 */
async function detectBaselineState(client, filename) {
  const sentinels = {
    '001_init_bitemporal_rls.sql': {
      tables: [
        'public.tenants',
        'public.legal_entities',
        'public.obligations',
        'public.assessments',
        'public.decisions',
        'public.decision_events',
      ],
      roles: ['app_runtime', 'dispatcher_role'],
    },
    '002_auth_sessions.sql': {
      tables: [
        'public."user"',
        'public."session"',
        'public.tenant_memberships',
        'public.mcp_api_keys',
      ],
      roles: ['auth_runtime'],
    },
    '003_sync_coverage.sql': {
      tables: ['public.unmatched_cessions', 'public.sync_runs'],
      columns: [
        { schema: 'public', table: 'obligations', column: 'sii_received_at' },
      ],
      indexes: [],
      roles: [],
    },
    '004_credential_vault.sql': {
      tables: [
        'vault.credentials',
        'vault.credential_secrets',
        'vault.credential_lock_events',
        'vault.credential_access_log',
      ],
      columns: [],
      indexes: [],
      roles: ['vault_runtime'],
    },
    '005_hardening_and_indexes.sql': {
      tables: [],
      columns: [
        { schema: 'public', table: 'obligation_ingestions', column: 'amount_clp' },
      ],
      indexes: ['public.idx_assessment_evidence_ass'],
      roles: [],
    },
    '006_payment_batches.sql': {
      tables: ['public.payment_batches', 'public.payment_batch_items'],
      columns: [],
      indexes: [
        'public.idx_payment_batches_idempotency',
        'public.idx_payment_batches_entity_recorded',
        'public.idx_payment_batch_items_obl_recorded',
        'public.idx_payment_batch_items_batch',
      ],
      roles: [],
    },
    '007_m10_normie_ux.sql': {
      tables: [],
      columns: [
        { schema: 'public', table: 'obligation_ingestions', column: 'issuer_name' },
        { schema: 'public', table: 'source_snapshots', column: 'recorded_by' },
      ],
      indexes: ['public.idx_ingestions_obl_issuer_name'],
      roles: [],
    },
  };

  const spec = sentinels[filename];
  if (!spec) {
    return { status: 'none', present: [], missing: [] };
  }

  const presentTables = [];
  const missingTables = [];

  for (const table of spec.tables ?? []) {
    const res = await client.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table]);
    if (res.rows[0]?.exists) {
      presentTables.push(`table:${table}`);
    } else {
      missingTables.push(`table:${table}`);
    }
  }

  const presentColumns = [];
  const missingColumns = [];

  for (const col of spec.columns ?? []) {
    const res = await client.query(
      `SELECT EXISTS (
         SELECT 1
           FROM information_schema.columns
          WHERE table_schema = $1
            AND table_name = $2
            AND column_name = $3
       ) AS exists`,
      [col.schema, col.table, col.column],
    );
    const label = `column:${col.schema}.${col.table}.${col.column}`;
    if (res.rows[0]?.exists) {
      presentColumns.push(label);
    } else {
      missingColumns.push(label);
    }
  }

  const presentIndexes = [];
  const missingIndexes = [];

  for (const indexName of spec.indexes ?? []) {
    const res = await client.query('SELECT to_regclass($1) IS NOT NULL AS exists', [indexName]);
    if (res.rows[0]?.exists) {
      presentIndexes.push(`index:${indexName}`);
    } else {
      missingIndexes.push(`index:${indexName}`);
    }
  }

  // Roles in PostgreSQL are cluster-global, whereas tables/columns/indexes are database-local.
  // If zero database-local objects from this migration exist in the target database, treat it as
  // unapplied (fresh database or upgrading from an earlier migration).
  if (presentTables.length + presentColumns.length + presentIndexes.length === 0) {
    return {
      status: 'none',
      present: [],
      missing: [...missingTables, ...missingColumns, ...missingIndexes],
    };
  }

  const presentRoles = [];
  const missingRoles = [];
  for (const role of spec.roles ?? []) {
    const res = await client.query(
      'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists',
      [role],
    );
    if (res.rows[0]?.exists) {
      presentRoles.push(`role:${role}`);
    } else {
      missingRoles.push(`role:${role}`);
    }
  }

  const present = [...presentTables, ...presentColumns, ...presentIndexes, ...presentRoles];
  const missing = [...missingTables, ...missingColumns, ...missingIndexes, ...missingRoles];

  if (missing.length === 0) {
    return { status: 'all', present, missing };
  }
  return { status: 'partial', present, missing };
}

/**
 * Optionally rotate passwords for least-privilege runtime roles using PostgreSQL
 * `format(..., %L)` + transaction-local `set_config` so passwords are never
 * interpolated into SQL strings or printed to logs.
 */
async function syncRuntimeRolePasswords(client) {
  const roleEnvMap = [
    { role: 'app_runtime', envVar: 'APP_RUNTIME_PASSWORD' },
    { role: 'auth_runtime', envVar: 'AUTH_RUNTIME_PASSWORD' },
    { role: 'dispatcher_role', envVar: 'DISPATCHER_PASSWORD' },
    { role: 'vault_runtime', envVar: 'VAULT_RUNTIME_PASSWORD' },
  ];

  let synced = 0;
  for (const { role, envVar } of roleEnvMap) {
    const password = process.env[envVar];
    if (!password || password.trim().length === 0) continue;

    const existsRes = await client.query(
      'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists',
      [role],
    );
    if (!existsRes.rows[0]?.exists) {
      throw new Error(
        `[db:migrate] Cannot set password for missing PostgreSQL role "${role}" (from ${envVar}).`,
      );
    }

    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('cotejo.migrate_role_pwd', $1, true)", [password]);
      await client.query(`
        DO $$
        BEGIN
          EXECUTE format(
            'ALTER ROLE ${role} WITH PASSWORD %L',
            current_setting('cotejo.migrate_role_pwd')
          );
        END
        $$;
      `);
      await client.query('COMMIT');
      synced += 1;
      console.log(`[db:migrate] role password synced: ${role} (from ${envVar})`);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
  return synced;
}

async function main() {
  const pg = loadPg();
  const Client = pg.Client ?? pg.default?.Client;
  const adminUrl = process.env.DATABASE_ADMIN_URL ?? DEFAULT_ADMIN_URL;
  const files = listSqlMigrations();

  if (files.length === 0) {
    console.log(`[db:migrate] No SQL migrations found in ${SQL_DIR}.`);
    return;
  }

  const client = new Client({ connectionString: adminUrl });
  await client.connect();

  let lockAcquired = false;
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [MIGRATION_LOCK_KEY]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        sha256 text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
    `);

    const existingRes = await client.query(
      'SELECT filename, sha256, applied_at FROM schema_migrations ORDER BY filename ASC',
    );
    const recorded = new Map(existingRes.rows.map((row) => [row.filename, row]));

    let appliedCount = 0;
    let baselinedCount = 0;
    let skippedCount = 0;

    for (const filename of files) {
      const fullPath = path.join(SQL_DIR, filename);
      const sql = fs.readFileSync(fullPath, 'utf8');
      const digest = sha256Hex(sql);

      const prior = recorded.get(filename);
      if (prior) {
        if (prior.sha256 !== digest) {
          throw new Error(
            `[db:migrate] CHECKSUM DRIFT DETECTED for "${filename}"!\n` +
              `  recorded sha256: ${prior.sha256}\n` +
              `  current  sha256: ${digest}\n` +
              '  Refusing to continue (fail-closed). Never edit an already-applied migration; create a new migration SQL file (e.g. YYYYMMDDHHMMSS_slug.sql) instead.',
          );
        }
        await assertLedgerSafeguards(client, filename);
        skippedCount += 1;
        console.log(`[db:migrate] skip     ${filename} (${digest.slice(0, 12)})`);
        continue;
      }

      const baseline = await detectBaselineState(client, filename);
      if (baseline.status === 'all') {
        await client.query(
          'INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)',
          [filename, digest],
        );
        baselinedCount += 1;
        console.log(
          `[db:migrate] baseline ${filename} (${digest.slice(0, 12)}) — already present from initdb`,
        );
        continue;
      }

      if (baseline.status === 'partial') {
        throw new Error(
          `[db:migrate] PARTIAL SCHEMA STATE DETECTED for "${filename}"!\n` +
            `  present: ${baseline.present.join(', ')}\n` +
            `  missing: ${baseline.missing.join(', ')}\n` +
            '  Refusing to baseline or overwrite a partially initialized database.',
        );
      }

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await assertLedgerSafeguards(client, filename);
        await client.query(
          'INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)',
          [filename, digest],
        );
        await client.query('COMMIT');
        appliedCount += 1;
        console.log(`[db:migrate] applied  ${filename} (${digest.slice(0, 12)})`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(
          `[db:migrate] Failed applying "${filename}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }

    const rolesSynced = await syncRuntimeRolePasswords(client);

    console.log(
      `[db:migrate] OK — ${appliedCount} applied, ${baselinedCount} baselined, ${skippedCount} skipped` +
        (rolesSynced > 0 ? `, ${rolesSynced} runtime role password(s) synced` : '') +
        `.`,
    );
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_KEY]);
      } catch {
        // Ignore unlock error during connection teardown
      }
    }
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
