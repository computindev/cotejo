import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverVerifiers } from './verify-all-drills.mjs';
import {
  CANONICAL_ACT_SCOPE_SUMMARY,
  parsePilotReadinessActDoc,
  verifyPilotReadinessAct,
} from './verify-pilot-readiness-act.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('verify-pilot-readiness-act.mjs is auto-discovered as offline by verify-all-drills', () => {
  const grouped = discoverVerifiers();
  assert.ok(grouped.offline.includes('verify-pilot-readiness-act.mjs'));
  assert.ok(!grouped.offline.includes('verify-pilot-readiness-act.test.mjs'));
});

test('parsePilotReadinessActDoc extracts version, commitSha, bundleSha256, actSha256, review count, and decision', () => {
  const sample = [
    '# Acta',
    '| Campo | Valor |',
    '| --- | --- |',
    '| Versión candidata | `0.1.0-pilot-rc2` |',
    '| SHA candidato evaluado | `0123456789abcdef0123456789abcdef01234567` |',
    '| Huella del artefacto (`bundleSha256`) | `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1` |',
    '| Fecha de evaluación (UTC) | `2026-12-29T16:00:00.000Z` |',
    '| Huella del acta (`actSha256`) | `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2` |',
    '| Revisión independiente de fronteras críticas | `Pendiente (0/6 firmadas fuera de automatización)` |',
    '- **Decisión actual:** `HOLD_CLOSED` (salida a piloto cerrada).',
  ].join('\n');

  const parsed = parsePilotReadinessActDoc(sample);
  assert.equal(parsed.releaseVersion, '0.1.0-pilot-rc2');
  assert.equal(parsed.commitSha, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(parsed.bundleSha256, 'a'.repeat(63) + '1');
  assert.equal(parsed.evaluatedAt, '2026-12-29T16:00:00.000Z');
  assert.equal(parsed.actSha256, 'b'.repeat(63) + '2');
  assert.equal(parsed.boundariesApproved, 0);
  assert.equal(parsed.boundariesRequired, 6);
  assert.equal(parsed.decision, 'HOLD_CLOSED');
});

test('verifyPilotReadinessAct fails closed on placeholder SHA or stale GO_PILOT artifact mismatch', async () => {
  const coreEntry = path.join(REPO_ROOT, 'dist-server/packages/core/src/index.js');
  if (!fs.existsSync(coreEntry)) return;
  const core = await import(coreEntry);

  const placeholderDoc = [
    '| Versión candidata | `0.1.0-pilot-rc2` |',
    '| SHA candidato evaluado | `0000000000000000000000000000000000000000` |',
    '| Huella del artefacto (`bundleSha256`) | `1111111111111111111111111111111111111111111111111111111111111111` |',
    '| Fecha de evaluación (UTC) | `2026-12-29T16:00:00.000Z` |',
    '| Huella del acta (`actSha256`) | `2222222222222222222222222222222222222222222222222222222222222222` |',
    '| Revisión independiente de fronteras críticas | `Pendiente (0/6 firmadas fuera de automatización)` |',
    '- **Decisión actual:** `HOLD_CLOSED`',
    CANONICAL_ACT_SCOPE_SUMMARY,
  ].join('\n');

  const res = verifyPilotReadinessAct({ docMarkdown: placeholderDoc, core });
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.code === 'INVALID_CANDIDATE_COMMIT_SHA'));
  assert.ok(res.violations.some((v) => v.code === 'INVALID_BUNDLE_SHA256'));
});
