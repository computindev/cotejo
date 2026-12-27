#!/usr/bin/env node
/**
 * Cotejo Production ESM Server Builder (zero extra npm dependencies).
 *
 * Compiles `@cotejo/core`, `@cotejo/db`, `@cotejo/adapters`, `@cotejo/mcp`, and
 * `@cotejo/server` into clean Node 22+ ESM JavaScript under `dist-server/` using
 * the workspace's existing TypeScript compiler (`tsconfig.server-build.json`), so
 * the production server runs directly via:
 *
 *   node dist-server/apps/server/src/index.js
 *
 * with ZERO `tsx`, ZERO `typescript`, and ZERO `devDependencies` at runtime.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_ROOT = path.join(REPO_ROOT, 'dist-server');
const TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.server-build.json');
const TSC_BIN = path.join(REPO_ROOT, 'node_modules/typescript/bin/tsc');

const WORKSPACE_PACKAGES = [
  'packages/core',
  'packages/db',
  'packages/adapters',
  'packages/mcp',
  'apps/server',
];

function fail(message) {
  console.error(`[build:server] ERROR: ${message}`);
  process.exit(1);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
  }
  return out;
}

/**
 * Rewrite package.json `exports` entries from `.ts` source paths to compiled `.js` paths
 * and verify every mapped target exists under `distPkgDir`.
 */
function buildRuntimeExports(rawExports, distPkgDir, pkgName) {
  if (!rawExports || typeof rawExports !== 'object') {
    return undefined;
  }

  const mapped = {};
  for (const [subpath, target] of Object.entries(rawExports)) {
    let rawTarget;
    if (typeof target === 'string') {
      rawTarget = target;
    } else if (target && typeof target === 'object') {
      rawTarget = target.default ?? target.import ?? target.types;
    }

    if (typeof rawTarget !== 'string') {
      fail(`Unsupported export target for ${pkgName} "${subpath}": ${JSON.stringify(target)}`);
    }

    const jsTarget = rawTarget.replace(/\.ts$/, '.js');
    const resolvedTarget = path.resolve(distPkgDir, jsTarget);
    if (!fs.existsSync(resolvedTarget)) {
      fail(
        `Missing compiled export target for ${pkgName} "${subpath}": expected ${path.relative(REPO_ROOT, resolvedTarget)}`,
      );
    }

    mapped[subpath] = jsTarget;
  }

  return mapped;
}

/**
 * Create a relative directory symlink at `linkPath` -> `targetPath`,
 * automatically creating parent scope directories (e.g. `@cotejo/`, `@hono/`).
 */
function createRelativeSymlink(linkPath, targetPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const relTarget = path.relative(path.dirname(linkPath), targetPath);
  fs.symlinkSync(relTarget, linkPath, 'dir');
}

function main() {
  if (!fs.existsSync(TSCONFIG_PATH)) {
    fail(`Missing ${path.relative(REPO_ROOT, TSCONFIG_PATH)}`);
  }
  if (!fs.existsSync(TSC_BIN)) {
    fail('Workspace TypeScript compiler not found. Run `pnpm install` first.');
  }

  // 1. Clean previous build output
  fs.rmSync(DIST_ROOT, { recursive: true, force: true });

  // 2. Compile runtime TypeScript sources to clean ESM JavaScript
  console.log('[build:server] Compiling TypeScript workspaces -> dist-server/ ...');
  execFileSync(process.execPath, [TSC_BIN, '-p', TSCONFIG_PATH], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });

  // 3. Verify compiled entrypoint and ensure zero test files leaked into dist-server
  const entryJs = path.join(DIST_ROOT, 'apps/server/src/index.js');
  if (!fs.existsSync(entryJs)) {
    fail(`Expected compiled server entrypoint not found: ${path.relative(REPO_ROOT, entryJs)}`);
  }

  const emittedFiles = walkFiles(DIST_ROOT);
  const leakedTests = emittedFiles.filter((f) => /\.test\.js$/.test(f) || /\.spec\.js$/.test(f));
  if (leakedTests.length > 0) {
    fail(
      `Test files leaked into dist-server/: ${leakedTests.map((f) => path.relative(REPO_ROOT, f)).join(', ')}`,
    );
  }
  const emittedJsCount = emittedFiles.filter((f) => f.endsWith('.js')).length;

  // 4. Load source manifests and map workspace package names -> dist-server paths
  const manifests = new Map();
  const workspaceByName = new Map();

  for (const relPath of WORKSPACE_PACKAGES) {
    const manifestPath = path.join(REPO_ROOT, relPath, 'package.json');
    if (!fs.existsSync(manifestPath)) {
      fail(`Missing workspace manifest: ${relPath}/package.json`);
    }
    const pkg = readJson(manifestPath);
    manifests.set(relPath, pkg);
    workspaceByName.set(pkg.name, {
      relPath,
      distDir: path.join(DIST_ROOT, relPath),
    });
  }

  // 5. Emit minimal runtime package.json manifests & production-only node_modules symlinks
  writeJson(path.join(DIST_ROOT, 'package.json'), {
    name: 'cotejo-server-dist',
    private: true,
    type: 'module',
  });

  let linkedWorkspaceCount = 0;
  let linkedProdDepCount = 0;

  for (const relPath of WORKSPACE_PACKAGES) {
    const pkg = manifests.get(relPath);
    const distPkgDir = path.join(DIST_ROOT, relPath);
    const runtimeExports = buildRuntimeExports(pkg.exports, distPkgDir, pkg.name);

    const runtimeManifest = {
      name: pkg.name,
      version: pkg.version ?? '0.0.1',
      private: true,
      type: 'module',
      ...(runtimeExports ? { exports: runtimeExports } : {}),
    };
    writeJson(path.join(distPkgDir, 'package.json'), runtimeManifest);

    // Link ONLY production `dependencies` (NEVER `devDependencies`):
    // - Workspace packages -> compiled `dist-server/packages/*`
    // - Third-party packages -> `<repo>/<ws>/node_modules/<dep>` (which stays valid in both
    //   local dev and Docker's pruned `prod-deps` stage even when `.pnpm` peer hashes differ)
    const prodDeps = pkg.dependencies ?? {};
    const distNodeModules = path.join(distPkgDir, 'node_modules');

    for (const [depName, depSpec] of Object.entries(prodDeps)) {
      const linkPath = path.join(distNodeModules, depName);
      if (typeof depSpec === 'string' && depSpec.startsWith('workspace:')) {
        const wsTarget = workspaceByName.get(depName);
        if (!wsTarget) {
          fail(`Workspace dependency "${depName}" of ${pkg.name} is not in WORKSPACE_PACKAGES`);
        }
        createRelativeSymlink(linkPath, wsTarget.distDir);
        linkedWorkspaceCount += 1;
      } else {
        const sourceDepPath = path.join(REPO_ROOT, relPath, 'node_modules', depName);
        if (!fs.existsSync(sourceDepPath)) {
          fail(
            `Missing production dependency "${depName}" at ${path.relative(REPO_ROOT, sourceDepPath)}. Run \`pnpm install\` first.`,
          );
        }
        createRelativeSymlink(linkPath, sourceDepPath);
        linkedProdDepCount += 1;
      }
    }
  }

  // 6. Copy SQL migration files into dist-server/packages/db/sql
  const srcSqlDir = path.join(REPO_ROOT, 'packages/db/sql');
  const distSqlDir = path.join(DIST_ROOT, 'packages/db/sql');
  if (!fs.existsSync(srcSqlDir)) {
    fail(`Missing SQL migrations directory: ${path.relative(REPO_ROOT, srcSqlDir)}`);
  }
  const sqlFiles = fs
    .readdirSync(srcSqlDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
  if (sqlFiles.length === 0) {
    fail('No .sql migration files found in packages/db/sql');
  }
  fs.mkdirSync(distSqlDir, { recursive: true });
  for (const sqlFile of sqlFiles) {
    fs.copyFileSync(path.join(srcSqlDir, sqlFile), path.join(distSqlDir, sqlFile));
  }

  // 7. Bundle built single-origin Web UI (apps/web/dist -> dist-server/apps/web/dist)
  //    Matches `path.resolve(__dirname, '../../web/dist')` in apps/server/src/index.ts
  const srcWebDist = path.join(REPO_ROOT, 'apps/web/dist');
  const srcWebIndex = path.join(srcWebDist, 'index.html');
  const distWebDist = path.join(DIST_ROOT, 'apps/web/dist');
  const hasWebDist = fs.existsSync(srcWebIndex);

  if (hasWebDist) {
    fs.cpSync(srcWebDist, distWebDist, { recursive: true });
  } else if (process.env.REQUIRE_WEB_DIST === '1') {
    fail(
      'REQUIRE_WEB_DIST=1 is set, but apps/web/dist/index.html was not found. Run `pnpm build:web` first.',
    );
  }

  console.log(
    `[build:server] OK — ${emittedJsCount} JS modules, ${sqlFiles.length} SQL migrations, ` +
      `${linkedWorkspaceCount} workspace links, ${linkedProdDepCount} prod dep links, ` +
      `web UI: ${hasWebDist ? 'bundled (dist-server/apps/web/dist)' : 'skipped (run pnpm build:web first)'}.`,
  );
  console.log('[build:server] Entrypoint: node dist-server/apps/server/src/index.js');
}

main();
