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
  assert.ok(res.violations.some((v) => v.code === 'MISSING_TECHNICAL_AGGREGATE'));
});

test('verifyPilotReadinessAct rejects mutated published technical aggregates (suites, unsafe batches, egress, missing rows)', async () => {
  const coreEntry = path.join(REPO_ROOT, 'dist-server/packages/core/src/index.js');
  if (!fs.existsSync(coreEntry)) return;
  const core = await import(coreEntry);
  const actDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs/PILOT-READINESS-ACT.md'), 'utf8');

  // Genuine act must parse all technical aggregates cleanly and verify OK.
  const parsed = parsePilotReadinessActDoc(actDoc);
  assert.deepEqual(parsed.suites, { status: 'PASS', passed: 8, required: 8 });
  assert.deepEqual(parsed.incidentDrill, { status: 'PASS', passed: 4, required: 4 });
  assert.deepEqual(parsed.outboundEgress, { blockedYes: true, attempts: 0 });
  assert.equal(parsed.hostedDependenciesCount, 0);
  assert.equal(parsed.batchesEnabledWithMissingEvidence, 0);
  assert.equal(parsed.obsoleteAuthorizationsRevived, 0);
  assert.equal(verifyPilotReadinessAct({ docMarkdown: actDoc, core }).ok, true);

  // 1. Mutating suites PASS (8/8) -> FAIL (7/8) must fail actSha256 verification.
  const failedSuites = actDoc.replace('`PASS (8/8)`', '`FAIL (7/8)`');
  const suitesRes = verifyPilotReadinessAct({ docMarkdown: failedSuites, core });
  assert.equal(suitesRes.ok, false);
  assert.ok(suitesRes.violations.some((v) => v.code === 'ACT_SHA256_MISMATCH'));

  // 2. Mutating batchesEnabledWithMissingEvidence 0 -> 1 must fail actSha256 verification.
  const unsafeBatch = actDoc.replace(
    /(\|\s*Lotes habilitados con evidencia obligatoria ausente\s*\|\s*`)0(`\s*\|)/,
    '$11$2',
  );
  const batchRes = verifyPilotReadinessAct({ docMarkdown: unsafeBatch, core });
  assert.equal(batchRes.ok, false);
  assert.ok(batchRes.violations.some((v) => v.code === 'ACT_SHA256_MISMATCH'));

  // 3. Mutating outbound egress attempts 0 -> 3 must fail closed.
  const egressLeak = actDoc.replace('`Sí (0 intentos salientes)`', '`No (3 intentos salientes)`');
  const egressRes = verifyPilotReadinessAct({ docMarkdown: egressLeak, core });
  assert.equal(egressRes.ok, false);
  assert.ok(egressRes.violations.some((v) => v.code === 'ACT_SHA256_MISMATCH'));

  // 4. Deleting a mandatory technical aggregate row must fail with MISSING_TECHNICAL_AGGREGATE.
  const missingRow = actDoc.replace(/^.*Lotes habilitados con evidencia obligatoria ausente.*\n/m, '');
  const missingRes = verifyPilotReadinessAct({ docMarkdown: missingRow, core });
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.violations.some((v) => v.code === 'MISSING_TECHNICAL_AGGREGATE'));
});
