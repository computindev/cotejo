import type pg from 'pg';
import { withTenantTx, type TenantScope } from './client.js';

export interface EntityProfile {
  legalName: string;
  rut: string | null;
}

/** Legal name and latest Chilean RUT of the active legal entity (FORCE RLS scoped). */
export async function getEntityProfile(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<EntityProfile | null> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<{ legal_name: string; rut: string | null }>(
        `SELECT le.legal_name,
                (SELECT ti.value
                   FROM tax_identifiers ti
                  WHERE ti.tenant_id = le.tenant_id
                    AND ti.legal_entity_id = le.id
                    AND ti.scheme = 'CL_RUT'
                  ORDER BY ti.recorded_at DESC
                  LIMIT 1) AS rut
           FROM legal_entities le
          WHERE le.tenant_id = $1 AND le.id = $2`,
        [scope.tenantId, scope.legalEntityId],
      );
      const row = res.rows[0];
      return row ? { legalName: row.legal_name, rut: row.rut } : null;
    },
    { readOnly: true },
  );
}
