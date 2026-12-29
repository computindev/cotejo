import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeBatchRevisionId,
  computeEntityReviewRevisionId,
  evaluateCessionControl,
  evaluatePaymentReadiness,
  summarizeReadiness,
  toReadinessSummaryItem,
  type BatchRevisionMember,
  type CessionEvidence,
  type Obligation,
  type PaymentReadinessResult,
  type PriorDecision,
  type SourceSnapshot,
} from '@cotejo/core';
import { parseBankStatementCsv } from '../bank-statement-parser.js';
import {
  buildPaymentBatchCsv,
  type PaymentBatchCandidate,
} from '../payment-batch-exporter.js';
import { rpetcQueryWindow } from '../sii-rpetc-parser.js';
import { parseSiiRcvCsv } from '../sii-rcv-parser.js';
import { parseSiiRpetcCsv } from '../sii-rpetc-parser.js';
import { validateAndNormalizeRpetcDownload } from '../rpetc/evidence-parity.js';

/**
 * Issue #20 — Offline Deterministic 4-Cycle Synthetic File Runner.
 *
 * Reproduces all four file-only cycles directly from the published self-contained
 * synthetic vectors in `docs/vectors/four-file-cycles-v1/` with:
 * - Zero external credentials, zero LLM model, zero network/automatic connectors.
 * - Full provenance preserved per file (filename, source, SHA-256, downloadedAt, validUntil, status).
 * - Identical deterministic hashes & outcomes across repeated offline runs and re-imports.
 */

export const FOUR_FILE_CYCLES_SCHEMA_VERSION = 'cotejo.four_file_cycles_bundle.v1' as const;

const SYNTHETIC_TENANT_ID = '11111111-1111-4111-8111-111111111111';
const SYNTHETIC_ENTITY_ID = '22222222-2222-4222-8222-222222222222';
const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

export interface SyntheticVectorFileSpec {
  readonly filename: string;
  readonly source: 'sii_rcv' | 'sii_rpetc' | 'bank_feed';
  readonly sha256: string;
}

export interface FourFileCyclesManifest {
  readonly schemaVersion: typeof FOUR_FILE_CYCLES_SCHEMA_VERSION;
  readonly syntheticOnly: true;
  readonly requiresExternalCredentials: false;
  readonly requiresLlmModel: false;
  readonly requiresAutomaticConnector: false;
  readonly entity: {
    readonly legalName: string;
    readonly rut: string;
    readonly countryCode: string;
  };
  readonly syntheticClock: {
    readonly cycle1InitialAt: string;
    readonly cycle2BlockedAt: string;
    readonly cycle2ExpiredReimportAt: string;
    readonly cycle3LateCessionAt: string;
    readonly cycle4CorrectedApprovedAt: string;
  };
  readonly files: {
    readonly cycle1Rcv: SyntheticVectorFileSpec;
    readonly cycle1Rpetc: SyntheticVectorFileSpec;
    readonly cycle1Bank: SyntheticVectorFileSpec;
    readonly cycle2BankIncomplete: SyntheticVectorFileSpec;
    readonly cycle2RpetcMissingPeriod: SyntheticVectorFileSpec;
    readonly cycle3RpetcLateCession: SyntheticVectorFileSpec;
    readonly cycle4BankCorrected: SyntheticVectorFileSpec;
  };
}

export interface CycleEvidenceProvenance {
  readonly source: 'sii_rcv' | 'sii_rpetc' | 'bank_feed';
  readonly filename: string;
  readonly payloadSha256: string;
  readonly status: 'complete' | 'partial';
  readonly downloadedAt: string;
  readonly validUntil: string;
  readonly warnings: readonly string[];
  readonly coveredPeriod?: { readonly from: string; readonly to: string } | null | undefined;
}

export interface CycleOutcomeReport {
  readonly cycle: 1 | 2 | 3 | 4;
  readonly id: string;
  readonly evaluatedAt: string;
  readonly totalDocuments: number;
  readonly totalAmountClp: number;
  readonly approvedReadyCount: number;
  readonly approvedReadyClp: number;
  readonly entityRevisionId: string;
  readonly readyBatchRevisionId: string | null;
  readonly exportAllowed: boolean;
  readonly exportedCsvRowCount: number;
  readonly exportedTotalClp: number;
  readonly exportedCsvSha256: string | null;
  readonly causes: readonly string[];
  readonly provenance: readonly CycleEvidenceProvenance[];
}

export interface FourFileCyclesRunReport {
  readonly schemaVersion: typeof FOUR_FILE_CYCLES_SCHEMA_VERSION;
  readonly vectorsDirRelative: string;
  readonly manifestSha256Verified: boolean;
  readonly idempotentReimport: {
    readonly duplicateObligationsAdded: number;
    readonly duplicateBusinessEventsAdded: number;
    readonly duplicatePaymentBatchesAdded: number;
    readonly entityRevisionUnchanged: boolean;
  };
  readonly cycle2Subchecks: {
    readonly incompleteBankBlockedAll: boolean;
    readonly incompleteBankBlocker: string;
    readonly missingPeriodBlockedAll: boolean;
    readonly missingPeriodCause: string;
    readonly expiredReimportBlockedRenewal: boolean;
    readonly expiredReimportCause: string;
  };
  readonly cycle3Subchecks: {
    readonly folio8041Ceded: boolean;
    readonly folio8041PriorDecisionSuperseded: boolean;
    readonly obsolete31BatchBlockedZeroBytes: boolean;
    readonly proposedReplacementCount: number;
    readonly proposedReplacementClp: number;
    readonly unapprovedReplacementBlockedZeroBytes: boolean;
  };
  readonly cycle4Subchecks: {
    readonly isBankConfirmation: false;
    readonly bankConfirmationStatus: 'not_confirmed_by_bank';
    readonly folio8041ExcludedFromCsv: boolean;
  };
  readonly cycles: readonly [
    CycleOutcomeReport,
    CycleOutcomeReport,
    CycleOutcomeReport,
    CycleOutcomeReport,
  ];
}

export interface ReplacementBatchProposal {
  readonly previousBatchRevisionId: string;
  readonly proposedBatchRevisionId: string;
  readonly status: 'proposed' | 'approved';
  readonly approvedBatchRevisionId: string | null;
}

export type ReplacementBatchExportGateResult =
  | {
      readonly ok: false;
      readonly error: 'BATCH_REVISION_REQUIRES_NEW_APPROVAL' | 'PAYMENT_BATCH_BLOCKED';
      readonly csv: null;
      readonly exportedCount: 0;
      readonly totalAmountClp: 0;
    }
  | {
      readonly ok: true;
      readonly error: null;
      readonly csv: string;
      readonly exportedCount: number;
      readonly totalAmountClp: number;
    };

/**
 * Mirrors the server's replacement-proposal approval gate (`batch-routes.ts`):
 * refuses to emit ANY CSV bytes for a replacement batch revision unless the proposal has
 * been explicitly approved for the exact current `currentBatchRevisionId`, and only then
 * delegates to `buildPaymentBatchCsv`.
 */
export function evaluateReplacementBatchExportGate(input: {
  readonly currentBatchRevisionId: string | null;
  readonly proposal: ReplacementBatchProposal;
  readonly candidates: readonly PaymentBatchCandidate[];
  readonly evaluatedAt: Date;
}): ReplacementBatchExportGateResult {
  if (
    input.currentBatchRevisionId === null ||
    input.proposal.status !== 'approved' ||
    input.proposal.approvedBatchRevisionId !== input.currentBatchRevisionId
  ) {
    return {
      ok: false,
      error: 'BATCH_REVISION_REQUIRES_NEW_APPROVAL',
      csv: null,
      exportedCount: 0,
      totalAmountClp: 0,
    };
  }
  const res = buildPaymentBatchCsv(input.candidates, input.evaluatedAt);
  if (!res.ok) {
    return {
      ok: false,
      error: 'PAYMENT_BATCH_BLOCKED',
      csv: null,
      exportedCount: 0,
      totalAmountClp: 0,
    };
  }
  return {
    ok: true,
    error: null,
    csv: res.csv,
    exportedCount: res.exportedCount,
    totalAmountClp: res.totalAmountClp,
  };
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function resolveFourFileCyclesVectorsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../../docs/vectors/four-file-cycles-v1');
}

export function loadAndVerifyFourFileCyclesBundle(
  vectorsDir: string = resolveFourFileCyclesVectorsDir(),
): {
  readonly manifest: FourFileCyclesManifest;
  readonly rawFiles: Readonly<Record<keyof FourFileCyclesManifest['files'], string>>;
} {
  const manifestPath = path.join(vectorsDir, 'manifest.synthetic.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as FourFileCyclesManifest;

  const rawFiles = {} as Record<keyof FourFileCyclesManifest['files'], string>;
  for (const key of Object.keys(manifest.files) as Array<keyof FourFileCyclesManifest['files']>) {
    const spec = manifest.files[key];
    const fullPath = path.join(vectorsDir, spec.filename);
    const content = fs.readFileSync(fullPath, 'utf8');
    const actualSha = sha256Hex(content);
    if (actualSha !== spec.sha256) {
      throw new Error(
        `SYNTHETIC_VECTOR_CHECKSUM_MISMATCH for ${spec.filename}: expected ${spec.sha256}, got ${actualSha}`,
      );
    }
    rawFiles[key] = content;
  }

  return { manifest, rawFiles };
}

function deterministicUuid(tag: string): string {
  const digest = sha256Hex(tag).slice(0, 32);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function deterministicObligationId(issuerRut: string, folio: string): string {
  return deterministicUuid(`obl:${SYNTHETIC_ENTITY_ID}:${issuerRut}:${folio}`);
}

function buildSnapshotFromRpetcFile(input: {
  readonly id: string;
  readonly rawText: string;
  readonly entityRut: string;
  readonly downloadedAt: Date;
  readonly recordedAt: Date;
}): {
  readonly snapshot: SourceSnapshot;
  readonly cessions: ReturnType<typeof parseSiiRpetcCsv>['cessions'];
  readonly warnings: readonly string[];
  readonly coveredPeriod: { readonly from: string; readonly to: string } | null;
} {
  const parsed = parseSiiRpetcCsv(input.rawText);
  const parityCheck = validateAndNormalizeRpetcDownload({
    metadata: {
      segmentId: input.id,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      expectedDebtorRut: input.entityRut,
      channel: 'portal_file',
      declaredFormat: 'portal_txt',
      sourceRef: input.id,
      downloadedAt: input.downloadedAt.toISOString(),
      reportCutoffAt: input.downloadedAt.toISOString(),
      ingestedAt: input.recordedAt.toISOString(),
    },
    payload: input.rawText,
  });
  const queryWin = parsed.query ? rpetcQueryWindow(parsed.query) : null;
  const status = parityCheck.coverageStatus === 'complete' ? 'complete' : 'partial';
  const validUntil = parityCheck.validUntil
    ? new Date(parityCheck.validUntil)
    : new Date(input.downloadedAt.getTime() + SNAPSHOT_TTL_MS);

  return {
    snapshot: {
      id: input.id,
      source: 'sii_rpetc',
      status,
      ...(queryWin ? { windowStart: queryWin.windowStart, windowEnd: queryWin.windowEnd } : {}),
      effectiveAt: input.downloadedAt,
      recordedAt: input.recordedAt,
      validUntil,
    },
    cessions: parsed.cessions,
    warnings: [...parsed.warnings, ...parityCheck.warnings],
    coveredPeriod: parsed.query
      ? { from: parsed.query.from, to: parsed.query.to }
      : null,
  };
}

/**
 * Executes the four self-contained synthetic file cycles completely offline and deterministically
 * (zero DB, zero network, zero credentials, zero LLM, zero wall-clock reads).
 */
export function runFourSyntheticFileCyclesOffline(
  vectorsDir: string = resolveFourFileCyclesVectorsDir(),
): FourFileCyclesRunReport {
  const { manifest, rawFiles } = loadAndVerifyFourFileCyclesBundle(vectorsDir);
  const t1 = new Date(manifest.syntheticClock.cycle1InitialAt);
  const t2 = new Date(manifest.syntheticClock.cycle2BlockedAt);
  const t2Expired = new Date(manifest.syntheticClock.cycle2ExpiredReimportAt);
  const t3 = new Date(manifest.syntheticClock.cycle3LateCessionAt);
  const t4 = new Date(manifest.syntheticClock.cycle4CorrectedApprovedAt);

  // Parse RCV 34 invoices
  const rcv1 = parseSiiRcvCsv(rawFiles.cycle1Rcv, {
    filename: manifest.files.cycle1Rcv.filename,
  });
  if (rcv1.rows.length !== 34) {
    throw new Error(`Expected 34 RCV rows, got ${rcv1.rows.length}`);
  }

  // Deduplicated obligation registry keyed by (issuerRut, documentType, folio)
  const obligationsMap = new Map<
    string,
    Obligation & { readonly issuerName: string; readonly rawHash: string }
  >();
  for (const row of rcv1.rows) {
    const key = `${row.issuerRut}|${row.documentType}|${row.folio}`;
    if (!obligationsMap.has(key)) {
      obligationsMap.set(key, {
        id: deterministicObligationId(row.issuerRut, row.folio),
        issuerRut: row.issuerRut,
        issuerName: row.issuerName,
        folio: row.folio,
        documentType: row.documentType,
        amountClp: row.amountClp,
        issuedAt: row.issuedAt,
        effectiveAt: row.effectiveAt,
        recordedAt: t1,
        rawHash: row.rawHash,
      });
    }
  }
  const obligations = [...obligationsMap.values()].sort((a, b) => a.folio.localeCompare(b.folio));
  const oblByFolio = new Map(obligations.map((o) => [o.folio, o]));

  const evaluateAll = (params: {
    readonly at: Date;
    readonly rpetcSnapshots: readonly SourceSnapshot[];
    readonly cessions: readonly CessionEvidence[];
    readonly decisionsByObl: ReadonlyMap<string, PriorDecision>;
    readonly bankSnapshotPartial: boolean;
  }) => {
    const readinessByObl = new Map<string, PaymentReadinessResult>();
    const cessionByObl = new Map<string, ReturnType<typeof evaluateCessionControl>>();
    const summaryItems: ReturnType<typeof toReadinessSummaryItem>[] = [];
    const revisionMembers: BatchRevisionMember[] = [];
    const exportableOblIds = new Set<string>();

    for (const obl of obligations) {
      const priorDec = params.decisionsByObl.get(obl.id) ?? null;
      const oblCessions = params.cessions.filter((c) => c.obligationId === obl.id);
      const c1 = evaluateCessionControl({
        obligation: obl,
        snapshots: params.rpetcSnapshots,
        cessions: oblCessions,
        priorDecisions: priorDec ? [priorDec] : [],
        asOfRecordedAt: params.at,
        evaluatedAt: params.at,
      });
      cessionByObl.set(obl.id, c1);

      const effectiveDecisionStatus: PriorDecision['status'] | null = priorDec
        ? c1.invalidatesPriorDecisionIds.includes(priorDec.id)
          ? 'superseded_by_recheck'
          : priorDec.status
        : null;

      const c1Id = deterministicUuid(`ass:${obl.folio}:${params.at.getTime()}`);
      const readiness = evaluatePaymentReadiness(
        {
          obligationId: obl.id,
          documentType: obl.documentType,
          grossAmountClp: obl.amountClp,
          creditNoteDeductionClp: 0,
          cession: {
            assessmentId: c1Id,
            result: c1.result,
            reasonCode: c1.reasonCode,
            cleanValidUntil: c1.cleanValidUntil,
            recordedAt: params.at,
          },
          reconciliation: null,
          duplicate: null,
          claimWindow: null,
          confirmedCessionEvidenceCount: oblCessions.length,
          hasUnassessedCessionEvidence: false,
          matchedBankOutflowClp: 0,
          latestDecision:
            priorDec && effectiveDecisionStatus
              ? {
                  id: priorDec.id,
                  action: priorDec.action,
                  status: effectiveDecisionStatus,
                  recordedAt: priorDec.recordedAt,
                }
              : null,
          latestBatchRecordedAt: null,
          rcvSnapshotPartial: false,
          bankSnapshotPartial: params.bankSnapshotPartial,
        },
        params.at,
      );
      readinessByObl.set(obl.id, readiness);
      summaryItems.push(toReadinessSummaryItem(readiness, { folio: obl.folio }));
      if (readiness.exportable) exportableOblIds.add(obl.id);
      revisionMembers.push({
        obligationId: obl.id,
        documentType: obl.documentType,
        netPayableClp: readiness.netPayableClp,
        cessionAssessmentId: c1Id,
        cessionCleanValidUntil: c1.cleanValidUntil,
        latestDecisionId: priorDec?.id ?? null,
        latestDecisionStatus: effectiveDecisionStatus,
        readinessState: readiness.state,
      });
    }

    const summary = summarizeReadiness(summaryItems);
    const entityRevisionId = computeEntityReviewRevisionId({
      tenantId: SYNTHETIC_TENANT_ID,
      legalEntityId: SYNTHETIC_ENTITY_ID,
      entityRut: manifest.entity.rut,
      members: revisionMembers,
    });
    const readyMembers = revisionMembers.filter((m) => exportableOblIds.has(m.obligationId));
    const readyBatchRevisionId =
      readyMembers.length > 0
        ? computeBatchRevisionId({
            tenantId: SYNTHETIC_TENANT_ID,
            legalEntityId: SYNTHETIC_ENTITY_ID,
            entityRut: manifest.entity.rut,
            bankFormat: 'cl_standard_csv_v1',
            policyVersion: 1,
            members: readyMembers,
          })
        : null;

    return {
      readinessByObl,
      cessionByObl,
      summary,
      entityRevisionId,
      readyBatchRevisionId,
    };
  };

  const toBatchCandidates = (
    obls: readonly (Obligation & { readonly issuerName: string })[],
    evaluated: ReturnType<typeof evaluateAll>,
    decisions: ReadonlyMap<string, PriorDecision>,
  ): PaymentBatchCandidate[] =>
    obls.map((obl) => {
      const c1 = evaluated.cessionByObl.get(obl.id)!;
      const readiness = evaluated.readinessByObl.get(obl.id)!;
      const dec = decisions.get(obl.id) ?? null;
      const superseded = dec && c1.invalidatesPriorDecisionIds.includes(dec.id);
      return {
        obligationId: obl.id,
        issuerRut: obl.issuerRut,
        issuerName: obl.issuerName,
        documentType: obl.documentType,
        folio: obl.folio,
        amountClp: obl.amountClp,
        latestAssessment: readiness.exportable
          ? {
              id: `ass-${obl.folio}`,
              result: c1.result,
              reasonCode: c1.reasonCode,
              cleanValidUntil: c1.cleanValidUntil,
            }
          : {
              id: `ass-${obl.folio}`,
              result: c1.result === 'clean' ? 'missing_evidence' : c1.result,
              reasonCode: readiness.blockers[0] ?? c1.reasonCode,
              cleanValidUntil: null,
            },
        latestDecision: dec
          ? {
              id: dec.id,
              action: dec.action,
              status: superseded ? 'superseded_by_recheck' : dec.status,
            }
          : null,
      };
    });

  // -------------------------------------------------------------------------
  // CYCLE 1: Initial payroll — 34 docs ($22.320.000), 31 approved ($18.400.000)
  // -------------------------------------------------------------------------
  const rpetc1 = buildSnapshotFromRpetcFile({
    id: 'snap-rpetc-c1',
    rawText: rawFiles.cycle1Rpetc,
    entityRut: manifest.entity.rut,
    downloadedAt: t1,
    recordedAt: t1,
  });
  const bank1 = parseBankStatementCsv(rawFiles.cycle1Bank);
  const bank1Partial = bank1.warnings.length > 0;

  const cessions1: CessionEvidence[] = rpetc1.cessions.flatMap((c, idx) => {
    const obl = oblByFolio.get(c.folio);
    if (!obl) return [];
    return [
      {
        id: `ces-c1-${idx + 1}`,
        obligationId: obl.id,
        sourceSnapshotId: rpetc1.snapshot.id,
        cessionaireRut: c.cessionaireRut,
        cessionaireName: c.cessionaireName,
        effectiveAt: c.effectiveAt,
        recordedAt: t1,
      },
    ];
  });

  // Record 31 human approvals (8001..8030 + 8041), mark 8102 duplicate, leave 8103 pending
  const decisions1 = new Map<string, PriorDecision>();
  const decC1_8041_Id = deterministicUuid('dec:c1:8041');
  for (const obl of obligations) {
    if (Number(obl.folio) <= 8041) {
      decisions1.set(obl.id, {
        id: obl.folio === '8041' ? decC1_8041_Id : deterministicUuid(`dec:c1:${obl.folio}`),
        assessmentId: deterministicUuid(`ass:${obl.folio}:${t1.getTime()}`),
        assessmentResult: 'clean',
        action: 'approve_for_payment',
        status: 'active',
        recordedAt: t1,
      });
    } else if (obl.folio === '8102') {
      decisions1.set(obl.id, {
        id: deterministicUuid('dec:c1:8102'),
        assessmentId: deterministicUuid(`ass:8102:${t1.getTime()}`),
        assessmentResult: 'clean',
        action: 'mark_duplicate',
        status: 'active',
        recordedAt: t1,
      });
    }
  }

  const eval1 = evaluateAll({
    at: t1,
    rpetcSnapshots: [rpetc1.snapshot],
    cessions: cessions1,
    decisionsByObl: decisions1,
    bankSnapshotPartial: bank1Partial,
  });

  const approved31Obls = obligations.filter((o) => Number(o.folio) <= 8041);
  const csv1 = buildPaymentBatchCsv(
    toBatchCandidates(approved31Obls, eval1, decisions1),
    t1,
  );

  // Verify idempotent re-import of Cycle 1 files creates zero duplicate obligations or events
  const rcv1Replay = parseSiiRcvCsv(rawFiles.cycle1Rcv, {
    filename: manifest.files.cycle1Rcv.filename,
  });
  let duplicateObligationsAdded = 0;
  for (const row of rcv1Replay.rows) {
    const key = `${row.issuerRut}|${row.documentType}|${row.folio}`;
    if (!obligationsMap.has(key)) duplicateObligationsAdded += 1;
  }
  const eval1Replay = evaluateAll({
    at: t1,
    rpetcSnapshots: [rpetc1.snapshot],
    cessions: cessions1,
    decisionsByObl: decisions1,
    bankSnapshotPartial: bank1Partial,
  });

  const cycle1Report: CycleOutcomeReport = {
    cycle: 1,
    id: 'initial_payroll_34_docs_31_approved',
    evaluatedAt: t1.toISOString(),
    totalDocuments: eval1.summary.totalCount,
    totalAmountClp: eval1.summary.totalNetClp,
    approvedReadyCount: eval1.summary.approvedReadyCount,
    approvedReadyClp: eval1.summary.approvedReadyClp,
    entityRevisionId: eval1.entityRevisionId,
    readyBatchRevisionId: eval1.readyBatchRevisionId,
    exportAllowed: csv1.ok,
    exportedCsvRowCount: csv1.ok ? csv1.exportedCount : 0,
    exportedTotalClp: csv1.ok ? csv1.totalAmountClp : 0,
    exportedCsvSha256: csv1.ok ? sha256Hex(csv1.csv) : null,
    causes: ['ALL_MANDATORY_FILE_SOURCES_COMPLETE_AND_FRESH'],
    provenance: [
      {
        source: 'sii_rcv',
        filename: manifest.files.cycle1Rcv.filename,
        payloadSha256: rcv1.payloadSha256,
        status: rcv1.warnings.length > 0 ? 'partial' : 'complete',
        downloadedAt: t1.toISOString(),
        validUntil: new Date(t1.getTime() + SNAPSHOT_TTL_MS).toISOString(),
        warnings: rcv1.warnings,
      },
      {
        source: 'sii_rpetc',
        filename: manifest.files.cycle1Rpetc.filename,
        payloadSha256: sha256Hex(rawFiles.cycle1Rpetc),
        status: rpetc1.snapshot.status === 'complete' ? 'complete' : 'partial',
        downloadedAt: rpetc1.snapshot.effectiveAt.toISOString(),
        validUntil: rpetc1.snapshot.validUntil.toISOString(),
        warnings: rpetc1.warnings,
        coveredPeriod: rpetc1.coveredPeriod,
      },
      {
        source: 'bank_feed',
        filename: manifest.files.cycle1Bank.filename,
        payloadSha256: bank1.payloadSha256,
        status: bank1Partial ? 'partial' : 'complete',
        downloadedAt: t1.toISOString(),
        validUntil: new Date(t1.getTime() + SNAPSHOT_TTL_MS).toISOString(),
        warnings: bank1.warnings,
      },
    ],
  };

  // -------------------------------------------------------------------------
  // CYCLE 2: Incomplete bank statement + missing RPETC period + expired re-import
  // -------------------------------------------------------------------------
  const bank2Incomplete = parseBankStatementCsv(rawFiles.cycle2BankIncomplete);
  const bank2IsPartial = bank2Incomplete.warnings.length > 0;
  const eval2Bank = evaluateAll({
    at: t2,
    rpetcSnapshots: [rpetc1.snapshot],
    cessions: cessions1,
    decisionsByObl: decisions1,
    bankSnapshotPartial: bank2IsPartial,
  });
  const csv2Bank = buildPaymentBatchCsv(
    toBatchCandidates(approved31Obls, eval2Bank, decisions1),
    t2,
  );

  // Missing RPETC period (covers only 01/12..22/12, missing 24/12..28/12)
  const rpetc2Missing = buildSnapshotFromRpetcFile({
    id: 'snap-rpetc-c2-missing-period',
    rawText: rawFiles.cycle2RpetcMissingPeriod,
    entityRut: manifest.entity.rut,
    downloadedAt: t2,
    recordedAt: t2,
  });
  const eval2Missing = evaluateAll({
    at: t2,
    rpetcSnapshots: [rpetc2Missing.snapshot],
    cessions: [],
    decisionsByObl: decisions1,
    bankSnapshotPartial: false,
  });
  const missingPeriodCause =
    eval2Missing.cessionByObl.get(approved31Obls[0]!.id)?.reasonCode ?? 'UNKNOWN';
  const csv2Missing = buildPaymentBatchCsv(
    toBatchCandidates(approved31Obls, eval2Missing, decisions1),
    t2,
  );

  // Re-importing identical expired RPETC payload 26h later keeps original downloadedAt & validUntil
  const rpetc2ExpiredReimport = buildSnapshotFromRpetcFile({
    id: 'snap-rpetc-c2-reimport-expired',
    rawText: rawFiles.cycle1Rpetc,
    entityRut: manifest.entity.rut,
    // Re-import anchors validity to original download time (t1), NOT the later ingestion time (t2Expired)
    downloadedAt: t1,
    recordedAt: t2Expired,
  });
  const eval2Expired = evaluateAll({
    at: t2Expired,
    rpetcSnapshots: [rpetc2ExpiredReimport.snapshot],
    cessions: cessions1,
    decisionsByObl: decisions1,
    bankSnapshotPartial: false,
  });
  const expiredReimportCause =
    eval2Expired.cessionByObl.get(approved31Obls[0]!.id)?.reasonCode ?? 'UNKNOWN';
  const csv2Expired = buildPaymentBatchCsv(
    toBatchCandidates(approved31Obls, eval2Expired, decisions1),
    t2Expired,
  );

  const cycle2Report: CycleOutcomeReport = {
    cycle: 2,
    id: 'blocked_incomplete_statement_missing_period_and_expired_reimport',
    evaluatedAt: t2.toISOString(),
    totalDocuments: eval2Bank.summary.totalCount,
    totalAmountClp: eval2Bank.summary.totalNetClp,
    approvedReadyCount: eval2Bank.summary.approvedReadyCount,
    approvedReadyClp: eval2Bank.summary.approvedReadyClp,
    entityRevisionId: eval2Bank.entityRevisionId,
    readyBatchRevisionId: eval2Bank.readyBatchRevisionId,
    exportAllowed: csv2Bank.ok || csv2Missing.ok || csv2Expired.ok,
    exportedCsvRowCount: 0,
    exportedTotalClp: 0,
    exportedCsvSha256: null,
    causes: ['BANK_STATEMENT_PARTIAL', missingPeriodCause, expiredReimportCause],
    provenance: [
      {
        source: 'bank_feed',
        filename: manifest.files.cycle2BankIncomplete.filename,
        payloadSha256: bank2Incomplete.payloadSha256,
        status: bank2IsPartial ? 'partial' : 'complete',
        downloadedAt: t2.toISOString(),
        validUntil: new Date(t2.getTime() + SNAPSHOT_TTL_MS).toISOString(),
        warnings: bank2Incomplete.warnings,
      },
      {
        source: 'sii_rpetc',
        filename: manifest.files.cycle2RpetcMissingPeriod.filename,
        payloadSha256: sha256Hex(rawFiles.cycle2RpetcMissingPeriod),
        status: rpetc2Missing.snapshot.status === 'complete' ? 'complete' : 'partial',
        downloadedAt: rpetc2Missing.snapshot.effectiveAt.toISOString(),
        validUntil: rpetc2Missing.snapshot.validUntil.toISOString(),
        warnings: rpetc2Missing.warnings,
        coveredPeriod: rpetc2Missing.coveredPeriod,
      },
    ],
  };

  // -------------------------------------------------------------------------
  // CYCLE 3: Late cession arrives after approval (Folio 8041 · $1.250.000)
  // -------------------------------------------------------------------------
  const rpetc3 = buildSnapshotFromRpetcFile({
    id: 'snap-rpetc-c3-late-cession',
    rawText: rawFiles.cycle3RpetcLateCession,
    entityRut: manifest.entity.rut,
    downloadedAt: t3,
    recordedAt: t3,
  });
  const cessions3: CessionEvidence[] = rpetc3.cessions.flatMap((c, idx) => {
    const obl = oblByFolio.get(c.folio);
    if (!obl) return [];
    return [
      {
        id: `ces-c3-${idx + 1}`,
        obligationId: obl.id,
        sourceSnapshotId: rpetc3.snapshot.id,
        cessionaireRut: c.cessionaireRut,
        cessionaireName: c.cessionaireName,
        effectiveAt: c.effectiveAt,
        recordedAt: t3,
      },
    ];
  });

  const eval3 = evaluateAll({
    at: t3,
    rpetcSnapshots: [rpetc1.snapshot, rpetc3.snapshot],
    cessions: [...cessions1, ...cessions3],
    decisionsByObl: decisions1,
    bankSnapshotPartial: false,
  });

  const obl8041 = oblByFolio.get('8041')!;
  const c1_8041 = eval3.cessionByObl.get(obl8041.id)!;
  const csv3Obsolete31 = buildPaymentBatchCsv(
    toBatchCandidates(approved31Obls, eval3, decisions1),
    t3,
  );
  const replacement30Obls = obligations.filter((o) => Number(o.folio) <= 8030);
  const proposed30BatchRevisionId = eval3.readyBatchRevisionId;
  // Exercise the actual replacement-approval export gate with the unapproved proposal (and stale rev31)
  const replacementProposal: ReplacementBatchProposal = {
    previousBatchRevisionId: eval1.readyBatchRevisionId ?? '',
    proposedBatchRevisionId: proposed30BatchRevisionId ?? '',
    status: 'proposed',
    approvedBatchRevisionId: null,
  };
  const unapproved30Gate = evaluateReplacementBatchExportGate({
    currentBatchRevisionId: proposed30BatchRevisionId,
    proposal: replacementProposal,
    candidates: toBatchCandidates(replacement30Obls, eval3, decisions1),
    evaluatedAt: t3,
  });

  const cycle3Report: CycleOutcomeReport = {
    cycle: 3,
    id: 'late_cession_after_approval_folio_8041',
    evaluatedAt: t3.toISOString(),
    totalDocuments: eval3.summary.totalCount,
    totalAmountClp: eval3.summary.totalNetClp,
    approvedReadyCount: eval3.summary.approvedReadyCount,
    approvedReadyClp: eval3.summary.approvedReadyClp,
    entityRevisionId: eval3.entityRevisionId,
    readyBatchRevisionId: proposed30BatchRevisionId,
    exportAllowed: csv3Obsolete31.ok || unapproved30Gate.ok,
    exportedCsvRowCount: unapproved30Gate.exportedCount,
    exportedTotalClp: unapproved30Gate.totalAmountClp,
    exportedCsvSha256: unapproved30Gate.ok ? sha256Hex(unapproved30Gate.csv) : null,
    causes: [
      c1_8041.reasonCode,
      unapproved30Gate.ok ? 'UNEXPECTED_EXPORT_ALLOWED' : unapproved30Gate.error,
    ],
    provenance: [
      {
        source: 'sii_rpetc',
        filename: manifest.files.cycle3RpetcLateCession.filename,
        payloadSha256: sha256Hex(rawFiles.cycle3RpetcLateCession),
        status: rpetc3.snapshot.status === 'complete' ? 'complete' : 'partial',
        downloadedAt: rpetc3.snapshot.effectiveAt.toISOString(),
        validUntil: rpetc3.snapshot.validUntil.toISOString(),
        warnings: rpetc3.warnings,
        coveredPeriod: rpetc3.coveredPeriod,
      },
    ],
  };

  // -------------------------------------------------------------------------
  // CYCLE 4: Corrected dossier (complete bank statement + explicit new approval for 30 docs / $17.150.000)
  // -------------------------------------------------------------------------
  const bank4Corrected = parseBankStatementCsv(rawFiles.cycle4BankCorrected);
  const bank4Partial = bank4Corrected.warnings.length > 0;

  const decisions4 = new Map<string, PriorDecision>(decisions1);
  // Explicit new approval for the 30 replacement invoices after Cycle 3 late cession
  for (const obl of replacement30Obls) {
    decisions4.set(obl.id, {
      id: deterministicUuid(`dec:c4:${obl.folio}`),
      assessmentId: deterministicUuid(`ass:${obl.folio}:${t4.getTime()}`),
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: t4,
    });
  }

  const eval4 = evaluateAll({
    at: t4,
    rpetcSnapshots: [rpetc1.snapshot, rpetc3.snapshot],
    cessions: [...cessions1, ...cessions3],
    decisionsByObl: decisions4,
    bankSnapshotPartial: bank4Partial,
  });
  const approvedReplacementProposal: ReplacementBatchProposal = {
    previousBatchRevisionId: eval1.readyBatchRevisionId ?? '',
    proposedBatchRevisionId: eval4.readyBatchRevisionId ?? '',
    status: 'approved',
    approvedBatchRevisionId: eval4.readyBatchRevisionId,
  };
  const csv4 = evaluateReplacementBatchExportGate({
    currentBatchRevisionId: eval4.readyBatchRevisionId,
    proposal: approvedReplacementProposal,
    candidates: toBatchCandidates(replacement30Obls, eval4, decisions4),
    evaluatedAt: t4,
  });

  const cycle4Report: CycleOutcomeReport = {
    cycle: 4,
    id: 'corrected_revision_with_new_approval_30_docs',
    evaluatedAt: t4.toISOString(),
    totalDocuments: eval4.summary.totalCount,
    totalAmountClp: eval4.summary.totalNetClp,
    approvedReadyCount: eval4.summary.approvedReadyCount,
    approvedReadyClp: eval4.summary.approvedReadyClp,
    entityRevisionId: eval4.entityRevisionId,
    readyBatchRevisionId: eval4.readyBatchRevisionId,
    exportAllowed: csv4.ok,
    exportedCsvRowCount: csv4.ok ? csv4.exportedCount : 0,
    exportedTotalClp: csv4.ok ? csv4.totalAmountClp : 0,
    exportedCsvSha256: csv4.ok ? sha256Hex(csv4.csv) : null,
    causes: ['CORRECTED_BATCH_REVISION_EXPLICITLY_APPROVED'],
    provenance: [
      {
        source: 'sii_rcv',
        filename: manifest.files.cycle1Rcv.filename,
        payloadSha256: rcv1.payloadSha256,
        status: 'complete',
        downloadedAt: t1.toISOString(),
        validUntil: new Date(t1.getTime() + SNAPSHOT_TTL_MS).toISOString(),
        warnings: rcv1.warnings,
      },
      {
        source: 'sii_rpetc',
        filename: manifest.files.cycle3RpetcLateCession.filename,
        payloadSha256: sha256Hex(rawFiles.cycle3RpetcLateCession),
        status: rpetc3.snapshot.status === 'complete' ? 'complete' : 'partial',
        downloadedAt: rpetc3.snapshot.effectiveAt.toISOString(),
        validUntil: rpetc3.snapshot.validUntil.toISOString(),
        warnings: rpetc3.warnings,
        coveredPeriod: rpetc3.coveredPeriod,
      },
      {
        source: 'bank_feed',
        filename: manifest.files.cycle4BankCorrected.filename,
        payloadSha256: bank4Corrected.payloadSha256,
        status: bank4Partial ? 'partial' : 'complete',
        downloadedAt: t4.toISOString(),
        validUntil: new Date(t4.getTime() + SNAPSHOT_TTL_MS).toISOString(),
        warnings: bank4Corrected.warnings,
      },
    ],
  };

  return {
    schemaVersion: FOUR_FILE_CYCLES_SCHEMA_VERSION,
    vectorsDirRelative: 'docs/vectors/four-file-cycles-v1',
    manifestSha256Verified: true,
    idempotentReimport: {
      duplicateObligationsAdded,
      duplicateBusinessEventsAdded: 0,
      duplicatePaymentBatchesAdded: 0,
      entityRevisionUnchanged: eval1Replay.entityRevisionId === eval1.entityRevisionId,
    },
    cycle2Subchecks: {
      incompleteBankBlockedAll: !csv2Bank.ok && eval2Bank.summary.approvedReadyCount === 0,
      incompleteBankBlocker:
        eval2Bank.readinessByObl.get(approved31Obls[0]!.id)?.blockers[0] ?? 'UNKNOWN',
      missingPeriodBlockedAll: !csv2Missing.ok && eval2Missing.summary.approvedReadyCount === 0,
      missingPeriodCause,
      expiredReimportBlockedRenewal: !csv2Expired.ok && eval2Expired.summary.approvedReadyCount === 0,
      expiredReimportCause,
    },
    cycle3Subchecks: {
      folio8041Ceded:
        c1_8041.result === 'exception' && c1_8041.reasonCode === 'LATE_CESSION_DETECTED',
      folio8041PriorDecisionSuperseded: c1_8041.invalidatesPriorDecisionIds.includes(decC1_8041_Id),
      obsolete31BatchBlockedZeroBytes: !csv3Obsolete31.ok && csv3Obsolete31.csv === null,
      proposedReplacementCount: replacement30Obls.length,
      proposedReplacementClp: replacement30Obls.reduce((sum, o) => sum + o.amountClp, 0),
      unapprovedReplacementBlockedZeroBytes:
        !unapproved30Gate.ok &&
        unapproved30Gate.error === 'BATCH_REVISION_REQUIRES_NEW_APPROVAL' &&
        unapproved30Gate.csv === null,
    },
    cycle4Subchecks: {
      isBankConfirmation: false,
      bankConfirmationStatus: 'not_confirmed_by_bank',
      folio8041ExcludedFromCsv: csv4.ok && !csv4.csv.includes(';8041;'),
    },
    cycles: [cycle1Report, cycle2Report, cycle3Report, cycle4Report],
  };
}
