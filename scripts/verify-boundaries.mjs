#!/usr/bin/env node
/**
 * Cotejo Architectural Boundary & Test-Quality Verifier (zero external dependencies).
 * Works identically on Node 22+ (CI) and Node 24+ (local).
 *
 * Enforces AGENTS.md Hard Invariants:
 * 1. packages/core/src/** (excluding *.test.ts):
 *    - FORBID importing: pg, @cotejo/db, hono, node:fs, node:http (and fs, http)
 *    - FORBID non-deterministic wall-clock calls: Date.now() and new Date() with empty args
 * 2. apps/web/src/**:
 *    - FORBID importing: effect, nuqs, pg, @cotejo/db, @cotejo/server, @cotejo/mcp
 *    - FORBID importing vault/live egress subpaths: @cotejo/db/vault, @cotejo/adapters/live, @cotejo/adapters/broker, or any vault-repo path
 * 3. packages/mcp/src/** (excluding *.test.ts):
 *    - FORBID registering MCP tool names matching /approve|execute|mutate|pay|delete/i
 *    - FORBID importing vault/live egress subpaths: @cotejo/db/vault, @cotejo/adapters/live, @cotejo/adapters/broker, or any vault-repo path
 * 4. Operator-only company creation (holds the database admin role):
 *    - FORBID importing create-company from any source file, so HTTP, MCP and the CLI cannot reach it
 * 5. Weak-test audit across all *.test.ts / *.test.tsx files:
 *    - FORBID .skip( and .only(
 *    - Flag any test file with zero expect( calls
 * 6. SQL migration filename & numeric prefix guard over packages/db/sql/*.sql:
 *    - REQUIRE every .sql file matches /^(\d{3}|\d{14})_[a-z0-9][a-z0-9_]*\.sql$/ (legacy 001_..099_ or UTC YYYYMMDDHHMMSS_slug.sql)
 *    - FORBID duplicate numeric/timestamp prefixes (e.g. 020_a.sql + 020_b.sql or identical 14-digit timestamps)
 * 7. packages/adapters/src/** (excluding live/**, broker/**, and *.test.ts):
 *    - FORBID importing: http, https, net, tls, node:http, node:https, node:net, node:tls
 *    - FORBID calling fetch(...)
 * 8. packages/adapters/src/{catalog,cycles,open-sync,revenue-cashflow,rpetc,sdk,shared}/** (excluding *.test.ts):
 *    - FORBID non-deterministic wall-clock calls: Date.now() and new Date() with empty args
 * 9. Informational soft-cap monolith audit (non-blocking):
 *    - Reports non-test runtime .ts/.tsx files under packages/ and apps/ exceeding 1,000 LOC
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.turbo', '.git', 'coverage']);

/**
 * Recursively collect files matching `predicate` under `rootDir`.
 */
function walkFiles(rootDir, predicate) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && predicate(fullPath, entry.name)) {
        results.push(fullPath);
      }
    }
  }
  results.sort();
  return results;
}

/**
 * Strips // line comments and /* block comments while preserving exact line numbers
 * and keeping string literals intact (so URLs like 'http://...' are not misread).
 *
 * When `maskStrings` is true, characters inside string/template literals are replaced
 * with spaces (preserving newlines) so code pattern checks do not match text inside strings.
 */
function stripComments(source, { maskStrings = false } = {}) {
  const out = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && source[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(source[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < n) {
        out.push(' ', ' ');
        i += 2;
      }
      continue;
    }

    // String or template literal
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < n) {
        const c = source[i];
        if (c === '\\') {
          out.push(maskStrings ? ' ' : c);
          i += 1;
          if (i < n) {
            out.push(source[i] === '\n' ? '\n' : maskStrings ? ' ' : source[i]);
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          out.push(quote);
          i += 1;
          break;
        }
        out.push(c === '\n' ? '\n' : maskStrings ? ' ' : c);
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function countLines(text) {
  if (text.length === 0) return 0;
  const lines = text.split(/\r?\n/).length;
  return text.endsWith('\n') ? lines - 1 : lines;
}

/**
 * Extracts all ESM/CJS/dynamic import specifiers with their 1-indexed line numbers.
 */
function extractImports(codeNoComments) {
  const imports = [];
  const patterns = [
    // import/export ... from 'pkg' (only valid clause characters: identifiers, *, {}, commas, whitespace)
    /\b(?:import|export)\s+(?:type\s+)?[\w$*{},\s\n]+?\s+from\s+(['"])([^'"\n]+)\1/g,
    // side-effect import 'pkg'
    /\bimport\s+(['"])([^'"\n]+)\1/g,
    // dynamic import('pkg')
    /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
    // require('pkg')
    /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  ];

  for (const regex of patterns) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(codeNoComments)) !== null) {
      imports.push({
        specifier: match[2],
        line: lineNumberAt(codeNoComments, match.index),
      });
    }
  }
  return imports;
}

function matchesForbiddenPackage(specifier, forbiddenList) {
  for (const pkg of forbiddenList) {
    if (specifier === pkg || specifier.startsWith(`${pkg}/`)) {
      return pkg;
    }
  }
  return null;
}

const VAULT_AND_LIVE_FORBIDDEN_IMPORTS = [
  '@cotejo/db/vault',
  '@cotejo/adapters/live',
  '@cotejo/adapters/broker',
];

function matchesVaultOrLiveForbidden(specifier) {
  const hit = matchesForbiddenPackage(specifier, VAULT_AND_LIVE_FORBIDDEN_IMPORTS);
  if (hit) {
    return hit;
  }
  if (/(?:^|\/)vault-repo(?:\.[a-z0-9]+)?$/i.test(specifier) || specifier.includes('vault-repo')) {
    return 'vault-repo';
  }
  return null;
}

export const SQL_MIGRATION_FILENAME_RE = /^(\d{3}|\d{14})_[a-z0-9][a-z0-9_]*\.sql$/;

/**
 * Validate a list of SQL migration filenames for strict legacy `NNN_snake_case.sql`
 * or UTC timestamped `YYYYMMDDHHMMSS_snake_case.sql` naming and unique prefixes.
 */
export function validateSqlMigrations(filenames) {
  const migrationViolations = [];
  const seenByPrefix = new Map();
  let maxPrefix = null;

  const sorted = [...filenames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const filename of sorted) {
    const match = SQL_MIGRATION_FILENAME_RE.exec(filename);
    if (!match) {
      migrationViolations.push({
        file: filename,
        line: 1,
        rule: 'SQL_MIGRATION_MALFORMED_NAME',
        detail: `SQL migration '${filename}' must match ${SQL_MIGRATION_FILENAME_RE}.`,
      });
      continue;
    }

    const prefix = match[1];
    if (maxPrefix === null || prefix > maxPrefix) {
      maxPrefix = prefix;
    }

    const existing = seenByPrefix.get(prefix);
    if (existing) {
      migrationViolations.push({
        file: filename,
        line: 1,
        rule: 'SQL_MIGRATION_DUPLICATE_PREFIX',
        detail: `Duplicate SQL migration numeric prefix '${prefix}': '${existing}' and '${filename}'.`,
      });
    } else {
      seenByPrefix.set(prefix, filename);
    }
  }

  return {
    ok: migrationViolations.length === 0,
    count: sorted.length,
    maxPrefix,
    violations: migrationViolations,
  };
}

/**
 * Read a SQL migrations directory and validate all `.sql` files (case-insensitive).
 */
export function validateSqlMigrationsDir(sqlDir) {
  if (!fs.existsSync(sqlDir)) {
    return {
      ok: false,
      count: 0,
      maxPrefix: null,
      violations: [
        {
          file: sqlDir,
          line: 1,
          rule: 'SQL_MIGRATION_DIR_MISSING',
          detail: `SQL migrations directory not found: ${sqlDir}`,
        },
      ],
    };
  }

  const sqlFiles = fs
    .readdirSync(sqlDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.sql$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return validateSqlMigrations(sqlFiles);
}

function runBoundaryVerification() {
  const violations = [];
  function report(filePath, line, rule, detail) {
    const rel = path.relative(REPO_ROOT, filePath);
    violations.push({ file: rel, line, rule, detail });
  }

  // ---------------------------------------------------------------------------
  // 1. packages/core/src/** (excluding *.test.ts)
  // ---------------------------------------------------------------------------
  const CORE_FORBIDDEN_IMPORTS = [
    'pg',
    '@cotejo/db',
    '@cotejo/adapters',
    'hono',
    'node:fs',
    'node:http',
    'fs',
    'http',
  ];
  const coreFiles = walkFiles(
    path.join(REPO_ROOT, 'packages/core/src'),
    (_full, name) => /\.(?:ts|tsx|js|mjs)$/.test(name) && !/\.test\.(?:ts|tsx|js|mjs)$/.test(name),
  );

  for (const file of coreFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const noComments = stripComments(raw);
    const codeOnly = stripComments(raw, { maskStrings: true });

    for (const imp of extractImports(noComments)) {
      const hit = matchesForbiddenPackage(imp.specifier, CORE_FORBIDDEN_IMPORTS);
      if (hit) {
        report(
          file,
          imp.line,
          'CORE_FORBIDDEN_IMPORT',
          `packages/core cannot import '${imp.specifier}' (forbidden: ${hit})`,
        );
      }
    }

    for (const match of codeOnly.matchAll(/\bDate\.now\s*\(/g)) {
      report(
        file,
        lineNumberAt(codeOnly, match.index),
        'CORE_WALL_CLOCK',
        'Date.now() is forbidden in packages/core; pass timestamps explicitly as arguments.',
      );
    }

    for (const match of codeOnly.matchAll(/\bnew\s+Date\s*\(\s*\)/g)) {
      report(
        file,
        lineNumberAt(codeOnly, match.index),
        'CORE_WALL_CLOCK',
        'new Date() with empty args is forbidden in packages/core; pass timestamps explicitly as arguments.',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 2. apps/web/src/**
  // ---------------------------------------------------------------------------
  const WEB_FORBIDDEN_IMPORTS = [
    'effect',
    'nuqs',
    'pg',
    '@cotejo/db',
    '@cotejo/server',
    '@cotejo/mcp',
    '@cotejo/adapters/shared',
  ];
  const webFiles = walkFiles(
    path.join(REPO_ROOT, 'apps/web/src'),
    (_full, name) => /\.(?:ts|tsx|js|mjs)$/.test(name),
  );

  for (const file of webFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const noComments = stripComments(raw);

    for (const imp of extractImports(noComments)) {
      const vaultHit = matchesVaultOrLiveForbidden(imp.specifier);
      if (vaultHit) {
        report(
          file,
          imp.line,
          'WEB_FORBIDDEN_VAULT_OR_LIVE_IMPORT',
          `apps/web cannot import '${imp.specifier}' (forbidden vault/live path: ${vaultHit})`,
        );
        continue;
      }

      const hit = matchesForbiddenPackage(imp.specifier, WEB_FORBIDDEN_IMPORTS);
      if (hit) {
        report(
          file,
          imp.line,
          'WEB_FORBIDDEN_IMPORT',
          `apps/web cannot import '${imp.specifier}' (forbidden: ${hit})`,
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 3. packages/mcp/src/** (excluding *.test.ts)
  // ---------------------------------------------------------------------------
  const FORBIDDEN_MCP_TOOL_RE = /approve|execute|mutate|pay|delete/i;
  const mcpFiles = walkFiles(
    path.join(REPO_ROOT, 'packages/mcp/src'),
    (_full, name) => /\.(?:ts|tsx|js|mjs)$/.test(name) && !/\.test\.(?:ts|tsx|js|mjs)$/.test(name),
  );
  const discoveredMcpTools = [];

  for (const file of mcpFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const noComments = stripComments(raw);

    for (const imp of extractImports(noComments)) {
      const vaultHit = matchesVaultOrLiveForbidden(imp.specifier);
      if (vaultHit) {
        report(
          file,
          imp.line,
          'MCP_FORBIDDEN_VAULT_OR_LIVE_IMPORT',
          `packages/mcp cannot import '${imp.specifier}' (forbidden vault/live path: ${vaultHit}). MCP must NEVER touch credential decryption or live egress code.`,
        );
      }
    }

    // Detect server.tool('name', ...) and server.registerTool('name', ...)
    for (const match of noComments.matchAll(/\.(?:tool|registerTool)\s*\(\s*(['"`])([^'"`\n]+)\1/g)) {
      const toolName = match[2];
      discoveredMcpTools.push(toolName);
      if (FORBIDDEN_MCP_TOOL_RE.test(toolName)) {
        report(
          file,
          lineNumberAt(noComments, match.index),
          'MCP_MUTATING_TOOL_FORBIDDEN',
          `MCP tool '${toolName}' matches forbidden write/approval pattern ${FORBIDDEN_MCP_TOOL_RE}. MCP MUST remain read-only + draft-proposal only.`,
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Operator-only company creation
  // ---------------------------------------------------------------------------
  for (const file of [
    ...walkFiles(path.join(REPO_ROOT, 'packages'), (_full, name) => /\.(?:ts|tsx|js|mjs)$/.test(name)),
    ...walkFiles(path.join(REPO_ROOT, 'apps'), (_full, name) => /\.(?:ts|tsx|js|mjs)$/.test(name)),
  ]) {
    for (const imp of extractImports(stripComments(fs.readFileSync(file, 'utf8')))) {
      if (/(?:^|\/)create-company(?:\.[a-z]+)?$/.test(imp.specifier)) {
        report(
          file,
          imp.line,
          'OPERATOR_COMMAND_IMPORTED',
          'create-company holds the admin role and runs only from a terminal.',
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Weak-test audit across all *.test.ts / *.test.tsx files
  // ---------------------------------------------------------------------------
  const testFiles = [
    ...walkFiles(path.join(REPO_ROOT, 'packages'), (_full, name) => /\.test\.tsx?$/.test(name)),
    ...walkFiles(path.join(REPO_ROOT, 'apps'), (_full, name) => /\.test\.tsx?$/.test(name)),
  ];

  for (const file of testFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const codeOnly = stripComments(raw, { maskStrings: true });

    for (const match of codeOnly.matchAll(/\.skip\s*\(/g)) {
      report(
        file,
        lineNumberAt(codeOnly, match.index),
        'WEAK_TEST_SKIP',
        'Skipped tests (.skip) are forbidden.',
      );
    }

    for (const match of codeOnly.matchAll(/\.only\s*\(/g)) {
      report(
        file,
        lineNumberAt(codeOnly, match.index),
        'WEAK_TEST_ONLY',
        'Focused tests (.only) are forbidden.',
      );
    }

    const expectCount = (codeOnly.match(/\bexpect\s*\(/g) ?? []).length;
    if (expectCount === 0) {
      report(
        file,
        1,
        'WEAK_TEST_NO_ASSERTIONS',
        'Test file contains zero expect(...) assertions.',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 6. SQL migration filename & numeric prefix guard (packages/db/sql/*.sql)
  // ---------------------------------------------------------------------------
  const sqlDir = path.join(REPO_ROOT, 'packages/db/sql');
  const sqlCheck = validateSqlMigrationsDir(sqlDir);
  for (const v of sqlCheck.violations) {
    const fullPath = v.rule === 'SQL_MIGRATION_DIR_MISSING' ? sqlDir : path.join(sqlDir, v.file);
    report(fullPath, v.line, v.rule, v.detail);
  }

  // ---------------------------------------------------------------------------
  // 7. Adapter network isolation: packages/adapters/src/**
  //    (excluding live/**, broker/**, and *.test.*)
  // ---------------------------------------------------------------------------
  const ADAPTER_FORBIDDEN_NETWORK_IMPORTS = [
    'http',
    'https',
    'net',
    'tls',
    'node:http',
    'node:https',
    'node:net',
    'node:tls',
  ];
  const ADAPTERS_SRC_DIR = path.join(REPO_ROOT, 'packages/adapters/src');
  const adapterNetworkFiles = walkFiles(ADAPTERS_SRC_DIR, (fullPath, name) => {
    if (!/\.(?:ts|tsx|js|mjs)$/.test(name) || /\.test\.(?:ts|tsx|js|mjs)$/.test(name)) {
      return false;
    }
    const relPosix = path.relative(ADAPTERS_SRC_DIR, fullPath).split(path.sep).join('/');
    return !relPosix.startsWith('live/') && !relPosix.startsWith('broker/');
  });

  for (const file of adapterNetworkFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const noComments = stripComments(raw);
    const codeOnly = stripComments(raw, { maskStrings: true });

    for (const imp of extractImports(noComments)) {
      const hit = matchesForbiddenPackage(imp.specifier, ADAPTER_FORBIDDEN_NETWORK_IMPORTS);
      if (hit) {
        report(
          file,
          imp.line,
          'ADAPTER_FORBIDDEN_NETWORK_IMPORT',
          `Offline adapters cannot import '${imp.specifier}' (forbidden network module: ${hit}). Place live egress under packages/adapters/src/live/ or broker/.`,
        );
      }
    }

    for (const match of codeOnly.matchAll(/\bfetch\s*\(/g)) {
      report(
        file,
        lineNumberAt(codeOnly, match.index),
        'ADAPTER_FORBIDDEN_FETCH',
        'fetch(...) is forbidden in offline adapters. Place live network calls under packages/adapters/src/live/ or broker/.',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 8. Deterministic adapter wall-clock isolation:
  //    packages/adapters/src/{catalog,cycles,open-sync,revenue-cashflow,rpetc,sdk,shared}/**
  //    (excluding *.test.*)
  // ---------------------------------------------------------------------------
  const DETERMINISTIC_ADAPTER_DIRS = [
    'catalog',
    'cycles',
    'open-sync',
    'revenue-cashflow',
    'rpetc',
    'sdk',
    'shared',
  ];
  const deterministicAdapterFiles = DETERMINISTIC_ADAPTER_DIRS.flatMap((subdir) =>
    walkFiles(
      path.join(ADAPTERS_SRC_DIR, subdir),
      (_full, name) => /\.(?:ts|tsx|js|mjs)$/.test(name) && !/\.test\.(?:ts|tsx|js|mjs)$/.test(name),
    ),
  );

  for (const file of deterministicAdapterFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const codeOnly = stripComments(raw, { maskStrings: true });

    for (const match of codeOnly.matchAll(/\bDate\.now\s*\(/g)) {
      report(
        file,
        lineNumberAt(codeOnly, match.index),
        'ADAPTER_WALL_CLOCK',
        'Date.now() is forbidden in deterministic adapter modules; pass timestamps explicitly as arguments.',
      );
    }

    for (const match of codeOnly.matchAll(/\bnew\s+Date\s*\(\s*\)/g)) {
      report(
        file,
        lineNumberAt(codeOnly, match.index),
        'ADAPTER_WALL_CLOCK',
        'new Date() with empty args is forbidden in deterministic adapter modules; pass timestamps explicitly as arguments.',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 9. Informational soft-cap monolith audit (non-blocking)
  // ---------------------------------------------------------------------------
  const MONOLITH_SOFT_CAP_LINES = 1000;
  const runtimeTsFiles = [
    ...walkFiles(
      path.join(REPO_ROOT, 'packages'),
      (_full, name) => /\.tsx?$/.test(name) && !name.endsWith('.d.ts') && !/\.test\.tsx?$/.test(name),
    ),
    ...walkFiles(
      path.join(REPO_ROOT, 'apps'),
      (_full, name) => /\.tsx?$/.test(name) && !name.endsWith('.d.ts') && !/\.test\.tsx?$/.test(name),
    ),
  ];

  const overSoftCap = [];
  for (const file of runtimeTsFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const lines = countLines(raw);
    if (lines > MONOLITH_SOFT_CAP_LINES) {
      overSoftCap.push({ file: path.relative(REPO_ROOT, file), lines });
    }
  }
  overSoftCap.sort((a, b) => b.lines - a.lines || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  // ---------------------------------------------------------------------------
  // Report
  // ---------------------------------------------------------------------------
  if (overSoftCap.length > 0) {
    const top5 = overSoftCap
      .slice(0, 5)
      .map((entry) => `${entry.file} (${entry.lines})`)
      .join(', ');
    console.warn(
      `[verify:boundaries] INFO — ${overSoftCap.length} runtime file(s) exceed ${MONOLITH_SOFT_CAP_LINES}-line soft cap (top 5: ${top5})`,
    );
  }

  if (violations.length > 0) {
    console.error(`\n[verify:boundaries] FAILED with ${violations.length} violation(s):\n`);
    for (const v of violations) {
      console.error(`  - ${v.file}:${v.line} [${v.rule}] ${v.detail}`);
    }
    console.error('');
    process.exit(1);
  }

  console.log(
    `[verify:boundaries] OK — checked ${coreFiles.length} core file(s), ${webFiles.length} web file(s), ${mcpFiles.length} MCP file(s) (tools: ${discoveredMcpTools.join(', ') || 'none'}), ${adapterNetworkFiles.length} adapter network-isolated file(s), ${deterministicAdapterFiles.length} deterministic adapter file(s), ${testFiles.length} test file(s), and ${sqlCheck.count} SQL migration(s) (max prefix: ${sqlCheck.maxPrefix ?? 'none'}). Zero violations.`,
  );
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runBoundaryVerification();
}
