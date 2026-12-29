#!/usr/bin/env node
/**
 * Fail-Closed PR Risk Tier Classifier for `.github/merge-policy.json`.
 *
 * Zero external dependencies. Evaluates changed files (including renames,
 * deletions, symlinks, file-mode changes, and unknown paths) strictly against
 * the canonical machine-readable policy loaded from the trusted `baseRef`
 * revision (`git show <baseRef>:.github/merge-policy.json`):
 * - By default, policy is read from `--base` (never from the untrusted PR working tree),
 *   so a PR cannot alter its own classification rules.
 * - If the base revision does not yet contain `.github/merge-policy.json` (or fails validation),
 *   classification fails closed to `tier: "high"`, `autoMergeEligible: false`.
 * - Unknown paths ALWAYS default to `high`.
 * - Empty or incomplete diffs fail closed to `high`.
 * - Rename/copy entries without a valid `oldPath` fail closed to `high`.
 * - Symlinks (`120000`), mode changes, and deletions ALWAYS escalate to `high`.
 * - Renames evaluate BOTH oldPath and newPath; highest applicable tier wins.
 * - In `shadow` mode (`autoMergeEnabled: false`), `autoMergeEligible` is ALWAYS `false`.
 *
 * Usage:
 *   node scripts/classify-pr-risk.mjs --base origin/main --head HEAD
 *   node scripts/classify-pr-risk.mjs --policy .github/merge-policy.json --json-changes '[...]'
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_POLICY_REL_PATH = '.github/merge-policy.json';
const DEFAULT_POLICY_PATH = path.join(REPO_ROOT, DEFAULT_POLICY_REL_PATH);

const TIER_RANK = Object.freeze({ low: 1, medium: 2, high: 3 });

export function parseAndValidateMergePolicy(rawJson) {
  const policy = JSON.parse(rawJson);
  if (
    !policy ||
    policy.schemaVersion !== 'cotejo.merge_policy.v1' ||
    policy.defaultTier !== 'high' ||
    !Array.isArray(policy.tiers?.low?.allowlist) ||
    !Array.isArray(policy.tiers?.medium?.allowlist) ||
    !Array.isArray(policy.tiers?.high?.explicitlyProtectedPrefixes)
  ) {
    throw new Error('Invalid or incomplete .github/merge-policy.json (fail-closed)');
  }
  return policy;
}

export function loadMergePolicy(policyPath = DEFAULT_POLICY_PATH) {
  const raw = fs.readFileSync(policyPath, 'utf8');
  return parseAndValidateMergePolicy(raw);
}

/**
 * Load the trusted merge policy directly from a git revision (`git show <baseRef>:.github/merge-policy.json`)
 * so a PR checkout cannot modify its own risk classification rules.
 * Returns `{ ok: true, policy }` or `{ ok: false, reason }` fail-closed.
 */
export function loadMergePolicyFromGitRef(baseRef, cwd = REPO_ROOT) {
  try {
    const raw = execFileSync('git', ['show', `${baseRef}:${DEFAULT_POLICY_REL_PATH}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, policy: parseAndValidateMergePolicy(raw), source: `${baseRef}:${DEFAULT_POLICY_REL_PATH}` };
  } catch (err) {
    const detail = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return {
      ok: false,
      reason: `BASE_POLICY_UNAVAILABLE_FAIL_CLOSED:${baseRef}:${DEFAULT_POLICY_REL_PATH} (${detail})`,
    };
  }
}

function normalizeRepoPath(p) {
  return String(p ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
}

function matchesProtectedPrefix(repoPath, prefixes) {
  for (const prefix of prefixes) {
    if (prefix.endsWith('/')) {
      if (repoPath.startsWith(prefix)) return prefix;
    } else if (
      repoPath === prefix ||
      repoPath.startsWith(`${prefix}.`) ||
      repoPath.startsWith(`${prefix}/`)
    ) {
      return prefix;
    }
  }
  return null;
}

function classifySinglePath(repoPath, policy) {
  const normalized = normalizeRepoPath(repoPath);
  if (!normalized || normalized.includes('..') || path.isAbsolute(normalized)) {
    return { tier: 'high', reason: `INVALID_OR_UNSAFE_PATH:${normalized}` };
  }

  const protectedHit = matchesProtectedPrefix(
    normalized,
    policy.tiers.high.explicitlyProtectedPrefixes,
  );
  if (protectedHit !== null) {
    return { tier: 'high', reason: `PROTECTED_SURFACE:${protectedHit}` };
  }

  if (policy.tiers.low.allowlist.includes(normalized)) {
    return { tier: 'low', reason: `LOW_ALLOWLIST:${normalized}` };
  }

  if (policy.tiers.medium.allowlist.includes(normalized)) {
    return { tier: 'medium', reason: `MEDIUM_ALLOWLIST:${normalized}` };
  }

  return { tier: policy.defaultTier, reason: `UNKNOWN_PATH_DEFAULT_HIGH:${normalized}` };
}

/**
 * Classify a list of diff entries:
 *   { status: 'A'|'M'|'D'|'R'|'C'|'T'|'U', path: string, oldPath?: string, oldMode?: string, newMode?: string }
 */
export function classifyDiffEntries(entries, policy = loadMergePolicy()) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return {
      schemaVersion: policy.schemaVersion,
      mode: policy.mode,
      tier: 'high',
      autoMergeEligible: false,
      reasons: ['INCOMPLETE_OR_EMPTY_DIFF'],
      fileClassifications: [],
    };
  }

  let highestTier = 'low';
  const reasons = [];
  const fileClassifications = [];

  const bump = (tier, reason) => {
    if (TIER_RANK[tier] > TIER_RANK[highestTier]) {
      highestTier = tier;
    }
    reasons.push(reason);
  };

  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.status !== 'string') {
      bump('high', 'MALFORMED_DIFF_ENTRY');
      continue;
    }

    const status = entry.status.trim().toUpperCase();
    const statusKind = status[0] ?? '';

    // Deletions always escalate to High (fail-closed)
    if (statusKind === 'D') {
      bump('high', `DELETION_ESCALATED_HIGH:${entry.path}`);
      fileClassifications.push({ path: entry.path, tier: 'high', reason: 'DELETION_ESCALATED_HIGH' });
      continue;
    }

    // Unknown git status fails closed
    if (!['A', 'M', 'R', 'C', 'T'].includes(statusKind)) {
      bump('high', `UNKNOWN_DIFF_STATUS:${status}:${entry.path}`);
      fileClassifications.push({ path: entry.path, tier: 'high', reason: 'UNKNOWN_DIFF_STATUS' });
      continue;
    }

    // Require explicit 6-digit octal file-mode metadata; never assume regular file (100644)
    const OCTAL_MODE_RE = /^[0-7]{6}$/;
    const hasValidOldMode = typeof entry.oldMode === 'string' && OCTAL_MODE_RE.test(entry.oldMode);
    const hasValidNewMode = typeof entry.newMode === 'string' && OCTAL_MODE_RE.test(entry.newMode);

    if (statusKind === 'T') {
      bump('high', `SYMLINK_OR_TYPECHANGE:${entry.path}`);
      fileClassifications.push({ path: entry.path, tier: 'high', reason: 'SYMLINK_OR_TYPECHANGE' });
      continue;
    }

    if (statusKind === 'A') {
      if (!hasValidNewMode || (entry.oldMode !== undefined && !hasValidOldMode)) {
        bump('high', `INCOMPLETE_OR_INVALID_FILE_MODE:${entry.path}`);
        fileClassifications.push({
          path: entry.path,
          tier: 'high',
          reason: 'INCOMPLETE_OR_INVALID_FILE_MODE',
        });
        continue;
      }
      if (entry.oldMode !== undefined && entry.oldMode !== '000000') {
        bump('high', `INCOMPLETE_OR_INVALID_FILE_MODE:${entry.path}`);
        fileClassifications.push({
          path: entry.path,
          tier: 'high',
          reason: 'INCOMPLETE_OR_INVALID_FILE_MODE',
        });
        continue;
      }
      if (entry.newMode === '120000') {
        bump('high', `SYMLINK_OR_TYPECHANGE:${entry.path}`);
        fileClassifications.push({ path: entry.path, tier: 'high', reason: 'SYMLINK_OR_TYPECHANGE' });
        continue;
      }
      if (entry.newMode === '100755') {
        bump('high', `EXECUTABLE_FILE_ADDED:${entry.path}`);
        fileClassifications.push({ path: entry.path, tier: 'high', reason: 'EXECUTABLE_FILE_ADDED' });
        continue;
      }
      if (entry.newMode !== '100644') {
        bump('high', `NON_REGULAR_FILE_MODE:${entry.path} (${entry.newMode})`);
        fileClassifications.push({ path: entry.path, tier: 'high', reason: 'NON_REGULAR_FILE_MODE' });
        continue;
      }
    } else {
      // M, R, C require both oldMode and newMode explicitly
      if (!hasValidOldMode || !hasValidNewMode || entry.oldMode === '000000' || entry.newMode === '000000') {
        bump('high', `INCOMPLETE_OR_INVALID_FILE_MODE:${entry.path}`);
        fileClassifications.push({
          path: entry.path,
          tier: 'high',
          reason: 'INCOMPLETE_OR_INVALID_FILE_MODE',
        });
        continue;
      }
      if (entry.oldMode === '120000' || entry.newMode === '120000') {
        bump('high', `SYMLINK_OR_TYPECHANGE:${entry.path}`);
        fileClassifications.push({ path: entry.path, tier: 'high', reason: 'SYMLINK_OR_TYPECHANGE' });
        continue;
      }
      if (entry.oldMode !== entry.newMode) {
        bump('high', `FILE_MODE_CHANGE:${entry.path} (${entry.oldMode}->${entry.newMode})`);
        fileClassifications.push({ path: entry.path, tier: 'high', reason: 'FILE_MODE_CHANGE' });
        continue;
      }
      if (entry.newMode !== '100644') {
        bump('high', `NON_REGULAR_FILE_MODE:${entry.path} (${entry.newMode})`);
        fileClassifications.push({ path: entry.path, tier: 'high', reason: 'NON_REGULAR_FILE_MODE' });
        continue;
      }
    }

    // Rename and copy entries MUST include a valid non-empty oldPath; otherwise fail closed to High
    if (statusKind === 'R' || statusKind === 'C') {
      if (typeof entry.oldPath !== 'string' || entry.oldPath.trim().length === 0) {
        bump('high', `INCOMPLETE_RENAME_OR_COPY_METADATA:${entry.path}`);
        fileClassifications.push({
          path: entry.path,
          tier: 'high',
          reason: 'INCOMPLETE_RENAME_OR_COPY_METADATA',
        });
        continue;
      }
    }

    const candidates = entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];
    let entryTier = 'low';
    const entryReasons = [];
    for (const candidate of candidates) {
      const res = classifySinglePath(candidate, policy);
      if (TIER_RANK[res.tier] > TIER_RANK[entryTier]) {
        entryTier = res.tier;
      }
      entryReasons.push(res.reason);
    }

    bump(entryTier, entryReasons.join(' + '));
    fileClassifications.push({
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      tier: entryTier,
      reason: entryReasons.join(' + '),
    });
  }

  const autoMergeEligible =
    policy.mode === 'enforce' && policy.autoMergeEnabled === true && highestTier === 'low';

  return {
    schemaVersion: policy.schemaVersion,
    mode: policy.mode,
    tier: highestTier,
    autoMergeEligible,
    reasons,
    fileClassifications,
  };
}

/**
 * Parse `git diff --raw -z --find-renames` output into structured entries.
 */
export function collectGitDiffEntries(baseRef, headRef = 'HEAD', cwd = REPO_ROOT) {
  const raw = execFileSync(
    'git',
    ['diff', '--raw', '-z', '--find-renames', `${baseRef}...${headRef}`],
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  if (!raw) return [];

  const tokens = raw.split('\0');
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i];
    if (!header) {
      i += 1;
      continue;
    }
    // Format: :<oldMode> <newMode> <oldSha> <newSha> <status>
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])(\d*)$/.exec(header);
    if (!match) {
      throw new Error(`Unexpected git diff --raw header: ${header}`);
    }
    const [, oldMode, newMode, statusChar] = match;
    if (statusChar === 'R' || statusChar === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      entries.push({ status: statusChar, oldPath, path: newPath, oldMode, newMode });
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      entries.push({ status: statusChar, path: filePath, oldMode, newMode });
      i += 2;
    }
  }
  return entries;
}

/**
 * End-to-end git diff classification using ONLY the trusted base-branch policy.
 * Never loads the PR working tree's own proposed policy unless an explicit `policyOverride`
 * is provided by the caller.
 */
export function classifyGitRange({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  policyOverride = null,
  cwd = REPO_ROOT,
} = {}) {
  let policy;
  let policySource;
  if (policyOverride) {
    policy = policyOverride;
    policySource = 'explicit_override';
  } else {
    const loaded = loadMergePolicyFromGitRef(baseRef, cwd);
    if (!loaded.ok) {
      return {
        schemaVersion: 'cotejo.merge_policy.v1',
        mode: 'shadow',
        policySource: `${baseRef}:${DEFAULT_POLICY_REL_PATH}`,
        tier: 'high',
        autoMergeEligible: false,
        reasons: [loaded.reason],
        fileClassifications: [],
      };
    }
    policy = loaded.policy;
    policySource = loaded.source;
  }

  const entries = collectGitDiffEntries(baseRef, headRef, cwd);
  return {
    policySource,
    ...classifyDiffEntries(entries, policy),
  };
}

function runCli() {
  const args = process.argv.slice(2);
  let baseRef = 'origin/main';
  let headRef = 'HEAD';
  let jsonChanges = null;
  let explicitPolicyPath = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--base' && args[i + 1]) {
      baseRef = args[++i];
    } else if (arg === '--head' && args[i + 1]) {
      headRef = args[++i];
    } else if (arg === '--policy' && args[i + 1]) {
      explicitPolicyPath = args[++i];
    } else if (arg === '--json-changes' && args[i + 1]) {
      jsonChanges = JSON.parse(args[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/classify-pr-risk.mjs [--base origin/main] [--head HEAD] [--policy PATH] [--json-changes JSON]',
      );
      process.exit(0);
    }
  }

  if (jsonChanges !== null) {
    const policy = explicitPolicyPath
      ? loadMergePolicy(explicitPolicyPath)
      : (() => {
          const loaded = loadMergePolicyFromGitRef(baseRef);
          if (!loaded.ok) {
            return null;
          }
          return loaded.policy;
        })();
    if (!policy) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: 'cotejo.merge_policy.v1',
            mode: 'shadow',
            policySource: `${baseRef}:${DEFAULT_POLICY_REL_PATH}`,
            tier: 'high',
            autoMergeEligible: false,
            reasons: [`BASE_POLICY_UNAVAILABLE_FAIL_CLOSED:${baseRef}:${DEFAULT_POLICY_REL_PATH}`],
            fileClassifications: [],
          },
          null,
          2,
        ),
      );
      return;
    }
    const report = classifyDiffEntries(jsonChanges, policy);
    console.log(
      JSON.stringify(
        {
          policySource: explicitPolicyPath ?? `${baseRef}:${DEFAULT_POLICY_REL_PATH}`,
          ...report,
        },
        null,
        2,
      ),
    );
    return;
  }

  const report = classifyGitRange({
    baseRef,
    headRef,
    policyOverride: explicitPolicyPath ? loadMergePolicy(explicitPolicyPath) : null,
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
