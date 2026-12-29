#!/usr/bin/env node
/**
 * Offline Documentation Truth & Link Consistency Verifier (Issue #78).
 *
 * Auto-discovered by `pnpm verify:drills --offline` (zero database, zero network,
 * zero credentials, zero `dist-server/` requirement).
 *
 * Fail-closed checks:
 * 1. Parses canonical published decisions from `docs/PILOT-READINESS-ACT.md`,
 *    `docs/DISTRIBUTION-PROFILES.md`, `docs/RPETC-HOMOLOGATION-GATE.md`, and
 *    `docs/FILE-COVERAGE-COMPATIBILITY.md`.
 * 2. Fails closed if `README.md`, `docs/INDEX.md`, or `docs/vision/*.md` claims
 *    pilot-ready / pilot open / `GO_PILOT` while the act declares `HOLD_CLOSED`.
 * 3. Verifies required positive truth disclosures (opening block in `README.md`,
 *    capability status tables, `self-hosted` vs `limited-sync`, RPETC `downloadedAt`
 *    vs upload/ingestion time for other sources, `cotejo.review_receipt.v1` vs
 *    `cotejo.audit_bundle.v1`, and banking signature outside Cotejo).
 * 4. Rejects known stale references (PR #1 pending phrasing, obsolete RPETC
 *    request-time expiration claims, obsolete review-receipt future-design claims).
 * 5. Verifies every relative Markdown link in `README.md`, `docs/INDEX.md`, and
 *    `docs/vision/*.md` resolves to a real path inside the repository.
 * 6. Executes built-in negative self-tests proving synthetic contradictions fail closed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const CANONICAL_FILES = Object.freeze([
  'docs/PILOT-READINESS-ACT.md',
  'docs/DISTRIBUTION-PROFILES.md',
  'docs/RPETC-HOMOLOGATION-GATE.md',
  'docs/FILE-COVERAGE-COMPATIBILITY.md',
]);

/**
 * Strip fenced code blocks and inline code spans while preserving line counts
 * where helpful, so link/prose checks do not misparse code samples.
 */
export function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      out.push('');
      continue;
    }
    if (inFence) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      out.push('');
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function stripInlineCode(text) {
  return text.replace(/`[^`\n]+`/g, '');
}

/**
 * Extract Markdown links `[label](target)` outside fenced and inline code.
 */
export function extractMarkdownLinks(markdown) {
  const cleaned = stripFencedCodeBlocks(markdown);
  const links = [];
  const lines = cleaned.split('\n');

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = stripInlineCode(lines[idx]);
    const regex = /!?\[[^\]]*\]\(([^)\n]+)\)/g;
    let match;
    while ((match = regex.exec(line)) !== null) {
      let rawTarget = match[1].trim();
      if (rawTarget.startsWith('<') && rawTarget.includes('>')) {
        rawTarget = rawTarget.slice(1, rawTarget.indexOf('>')).trim();
      } else {
        // Strip optional link title after whitespace
        const wsIdx = rawTarget.search(/\s+/);
        if (wsIdx !== -1) {
          rawTarget = rawTarget.slice(0, wsIdx);
        }
      }
      if (!rawTarget) continue;
      links.push({ line: idx + 1, target: rawTarget });
    }
  }
  return links;
}

/**
 * Parse canonical status facts from source-of-truth documents.
 */
export function parseCanonicalTruth(docsMap) {
  const violations = [];

  const actText = docsMap.get('docs/PILOT-READINESS-ACT.md');
  if (typeof actText !== 'string') {
    violations.push({
      code: 'MISSING_CANONICAL_DOC',
      file: 'docs/PILOT-READINESS-ACT.md',
      message: 'Canonical pilot readiness act is missing.',
    });
    return {
      actDecision: null,
      limitedSyncStatusOnly: false,
      rpetcAutomaticDisabled: false,
      fileFormatsUncorroborated: false,
      violations,
    };
  }

  const decisionMatches = [
    ...actText.matchAll(/\*\*Decisión actual:\*\*\s*`(HOLD_CLOSED|GO_PILOT)`/g),
  ];
  let actDecision = null;
  if (decisionMatches.length !== 1) {
    violations.push({
      code: 'UNPARSEABLE_ACT_DECISION',
      file: 'docs/PILOT-READINESS-ACT.md',
      message: `Expected exactly 1 canonical decision marker (\`HOLD_CLOSED\` or \`GO_PILOT\`), found ${decisionMatches.length}.`,
    });
  } else {
    actDecision = decisionMatches[0][1];
  }

  const profilesText = docsMap.get('docs/DISTRIBUTION-PROFILES.md') ?? '';
  if (!profilesText) {
    violations.push({
      code: 'MISSING_CANONICAL_DOC',
      file: 'docs/DISTRIBUTION-PROFILES.md',
      message: 'Canonical distribution profiles document is missing.',
    });
  }
  const limitedSyncStatusOnly =
    /limited-sync.*solo muestra el estado del servicio/i.test(profilesText) &&
    /Todavía no sincroniza ni envía mensajes/i.test(profilesText);

  const rpetcText = docsMap.get('docs/RPETC-HOMOLOGATION-GATE.md') ?? '';
  let rpetcAutomaticDisabled = false;
  if (!rpetcText) {
    violations.push({
      code: 'MISSING_CANONICAL_DOC',
      file: 'docs/RPETC-HOMOLOGATION-GATE.md',
      message: 'Canonical RPETC homologation gate document is missing.',
    });
  } else {
    const rpetcExplicitlyDisabled =
      /automaticChannelEnabled\s*=\s*false/i.test(rpetcText) &&
      /\|\s*`production`\s*\|\s*`api_json`\s*\|[^|\n]*\|\s*\*\*`pendiente`\*\*/i.test(rpetcText);
    const rpetcExplicitlyEnabled =
      /automaticChannelEnabled\s*=\s*true/i.test(rpetcText) &&
      /\|\s*`production`\s*\|\s*`api_json`\s*\|[^|\n]*\|\s*\*\*`(?:aprobado|habilitado)`\*\*/i.test(
        rpetcText,
      );
    if (rpetcExplicitlyDisabled && !rpetcExplicitlyEnabled) {
      rpetcAutomaticDisabled = true;
    } else if (!rpetcExplicitlyEnabled) {
      violations.push({
        code: 'UNPARSEABLE_RPETC_GATE_STATUS',
        file: 'docs/RPETC-HOMOLOGATION-GATE.md',
        message:
          'Unable to parse explicit automaticChannelEnabled + production api_json gate status from docs/RPETC-HOMOLOGATION-GATE.md.',
      });
    }
  }

  const matrixText = docsMap.get('docs/FILE-COVERAGE-COMPATIBILITY.md') ?? '';
  if (!matrixText) {
    violations.push({
      code: 'MISSING_CANONICAL_DOC',
      file: 'docs/FILE-COVERAGE-COMPATIBILITY.md',
      message: 'Canonical file coverage compatibility matrix is missing.',
    });
  }
  const fileFormatsUncorroborated = /uncorroborated_disabled/.test(matrixText);

  return {
    actDecision,
    limitedSyncStatusOnly,
    rpetcAutomaticDisabled,
    fileFormatsUncorroborated,
    violations,
  };
}

function getOpeningBlock(markdown) {
  const idx = markdown.search(/^##\s+/m);
  return idx === -1 ? markdown : markdown.slice(0, idx);
}

function countMarkdownTableDataRows(markdown) {
  const lines = stripFencedCodeBlocks(markdown).split('\n');
  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && /^\s*\|.+\|\s*$/.test(lines[j])) {
        count += 1;
        j += 1;
      }
      i = j;
    }
  }
  return count;
}

const PILOT_CONTRADICTION_PATTERNS = [
  {
    name: 'pilot-ready',
    regex: /\bpilot[-\s]?ready\b/i,
  },
  {
    name: 'ready-for-pilot',
    regex: /(?<!\bnot\s)\bready\s+for\s+(?:a\s+|the\s+|real[- ]data\s+)?pilot\b/i,
  },
  {
    name: 'pilot-is-open',
    regex: /(?<!\bnot\s)\b(?:pilot\s+(?:is\s+)?open|open\s+for\s+(?:a\s+|the\s+|real[- ]data\s+)?pilot)\b/i,
  },
  {
    name: 'piloto-habilitado-o-abierto',
    regex:
      /(?<!\bno\s)\b(?:piloto\s+habilitado|piloto\s+abierto|salida\s+a\s+piloto\s+abierta|listo\s+para\s+piloto|habilitado\s+para\s+piloto)\b/i,
  },
  {
    name: 'go-pilot-active',
    regex: /\bGO_PILOT\b/,
  },
  {
    name: 'all-4-controls-live',
    regex: /\bAll\s+4\s+Controls\s+Live\b/i,
  },
];

const STALE_REFERENCE_PATTERNS = [
  {
    name: 'stale-rpetc-request-time',
    regex:
      /POST\s+`?\/api\/ingest\/rpetc`?[^.\n]{0,140}(?:todavía\s+calcula|todavía\s+no\s+garantiza)/i,
    message:
      'Stale claim that POST /api/ingest/rpetc still calculates expiration from request time instead of downloadedAt.',
  },
  {
    name: 'stale-pr1-proposal',
    regex: /PR\s+de\s+archivos[^\n]{0,100}propone/i,
    message: 'Stale reference describing merged PR #1 as an open proposal.',
  },
  {
    name: 'stale-pr1-coordinate',
    regex: /Coordinar\s+con\s+el\s+\[PR\s+#1\]/i,
    message: 'Stale instruction to coordinate with already-merged PR #1.',
  },
  {
    name: 'stale-receipt-unbuilt',
    regex:
      /Para\s+(?:terceros,\s+diseñar\s+una\s+verificación\s+independiente|verificadores\s+independientes,\s+diseñar\s+un\s+comprobante)/i,
    message:
      'Stale reference treating portable Verifiable Review Receipt (cotejo.review_receipt.v1) as unimplemented.',
  },
];

const PROFILE_CONTRADICTION_PATTERNS = [
  {
    name: 'limited-sync-sends-or-syncs',
    regex:
      /`?limited-sync`?[^.\n]{0,100}\b(?:syncs?\s+data|sends?\s+messages|transmite\s+datos|sincroniza\s+datos|incluye\s+(?:la\s+)?bóveda)\b/i,
    message:
      'Contradicts docs/DISTRIBUTION-PROFILES.md: limited-sync is status-only and does not sync, send messages, or include the vault.',
  },
];

const RPETC_CONTRADICTION_PATTERNS = [
  {
    name: 'rpetc-auto-enabled',
    regex:
      /(?:automaticChannelEnabled\s*[:=]\s*true|\bRPETC\s+automátic[ao]\s+(?:habilitad[ao]|activ[ao]|en\s+producción)\b)/i,
    message:
      'Contradicts docs/RPETC-HOMOLOGATION-GATE.md: automatic RPETC channel remains disabled (automaticChannelEnabled: false).',
  },
];

/**
 * Evaluate documentation truth invariants on an in-memory map of repo-relative
 * markdown files + path existence predicate.
 */
export function evaluateDocsTruth({ docsMap, targetFiles, pathExists }) {
  const canonical = parseCanonicalTruth(docsMap);
  const violations = [...canonical.violations];
  let checkedLinks = 0;

  if (targetFiles.length === 0) {
    violations.push({
      code: 'NO_TARGET_DOCS',
      file: '.',
      message: 'No target documentation files discovered.',
    });
    return { ok: false, canonical, checkedFiles: 0, checkedLinks: 0, violations };
  }

  for (const relFile of targetFiles) {
    const content = docsMap.get(relFile);
    if (typeof content !== 'string') {
      violations.push({
        code: 'MISSING_TARGET_DOC',
        file: relFile,
        message: `Target doc ${relFile} could not be read.`,
      });
      continue;
    }

    const prose = stripFencedCodeBlocks(content);

    // 1. Pilot contradictions when act declares HOLD_CLOSED
    if (canonical.actDecision === 'HOLD_CLOSED') {
      for (const { name, regex } of PILOT_CONTRADICTION_PATTERNS) {
        const match = prose.match(regex);
        if (match) {
          violations.push({
            code: 'PILOT_CONTRADICTION',
            file: relFile,
            message: `Contradicts docs/PILOT-READINESS-ACT.md (HOLD_CLOSED) via pattern "${name}": matched "${match[0]}".`,
          });
        }
      }
    }

    // 2. Profile consistency with docs/DISTRIBUTION-PROFILES.md
    if (canonical.limitedSyncStatusOnly) {
      for (const { regex, message } of PROFILE_CONTRADICTION_PATTERNS) {
        const match = prose.match(regex);
        if (match) {
          violations.push({
            code: 'PROFILE_CONTRADICTION',
            file: relFile,
            message: `${message} Matched: "${match[0]}".`,
          });
        }
      }
    }

    // 3. RPETC homologation consistency
    if (canonical.rpetcAutomaticDisabled) {
      for (const { regex, message } of RPETC_CONTRADICTION_PATTERNS) {
        const match = prose.match(regex);
        if (match) {
          violations.push({
            code: 'RPETC_CONTRADICTION',
            file: relFile,
            message: `${message} Matched: "${match[0]}".`,
          });
        }
      }
    }

    // 4. Known stale references
    for (const { regex, message } of STALE_REFERENCE_PATTERNS) {
      const match = prose.match(regex);
      if (match) {
        violations.push({
          code: 'STALE_REFERENCE',
          file: relFile,
          message: `${message} Matched: "${match[0]}".`,
        });
      }
    }

    // 5. Internal Markdown link resolution & local-path hygiene
    const links = extractMarkdownLinks(content);
    for (const link of links) {
      const target = link.target;
      if (
        /^https?:\/\//i.test(target) ||
        /^mailto:/i.test(target) ||
        target.startsWith('#')
      ) {
        continue;
      }

      if (/^file:\/\//i.test(target) || /^\/(?:home|Users|tmp|var|etc)\//i.test(target) || /^[A-Za-z]:\\/.test(target)) {
        violations.push({
          code: 'FORBIDDEN_LOCAL_PATH_LINK',
          file: relFile,
          message: `Line ${link.line}: forbidden local filesystem link "${target}".`,
        });
        continue;
      }

      const withoutFragment = target.split('#')[0].split('?')[0];
      if (!withoutFragment) continue;

      checkedLinks += 1;
      const baseDir = path.posix.dirname(relFile);
      const resolvedRel = path.posix.normalize(
        withoutFragment.startsWith('/')
          ? withoutFragment.slice(1)
          : path.posix.join(baseDir === '.' ? '' : baseDir, withoutFragment),
      );

      if (resolvedRel === '..' || resolvedRel.startsWith('../')) {
        violations.push({
          code: 'LINK_ESCAPES_REPO_ROOT',
          file: relFile,
          message: `Line ${link.line}: link "${target}" escapes repository root.`,
        });
        continue;
      }

      if (!pathExists(resolvedRel)) {
        violations.push({
          code: 'BROKEN_MARKDOWN_LINK',
          file: relFile,
          message: `Line ${link.line}: relative link "${target}" resolves to missing path "${resolvedRel}".`,
        });
      }
    }
  }

  // 6. Required positive truth disclosures
  const requireContains = (file, text, pattern, label) => {
    if (!pattern.test(text)) {
      violations.push({
        code: 'MISSING_REQUIRED_DISCLOSURE',
        file,
        message: `Missing required disclosure (${label}).`,
      });
    }
  };

  const readme = docsMap.get('README.md');
  if (typeof readme === 'string') {
    const firstBlock = getOpeningBlock(readme);
    if (canonical.actDecision === 'HOLD_CLOSED') {
      requireContains('README.md', firstBlock, /\bHOLD_CLOSED\b/, 'HOLD_CLOSED in opening block');
    }
    requireContains(
      'README.md',
      firstBlock,
      /(?:datos\s+sintéticos|synthetic\s+data)/i,
      'synthetic local usage in opening block',
    );
    requireContains(
      'README.md',
      firstBlock,
      /docs\/PILOT-READINESS-ACT\.md/,
      'link to docs/PILOT-READINESS-ACT.md in opening block',
    );
    requireContains(
      'README.md',
      firstBlock,
      /docs\/FILE-COVERAGE-COMPATIBILITY\.md/,
      'link to docs/FILE-COVERAGE-COMPATIBILITY.md in opening block',
    );
    requireContains('README.md', readme, /\bself-hosted\b/, 'self-hosted profile');
    requireContains('README.md', readme, /\blimited-sync\b/, 'limited-sync profile');
    if (canonical.fileFormatsUncorroborated) {
      requireContains(
        'README.md',
        readme,
        /\buncorroborated_disabled\b/,
        'uncorroborated_disabled file format pilot status',
      );
    }
    if (canonical.rpetcAutomaticDisabled) {
      requireContains(
        'README.md',
        readme,
        /automaticChannelEnabled:\s*false/,
        'automaticChannelEnabled: false RPETC status',
      );
    }
    requireContains('README.md', readme, /\bfixture_only\b/, 'fixture_only pull/RPETC distinction');
    requireContains('README.md', readme, /\/guia/, 'guided mobile demo /guia');
    requireContains(
      'README.md',
      readme,
      /cotejo\.review_receipt\.v1/,
      'portable Verifiable Review Receipt schema',
    );
    requireContains(
      'README.md',
      readme,
      /cotejo\.audit_bundle\.v1/,
      'historical Signed Audit Pack schema',
    );
    requireContains(
      'README.md',
      readme,
      /(?:outside\s+Cotejo|fuera\s+de\s+Cotejo)/i,
      'banking signature outside Cotejo',
    );
    if (countMarkdownTableDataRows(readme) < 6) {
      violations.push({
        code: 'MISSING_REQUIRED_DISCLOSURE',
        file: 'README.md',
        message: 'Expected capability status table with at least 6 rows in README.md.',
      });
    }
  }

  const indexDoc = docsMap.get('docs/INDEX.md');
  if (typeof indexDoc === 'string') {
    if (canonical.actDecision === 'HOLD_CLOSED') {
      requireContains('docs/INDEX.md', indexDoc, /\bHOLD_CLOSED\b/, 'HOLD_CLOSED status');
    }
    requireContains('docs/INDEX.md', indexDoc, /PILOT-READINESS-ACT\.md/, 'link to PILOT-READINESS-ACT.md');
    requireContains(
      'docs/INDEX.md',
      indexDoc,
      /FILE-COVERAGE-COMPATIBILITY\.md/,
      'link to FILE-COVERAGE-COMPATIBILITY.md',
    );
    requireContains('docs/INDEX.md', indexDoc, /DISTRIBUTION-PROFILES\.md/, 'link to DISTRIBUTION-PROFILES.md');
    if (canonical.fileFormatsUncorroborated) {
      requireContains(
        'docs/INDEX.md',
        indexDoc,
        /\buncorroborated_disabled\b/,
        'uncorroborated_disabled file format pilot status',
      );
    }
    if (canonical.rpetcAutomaticDisabled) {
      requireContains(
        'docs/INDEX.md',
        indexDoc,
        /automaticChannelEnabled:\s*false/,
        'automaticChannelEnabled: false RPETC status',
      );
    }
    requireContains('docs/INDEX.md', indexDoc, /cotejo\.review_receipt\.v1/, 'review_receipt.v1 distinction');
    requireContains('docs/INDEX.md', indexDoc, /cotejo\.audit_bundle\.v1/, 'audit_bundle.v1 distinction');
    requireContains('docs/INDEX.md', indexDoc, /fuera\s+de\s+Cotejo/i, 'banking signature outside Cotejo');
    if (countMarkdownTableDataRows(indexDoc) < 6) {
      violations.push({
        code: 'MISSING_REQUIRED_DISCLOSURE',
        file: 'docs/INDEX.md',
        message: 'Expected capability status table with at least 6 rows in docs/INDEX.md.',
      });
    }
  }

  const visionReadme = docsMap.get('docs/vision/README.md');
  if (typeof visionReadme === 'string') {
    if (canonical.actDecision === 'HOLD_CLOSED') {
      requireContains('docs/vision/README.md', visionReadme, /\bHOLD_CLOSED\b/, 'HOLD_CLOSED status');
    }
    requireContains(
      'docs/vision/README.md',
      visionReadme,
      /\.\.\/PILOT-READINESS-ACT\.md/,
      'link to ../PILOT-READINESS-ACT.md',
    );
    requireContains(
      'docs/vision/README.md',
      visionReadme,
      /\.\.\/FILE-COVERAGE-COMPATIBILITY\.md/,
      'link to ../FILE-COVERAGE-COMPATIBILITY.md',
    );
    requireContains(
      'docs/vision/README.md',
      visionReadme,
      /\.\.\/DISTRIBUTION-PROFILES\.md/,
      'link to ../DISTRIBUTION-PROFILES.md',
    );
    requireContains('docs/vision/README.md', visionReadme, /downloadedAt/, 'RPETC downloadedAt enforcement');
    requireContains('docs/vision/README.md', visionReadme, /cotejo\.review_receipt\.v1/, 'review_receipt.v1');
    requireContains('docs/vision/README.md', visionReadme, /cotejo\.audit_bundle\.v1/, 'audit_bundle.v1');
    requireContains(
      'docs/vision/README.md',
      visionReadme,
      /fuera\s+de\s+Cotejo/i,
      'banking signature outside Cotejo',
    );
  }

  const visionSeguridad = docsMap.get('docs/vision/seguridad.md');
  if (typeof visionSeguridad === 'string') {
    if (canonical.actDecision === 'HOLD_CLOSED') {
      requireContains('docs/vision/seguridad.md', visionSeguridad, /\bHOLD_CLOSED\b/, 'HOLD_CLOSED status');
    }
    requireContains('docs/vision/seguridad.md', visionSeguridad, /cotejo\.review_receipt\.v1/, 'review_receipt.v1');
    requireContains('docs/vision/seguridad.md', visionSeguridad, /cotejo\.audit_bundle\.v1/, 'audit_bundle.v1');
  }

  const visionRpetc = docsMap.get('docs/vision/sii-rpetc.md');
  if (typeof visionRpetc === 'string') {
    if (canonical.actDecision === 'HOLD_CLOSED') {
      requireContains('docs/vision/sii-rpetc.md', visionRpetc, /\bHOLD_CLOSED\b/, 'HOLD_CLOSED status');
    }
    requireContains('docs/vision/sii-rpetc.md', visionRpetc, /downloadedAt/, 'RPETC downloadedAt enforcement');
    requireContains(
      'docs/vision/sii-rpetc.md',
      visionRpetc,
      /\.\.\/RPETC-HOMOLOGATION-GATE\.md/,
      'link to ../RPETC-HOMOLOGATION-GATE.md',
    );
  }

  const visionParalelo = docsMap.get('docs/vision/trabajo-en-paralelo.md');
  if (typeof visionParalelo === 'string') {
    if (canonical.actDecision === 'HOLD_CLOSED') {
      requireContains(
        'docs/vision/trabajo-en-paralelo.md',
        visionParalelo,
        /\bHOLD_CLOSED\b/,
        'HOLD_CLOSED status',
      );
    }
  }

  return {
    ok: violations.length === 0,
    canonical,
    checkedFiles: targetFiles.length,
    checkedLinks,
    violations,
  };
}

export function loadRepoDocs(repoRoot = DEFAULT_REPO_ROOT) {
  const visionDir = path.join(repoRoot, 'docs/vision');
  const visionFiles = fs.existsSync(visionDir)
    ? fs
        .readdirSync(visionDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => `docs/vision/${entry.name}`)
        .sort((a, b) => a.localeCompare(b))
    : [];

  const targetFiles = ['README.md', 'docs/INDEX.md', ...visionFiles];
  const allToLoad = new Set([...CANONICAL_FILES, ...targetFiles]);
  const docsMap = new Map();

  for (const relPath of allToLoad) {
    const absPath = path.join(repoRoot, relPath);
    if (fs.existsSync(absPath)) {
      docsMap.set(relPath, fs.readFileSync(absPath, 'utf8'));
    }
  }

  const pathExists = (relPath) => fs.existsSync(path.join(repoRoot, relPath));
  return { docsMap, targetFiles, pathExists };
}

/**
 * Built-in fail-closed negative self-tests executed on every verifier run.
 */
export function runNegativeSelfTests({ docsMap, targetFiles, pathExists }) {
  const holdClosedActFixture = (docsMap.get('docs/PILOT-READINESS-ACT.md') ?? '').replace(
    /\*\*Decisión actual:\*\*\s*`(?:HOLD_CLOSED|GO_PILOT)`/g,
    '**Decisión actual:** `HOLD_CLOSED`',
  );
  const cloneWith = (file, transform, { forceHoldClosedAct = false } = {}) => {
    const next = new Map(docsMap);
    if (forceHoldClosedAct && file !== 'docs/PILOT-READINESS-ACT.md') {
      next.set(
        'docs/PILOT-READINESS-ACT.md',
        holdClosedActFixture || '**Decisión actual:** `HOLD_CLOSED`\n',
      );
    }
    next.set(file, transform(next.get(file)));
    return next;
  };

  const cases = [
    {
      name: 'rejects Pilot-Ready contradiction in README while act is HOLD_CLOSED',
      expectedCode: 'PILOT_CONTRADICTION',
      docsMap: cloneWith(
        'README.md',
        (text) => `${text}\n\nNote: v0.1.0 Pilot-Ready release.\n`,
        { forceHoldClosedAct: true },
      ),
    },
    {
      name: 'rejects piloto habilitado contradiction in docs/vision/README.md',
      expectedCode: 'PILOT_CONTRADICTION',
      docsMap: cloneWith(
        'docs/vision/README.md',
        (text) => `${text}\n\nEstado: piloto habilitado para clientes reales.\n`,
        { forceHoldClosedAct: true },
      ),
    },
    {
      name: 'rejects GO_PILOT claim in docs/INDEX.md while act is HOLD_CLOSED',
      expectedCode: 'PILOT_CONTRADICTION',
      docsMap: cloneWith('docs/INDEX.md', (text) => `${text}\n\nDecisión vigente: GO_PILOT.\n`, {
        forceHoldClosedAct: true,
      }),
    },
    {
      name: 'rejects README missing HOLD_CLOSED in opening block',
      expectedCode: 'MISSING_REQUIRED_DISCLOSURE',
      docsMap: cloneWith(
        'README.md',
        (text) => {
          const firstHeading = text.search(/^##\s+/m);
          const opening = text.slice(0, firstHeading).replace(/HOLD_CLOSED/g, 'PENDING');
          return opening + text.slice(firstHeading);
        },
        { forceHoldClosedAct: true },
      ),
    },
    {
      name: 'rejects broken relative markdown link',
      expectedCode: 'BROKEN_MARKDOWN_LINK',
      docsMap: cloneWith(
        'README.md',
        (text) => `${text}\n\nSee [missing doc](docs/NON_EXISTENT_FILE.md).\n`,
      ),
    },
    {
      name: 'rejects stale POST /api/ingest/rpetc download-date claim',
      expectedCode: 'STALE_REFERENCE',
      docsMap: cloneWith(
        'docs/vision/sii-rpetc.md',
        (text) => `${text}\n\nLa ruta POST /api/ingest/rpetc todavía no garantiza este requisito.\n`,
      ),
    },
    {
      name: 'rejects limited-sync sending messages contradiction',
      expectedCode: 'PROFILE_CONTRADICTION',
      docsMap: cloneWith(
        'README.md',
        (text) => `${text}\n\nThe limited-sync build sends messages directly to the cloud.\n`,
      ),
    },
    {
      name: 'rejects README omitting uncorroborated_disabled file status',
      expectedCode: 'MISSING_REQUIRED_DISCLOSURE',
      docsMap: cloneWith('README.md', (text) => text.replace(/uncorroborated_disabled/g, 'enabled')),
    },
    {
      name: 'fails closed when PILOT-READINESS-ACT.md decision cannot be parsed',
      expectedCode: 'UNPARSEABLE_ACT_DECISION',
      docsMap: cloneWith('docs/PILOT-READINESS-ACT.md', () => '# Corrupted act without decision\n'),
    },
    {
      name: 'fails closed when RPETC-HOMOLOGATION-GATE.md status cannot be parsed',
      expectedCode: 'UNPARSEABLE_RPETC_GATE_STATUS',
      docsMap: cloneWith(
        'docs/RPETC-HOMOLOGATION-GATE.md',
        () => '# Unparseable RPETC gate status without canonical markers\n',
      ),
    },
  ];

  const summary = [];
  for (const testCase of cases) {
    const res = evaluateDocsTruth({
      docsMap: testCase.docsMap,
      targetFiles,
      pathExists,
    });
    assert.equal(
      res.ok,
      false,
      `Negative self-test "${testCase.name}" unexpectedly passed!`,
    );
    assert.ok(
      res.violations.some((v) => v.code === testCase.expectedCode),
      `Negative self-test "${testCase.name}" expected ${testCase.expectedCode}, got: ${JSON.stringify(res.violations)}`,
    );
    summary.push({ name: testCase.name, blockedWith: testCase.expectedCode });
  }
  return summary;
}

function main() {
  const loaded = loadRepoDocs(DEFAULT_REPO_ROOT);
  const result = evaluateDocsTruth(loaded);

  if (!result.ok) {
    console.error(
      JSON.stringify(
        {
          verifier: 'cotejo-docs-truth-verifier',
          ok: false,
          canonical: result.canonical,
          violations: result.violations,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  const negativeSelfTests = runNegativeSelfTests(loaded);

  console.log(
    JSON.stringify(
      {
        verifier: 'cotejo-docs-truth-verifier',
        ok: true,
        actDecision: result.canonical.actDecision,
        limitedSyncStatusOnly: result.canonical.limitedSyncStatusOnly,
        rpetcAutomaticDisabled: result.canonical.rpetcAutomaticDisabled,
        fileFormatsUncorroborated: result.canonical.fileFormatsUncorroborated,
        checkedFiles: loaded.targetFiles,
        checkedLinks: result.checkedLinks,
        negativeSelfTestsPassed: negativeSelfTests.length,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main();
  } catch (err) {
    console.error(
      `[verify:docs-truth] ERROR: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
