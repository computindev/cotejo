#!/usr/bin/env node
/**
 * Offline File Format Matrix & Source Freshness Policy Verifier (Issue #79).
 *
 * Auto-discovered by `pnpm verify:drills --offline` (zero DB, zero network, zero secrets).
 *
 * Verifies:
 * 1. `FILE_FORMAT_COMPATIBILITY_MATRIX` in `dist-server/packages/adapters/src/index.js`
 *    explicitly separates `recognizedFormat`, `controlSufficiency`, and `pilotCorroboration`.
 * 2. Zero formats are enabled/corroborated for pilot (`pilotStatus === pilotCorroboration`,
 *    strictly `uncorroborated_disabled` or `rejected_atomically`).
 * 3. Only `sii_rpetc_txt_deudor_unfiltered` has `canEnableClean: true` and
 *    `controlSufficiency: 'sufficient_for_cession_clean'`.
 * 4. `docs/FILE-COVERAGE-COMPATIBILITY.md` matches
 *    `renderFileFormatCompatibilityMarkdown(FILE_FORMAT_COMPATIBILITY_MATRIX)` byte-for-byte
 *    between `<!-- BEGIN:FILE_FORMAT_COMPATIBILITY_MATRIX -->` and
 *    `<!-- END:FILE_FORMAT_COMPATIBILITY_MATRIX -->`.
 * 5. `SOURCE_FRESHNESS_POLICIES` in `dist-server/packages/core/src/index.js` covers all 3
 *    sources (`sii_rcv`, `sii_rpetc`, `bank_feed`) with fail-closed non-renewal rules.
 * 6. Built-in fail-closed negative self-tests prove table drift, missing markers, or
 *    uncorroborated pilot promotion are rejected.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const ADAPTERS_ENTRY = path.join(REPO_ROOT, 'dist-server/packages/adapters/src/index.js');
const CORE_ENTRY = path.join(REPO_ROOT, 'dist-server/packages/core/src/index.js');
const MATRIX_DOC_PATH = path.join(REPO_ROOT, 'docs/FILE-COVERAGE-COMPATIBILITY.md');

export function verifyMatrixIntegrity({
  matrix,
  renderMarkdown,
  extractBlock,
  docMarkdown,
  freshnessPolicies,
}) {
  const violations = [];

  if (!Array.isArray(matrix) || matrix.length < 6) {
    violations.push({
      code: 'MATRIX_TOO_SMALL',
      message: `Expected >= 6 entries in FILE_FORMAT_COMPATIBILITY_MATRIX, found ${matrix?.length ?? 0}.`,
    });
    return { ok: false, violations };
  }

  const seenIds = new Set();
  const cleanCapableIds = [];
  for (const entry of matrix) {
    if (seenIds.has(entry.id)) {
      violations.push({ code: 'DUPLICATE_FORMAT_ID', message: `Duplicate format ID: ${entry.id}` });
    }
    seenIds.add(entry.id);

    if (typeof entry.recognizedFormat !== 'boolean') {
      violations.push({
        code: 'MISSING_RECOGNIZED_FORMAT_FLAG',
        message: `Entry ${entry.id} missing boolean recognizedFormat.`,
      });
    }

    if (
      ![
        'sufficient_for_cession_clean',
        'sufficient_for_source_control',
        'positive_evidence_only',
        'never_sufficient',
      ].includes(entry.controlSufficiency)
    ) {
      violations.push({
        code: 'INVALID_CONTROL_SUFFICIENCY',
        message: `Entry ${entry.id} has invalid controlSufficiency: ${String(entry.controlSufficiency)}.`,
      });
    }

    if (
      entry.pilotStatus !== 'uncorroborated_disabled' &&
      entry.pilotStatus !== 'rejected_atomically'
    ) {
      violations.push({
        code: 'UNCORROBORATED_FORMAT_PROMOTED',
        message: `Entry ${entry.id} has forbidden pilotStatus "${String(entry.pilotStatus)}".`,
      });
    }

    if (entry.pilotCorroboration !== entry.pilotStatus) {
      violations.push({
        code: 'PILOT_STATUS_MISMATCH',
        message: `Entry ${entry.id} pilotCorroboration (${String(entry.pilotCorroboration)}) !== pilotStatus (${String(entry.pilotStatus)}).`,
      });
    }

    if (entry.canEnableClean) {
      cleanCapableIds.push(entry.id);
      if (entry.controlSufficiency !== 'sufficient_for_cession_clean') {
        violations.push({
          code: 'CLEAN_SUFFICIENCY_MISMATCH',
          message: `Entry ${entry.id} has canEnableClean=true without sufficient_for_cession_clean.`,
        });
      }
    }
  }

  if (
    cleanCapableIds.length !== 1 ||
    cleanCapableIds[0] !== 'sii_rpetc_txt_deudor_unfiltered'
  ) {
    violations.push({
      code: 'UNEXPECTED_CLEAN_ELIGIBLE_FORMATS',
      message: `Only sii_rpetc_txt_deudor_unfiltered may set canEnableClean=true; got [${cleanCapableIds.join(', ')}].`,
    });
  }

  const expectedMarkdown = renderMarkdown(matrix).trim();
  const actualBlock = extractBlock(docMarkdown);
  if (actualBlock === null) {
    violations.push({
      code: 'MISSING_MATRIX_MARKERS',
      message: 'docs/FILE-COVERAGE-COMPATIBILITY.md is missing BEGIN/END matrix markers.',
    });
  } else if (actualBlock !== expectedMarkdown) {
    violations.push({
      code: 'MATRIX_DOC_DRIFT',
      message:
        'docs/FILE-COVERAGE-COMPATIBILITY.md format table drifted from executable FILE_FORMAT_COMPATIBILITY_MATRIX.',
    });
  }

  for (const source of ['sii_rcv', 'sii_rpetc', 'bank_feed']) {
    if (!freshnessPolicies || !freshnessPolicies[source]) {
      violations.push({
        code: 'MISSING_SOURCE_FRESHNESS_POLICY',
        message: `Missing SOURCE_FRESHNESS_POLICIES entry for ${source}.`,
      });
    }
  }
  if (freshnessPolicies?.sii_rpetc?.downloadTimestampRequired !== true) {
    violations.push({
      code: 'RPETC_DOWNLOAD_TIMESTAMP_NOT_REQUIRED',
      message: 'sii_rpetc policy must require attested downloadTimestamp.',
    });
  }

  return { ok: violations.length === 0, entryCount: matrix.length, violations };
}

export function runMatrixNegativeSelfTests(ctx) {
  const cases = [
    {
      name: 'rejects drifted markdown table cell',
      expectedCode: 'MATRIX_DOC_DRIFT',
      input: {
        ...ctx,
        docMarkdown: ctx.docMarkdown.replaceAll(
          'uncorroborated_disabled',
          'corroborated_enabled',
        ),
      },
    },
    {
      name: 'rejects missing BEGIN/END markers in doc',
      expectedCode: 'MISSING_MATRIX_MARKERS',
      input: {
        ...ctx,
        docMarkdown: '# No markers here\n',
      },
    },
    {
      name: 'rejects uncorroborated format promoted to pilot enabled',
      expectedCode: 'UNCORROBORATED_FORMAT_PROMOTED',
      input: {
        ...ctx,
        matrix: ctx.matrix.map((entry) =>
          entry.id === 'sii_rcv_registro_csv'
            ? { ...entry, pilotStatus: 'enabled', pilotCorroboration: 'enabled' }
            : entry,
        ),
      },
    },
    {
      name: 'rejects RCV or bank format claiming canEnableClean=true',
      expectedCode: 'UNEXPECTED_CLEAN_ELIGIBLE_FORMATS',
      input: {
        ...ctx,
        matrix: ctx.matrix.map((entry) =>
          entry.id === 'sii_rcv_registro_csv'
            ? { ...entry, canEnableClean: true, controlSufficiency: 'sufficient_for_cession_clean' }
            : entry,
        ),
      },
    },
  ];

  const results = [];
  for (const tc of cases) {
    const res = verifyMatrixIntegrity(tc.input);
    assert.equal(res.ok, false, `Negative self-test "${tc.name}" unexpectedly passed!`);
    assert.ok(
      res.violations.some((v) => v.code === tc.expectedCode),
      `Negative self-test "${tc.name}" expected ${tc.expectedCode}, got ${JSON.stringify(res.violations)}`,
    );
    results.push({ name: tc.name, blockedWith: tc.expectedCode });
  }
  return results;
}

async function main() {
  assert.ok(
    fs.existsSync(ADAPTERS_ENTRY) && fs.existsSync(CORE_ENTRY),
    'dist-server/ bundles not found. Run `pnpm build:server` first.',
  );
  const adapters = await import(ADAPTERS_ENTRY);
  const core = await import(CORE_ENTRY);
  const docMarkdown = fs.readFileSync(MATRIX_DOC_PATH, 'utf8');

  const ctx = {
    matrix: adapters.FILE_FORMAT_COMPATIBILITY_MATRIX,
    renderMarkdown: adapters.renderFileFormatCompatibilityMarkdown,
    extractBlock: adapters.extractFileFormatMatrixBlock,
    docMarkdown,
    freshnessPolicies: core.SOURCE_FRESHNESS_POLICIES,
  };

  const result = verifyMatrixIntegrity(ctx);
  if (!result.ok) {
    console.error(
      JSON.stringify(
        {
          verifier: 'cotejo-file-format-matrix-verifier',
          ok: false,
          violations: result.violations,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  const negativeTests = runMatrixNegativeSelfTests(ctx);

  console.log(
    JSON.stringify(
      {
        verifier: 'cotejo-file-format-matrix-verifier',
        ok: true,
        entryCount: result.entryCount,
        sourcesCovered: Object.keys(core.SOURCE_FRESHNESS_POLICIES),
        uncorroboratedOrRejectedOnly: true,
        docByteForByteMatch: true,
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
      `[verify:file-format-matrix] ERROR: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
