import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

interface SqlMigrationViolation {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

interface SqlMigrationValidationResult {
  ok: boolean;
  count: number;
  maxPrefix: string | null;
  violations: SqlMigrationViolation[];
}

interface VerifyBoundariesModule {
  SQL_MIGRATION_FILENAME_RE: RegExp;
  validateSqlMigrations: (filenames: string[]) => SqlMigrationValidationResult;
  validateSqlMigrationsDir: (sqlDir: string) => SqlMigrationValidationResult;
}

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERIFY_SCRIPT = path.resolve(TEST_DIR, '../../../scripts/verify-boundaries.mjs');
const REAL_SQL_DIR = path.resolve(TEST_DIR, '../sql');

async function loadVerifier(): Promise<VerifyBoundariesModule> {
  return (await import(pathToFileURL(VERIFY_SCRIPT).href)) as VerifyBoundariesModule;
}

describe('SQL migration filename & numeric prefix guard', () => {
  it('accepts valid 3-digit and 14-digit UTC timestamped snake_case migrations and reports count and maxPrefix', async () => {
    const { validateSqlMigrations } = await loadVerifier();
    const res = validateSqlMigrations([
      '001_init_bitemporal_rls.sql',
      '007_m10_normie_ux.sql',
      '014_scoped_permissions.sql',
      '020_multicompany_firm_isolation.sql',
      '20261229100000_feature_name.sql',
    ]);
    expect(res.ok).toBe(true);
    expect(res.count).toBe(5);
    expect(res.maxPrefix).toBe('20261229100000');
    expect(res.violations).toEqual([]);
  });

  it('rejects duplicate 3-digit and 14-digit timestamp prefixes', async () => {
    const { validateSqlMigrations } = await loadVerifier();
    const res = validateSqlMigrations([
      '001_init.sql',
      '020_b.sql',
      '020_a.sql',
      '20261229100000_second.sql',
      '20261229100000_first.sql',
    ]);
    expect(res.ok).toBe(false);
    expect(res.count).toBe(5);
    expect(res.maxPrefix).toBe('20261229100000');
    expect(res.violations).toHaveLength(2);
    expect(res.violations[0]).toMatchObject({
      file: '020_b.sql',
      rule: 'SQL_MIGRATION_DUPLICATE_PREFIX',
    });
    expect(res.violations[0]?.detail).toContain('020_a.sql');
    expect(res.violations[0]?.detail).toContain('020_b.sql');
    expect(res.violations[1]).toMatchObject({
      file: '20261229100000_second.sql',
      rule: 'SQL_MIGRATION_DUPLICATE_PREFIX',
    });
    expect(res.violations[1]?.detail).toContain('20261229100000_first.sql');
  });

  it('rejects malformed filenames across uppercase, bad prefix width, hyphens, spaces, leading underscores, and extensions', async () => {
    const { validateSqlMigrations, SQL_MIGRATION_FILENAME_RE } = await loadVerifier();
    expect(SQL_MIGRATION_FILENAME_RE.source).toBe('^(\\d{3}|\\d{14})_[a-z0-9][a-z0-9_]*\\.sql$');

    const badNames = [
      '021_Bad_Name.sql',
      'init.sql',
      '21_short_prefix.sql',
      '0021_long_prefix.sql',
      '20261229_short_ts.sql',
      '021_bad-hyphen.sql',
      '021_.sql',
      '021__leading_underscore.sql',
      '021_upper_ext.SQL',
      '021_has space.sql',
      '021_backup.sql.bak',
    ];
    const res = validateSqlMigrations(badNames);
    expect(res.ok).toBe(false);
    expect(res.count).toBe(badNames.length);
    expect(res.maxPrefix).toBeNull();
    expect(res.violations).toHaveLength(badNames.length);
    for (const v of res.violations) {
      expect(v.rule).toBe('SQL_MIGRATION_MALFORMED_NAME');
    }
  });

  it('rejects duplicate prefixes on disk via validateSqlMigrationsDir', async () => {
    const { validateSqlMigrationsDir } = await loadVerifier();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-sql-guard-'));
    try {
      fs.writeFileSync(path.join(tmpDir, '019_base.sql'), '-- base\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, '020_a.sql'), '-- a\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, '020_b.sql'), '-- b\n', 'utf8');
      const res = validateSqlMigrationsDir(tmpDir);
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.rule === 'SQL_MIGRATION_DUPLICATE_PREFIX')).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes against the real packages/db/sql directory', async () => {
    const { validateSqlMigrationsDir } = await loadVerifier();
    const res = validateSqlMigrationsDir(REAL_SQL_DIR);
    expect(res.ok).toBe(true);
    expect(res.count).toBeGreaterThanOrEqual(14);
    expect(Number(res.maxPrefix)).toBeGreaterThanOrEqual(20);
    expect(res.violations).toEqual([]);
  });
});
