import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CessionAssessmentSchema,
  ClaimWindowAssessmentSchema,
  DuplicateAssessmentSchema,
  ReconciliationAssessmentSchema,
} from '@cotejo/core';
import { parseBankStatementCsv } from '../bank-statement-parser.js';
import { BANCO_CHILE_MANIFEST, SII_PULL_MANIFEST } from '../live/index.js';
import { RPETC_CONTRACT_MANIFEST, RPETC_ENVIRONMENTS, RPETC_OPEN_UNKNOWNS } from '../rpetc/index.js';
import { isValidRut } from '../rut.js';
import { parseSiiRcvCsv } from '../sii-rcv-parser.js';
import { parseSiiRpetcCsv } from '../sii-rpetc-parser.js';
import {
  activateCapabilityCatalog,
  BUILT_IN_CAPABILITY_CATALOG,
  BUILT_IN_CATALOG_DIGEST,
  BUILT_IN_GOVERNANCE_DIGEST,
  CAPABILITY_CATALOG_SCHEMA_VERSION,
  computeCatalogDigest,
  computeGovernanceReviewDigest,
  diffCapabilityCatalogGovernance,
  queryCapabilityCatalog,
  type CapabilityCatalog,
  type CapabilityOperationManifest,
} from './index.js';

/**
 * Pinned governance and catalog digests.
 * Any change to permissions, official source/provenance, destinations, availability status,
 * access mode, or effects MUST be reviewed explicitly and reflected here.
 */
const PINNED_GOVERNANCE_DIGEST =
  'dbfa69847f33a0d424e786feb7570e12d5a75cf694e3c3bc255031a37d32a0e0';
const PINNED_CATALOG_DIGEST =
  '1f8ed381abed57a84889200a946a92d6adf00191cbc69b2bec227ca43f490f01';

function cloneCatalogWithRecomputedDigests(
  mutator: (catalog: CapabilityCatalog) => void,
): CapabilityCatalog {
  const clone = structuredClone(BUILT_IN_CAPABILITY_CATALOG);
  mutator(clone);
  clone.governance.reviewRequiredDigest = computeGovernanceReviewDigest(clone.operations);
  clone.governance.catalogDigest = computeCatalogDigest(clone);
  return clone;
}

describe('Capability Catalog — Typed Manifests, Honesty & Governance (Issue #27)', () => {
  it('activates built-in catalog cleanly with pinned governance and catalog digests', () => {
    const result = activateCapabilityCatalog(BUILT_IN_CAPABILITY_CATALOG, {
      expectedGovernanceDigest: PINNED_GOVERNANCE_DIGEST,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.activated).toBe(true);
    expect(result.governanceDigest).toBe(PINNED_GOVERNANCE_DIGEST);
    expect(result.catalogDigest).toBe(PINNED_CATALOG_DIGEST);
    expect(BUILT_IN_GOVERNANCE_DIGEST).toBe(PINNED_GOVERNANCE_DIGEST);
    expect(BUILT_IN_CATALOG_DIGEST).toBe(PINNED_CATALOG_DIGEST);
    expect(result.catalog.schemaVersion).toBe(CAPABILITY_CATALOG_SCHEMA_VERSION);
    expect(result.catalog.discoveryGuarantees).toEqual({
      requiresAccount: false,
      requiresCredentials: false,
      requiresNetwork: false,
      executesBusinessActions: false,
    });
  });

  it('covers RCV, RPETC debtor, and bank statement domains while differentiating file, simulation, and authorized evaluation', () => {
    const res = queryCapabilityCatalog();
    expect(res.summary.totalOperations).toBe(7);
    expect(res.summary.byAccessMode).toEqual({
      file: 3,
      simulation: 3,
      authorized_evaluation: 1,
      verified_live: 0,
    });
    expect(res.summary.byAvailabilityStatus).toEqual({
      available_file: 3,
      simulation_only: 3,
      authorized_evaluation: 1,
      verified_production: 0,
    });
    expect(res.summary.availableInProductionCount).toBe(3);
    expect(res.summary.liveConnectionsVerifiedCount).toBe(0);

    const domains = new Set(res.operations.map((op) => op.domain));
    expect(domains).toEqual(new Set(['sii_rcv', 'sii_rpetc_debtor', 'bank_statement']));

    // No simulation or authorized evaluation operation may claim production availability or clean coverage.
    for (const op of BUILT_IN_CAPABILITY_CATALOG.operations) {
      expect(op.officialSource.reviewedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(op.effects.duringDiscovery).toBe('none');
      expect(op.effects.writesExternalProvider).toBe(false);
      expect(op.effects.instructsPayments).toBe(false);
      expect(op.permissions.requiredForDiscovery).toBe('none');
      expect(op.syntheticExample.syntheticOnly).toBe(true);

      if (op.accessMode === 'simulation' || op.accessMode === 'authorized_evaluation') {
        expect(op.availableInProduction).toBe(false);
        expect(op.liveConnectionVerified).toBe(false);
        expect(op.coverage.canYieldClean).toBe(false);
        expect(op.destinations.externalTrafficEnabled).toBe(false);
      }
    }
  });

  it('stays aligned with SII_PULL_MANIFEST, BANCO_CHILE_MANIFEST, and RPETC_CONTRACT_MANIFEST (zero drift)', () => {
    const byId = new Map(BUILT_IN_CAPABILITY_CATALOG.operations.map((o) => [o.operationId, o]));

    const siiPull = byId.get('sii.rcv.pull_adapter')!;
    expect(SII_PULL_MANIFEST.readiness).toBe('fixture_only');
    expect(siiPull.accessMode).toBe('simulation');
    expect(siiPull.availableInProduction).toBe(false);
    expect(siiPull.destinations.allowedHosts).toEqual([...SII_PULL_MANIFEST.allowedHosts]);
    expect(siiPull.destinations.redirectPolicy).toBe(SII_PULL_MANIFEST.allowRedirects);
    expect(siiPull.coverage.sourceKind).toBe(SII_PULL_MANIFEST.source);

    const bchPull = byId.get('bank.banco_chile.pull_adapter')!;
    expect(BANCO_CHILE_MANIFEST.readiness).toBe('fixture_only');
    expect(bchPull.accessMode).toBe('simulation');
    expect(bchPull.availableInProduction).toBe(false);
    expect(bchPull.destinations.allowedHosts).toEqual([...BANCO_CHILE_MANIFEST.allowedHosts]);
    expect(bchPull.destinations.redirectPolicy).toBe(BANCO_CHILE_MANIFEST.allowRedirects);
    expect(bchPull.coverage.sourceKind).toBe(BANCO_CHILE_MANIFEST.source);

    const rpetcEval = byId.get('sii.rpetc.debtor.api_evaluation')!;
    expect(RPETC_CONTRACT_MANIFEST.automaticChannelEnabled).toBe(false);
    expect(rpetcEval.accessMode).toBe('authorized_evaluation');
    expect(rpetcEval.availableInProduction).toBe(false);
    expect(rpetcEval.destinations.allowedHosts).toEqual([
      new URL(RPETC_ENVIRONMENTS.certification.apiBaseUrl).hostname,
      new URL(RPETC_ENVIRONMENTS.production.apiBaseUrl).hostname,
    ]);
    for (const unk of RPETC_OPEN_UNKNOWNS) {
      expect(rpetcEval.officialSource.provenanceNote).toContain(unk.id);
    }
  });

  it('publishes only real @cotejo/core controlKey identifiers and parser-accurate requiredFields', () => {
    const coreControlKeys = new Set<string>([
      CessionAssessmentSchema.shape.controlKey.value,
      ReconciliationAssessmentSchema.shape.controlKey.value,
      DuplicateAssessmentSchema.shape.controlKey.value,
      ClaimWindowAssessmentSchema.shape.controlKey.value,
    ]);
    for (const op of BUILT_IN_CAPABILITY_CATALOG.operations) {
      for (const key of op.controlKeys) {
        expect(coreControlKeys.has(key)).toBe(true);
      }
    }

    const byId = new Map(BUILT_IN_CAPABILITY_CATALOG.operations.map((o) => [o.operationId, o]));

    // Minimal CSV with ONLY the advertised requiredFields for RCV parses with zero warnings.
    const rcvOp = byId.get('sii.rcv.file_import')!;
    const rcvHeader = rcvOp.inputs.requiredFields.join(';');
    const rcvParsed = parseSiiRcvCsv(`${rcvHeader}\n33;77.222.333-1;9001;10/11/2026;1.500.000`);
    expect(rcvParsed.error).toBeUndefined();
    expect(rcvParsed.warnings).toEqual([]);
    expect(rcvParsed.rows).toHaveLength(1);

    // Minimal CSV with ONLY the advertised requiredFields for RPETC parses with zero warnings.
    const rpetcOp = byId.get('sii.rpetc.debtor.file_import')!;
    const rpetcHeader = rpetcOp.inputs.requiredFields.join(';');
    const rpetcParsed = parseSiiRpetcCsv(
      `${rpetcHeader}\n77.222.333-1;33;9001;96.888.777-7;Factoring Sintetico Austral S.A.;12/11/2026`,
    );
    expect(rpetcParsed.warnings).toEqual([]);
    expect(rpetcParsed.cessions).toHaveLength(1);

    // Minimal CSV with ONLY fecha + cargo parses cleanly for bank statements.
    const bankParsed = parseBankStatementCsv('Fecha;Cargo\n15/11/2026;1.500.000');
    expect(bankParsed.warnings).toEqual([]);
    expect(bankParsed.transactions).toHaveLength(1);
  });

  it('supports pure offline filtering by domain, accessMode, availabilityStatus, operationId, and includeExamples', () => {
    const rpetcOnly = queryCapabilityCatalog({ domain: 'sii_rpetc_debtor' });
    expect(rpetcOnly.operations.map((o) => o.operationId)).toEqual([
      'sii.rpetc.debtor.file_import',
      'sii.rpetc.debtor.contract_simulator',
      'sii.rpetc.debtor.api_evaluation',
    ]);

    const filesOnly = queryCapabilityCatalog({ accessMode: 'file', includeExamples: false });
    expect(filesOnly.summary.totalOperations).toBe(3);
    for (const op of filesOnly.operations) {
      expect('syntheticExample' in op).toBe(false);
    }

    const single = queryCapabilityCatalog({ operationId: 'bank.cartola.file_import' });
    expect(single.operations).toHaveLength(1);
    expect(single.operations[0]?.domain).toBe('bank_statement');
  });

  it('rejects unknown catalog schemaVersion and never activates it (fail-closed)', () => {
    const unknownVersion = {
      ...structuredClone(BUILT_IN_CAPABILITY_CATALOG),
      schemaVersion: 'cotejo.capability_catalog.v999',
    };
    const res = activateCapabilityCatalog(unknownVersion);
    expect(res.ok).toBe(false);
    expect(res.activated).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('UNKNOWN_CATALOG_VERSION');
    }
  });

  it('rejects invalid manifests — including a simulation pretending to be available in production', () => {
    const lyingSimulation = cloneCatalogWithRecomputedDigests((cat) => {
      const sim = cat.operations.find((o) => o.operationId === 'sii.rcv.pull_adapter')!;
      sim.availableInProduction = true;
    });
    const res1 = activateCapabilityCatalog(lyingSimulation);
    expect(res1.ok).toBe(false);
    expect(res1.activated).toBe(false);
    if (!res1.ok) {
      expect(res1.code).toBe('INVALID_CATALOG_MANIFEST');
    }

    const simulationYieldingClean = cloneCatalogWithRecomputedDigests((cat) => {
      const sim = cat.operations.find((o) => o.operationId === 'bank.banco_chile.pull_adapter')!;
      sim.coverage.canYieldClean = true;
    });
    const res2 = activateCapabilityCatalog(simulationYieldingClean);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.code).toBe('INVALID_CATALOG_MANIFEST');
    }

    const wildcardHost = cloneCatalogWithRecomputedDigests((cat) => {
      const op = cat.operations.find((o) => o.operationId === 'sii.rpetc.debtor.api_evaluation')!;
      op.destinations.allowedHosts = ['*.sii.cl'];
    });
    const res3 = activateCapabilityCatalog(wildcardHost);
    expect(res3.ok).toBe(false);
    if (!res3.ok) {
      expect(res3.code).toBe('INVALID_CATALOG_MANIFEST');
    }

    const fileWithHost = cloneCatalogWithRecomputedDigests((cat) => {
      const op = cat.operations.find((o) => o.operationId === 'sii.rcv.file_import')!;
      op.destinations.allowedHosts = ['www.sii.cl'];
    });
    const res4 = activateCapabilityCatalog(fileWithHost);
    expect(res4.ok).toBe(false);
    if (!res4.ok) {
      expect(res4.code).toBe('INVALID_CATALOG_MANIFEST');
    }

    const invalidDate = cloneCatalogWithRecomputedDigests((cat) => {
      cat.publishedOn = '2026-02-30';
    });
    const res5 = activateCapabilityCatalog(invalidDate);
    expect(res5.ok).toBe(false);
    if (!res5.ok) {
      expect(res5.code).toBe('INVALID_CATALOG_MANIFEST');
    }
  });

  it('rejects tampered digest with CATALOG_DIGEST_MISMATCH', () => {
    const tampered = structuredClone(BUILT_IN_CAPABILITY_CATALOG);
    tampered.operations[0]!.title = 'Título modificado sin recalcular digest';
    const res = activateCapabilityCatalog(tampered);
    expect(res.ok).toBe(false);
    expect(res.activated).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('CATALOG_DIGEST_MISMATCH');
    }
  });

  it('detects and blocks unreviewed changes to permissions, officialSource (provenance), or destinations', () => {
    const mutatedPermissions = cloneCatalogWithRecomputedDigests((cat) => {
      const op = cat.operations.find((o) => o.operationId === 'sii.rpetc.debtor.api_evaluation')!;
      op.permissions.providerScopes.push('rpetc:debtor:extra_scope');
    });
    const resPerm = activateCapabilityCatalog(mutatedPermissions, {
      baselineCatalog: BUILT_IN_CAPABILITY_CATALOG,
    });
    expect(resPerm.ok).toBe(false);
    if (!resPerm.ok) {
      expect(resPerm.code).toBe('GOVERNANCE_REVIEW_REQUIRED');
      expect(resPerm.diff?.hasGovernanceChanges).toBe(true);
      expect(resPerm.diff?.changedOperations).toEqual([
        { operationId: 'sii.rpetc.debtor.api_evaluation', changedFields: ['permissions'] },
      ]);
    }

    const mutatedSource = cloneCatalogWithRecomputedDigests((cat) => {
      const op = cat.operations.find((o) => o.operationId === 'sii.rcv.file_import')!;
      op.officialSource.referenceUrl = 'https://www.sii.cl/factura_electronica/form_ele.htm';
    });
    const resSrc = activateCapabilityCatalog(mutatedSource, {
      baselineCatalog: BUILT_IN_CAPABILITY_CATALOG,
    });
    expect(resSrc.ok).toBe(false);
    if (!resSrc.ok) {
      expect(resSrc.code).toBe('GOVERNANCE_REVIEW_REQUIRED');
      expect(resSrc.diff?.changedOperations).toEqual([
        { operationId: 'sii.rcv.file_import', changedFields: ['officialSource'] },
      ]);
    }

    const mutatedDest = cloneCatalogWithRecomputedDigests((cat) => {
      const op = cat.operations.find((o) => o.operationId === 'bank.banco_chile.pull_adapter')!;
      op.destinations.allowedHosts.push('extra.bancochile.cl');
    });
    const resDest = activateCapabilityCatalog(mutatedDest, {
      baselineCatalog: BUILT_IN_CAPABILITY_CATALOG,
    });
    expect(resDest.ok).toBe(false);
    if (!resDest.ok) {
      expect(resDest.code).toBe('GOVERNANCE_REVIEW_REQUIRED');
      expect(resDest.diff?.changedOperations).toEqual([
        { operationId: 'bank.banco_chile.pull_adapter', changedFields: ['destinations'] },
      ]);
    }

    // Non-governance title/wording change does not trip governance diff when digest is recomputed.
    const wordingOnly = cloneCatalogWithRecomputedDigests((cat) => {
      cat.operations[0]!.title = 'Título actualizado sin tocar permisos ni destinos';
    });
    const diffWording = diffCapabilityCatalogGovernance(
      BUILT_IN_CAPABILITY_CATALOG.operations,
      wordingOnly.operations,
    );
    expect(diffWording.hasGovernanceChanges).toBe(false);
    const resWording = activateCapabilityCatalog(wordingOnly, {
      baselineCatalog: BUILT_IN_CAPABILITY_CATALOG,
    });
    expect(resWording.ok).toBe(true);
  });

  it('rejects forbidden private/credential-like content inside synthetic examples', () => {
    const withBearer = cloneCatalogWithRecomputedDigests((cat) => {
      cat.operations[0]!.syntheticExample.input = {
        authorization: 'Bearer synthetic_secret_token_should_be_rejected_1234',
      };
    });
    const res = activateCapabilityCatalog(withBearer);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('FORBIDDEN_CATALOG_CONTENT');
      expect(res.findings?.some((f) => f.code === 'AUTH_HEADER_SECRET')).toBe(true);
    }
  });

  it('uses only valid Modulo-11 synthetic RUTs in examples', () => {
    const rutRe = /\b\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]\b/g;
    const serialized = JSON.stringify(
      BUILT_IN_CAPABILITY_CATALOG.operations.map((o: CapabilityOperationManifest) => o.syntheticExample),
    );
    const matches = serialized.match(rutRe) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(6);
    for (const rut of matches) {
      expect(isValidRut(rut)).toBe(true);
    }
  });

  it('contains zero process.env reads or network/live/broker imports in catalog production files', () => {
    const stripSource = (src: string, maskStrings: boolean): string => {
      const out: string[] = [];
      for (let i = 0; i < src.length; ) {
        const ch = src[i]!;
        const next = src[i + 1];
        if (ch === '/' && next === '/') {
          i += 2;
          while (i < src.length && src[i] !== '\n') i += 1;
          continue;
        }
        if (ch === '/' && next === '*') {
          i += 2;
          while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
          i += 2;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          const quote = ch;
          out.push(quote);
          i += 1;
          while (i < src.length) {
            const c = src[i]!;
            if (c === '\\') {
              if (!maskStrings) out.push(c, src[i + 1] ?? '');
              i += 2;
              continue;
            }
            if (c === quote) {
              out.push(quote);
              i += 1;
              break;
            }
            if (!maskStrings) out.push(c);
            i += 1;
          }
          continue;
        }
        out.push(ch);
        i += 1;
      }
      return out.join('');
    };

    const catalogDir = path.dirname(fileURLToPath(import.meta.url));
    const files = fs
      .readdirSync(catalogDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThanOrEqual(3);

    for (const file of files) {
      const content = fs.readFileSync(path.join(catalogDir, file), 'utf8');
      const noComments = stripSource(content, false);
      const codeNoStrings = stripSource(content, true);
      expect(codeNoStrings).not.toMatch(/\bprocess\.env\b/);
      expect(codeNoStrings).not.toMatch(/\bfetch\s*\(/);
      expect(noComments).not.toMatch(/from\s+['"]node:(?:http|https|net|tls|dns)['"]/);
      expect(noComments).not.toMatch(/from\s+['"]\.\.\/(?:live|broker)\//);
    }
  });
});
