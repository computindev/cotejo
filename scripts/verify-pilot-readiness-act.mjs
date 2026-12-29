#!/usr/bin/env node
/**
 * Offline Reproducible Pilot Readiness Act & Gate Verifier (Issue #80).
 *
 * Auto-discovered by `pnpm verify:drills --offline` (zero DB, zero network, zero secrets).
 *
 * Fail-closed checks:
 * 1. Parses version, candidate commit SHA, artifact `bundleSha256`, evaluation timestamp,
 *    scope summary, aggregate counts, `actSha256`, and enablement decision from
 *    `docs/PILOT-READINESS-ACT.md`.
 * 2. Recomputes `evaluatePilotReadinessGate` from `dist-server/packages/core/src/index.js`
 *    and verifies `actSha256` and `decision` (`HOLD_CLOSED` while `0/6` independent human
 *    boundary reviews are signed) match byte-for-byte.
 * 3. Rejects placeholder SHAs, missing critical boundary names, missing invalidation rules,
 *    or public-hygiene leaks (emails, RUTs, private keys).
 * 4. Compares the act's `bundleSha256` against the compiled `dist-server/` bundle digest
 *    (reporting `matchesCurrentBuild` and failing closed if a `GO_PILOT` act ever targets
 *    a different artifact digest).
 * 5. Executes built-in negative gate tests proving missing, expired, wrong-version,
 *    wrong-SHA, wrong-artifact, and agent/automated sign-offs ALWAYS keep `HOLD_CLOSED`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectDistributionDir } from './oss-provenance-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CORE_ENTRY = path.join(REPO_ROOT, 'dist-server/packages/core/src/index.js');
const DIST_SERVER_DIR = path.join(REPO_ROOT, 'dist-server');
const ACT_DOC_PATH = path.join(REPO_ROOT, 'docs/PILOT-READINESS-ACT.md');

export const CANONICAL_ACT_SCOPE_SUMMARY =
  'Operacion autonoma por archivos self-hosted sin servicios externos, suite integral, portabilidad y ensayo reproducible de incidentes.';

function extractTableValue(markdown, labelPattern) {
  const re = new RegExp(`\\|\\s*${labelPattern}\\s*\\|\\s*\`([^\`]+)\`\\s*\\|`, 'i');
  const match = markdown.match(re);
  return match ? match[1].trim() : null;
}

function parseNonNegInt(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/^(\d+)$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parsePassFailCount(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/^(PASS|FAIL)\s*\((\d+)\/(\d+)\)$/i);
  if (!match) return null;
  const status = match[1].toUpperCase();
  const passed = Number(match[2]);
  const required = Number(match[3]);
  if (!Number.isSafeInteger(passed) || !Number.isSafeInteger(required)) return null;
  return { status, passed, required };
}

function parseOutboundEgressRow(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/^(S[íi]|No)\s*\((\d+)\s+intentos?\s+salientes?\)$/i);
  if (!match) return null;
  const blockedYes = /^s[íi]$/i.test(match[1]);
  const attempts = Number(match[2]);
  if (!Number.isSafeInteger(attempts) || attempts < 0) return null;
  return { blockedYes, attempts };
}

export function parsePilotReadinessActDoc(markdown) {
  const releaseVersion = extractTableValue(markdown, 'Versión candidata');
  const commitSha = extractTableValue(markdown, 'SHA candidato evaluado');
  const bundleSha256 = extractTableValue(markdown, 'Huella del artefacto \\(`bundleSha256`\\)');
  const evaluatedAt = extractTableValue(markdown, 'Fecha de evaluación \\(UTC\\)');
  const actSha256 = extractTableValue(markdown, 'Huella del acta \\(`actSha256`\\)');

  const decisionMatches = [
    ...markdown.matchAll(/\*\*Decisión actual:\*\*\s*`(HOLD_CLOSED|GO_PILOT)`/g),
  ];
  const decision = decisionMatches.length === 1 ? decisionMatches[0][1] : null;

  const reviewCountMatch = markdown.match(
    /Revisión independiente de fronteras críticas\s*\|\s*`[^`]*?(\d+)\/(\d+)[^`]*`/,
  );
  const boundariesApproved = reviewCountMatch ? Number(reviewCountMatch[1]) : null;
  const boundariesRequired = reviewCountMatch ? Number(reviewCountMatch[2]) : null;

  const suitesRaw = extractTableValue(markdown, 'Suites técnicas automatizadas');
  const incidentDrillRaw = extractTableValue(
    markdown,
    'Fases del ensayo de incidentes y recuperación',
  );
  const outboundEgressRaw = extractTableValue(
    markdown,
    'Salida de red externa bloqueada verificada',
  );
  const hostedDependenciesRaw = extractTableValue(
    markdown,
    'Dependencias alojadas \\/ proveedor \\/ modelo requeridas',
  );
  const missingEvidenceBatchesRaw = extractTableValue(
    markdown,
    'Lotes habilitados con evidencia obligatoria ausente',
  );
  const obsoleteAuthRevivedRaw = extractTableValue(
    markdown,
    'Autorizaciones obsoletas revividas tras caída o restauración',
  );

  const suites = parsePassFailCount(suitesRaw);
  const incidentDrill = parsePassFailCount(incidentDrillRaw);
  const outboundEgress = parseOutboundEgressRow(outboundEgressRaw);
  const hostedDependenciesCount = parseNonNegInt(hostedDependenciesRaw);
  const batchesEnabledWithMissingEvidence = parseNonNegInt(missingEvidenceBatchesRaw);
  const obsoleteAuthorizationsRevived = parseNonNegInt(obsoleteAuthRevivedRaw);

  return {
    releaseVersion,
    commitSha,
    bundleSha256,
    evaluatedAt,
    actSha256,
    decision,
    decisionMatchCount: decisionMatches.length,
    boundariesApproved,
    boundariesRequired,
    suites,
    incidentDrill,
    outboundEgress,
    hostedDependenciesCount,
    batchesEnabledWithMissingEvidence,
    obsoleteAuthorizationsRevived,
  };
}

export function verifyPilotReadinessAct({
  docMarkdown,
  core,
  liveBundleSha256 = null,
}) {
  const violations = [];
  const parsed = parsePilotReadinessActDoc(docMarkdown);

  if (!parsed.releaseVersion) {
    violations.push({ code: 'MISSING_RELEASE_VERSION', message: 'Missing release version in act.' });
  }
  if (!parsed.commitSha || !/^[0-9a-f]{40}$/.test(parsed.commitSha) || /^([0-9a-f])\1{39}$/.test(parsed.commitSha)) {
    violations.push({
      code: 'INVALID_CANDIDATE_COMMIT_SHA',
      message: `Expected non-placeholder 40-char hex commit SHA, got "${String(parsed.commitSha)}".`,
    });
  }
  if (
    !parsed.bundleSha256 ||
    !/^[0-9a-f]{64}$/.test(parsed.bundleSha256) ||
    /^([0-9a-f])\1{63}$/.test(parsed.bundleSha256)
  ) {
    violations.push({
      code: 'INVALID_BUNDLE_SHA256',
      message: `Expected non-placeholder 64-char hex bundleSha256, got "${String(parsed.bundleSha256)}".`,
    });
  }
  if (!parsed.evaluatedAt || !Number.isFinite(Date.parse(parsed.evaluatedAt))) {
    violations.push({
      code: 'INVALID_EVALUATED_AT',
      message: `Expected valid ISO-8601 UTC evaluatedAt, got "${String(parsed.evaluatedAt)}".`,
    });
  }
  if (!parsed.actSha256 || !/^[0-9a-f]{64}$/.test(parsed.actSha256)) {
    violations.push({
      code: 'INVALID_ACT_SHA256',
      message: `Expected 64-char hex actSha256, got "${String(parsed.actSha256)}".`,
    });
  }
  if (parsed.decisionMatchCount !== 1 || !parsed.decision) {
    violations.push({
      code: 'UNPARSEABLE_DECISION',
      message: `Expected exactly 1 canonical decision marker, found ${parsed.decisionMatchCount}.`,
    });
  }
  if (
    parsed.boundariesApproved === null ||
    parsed.boundariesRequired !== core.REQUIRED_REVIEW_BOUNDARIES.length
  ) {
    violations.push({
      code: 'INVALID_BOUNDARY_REVIEW_COUNT',
      message: `Expected explicit N/${core.REQUIRED_REVIEW_BOUNDARIES.length} independent boundary review count.`,
    });
  }

  // Strictly validate all published technical aggregate rows before recomputing the act.
  let technicalAggregatesParseable = true;
  if (!parsed.suites) {
    technicalAggregatesParseable = false;
    violations.push({
      code: 'MISSING_TECHNICAL_AGGREGATE',
      message: 'Missing or unparseable "Suites técnicas automatizadas" aggregate row.',
    });
  } else if (
    parsed.suites.required !== core.REQUIRED_VERIFICATION_SUITES.length ||
    parsed.suites.passed > parsed.suites.required ||
    (parsed.suites.status === 'PASS' && parsed.suites.passed !== parsed.suites.required) ||
    (parsed.suites.status === 'FAIL' && parsed.suites.passed === parsed.suites.required)
  ) {
    violations.push({
      code: 'INVALID_TECHNICAL_AGGREGATE',
      message: `Inconsistent suites aggregate: ${parsed.suites.status} (${parsed.suites.passed}/${parsed.suites.required}).`,
    });
  }

  if (!parsed.incidentDrill) {
    technicalAggregatesParseable = false;
    violations.push({
      code: 'MISSING_TECHNICAL_AGGREGATE',
      message: 'Missing or unparseable "Fases del ensayo de incidentes y recuperación" aggregate row.',
    });
  } else if (
    parsed.incidentDrill.required !== core.REQUIRED_INCIDENT_DRILL_PHASES.length ||
    parsed.incidentDrill.passed > parsed.incidentDrill.required ||
    (parsed.incidentDrill.status === 'PASS' &&
      parsed.incidentDrill.passed !== parsed.incidentDrill.required) ||
    (parsed.incidentDrill.status === 'FAIL' &&
      parsed.incidentDrill.passed === parsed.incidentDrill.required)
  ) {
    violations.push({
      code: 'INVALID_TECHNICAL_AGGREGATE',
      message: `Inconsistent incident drill aggregate: ${parsed.incidentDrill.status} (${parsed.incidentDrill.passed}/${parsed.incidentDrill.required}).`,
    });
  }

  if (!parsed.outboundEgress) {
    technicalAggregatesParseable = false;
    violations.push({
      code: 'MISSING_TECHNICAL_AGGREGATE',
      message: 'Missing or unparseable "Salida de red externa bloqueada verificada" aggregate row.',
    });
  } else if (parsed.outboundEgress.blockedYes && parsed.outboundEgress.attempts > 0) {
    violations.push({
      code: 'INVALID_TECHNICAL_AGGREGATE',
      message: `Contradictory outbound egress row: claimed blocked with ${parsed.outboundEgress.attempts} outbound attempts.`,
    });
  }

  if (parsed.hostedDependenciesCount === null) {
    technicalAggregatesParseable = false;
    violations.push({
      code: 'MISSING_TECHNICAL_AGGREGATE',
      message: 'Missing or unparseable "Dependencias alojadas / proveedor / modelo requeridas" aggregate row.',
    });
  }

  if (parsed.batchesEnabledWithMissingEvidence === null) {
    technicalAggregatesParseable = false;
    violations.push({
      code: 'MISSING_TECHNICAL_AGGREGATE',
      message: 'Missing or unparseable "Lotes habilitados con evidencia obligatoria ausente" aggregate row.',
    });
  }

  if (parsed.obsoleteAuthorizationsRevived === null) {
    technicalAggregatesParseable = false;
    violations.push({
      code: 'MISSING_TECHNICAL_AGGREGATE',
      message: 'Missing or unparseable "Autorizaciones obsoletas revividas tras caída o restauración" aggregate row.',
    });
  }

  for (const boundary of core.REQUIRED_REVIEW_BOUNDARIES) {
    if (!docMarkdown.includes(`\`${boundary}\``)) {
      violations.push({
        code: 'MISSING_BOUNDARY_NAME',
        message: `Act does not list required boundary "${boundary}".`,
      });
    }
  }

  if (!/SECURITY\.md/.test(docMarkdown)) {
    violations.push({
      code: 'MISSING_PRIVATE_CHANNEL_REF',
      message: 'Act must reference SECURITY.md for private security findings.',
    });
  }

  if (
    !/invalida/i.test(docMarkdown) ||
    !/bundleSha256/i.test(docMarkdown) ||
    !/caduc/i.test(docMarkdown)
  ) {
    violations.push({
      code: 'MISSING_INVALIDATION_RULES',
      message: 'Act must document conditions that invalidate the act and require re-evaluation.',
    });
  }

  // Strict public-hygiene check: zero emails, zero Chilean RUTs, zero private keys, zero local paths
  if (
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(docMarkdown) ||
    /\b\d{1,2}\.\d{3}\.\d{3}-[\dkK]\b/.test(docMarkdown) ||
    /BEGIN [A-Z ]*PRIVATE KEY/.test(docMarkdown) ||
    /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)/.test(docMarkdown)
  ) {
    violations.push({
      code: 'PUBLIC_HYGIENE_LEAK',
      message: 'Act contains forbidden PII/email/RUT/private-key/local-path material.',
    });
  }

  let recomputed = null;
  if (
    technicalAggregatesParseable &&
    parsed.releaseVersion &&
    parsed.commitSha &&
    /^[0-9a-f]{40}$/.test(parsed.commitSha) &&
    parsed.bundleSha256 &&
    /^[0-9a-f]{64}$/.test(parsed.bundleSha256) &&
    parsed.evaluatedAt &&
    Number.isFinite(Date.parse(parsed.evaluatedAt))
  ) {
    const suitesPassedCount =
      parsed.suites.status === 'PASS'
        ? Math.min(parsed.suites.passed, core.REQUIRED_VERIFICATION_SUITES.length)
        : Math.min(parsed.suites.passed, core.REQUIRED_VERIFICATION_SUITES.length - 1);
    const incidentPassedCount =
      parsed.incidentDrill.status === 'PASS'
        ? Math.min(parsed.incidentDrill.passed, core.REQUIRED_INCIDENT_DRILL_PHASES.length)
        : Math.min(parsed.incidentDrill.passed, core.REQUIRED_INCIDENT_DRILL_PHASES.length - 1);

    // Re-evaluate deterministically from the parsed published aggregates (never hardcoded green).
    recomputed = core.evaluatePilotReadinessGate({
      releaseVersion: parsed.releaseVersion,
      commitSha: parsed.commitSha,
      bundleSha256: parsed.bundleSha256,
      scopeDescription: CANONICAL_ACT_SCOPE_SUMMARY,
      outboundEgressBlockedVerified:
        parsed.outboundEgress.blockedYes && parsed.outboundEgress.attempts === 0,
      zeroHostedDependenciesVerified: parsed.hostedDependenciesCount === 0,
      safeInterruptionPrioritized: true,
      batchesEnabledWithMissingEvidence: parsed.batchesEnabledWithMissingEvidence,
      suites: core.REQUIRED_VERIFICATION_SUITES.map((suite, idx) => ({
        suite,
        passed: idx < suitesPassedCount,
        elapsedMs: 0,
      })),
      incidentDrillPhases: core.REQUIRED_INCIDENT_DRILL_PHASES.map((phase, idx) => ({
        phase,
        ownerRole: 'ops-recovery-lead',
        elapsedMs: 0,
        passed: idx < incidentPassedCount,
        historyPreserved: idx < incidentPassedCount,
        obsoleteAuthorizationsRevived: idx === 0 ? parsed.obsoleteAuthorizationsRevived : 0,
      })),
      independentReviews: core.REQUIRED_REVIEW_BOUNDARIES.map((boundary) => ({
        boundary,
        reviewerRoleRef: 'pending-independent-human-reviewer',
        reviewerKind: 'independent_human',
        independentOfAuthor: true,
        status: 'pending',
        openCriticalFindings: 0,
        resolvedCriticalFindings: 0,
        criticalFindingsChannel: 'private_security_channel',
        reviewedAt: null,
        validUntil: null,
        reviewedReleaseVersion: null,
        reviewedCommitSha: null,
        reviewedBundleSha256: null,
      })),
      evaluatedAt: parsed.evaluatedAt,
    });

    if (parsed.boundariesApproved !== recomputed.publicAct.aggregateResult.boundariesApprovedIndependently) {
      violations.push({
        code: 'BOUNDARY_REVIEW_COUNT_MISMATCH',
        message: `Act reports ${String(parsed.boundariesApproved)}/${String(parsed.boundariesRequired)} approved reviews, expected ${recomputed.publicAct.aggregateResult.boundariesApprovedIndependently}/${core.REQUIRED_REVIEW_BOUNDARIES.length}.`,
      });
    }
    if (parsed.boundariesApproved === 0 && parsed.decision !== 'HOLD_CLOSED') {
      violations.push({
        code: 'DECISION_MISMATCH',
        message: 'Act cannot declare GO_PILOT while 0/6 independent human boundary reviews are signed.',
      });
    }
    if (recomputed.decision !== parsed.decision) {
      violations.push({
        code: 'DECISION_MISMATCH',
        message: `Recomputed gate decision (${recomputed.decision}) !== act decision (${String(parsed.decision)}).`,
      });
    }
    if (recomputed.publicAct.actSha256 !== parsed.actSha256) {
      violations.push({
        code: 'ACT_SHA256_MISMATCH',
        message: `Recomputed actSha256 (${recomputed.publicAct.actSha256}) !== act file actSha256 (${String(parsed.actSha256)}).`,
      });
    }
  }

  const matchesCurrentBuild =
    typeof liveBundleSha256 === 'string' && parsed.bundleSha256 === liveBundleSha256;
  if (parsed.decision === 'GO_PILOT' && liveBundleSha256 && !matchesCurrentBuild) {
    violations.push({
      code: 'STALE_GO_PILOT_ACT_FOR_DIFFERENT_ARTIFACT',
      message: `GO_PILOT act targets bundle ${parsed.bundleSha256} but current dist-server/ is ${liveBundleSha256}.`,
    });
  }

  return {
    ok: violations.length === 0,
    parsed,
    matchesCurrentBuild,
    recomputedActSha256: recomputed?.publicAct.actSha256 ?? null,
    violations,
  };
}

export function runGateAndActNegativeSelfTests({ docMarkdown, core, liveBundleSha256 }) {
  const baseGreen = () => ({
    releaseVersion: '0.1.0-pilot-rc2',
    commitSha: '1234567890abcdef1234567890abcdef12345678',
    bundleSha256: 'b'.repeat(64),
    scopeDescription: CANONICAL_ACT_SCOPE_SUMMARY,
    outboundEgressBlockedVerified: true,
    zeroHostedDependenciesVerified: true,
    safeInterruptionPrioritized: true,
    batchesEnabledWithMissingEvidence: 0,
    suites: core.REQUIRED_VERIFICATION_SUITES.map((suite) => ({
      suite,
      passed: true,
      elapsedMs: 10,
    })),
    incidentDrillPhases: core.REQUIRED_INCIDENT_DRILL_PHASES.map((phase) => ({
      phase,
      ownerRole: 'ops-recovery-lead',
      elapsedMs: 10,
      passed: true,
      historyPreserved: true,
      obsoleteAuthorizationsRevived: 0,
    })),
    independentReviews: core.REQUIRED_REVIEW_BOUNDARIES.map((boundary) => ({
      boundary,
      reviewerRoleRef: 'independent-human-reviewer',
      reviewerKind: 'independent_human',
      independentOfAuthor: true,
      status: 'approved',
      openCriticalFindings: 0,
      resolvedCriticalFindings: 0,
      criticalFindingsChannel: 'private_security_channel',
      reviewedAt: '2026-12-29T10:00:00.000Z',
      validUntil: '2027-01-29T10:00:00.000Z',
      reviewedReleaseVersion: '0.1.0-pilot-rc2',
      reviewedCommitSha: '1234567890abcdef1234567890abcdef12345678',
      reviewedBundleSha256: 'b'.repeat(64),
    })),
    evaluatedAt: '2026-12-29T12:00:00.000Z',
  });

  // Positive control: fully valid human-reviewed input produces GO_PILOT
  assert.equal(core.evaluatePilotReadinessGate(baseGreen()).decision, 'GO_PILOT');

  const gateCases = [
    {
      name: 'missing independent review stays HOLD_CLOSED',
      expectedBlocker: 'MISSING_INDEPENDENT_BOUNDARY_REVIEW',
      mutate: (input) => {
        input.independentReviews.pop();
      },
    },
    {
      name: 'expired independent review stays HOLD_CLOSED',
      expectedBlocker: 'INDEPENDENT_REVIEW_EXPIRED',
      mutate: (input) => {
        input.independentReviews[0].validUntil = input.evaluatedAt;
      },
    },
    {
      name: 'wrong release version review stays HOLD_CLOSED',
      expectedBlocker: 'INDEPENDENT_REVIEW_VERSION_MISMATCH',
      mutate: (input) => {
        input.independentReviews[1].reviewedReleaseVersion = '0.1.0-other';
      },
    },
    {
      name: 'wrong commit SHA review stays HOLD_CLOSED',
      expectedBlocker: 'INDEPENDENT_REVIEW_SHA_MISMATCH',
      mutate: (input) => {
        input.independentReviews[2].reviewedCommitSha = 'fedcba0987654321fedcba0987654321fedcba09';
      },
    },
    {
      name: 'wrong artifact bundleSha256 review stays HOLD_CLOSED',
      expectedBlocker: 'INDEPENDENT_REVIEW_ARTIFACT_MISMATCH',
      mutate: (input) => {
        input.independentReviews[3].reviewedBundleSha256 = 'c'.repeat(64);
      },
    },
    {
      name: 'agent sign-off attempting to substitute human review stays HOLD_CLOSED',
      expectedBlocker: 'AGENT_OR_AUTOMATED_REVIEW_FORBIDDEN',
      mutate: (input) => {
        input.independentReviews[4].reviewerKind = 'agent';
      },
    },
    {
      name: 'automated CI sign-off attempting to substitute human review stays HOLD_CLOSED',
      expectedBlocker: 'AGENT_OR_AUTOMATED_REVIEW_FORBIDDEN',
      mutate: (input) => {
        input.independentReviews[5].reviewerKind = 'automated_ci';
      },
    },
  ];

  const results = [];
  for (const tc of gateCases) {
    const input = baseGreen();
    tc.mutate(input);
    const out = core.evaluatePilotReadinessGate(input);
    assert.equal(out.decision, 'HOLD_CLOSED', `Gate negative case "${tc.name}" did not hold closed!`);
    assert.ok(
      out.blockingReasons.includes(tc.expectedBlocker),
      `Gate negative case "${tc.name}" expected ${tc.expectedBlocker}, got ${JSON.stringify(out.blockingReasons)}`,
    );
    results.push({ name: tc.name, blockedWith: tc.expectedBlocker });
  }

  // Document tamper negative tests
  const docCases = [
    {
      name: 'tampering with candidate commit SHA fails actSha256 verification',
      expectedCode: 'ACT_SHA256_MISMATCH',
      docMarkdown: docMarkdown.replace(
        /(\|\s*SHA candidato evaluado\s*\|\s*`)[0-9a-f]{40}(`\s*\|)/i,
        '$1deadbeefdeadbeefdeadbeefdeadbeefdeadbeef$2',
      ),
    },
    {
      name: 'forging GO_PILOT while 0/6 reviews signed fails closed',
      expectedCode: 'DECISION_MISMATCH',
      docMarkdown: docMarkdown.replace(
        '**Decisión actual:** `HOLD_CLOSED`',
        '**Decisión actual:** `GO_PILOT`',
      ),
    },
    {
      name: 'inflating 0/6 reviews to 6/6 without signed evidence fails closed',
      expectedCode: 'BOUNDARY_REVIEW_COUNT_MISMATCH',
      docMarkdown: docMarkdown.replace(
        /(Revisión independiente de fronteras críticas\s*\|\s*`[^`]*?)0\/6/,
        '$16/6',
      ),
    },
    {
      name: 'forging GO_PILOT for a different dist-server artifact fails closed',
      expectedCode: 'STALE_GO_PILOT_ACT_FOR_DIFFERENT_ARTIFACT',
      docMarkdown: docMarkdown.replace(
        '**Decisión actual:** `HOLD_CLOSED`',
        '**Decisión actual:** `GO_PILOT`',
      ),
      overrideLiveBundleSha256: 'f'.repeat(64),
    },
    {
      name: 'mutating suites aggregate from PASS (8/8) to FAIL (7/8) fails actSha256 verification',
      expectedCode: 'ACT_SHA256_MISMATCH',
      docMarkdown: docMarkdown.replace(
        /(\|\s*Suites técnicas automatizadas\s*\|\s*`)PASS \(8\/8\)(`\s*\|)/,
        '$1FAIL (7/8)$2',
      ),
    },
    {
      name: 'mutating batches enabled without mandatory evidence from 0 to 1 fails actSha256 verification',
      expectedCode: 'ACT_SHA256_MISMATCH',
      docMarkdown: docMarkdown.replace(
        /(\|\s*Lotes habilitados con evidencia obligatoria ausente\s*\|\s*`)0(`\s*\|)/,
        '$11$2',
      ),
    },
    {
      name: 'mutating outbound egress attempts from 0 to 2 fails closed',
      expectedCode: 'ACT_SHA256_MISMATCH',
      docMarkdown: docMarkdown.replace(
        /(\|\s*Salida de red externa bloqueada verificada\s*\|\s*`)Sí \(0 intentos salientes\)(`\s*\|)/,
        '$1No (2 intentos salientes)$2',
      ),
    },
    {
      name: 'contradictory outbound egress row (Sí with 2 attempts) fails aggregate validation',
      expectedCode: 'INVALID_TECHNICAL_AGGREGATE',
      docMarkdown: docMarkdown.replace(
        /(\|\s*Salida de red externa bloqueada verificada\s*\|\s*`)Sí \(0 intentos salientes\)(`\s*\|)/,
        '$1Sí (2 intentos salientes)$2',
      ),
    },
    {
      name: 'mutating obsolete authorizations revived from 0 to 1 fails actSha256 verification',
      expectedCode: 'ACT_SHA256_MISMATCH',
      docMarkdown: docMarkdown.replace(
        /(\|\s*Autorizaciones obsoletas revividas tras caída o restauración\s*\|\s*`)0(`\s*\|)/,
        '$11$2',
      ),
    },
    {
      name: 'leaking an email address into the public act fails public hygiene',
      expectedCode: 'PUBLIC_HYGIENE_LEAK',
      docMarkdown: `${docMarkdown}\nContact: leak@example.invalid\n`,
    },
    {
      name: 'leaking a local filesystem path into the public act fails public hygiene',
      expectedCode: 'PUBLIC_HYGIENE_LEAK',
      docMarkdown: `${docMarkdown}\nBuild path: /home/dev/private-repo\n`,
    },
  ];

  for (const tc of docCases) {
    const res = verifyPilotReadinessAct({
      docMarkdown: tc.docMarkdown,
      core,
      liveBundleSha256: tc.overrideLiveBundleSha256 ?? liveBundleSha256,
    });
    assert.equal(res.ok, false, `Doc negative case "${tc.name}" unexpectedly passed!`);
    assert.ok(
      res.violations.some((v) => v.code === tc.expectedCode),
      `Doc negative case "${tc.name}" expected ${tc.expectedCode}, got ${JSON.stringify(res.violations)}`,
    );
    results.push({ name: tc.name, blockedWith: tc.expectedCode });
  }

  return results;
}

async function main() {
  assert.ok(
    fs.existsSync(CORE_ENTRY),
    'dist-server/packages/core/src/index.js not found. Run `pnpm build:server` first.',
  );
  const core = await import(CORE_ENTRY);
  const docMarkdown = fs.readFileSync(ACT_DOC_PATH, 'utf8');
  const distInspection = inspectDistributionDir(DIST_SERVER_DIR);
  const liveBundleSha256 = distInspection.ok ? distInspection.bundleSha256 : null;

  const result = verifyPilotReadinessAct({ docMarkdown, core, liveBundleSha256 });
  if (!result.ok) {
    console.error(
      JSON.stringify(
        {
          verifier: 'cotejo-pilot-readiness-act-verifier',
          ok: false,
          violations: result.violations,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  const negativeTests = runGateAndActNegativeSelfTests({ docMarkdown, core, liveBundleSha256 });

  console.log(
    JSON.stringify(
      {
        verifier: 'cotejo-pilot-readiness-act-verifier',
        ok: true,
        releaseVersion: result.parsed.releaseVersion,
        candidateCommitSha: result.parsed.commitSha,
        bundleSha256: result.parsed.bundleSha256,
        actSha256: result.parsed.actSha256,
        decision: result.parsed.decision,
        boundariesApproved: `${result.parsed.boundariesApproved}/${result.parsed.boundariesRequired}`,
        matchesCurrentBuild: result.matchesCurrentBuild,
        negativeSelfTestsPassed: negativeTests.length,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(
      `[verify:pilot-readiness-act] ERROR: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
