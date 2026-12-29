#!/usr/bin/env node
/**
 * Auto-discovering verifier runner for `scripts/verify-*.mjs`.
 *
 * Eliminates the need to edit `package.json` and `.github/workflows/ci.yml`
 * whenever a new offline verifier script is added under `scripts/`.
 *
 * Modes:
 *   --offline   (default) Runs all auto-discovered offline verifiers that require
 *               only `dist-server/` (zero database, zero network, zero secrets).
 *   --profiles  Runs distribution profile comparison (`verify-profiles.mjs`),
 *               which also requires `dist/limited-sync/` from `pnpm build:limited-sync`.
 *   --db        Runs PostgreSQL-backed exit & portability drills.
 *   --all       Runs `--offline`, `--profiles`, and `--db` in sequence.
 *   --list      Prints discovered verifiers grouped by category as JSON without running.
 *
 * Special scripts excluded from automatic `--offline` execution are listed in
 * `SCRIPT_CATEGORIES` below; any unlisted `scripts/verify-*.mjs` defaults to `offline`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Explicit category overrides for non-offline or specially invoked verifiers.
 * Any `scripts/verify-*.mjs` not listed here is automatically treated as `offline`.
 */
export const SCRIPT_CATEGORIES = Object.freeze({
  'verify-all-drills.mjs': 'self',
  'verify-boundaries.mjs': 'static',
  'verify-profiles.mjs': 'profiles',
  'verify-autonomous-exit.mjs': 'db',
  'verify-portable-restore-and-exit.mjs': 'db',
  'verify-profile-start.mjs': 'profile-start',
});

const VALID_MODES = new Set(['offline', 'profiles', 'db', 'all']);

export function classifyVerifier(filename) {
  return SCRIPT_CATEGORIES[filename] ?? 'offline';
}

export function discoverVerifiers(scriptsDir = __dirname) {
  const entries = fs
    .readdirSync(scriptsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /^verify-.+\.mjs$/.test(entry.name) &&
        !entry.name.endsWith('.test.mjs'),
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const grouped = {
    offline: [],
    profiles: [],
    db: [],
    static: [],
    'profile-start': [],
    self: [],
  };

  for (const name of entries) {
    grouped[classifyVerifier(name)].push(name);
  }
  return grouped;
}

export function selectVerifiers(grouped, mode) {
  switch (mode) {
    case 'offline':
      return [...grouped.offline];
    case 'profiles':
      return [...grouped.profiles];
    case 'db':
      return [...grouped.db];
    case 'all':
      return [...grouped.offline, ...grouped.profiles, ...grouped.db];
    default:
      throw new Error(`Unsupported mode: ${mode}`);
  }
}

export function parseArgs(argv) {
  let mode = null;
  let listOnly = false;

  for (const arg of argv) {
    if (arg === '--list') {
      listOnly = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const candidate = arg.slice(2);
      if (!VALID_MODES.has(candidate)) {
        throw new Error(
          `Unknown flag "${arg}". Usage: node scripts/verify-all-drills.mjs [--offline|--profiles|--db|--all] [--list]`,
        );
      }
      if (mode !== null && mode !== candidate) {
        throw new Error(`Conflicting mode flags: --${mode} and --${candidate}`);
      }
      mode = candidate;
      continue;
    }
    throw new Error(
      `Unexpected positional argument "${arg}". Usage: node scripts/verify-all-drills.mjs [--offline|--profiles|--db|--all] [--list]`,
    );
  }

  return { mode: mode ?? 'offline', listOnly };
}

function runSelected(selected, repoRoot, scriptsDir) {
  const results = [];

  for (const scriptName of selected) {
    const scriptPath = path.join(scriptsDir, scriptName);
    const start = Date.now();
    console.log(`\n[verify:drills] ==> Running ${scriptName}`);
    const proc = spawnSync(process.execPath, [scriptPath], {
      cwd: repoRoot,
      env: process.env,
      stdio: 'inherit',
    });
    const durationMs = Date.now() - start;
    const ok = !proc.error && proc.status === 0;
    if (proc.error) {
      console.error(`[verify:drills] ERROR spawning ${scriptName}: ${proc.error.message}`);
    }
    results.push({
      script: scriptName,
      ok,
      status: proc.status ?? (proc.signal ? `signal:${proc.signal}` : 'error'),
      durationMs,
    });
    console.log(
      `[verify:drills] <== ${ok ? 'PASS' : 'FAIL'} ${scriptName} (${durationMs}ms, status=${results.at(-1).status})`,
    );
  }

  return results;
}

function main() {
  const { mode, listOnly } = parseArgs(process.argv.slice(2));
  const grouped = discoverVerifiers(__dirname);

  if (listOnly) {
    const selected = selectVerifiers(grouped, mode);
    console.log(JSON.stringify({ mode, selected, grouped }, null, 2));
    return;
  }

  const selected = selectVerifiers(grouped, mode);
  if (selected.length === 0) {
    console.error(`[verify:drills] ERROR: No verifiers discovered for mode "${mode}".`);
    process.exit(1);
  }

  console.log(`[verify:drills] mode=${mode} scripts=[${selected.join(', ')}]`);
  const results = runSelected(selected, DEFAULT_REPO_ROOT, __dirname);
  const failed = results.filter((r) => !r.ok);

  console.log('\n[verify:drills] Summary:');
  for (const r of results) {
    console.log(`  - ${r.ok ? 'PASS' : 'FAIL'} ${r.script} (${r.durationMs}ms)`);
  }

  if (failed.length > 0) {
    console.error(
      `[verify:drills] ${failed.length}/${results.length} verifier(s) failed: ${failed.map((f) => f.script).join(', ')}`,
    );
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main();
  } catch (err) {
    console.error(`[verify:drills] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
