import type { Hono } from 'hono';
import type pg from 'pg';
import {
  PORTABLE_EXPORT_COMPATIBILITY_MATRIX,
  PORTABLE_EXPORT_FORMAT_MAJOR,
  PORTABLE_EXPORT_FORMAT_MINOR,
  PORTABLE_EXPORT_SCHEMA_ID,
  PORTABLE_EXPORT_SCOPE_MANIFEST,
  type PortableRejectionCode,
} from '@cotejo/core';
import {
  exportPortableEntityBundle,
  restorePortableEntityBundle,
  snapshotInstallationDomainState,
} from '@cotejo/db';
import { FINANCIAL_MUTATION_ROLES, requireRoles, type SessionContext } from './http.js';

export interface RegisterPortabilityRoutesOptions {
  readonly pool: pg.Pool;
  readonly appVersion?: string;
}

function rejectionHttpStatus(code: PortableRejectionCode): 400 | 409 | 422 {
  switch (code) {
    case 'INVALID_JSON_OR_TRUNCATED':
    case 'DUPLICATE_JSON_KEY':
    case 'INCOMPLETE_BUNDLE':
    case 'INTEGRITY_HASH_MISMATCH':
      return 400;
    case 'TARGET_ENTITY_NOT_EMPTY':
      return 409;
    case 'UNSUPPORTED_SCHEMA_ID':
    case 'INCOMPATIBLE_FORMAT_VERSION':
    case 'FORBIDDEN_NON_PORTABLE_DATA':
    case 'INVALID_SCHEMA':
    case 'MIXED_ENTITY_BUNDLE':
    case 'DANGLING_REFERENCE':
      return 422;
  }
}

/**
 * Registers authenticated, CSRF-protected entity portability & atomic restore endpoints:
 * - `GET /api/portability/compatibility-matrix`
 * - `GET /api/portability/export` (`FINANCIAL_MUTATION_ROLES`)
 * - `POST /api/portability/restore` (`FINANCIAL_MUTATION_ROLES` + `jsonCsrfGuard`)
 * - `GET /api/portability/domain-snapshot` (`FINANCIAL_MUTATION_ROLES`)
 */
export function registerPortabilityRoutes(
  app: Hono<{ Variables: { session: SessionContext } }>,
  options: RegisterPortabilityRoutesOptions,
): void {
  const { pool, appVersion } = options;

  app.get('/api/portability/compatibility-matrix', async (c) => {
    return c.json({
      schemaId: PORTABLE_EXPORT_SCHEMA_ID,
      formatVersion: {
        major: PORTABLE_EXPORT_FORMAT_MAJOR,
        minor: PORTABLE_EXPORT_FORMAT_MINOR,
      },
      scopeManifest: PORTABLE_EXPORT_SCOPE_MANIFEST,
      compatibilityMatrix: PORTABLE_EXPORT_COMPATIBILITY_MATRIX,
    });
  });

  app.get('/api/portability/export', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    try {
      const bundle = await exportPortableEntityBundle(pool, session.scope, {
        ...(appVersion ? { appVersion } : {}),
      });
      return c.json(bundle, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('LEGAL_ENTITY_NOT_FOUND:')) {
        return c.json({ error: 'LEGAL_ENTITY_NOT_FOUND' }, 404);
      }
      return c.json({ error: 'PORTABLE_EXPORT_FAILED', detail: msg }, 500);
    }
  });

  app.post('/api/portability/restore', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawBody = await c.req.text();
    const result = await restorePortableEntityBundle(pool, session.scope, rawBody);
    if (!result.ok) {
      return c.json(
        {
          error: result.code,
          message: result.message,
          rolledBackAtomically: result.rolledBackAtomically,
        },
        rejectionHttpStatus(result.code),
      );
    }
    return c.json(result, 200);
  });

  app.get('/api/portability/domain-snapshot', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    try {
      const snapshot = await snapshotInstallationDomainState(pool, session.scope);
      return c.json(snapshot, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: 'DOMAIN_SNAPSHOT_FAILED', detail: msg }, 500);
    }
  });
}
