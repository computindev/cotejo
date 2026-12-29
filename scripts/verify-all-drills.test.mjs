import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  classifyVerifier,
  discoverVerifiers,
  parseArgs,
  selectVerifiers,
} from './verify-all-drills.mjs';

test('classifies repo verifiers and auto-discovers offline scripts', () => {
  const grouped = discoverVerifiers();

  assert.deepEqual(grouped.self, ['verify-all-drills.mjs']);
  assert.deepEqual(grouped.static, ['verify-boundaries.mjs']);
  assert.deepEqual(grouped.profiles, ['verify-profiles.mjs']);
  assert.deepEqual(grouped['profile-start'], ['verify-profile-start.mjs']);
  assert.deepEqual(grouped.db, [
    'verify-autonomous-exit.mjs',
    'verify-portable-restore-and-exit.mjs',
  ]);
  assert.ok(grouped.offline.includes('verify-oss-package.mjs'));
  assert.ok(grouped.offline.includes('verify-capability-catalog.mjs'));
  assert.ok(grouped.offline.includes('verify-rpetc-homologation.mjs'));
  assert.ok(grouped.offline.includes('verify-omitted-revenue-13w.mjs'));
  assert.ok(!grouped.offline.includes('verify-all-drills.test.mjs'));
});

test('auto-discovers a newly added verify-*.mjs file as offline without config edits', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-drills-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'verify-future-check.mjs'), '// synthetic\n');
    fs.writeFileSync(path.join(tmpDir, 'verify-future-check.test.mjs'), '// test ignored\n');
    fs.writeFileSync(path.join(tmpDir, 'verify-boundaries.mjs'), '// static\n');
    fs.writeFileSync(path.join(tmpDir, 'verify-autonomous-exit.mjs'), '// db\n');
    fs.writeFileSync(path.join(tmpDir, 'helper-lib.mjs'), '// ignored\n');

    const grouped = discoverVerifiers(tmpDir);
    assert.deepEqual(grouped.offline, ['verify-future-check.mjs']);
    assert.deepEqual(grouped.static, ['verify-boundaries.mjs']);
    assert.deepEqual(grouped.db, ['verify-autonomous-exit.mjs']);
    assert.equal(classifyVerifier('verify-brand-new.mjs'), 'offline');
    assert.deepEqual(selectVerifiers(grouped, 'offline'), ['verify-future-check.mjs']);
    assert.deepEqual(selectVerifiers(grouped, 'all'), [
      'verify-future-check.mjs',
      'verify-autonomous-exit.mjs',
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseArgs defaults to offline and rejects unknown or conflicting flags', () => {
  assert.deepEqual(parseArgs([]), { mode: 'offline', listOnly: false });
  assert.deepEqual(parseArgs(['--db']), { mode: 'db', listOnly: false });
  assert.deepEqual(parseArgs(['--profiles', '--list']), { mode: 'profiles', listOnly: true });
  assert.deepEqual(parseArgs(['--all']), { mode: 'all', listOnly: false });

  assert.throws(() => parseArgs(['--bogus']), /Unknown flag/);
  assert.throws(() => parseArgs(['--offline', '--db']), /Conflicting mode flags/);
  assert.throws(() => parseArgs(['unexpected']), /Unexpected positional argument/);
});
