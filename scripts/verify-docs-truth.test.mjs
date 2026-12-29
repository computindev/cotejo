import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluateDocsTruth,
  extractMarkdownLinks,
  loadRepoDocs,
  runNegativeSelfTests,
} from './verify-docs-truth.mjs';
import { discoverVerifiers } from './verify-all-drills.mjs';

test('verify-docs-truth.mjs is auto-discovered as offline by verify-all-drills', () => {
  const grouped = discoverVerifiers();
  assert.ok(grouped.offline.includes('verify-docs-truth.mjs'));
  assert.ok(!grouped.offline.includes('verify-docs-truth.test.mjs'));
});

test('repository docs pass truth, link, and built-in negative self-tests', () => {
  const loaded = loadRepoDocs();
  const res = evaluateDocsTruth(loaded);

  assert.equal(res.ok, true, `Unexpected violations: ${JSON.stringify(res.violations, null, 2)}`);
  assert.equal(res.canonical.actDecision, 'HOLD_CLOSED');
  assert.equal(res.canonical.limitedSyncStatusOnly, true);
  assert.equal(res.canonical.rpetcAutomaticDisabled, true);
  assert.equal(res.canonical.fileFormatsUncorroborated, true);
  assert.ok(res.checkedLinks >= 40, `Expected >= 40 checked relative links, got ${res.checkedLinks}`);

  const negativeResults = runNegativeSelfTests(loaded);
  assert.ok(negativeResults.length >= 8);
});

test('rejects local filesystem paths, path traversal, and RPETC automatic-enabled claims', () => {
  const loaded = loadRepoDocs();

  const withLocalPath = new Map(loaded.docsMap);
  withLocalPath.set('README.md', `${withLocalPath.get('README.md')}\n\n[leak](/home/dev/secret.md)\n`);
  const localRes = evaluateDocsTruth({ ...loaded, docsMap: withLocalPath });
  assert.equal(localRes.ok, false);
  assert.ok(localRes.violations.some((v) => v.code === 'FORBIDDEN_LOCAL_PATH_LINK'));

  const withTraversal = new Map(loaded.docsMap);
  withTraversal.set('docs/INDEX.md', `${withTraversal.get('docs/INDEX.md')}\n\n[up](../../../etc/passwd)\n`);
  const traversalRes = evaluateDocsTruth({ ...loaded, docsMap: withTraversal });
  assert.equal(traversalRes.ok, false);
  assert.ok(traversalRes.violations.some((v) => v.code === 'LINK_ESCAPES_REPO_ROOT'));

  const withAutoRpetc = new Map(loaded.docsMap);
  withAutoRpetc.set(
    'docs/vision/sii-rpetc.md',
    `${withAutoRpetc.get('docs/vision/sii-rpetc.md')}\n\nEstado: automaticChannelEnabled: true.\n`,
  );
  const rpetcRes = evaluateDocsTruth({ ...loaded, docsMap: withAutoRpetc });
  assert.equal(rpetcRes.ok, false);
  assert.ok(rpetcRes.violations.some((v) => v.code === 'RPETC_CONTRADICTION'));
});

test('extractMarkdownLinks ignores fenced code blocks and inline code', () => {
  const md = [
    'Real link: [act](docs/PILOT-READINESS-ACT.md#section)',
    'Inline code: `[ignored](docs/NOPE.md)`',
    '```md',
    '[fenced](docs/ALSO_NOPE.md)',
    '```',
  ].join('\n');

  const links = extractMarkdownLinks(md);
  assert.deepEqual(links, [{ line: 1, target: 'docs/PILOT-READINESS-ACT.md#section' }]);
});

test('fails closed on unparseable RPETC gate status and isolates HOLD_CLOSED negative self-tests under GO_PILOT', () => {
  const loaded = loadRepoDocs();

  const withUnparseableRpetc = new Map(loaded.docsMap);
  withUnparseableRpetc.set(
    'docs/RPETC-HOMOLOGATION-GATE.md',
    '# Nonempty gate text with unrecognized status format\n',
  );
  withUnparseableRpetc.set(
    'README.md',
    `${withUnparseableRpetc.get('README.md')}\n\nautomaticChannelEnabled: true\n`,
  );
  const unparseableRes = evaluateDocsTruth({ ...loaded, docsMap: withUnparseableRpetc });
  assert.equal(unparseableRes.ok, false);
  assert.ok(unparseableRes.violations.some((v) => v.code === 'UNPARSEABLE_RPETC_GATE_STATUS'));

  const withGoPilotAct = new Map(loaded.docsMap);
  withGoPilotAct.set(
    'docs/PILOT-READINESS-ACT.md',
    withGoPilotAct.get('docs/PILOT-READINESS-ACT.md').replace('`HOLD_CLOSED`', '`GO_PILOT`'),
  );
  const negativeUnderGoPilot = runNegativeSelfTests({ ...loaded, docsMap: withGoPilotAct });
  assert.ok(negativeUnderGoPilot.length >= 10);
});
