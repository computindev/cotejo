import pg from 'pg';

export interface TenantScope {
  tenantId: string;
  legalEntityId: string;
}

export interface DbPools {
  runtimePool: pg.Pool;
  adminPool?: pg.Pool;
}

export interface VerifiedRuntimeRole {
  currentUser: string;
  sessionUser: string;
}

export function createPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // Prevent unhandled 'error' events on idle PG clients from crashing the Node process
  pool.on('error', (err) => {
    console.error(
      '[pg:pool] idle client error:',
      err instanceof Error ? err.message : String(err),
    );
  });
  return pool;
}

/**
 * Verifies that BOTH `current_user` AND `session_user` are non-superuser,
 * non-BYPASSRLS roles matching `expectedRole` (default `'app_runtime'`).
 *
 * Anti-`SET ROLE` hardening: prevents a superuser connection (`postgres`) from
 * masquerading as `app_runtime` via `SET ROLE app_runtime`, which would leave
 * `session_user` privileged and vulnerable to `RESET ROLE` / RLS bypass.
 */
export async function assertRuntimeRole(
  pool: pg.Pool | pg.PoolClient,
  expectedRole = 'app_runtime',
): Promise<VerifiedRuntimeRole> {
  const res = await pool.query<{
    current_role: string;
    session_role: string;
    current_super: boolean;
    current_bypassrls: boolean;
    session_super: boolean;
    session_bypassrls: boolean;
  }>(
    `SELECT
       current_user AS current_role,
       session_user AS session_role,
       cur.rolsuper AS current_super,
       cur.rolbypassrls AS current_bypassrls,
       sess.rolsuper AS session_super,
       sess.rolbypassrls AS session_bypassrls
     FROM pg_roles cur
     JOIN pg_roles sess ON sess.rolname = session_user
     WHERE cur.rolname = current_user`,
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error(
      'UNSAFE_DB_RUNTIME_ROLE: unable to resolve current_user and session_user from pg_roles',
    );
  }

  if (
    row.current_role !== expectedRole ||
    row.session_role !== expectedRole ||
    row.current_super ||
    row.current_bypassrls ||
    row.session_super ||
    row.session_bypassrls
  ) {
    throw new Error(
      `UNSAFE_DB_RUNTIME_ROLE: expected non-superuser/non-bypassrls '${expectedRole}' for both current_user and session_user; got current_user='${row.current_role}' (super=${row.current_super}, bypassrls=${row.current_bypassrls}), session_user='${row.session_role}' (super=${row.session_super}, bypassrls=${row.session_bypassrls})`,
    );
  }

  return {
    currentUser: row.current_role,
    sessionUser: row.session_role,
  };
}

/**
 * Executes a callback inside a PostgreSQL transaction bound to a specific
 * (tenant_id, legal_entity_id) via transaction-local GUCs (`set_config(..., true)`).
 *
 * When `serializeEntityWrites` is true (default for writes/evaluations), acquires
 * `pg_advisory_xact_lock(hashtextextended(legal_entity_id, 0))` BEFORE any
 * `clock_timestamp()` reads/writes to eliminate the bitemporal `now()` commit-order race.
 */
export async function withTenantTx<T>(
  pool: pg.Pool,
  scope: TenantScope,
  fn: (client: pg.PoolClient) => Promise<T>,
  options: {
    serializeEntityWrites?: boolean;
    isolationLevel?: 'READ COMMITTED' | 'REPEATABLE READ';
    readOnly?: boolean;
  } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    const beginClauses: string[] = [];
    if (options.isolationLevel === 'REPEATABLE READ') {
      beginClauses.push('ISOLATION LEVEL REPEATABLE READ');
    }
    if (options.readOnly) {
      beginClauses.push('READ ONLY');
    }
    const beginSql =
      beginClauses.length > 0 ? `BEGIN ${beginClauses.join(' ')}` : 'BEGIN';
    await client.query(beginSql);
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [scope.tenantId]);
    await client.query(`SELECT set_config('app.legal_entity_id', $1, true)`, [
      scope.legalEntityId,
    ]);

    if (options.serializeEntityWrites) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        scope.legalEntityId,
      ]);
    }

    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Never mask the root error if ROLLBACK fails on a broken connection
    }
    throw err;
  } finally {
    client.release();
  }
}
