import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLASSIFIER_URL = pathToFileURL(
  path.join(REPO_ROOT, 'scripts/classify-pr-risk.mjs'),
).href;

describe('Fail-Closed PR Risk Tier Classifier (.github/merge-policy.json)', () => {
  it('loads canonical policy in shadow mode with fail-closed high default', async () => {
    const { loadMergePolicy } = await import(CLASSIFIER_URL);
    const policy = loadMergePolicy();
    expect(policy.schemaVersion).toBe('cotejo.merge_policy.v1');
    expect(policy.mode).toBe('shadow');
    expect(policy.autoMergeEnabled).toBe(false);
    expect(policy.defaultTier).toBe('high');
    expect(policy.codexReviewBudget.maxRoundsPerPr).toBe(3);
    expect(policy.codexReviewBudget.resetBudgetOnNewCommit).toBe(false);
    expect(policy.codexReviewBudget.silenceOrTimeoutCountsAsApproval).toBe(false);
  });

  it('classifies explicitly allowlisted informational docs as low while keeping autoMergeEligible false in shadow mode', async () => {
    const { classifyDiffEntries } = await import(CLASSIFIER_URL);
    const res = classifyDiffEntries([
      {
        status: 'M',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '100644',
        newMode: '100644',
      },
    ]);
    expect(res.tier).toBe('low');
    expect(res.mode).toBe('shadow');
    expect(res.autoMergeEligible).toBe(false);
  });

  it('defaults unknown paths and empty diffs to high (fail-closed)', async () => {
    const { classifyDiffEntries } = await import(CLASSIFIER_URL);

    expect(classifyDiffEntries([]).tier).toBe('high');
    expect(classifyDiffEntries([]).reasons).toContain('INCOMPLETE_OR_EMPTY_DIFF');

    const unknown = classifyDiffEntries([
      { status: 'A', path: 'docs/some-new-unlisted-spec.md', oldMode: '000000', newMode: '100644' },
    ]);
    expect(unknown.tier).toBe('high');
    expect(unknown.reasons[0]).toContain('UNKNOWN_PATH_DEFAULT_HIGH');
  });

  it('always classifies protected surfaces, shared primitives, verifiers, normative docs, and manifests as high', async () => {
    const { classifyDiffEntries } = await import(CLASSIFIER_URL);
    const highPaths = [
      'AGENTS.md',
      '.github/merge-policy.json',
      '.github/workflows/ci.yml',
      'package.json',
      'scripts/verify-boundaries.mjs',
      'scripts/migrate-db.mjs',
      'packages/adapters/src/shared/primitives.ts',
      'packages/adapters/src/live/sii-pull-adapter.ts',
      'packages/adapters/src/broker/egress-broker.ts',
      'packages/db/sql/20261229100000_new_table.sql',
      'packages/mcp/src/server.ts',
      'packages/core/src/evaluate-cession.ts',
      'apps/server/src/auth.ts',
      'docs/AX-FIRST-PRINCIPLES.md',
      'docs/BDD-SPEC.md',
    ];
    for (const p of highPaths) {
      const res = classifyDiffEntries([
        { status: 'M', path: p, oldMode: '100644', newMode: '100644' },
      ]);
      expect(res.tier, `Expected ${p} to classify as high`).toBe('high');
      expect(res.autoMergeEligible).toBe(false);
    }
  });

  it('escalates renames from high to low, deletions, symlinks, and mode changes to high', async () => {
    const { classifyDiffEntries } = await import(CLASSIFIER_URL);

    // Rename from protected surface to low allowlist -> MUST remain high!
    const renamed = classifyDiffEntries([
      {
        status: 'R',
        oldPath: 'AGENTS.md',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '100644',
        newMode: '100644',
      },
    ]);
    expect(renamed.tier).toBe('high');

    // Deletion of low-allowlist file -> MUST escalate to high!
    const deleted = classifyDiffEntries([
      {
        status: 'D',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '100644',
        newMode: '000000',
      },
    ]);
    expect(deleted.tier).toBe('high');

    // Symlink -> MUST escalate to high!
    const symlink = classifyDiffEntries([
      {
        status: 'A',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '000000',
        newMode: '120000',
      },
    ]);
    expect(symlink.tier).toBe('high');

    // Mode change (100644 -> 100755) -> MUST escalate to high!
    const chmod = classifyDiffEntries([
      {
        status: 'M',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '100644',
        newMode: '100755',
      },
    ]);
    expect(chmod.tier).toBe('high');

    // Rename or copy omitting oldPath -> MUST fail closed to high!
    const renameMissingOldPath = classifyDiffEntries([
      {
        status: 'R',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '100644',
        newMode: '100644',
      },
    ]);
    expect(renameMissingOldPath.tier).toBe('high');
    expect(renameMissingOldPath.reasons[0]).toContain('INCOMPLETE_RENAME_OR_COPY_METADATA');

    const copyBlankOldPath = classifyDiffEntries([
      {
        status: 'C100',
        oldPath: '   ',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '100644',
        newMode: '100644',
      },
    ]);
    expect(copyBlankOldPath.tier).toBe('high');
    expect(copyBlankOldPath.reasons[0]).toContain('INCOMPLETE_RENAME_OR_COPY_METADATA');

    // Missing or invalid file modes MUST fail closed to high (never assume 100644)
    const missingModesModify = classifyDiffEntries([
      {
        status: 'M',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
      },
    ]);
    expect(missingModesModify.tier).toBe('high');
    expect(missingModesModify.reasons[0]).toContain('INCOMPLETE_OR_INVALID_FILE_MODE');

    const missingNewModeAdd = classifyDiffEntries([
      {
        status: 'A',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
      },
    ]);
    expect(missingNewModeAdd.tier).toBe('high');
    expect(missingNewModeAdd.reasons[0]).toContain('INCOMPLETE_OR_INVALID_FILE_MODE');

    const invalidOctalMode = classifyDiffEntries([
      {
        status: 'M',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '100644',
        newMode: 'invalid',
      },
    ]);
    expect(invalidOctalMode.tier).toBe('high');
    expect(invalidOctalMode.reasons[0]).toContain('INCOMPLETE_OR_INVALID_FILE_MODE');

    // Gitlink/submodule mode (160000) MUST escalate to high
    const gitlinkMode = classifyDiffEntries([
      {
        status: 'M',
        path: 'docs/OMITTED-REVENUE-13W-CASHFLOW.md',
        oldMode: '160000',
        newMode: '160000',
      },
    ]);
    expect(gitlinkMode.tier).toBe('high');
    expect(gitlinkMode.reasons[0]).toContain('NON_REGULAR_FILE_MODE');
  });

  it('loads default classification policy strictly from the trusted base git ref and fails closed when absent', async () => {
    const { classifyGitRange, loadMergePolicyFromGitRef } = await import(CLASSIFIER_URL);

    // Loading from a non-existent ref or revision lacking .github/merge-policy.json MUST fail closed to high
    const missingRef = loadMergePolicyFromGitRef('0000000000000000000000000000000000000000');
    expect(missingRef.ok).toBe(false);
    expect(missingRef.reason).toContain('BASE_POLICY_UNAVAILABLE_FAIL_CLOSED');

    const rangeMissingBasePolicy = classifyGitRange({
      baseRef: '0000000000000000000000000000000000000000',
      headRef: 'HEAD',
    });
    expect(rangeMissingBasePolicy.tier).toBe('high');
    expect(rangeMissingBasePolicy.autoMergeEligible).toBe(false);
    expect(rangeMissingBasePolicy.reasons[0]).toContain('BASE_POLICY_UNAVAILABLE_FAIL_CLOSED');
  });
});
