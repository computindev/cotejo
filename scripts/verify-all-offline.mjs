#!/usr/bin/env node
/**
 * Cotejo Unified Offline Verifier Runner (zero external dependencies).
 * Works cleanly on Node 22+ (CI) and Node 24+ (local).
 *
 * Runs all standalone offline `scripts/verify-*.mjs` scripts that require NO
 * PostgreSQL database:
 * - Core offline verifiers run first in explicit order:
 *     1. scripts/verify-boundaries.mjs
 *     2. scripts/verify-oss-package.mjs            (requires dist-server/)
 *     3. scripts/verify-capability-catalog.mjs     (requires dist-server/)
 *     4. scripts/verify-rpetc-homologation.mjs     (requires dist-server/)
 *     5. scripts/verify-omitted-revenue-13w.mjs    (requires dist-server/)
 * - Any NEW `scripts/verify-*.mjs` not in `DB_OR_SPECIAL_VERIFIERS` is
 *   auto-discovered and executed afterward in deterministic sorted order.
 *
 * Flags:
 *   --list   Print discovered offline verifier paths without running them.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'scripts');

const CORE_OFFLINE_VERIFIERS = [
  'verify-boundaries.mjs',
  'verify-oss-package.mjs',
  'verify-capability-catalog.mjs',
  'verify-rpetc-homologation.mjs',
  'verify-omitted-revenue-13w.mjs',
];

const DB_OR_SPECIAL_VERIFIERS = new Set([
  'verify-profile-start.mjs',
  'verify-profiles.mjs',
  'verify-autonomous-exit.mjs',
  'verify-portable-restore-and-exit.mjs',
  'verify-all-offline.mjs',
]);

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function discoverOfflineVerifiers() {
  if (!fs.existsSync(SCRIPTS_DIR)) {
    throw new Error(`[verify:offline-all] Scripts directory not found: ${SCRIPTS_DIR}`);
  }

  for (const name of CORE_OFFLINE_VERIFIERS) {
    const fullPath = path.join(SCRIPTS_DIR, name);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`[verify:offline-all] Missing core offline verifier: scripts/${name}`);
    }
  }

  const coreSet = new Set(CORE_OFFLINE_VERIFIERS);
  const discovered = fs
    .readdirSync(SCRIPTS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^verify-.+\.mjs$/.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => !coreSet.has(name) && !DB_OR_SPECIAL_VERIFIERS.has(name))
    .sort(compareAscii);

  return [...CORE_OFFLINE_VERIFIERS, ...discovered];
}

function main() {
  const args = process.argv.slice(2);
  let listOnly = false;

  for (const arg of args) {
    if (arg === '--list') {
      listOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/verify-all-offline.mjs [--list]');
      return;
    } else {
      throw new Error(`[verify:offline-all] Unknown argument: ${arg}`);
    }
  }

  const verifiers = discoverOfflineVerifiers();

  if (listOnly) {
    for (const name of verifiers) {
      console.log(`scripts/${name}`);
    }
    return;
  }

  console.log(`[verify:offline-all] Running ${verifiers.length} offline verifier(s)...`);

  for (let i = 0; i < verifiers.length; i += 1) {
    const name = verifiers[i];
    const relPath = `scripts/${name}`;
    const fullPath = path.join(SCRIPTS_DIR, name);
    console.log(`\n[verify:offline-all] (${i + 1}/${verifiers.length}) ${relPath}`);

    const result = spawnSync(process.execPath, [fullPath], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: process.env,
    });

    if (result.error) {
      console.error(
        `\n[verify:offline-all] FAILED to execute ${relPath}: ${result.error.message}`,
      );
      process.exit(1);
    }

    if (result.status !== 0) {
      const code = result.status ?? 1;
      const reason = result.signal ? `signal ${result.signal}` : `exit code ${code}`;
      console.error(`\n[verify:offline-all] FAILED at ${relPath} (${reason}).`);
      process.exit(code);
    }
  }

  console.log(`\n[verify:offline-all] OK — passed ${verifiers.length} offline verifier(s).`);
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
