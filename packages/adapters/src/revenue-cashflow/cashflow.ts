import { z } from 'zod';
import { assertUniqueIds, compareBitemporalRecords } from '../shared/primitives.js';
import {
  selectLatestVisibleSnapshot,
  type OmittedRevenueEvaluationResult,
} from './omissions.js';
import {
  ConfirmedBankBalanceSchema,
  EvidenceLedgerSnapshotSchema,
  OMITTED_REVENUE_13W_SCHEMA_VERSION,
  REVENUE_REVIEW_BOUNDARIES,
  ScheduledCommitmentSchema,
  formatUtcDateMs,
  isValidCalendarDate,
  parseIsoDateUtcMs,
  parseIsoUtcMs,
  safeAddInt,
  safeSubInt,
  sha256HexOfCanonical,
  verifyProjectReviewAuthorization,
  type EvidenceLedgerSnapshot,
  type ProjectReviewAuthorization,
  type ProjectReviewAuthorityRegistry,
} from './types.js';

const MS_PER_DAY = 86_400_000;
const PROJECTION_WEEKS = 13;

const IsoUtcSchema = z.string().datetime({ offset: true });
const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => isValidCalendarDate(v), { message: 'Invalid ISO date' });

// ---------------------------------------------------------------------------
// 2. 13-Week Rolling Cash-Flow Projection Engine
// ---------------------------------------------------------------------------

export const Cashflow13WeekRequestSchema = z
  .object({
    anchorWeekStartDate: IsoDateSchema,
    asOfRecordedAt: IsoUtcSchema,
    evaluatedAt: IsoUtcSchema,
    confirmedBankBalance: ConfirmedBankBalanceSchema,
    scheduledCommitments: z.array(ScheduledCommitmentSchema),
    ledgerSnapshots: z.array(EvidenceLedgerSnapshotSchema),
    omissionRecoveryLagWeeks: z.number().int().min(0).max(12).default(2),
    delayedCollectionShiftWeeks: z.number().int().min(1).max(8).default(2),
  })
  .strict();
export type Cashflow13WeekRequest = z.infer<typeof Cashflow13WeekRequestSchema>;

export interface CashflowAdjustmentLineage {
  readonly adjustmentId: string;
  readonly weekIndex: number; // 1..13, or 14 when beyond 13-week horizon
  readonly layer:
    | 'commitment'
    | 'scenario_omission_recovery'
    | 'scenario_collection_delay';
  readonly direction: 'inflow' | 'outflow';
  readonly amountClp: number;
  readonly projectId: string;
  readonly sourceKind:
    | 'sales_invoice'
    | 'scheduled_commitment'
    | 'confirmed_omitted_revenue'
    | 'stress_delay_shift';
  readonly sourceRecordId: string;
  readonly evidenceSha256: string;
  readonly explanation: string;
}

export interface CommittedWeekBucket {
  readonly weekIndex: number;
  readonly weekStartDate: string;
  readonly weekEndDate: string;
  readonly committedInflowsClp: number;
  readonly committedOutflowsClp: number;
  readonly netCommittedClp: number;
  readonly endingCommittedBalanceClp: number;
  readonly adjustments: readonly CashflowAdjustmentLineage[];
}

export interface ScenarioWeekBucket {
  readonly weekIndex: number;
  readonly weekStartDate: string;
  readonly weekEndDate: string;
  readonly scenarioInflowsClp: number;
  readonly scenarioOutflowsClp: number;
  readonly netScenarioClp: number;
  readonly endingScenarioBalanceClp: number;
  readonly weeklyDeltaVsBaseCommittedClp: number;
  readonly cumulativeDeltaVsBaseCommittedClp: number;
  readonly adjustments: readonly CashflowAdjustmentLineage[];
  readonly deferredOutAdjustments: readonly CashflowAdjustmentLineage[];
}

export interface CashflowScenarioProjection {
  readonly scenarioId:
    | 'base_committed'
    | 'with_confirmed_omissions_recovered'
    | 'delayed_collection_stress';
  readonly label: string;
  readonly isScenario: true;
  readonly includesProjectedUnconfirmedFlows: boolean;
  readonly authorizesCollection: false;
  readonly authorizesPayment: false;
  readonly canIssueInvoice: false;
  readonly canContactThirdParty: false;
  readonly minimumEndingBalanceClp: number;
  readonly minimumBalanceWeekIndex: number;
  readonly week13EndingBalanceClp: number;
  readonly weeks: readonly ScenarioWeekBucket[];
  readonly beyondHorizonAdjustments: readonly CashflowAdjustmentLineage[];
}

export interface Cashflow13WeekProjectionResult {
  readonly ok: boolean;
  readonly schemaVersion: typeof OMITTED_REVENUE_13W_SCHEMA_VERSION;
  readonly boundaries: typeof REVENUE_REVIEW_BOUNDARIES;
  readonly errorCode:
    | null
    | 'AUTHORIZATION_DENIED'
    | 'CROSS_ENTITY_ISOLATION_VIOLATION'
    | 'CROSS_PROJECT_ISOLATION_VIOLATION'
    | 'INVALID_INPUT'
    | 'OMISSION_EVALUATION_FAILED';
  readonly errorMessage: string | null;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly projectIds: readonly string[];
  readonly anchorWeekStartDate: string;
  readonly asOfRecordedAt: string;
  readonly evaluatedAt: string;
  readonly conclusionsSuspended: boolean;
  readonly actionable: boolean;
  readonly suspendedReasons: readonly string[];
  readonly suspendedWeekIndices: readonly number[];
  readonly decisionBanner: string;
  readonly confirmedObservedBalance: {
    readonly balanceId: string;
    readonly accountRef: string;
    readonly observedBalanceClp: number;
    readonly asOfDate: string;
    readonly snapshotId: string;
    readonly completeness: 'complete' | 'partial' | 'missing';
    readonly validUntil: string;
    readonly isExpired: boolean;
    readonly evidenceSha256: string;
    readonly includesCommitments: false;
    readonly includesScenarios: false;
  } | null;
  readonly commitments: readonly CommittedWeekBucket[];
  readonly beyondHorizonCommitments: readonly CashflowAdjustmentLineage[];
  readonly scenarios: readonly CashflowScenarioProjection[];
}

function buildErrorCashflowResult(params: {
  readonly errorCode: NonNullable<Cashflow13WeekProjectionResult['errorCode']>;
  readonly errorMessage: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly projectIds: readonly string[];
  readonly anchorWeekStartDate: string;
  readonly asOfRecordedAt: string;
  readonly evaluatedAt: string;
}): Cashflow13WeekProjectionResult {
  return structuredClone({
    ok: false,
    schemaVersion: OMITTED_REVENUE_13W_SCHEMA_VERSION,
    boundaries: REVENUE_REVIEW_BOUNDARIES,
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
    tenantId: params.tenantId,
    legalEntityId: params.legalEntityId,
    projectIds: [...params.projectIds],
    anchorWeekStartDate: params.anchorWeekStartDate,
    asOfRecordedAt: params.asOfRecordedAt,
    evaluatedAt: params.evaluatedAt,
    conclusionsSuspended: true,
    actionable: false,
    suspendedReasons: [params.errorCode],
    suspendedWeekIndices: Array.from({ length: PROJECTION_WEEKS }, (_, idx) => idx + 1),
    decisionBanner: `PROYECCIÓN BLOQUEADA: ${params.errorMessage}`,
    confirmedObservedBalance: null,
    commitments: [],
    beyondHorizonCommitments: [],
    scenarios: [],
  });
}

function resolveWeekBucketIndex(dateStr: string, anchorMs: number): {
  readonly weekIndex: number; // 1..13 or 14 (beyond horizon)
  readonly overdueRolledToWeek1: boolean;
} {
  const targetMs = parseIsoDateUtcMs(dateStr);
  const diffDays = Math.floor((targetMs - anchorMs) / MS_PER_DAY);
  if (diffDays < 0) {
    return { weekIndex: 1, overdueRolledToWeek1: true };
  }
  const weekIdx = Math.floor(diffDays / 7) + 1;
  if (weekIdx > PROJECTION_WEEKS) {
    return { weekIndex: PROJECTION_WEEKS + 1, overdueRolledToWeek1: false };
  }
  return { weekIndex: weekIdx, overdueRolledToWeek1: false };
}

export function project13WeekCashflow(input: {
  readonly request: Cashflow13WeekRequest;
  readonly omissionEvaluation: OmittedRevenueEvaluationResult;
  readonly authorization: ProjectReviewAuthorization;
  readonly authorityRegistry: ProjectReviewAuthorityRegistry;
}): Cashflow13WeekProjectionResult {
  const om = input.omissionEvaluation;
  const parsedReq = Cashflow13WeekRequestSchema.safeParse(input.request);
  if (!parsedReq.success) {
    return buildErrorCashflowResult({
      errorCode: 'INVALID_INPUT',
      errorMessage: parsedReq.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      tenantId: om?.tenantId ?? '00000000-0000-0000-0000-000000000000',
      legalEntityId: om?.legalEntityId ?? '00000000-0000-0000-0000-000000000000',
      projectIds: om?.projectIds ?? [],
      anchorWeekStartDate:
        typeof input.request?.anchorWeekStartDate === 'string'
          ? input.request.anchorWeekStartDate
          : '',
      asOfRecordedAt:
        typeof input.request?.asOfRecordedAt === 'string' ? input.request.asOfRecordedAt : '',
      evaluatedAt:
        typeof input.request?.evaluatedAt === 'string' ? input.request.evaluatedAt : '',
    });
  }

  const req = parsedReq.data;

  if (!om || !om.ok) {
    return buildErrorCashflowResult({
      errorCode: 'OMISSION_EVALUATION_FAILED',
      errorMessage: om?.errorMessage ?? 'Omission evaluation failed prior to 13-week projection.',
      tenantId: om?.tenantId ?? req.confirmedBankBalance.tenantId,
      legalEntityId: om?.legalEntityId ?? req.confirmedBankBalance.legalEntityId,
      projectIds: om?.projectIds ?? [],
      anchorWeekStartDate: req.anchorWeekStartDate,
      asOfRecordedAt: req.asOfRecordedAt,
      evaluatedAt: req.evaluatedAt,
    });
  }

  if (req.asOfRecordedAt !== om.asOfRecordedAt || req.evaluatedAt !== om.evaluatedAt) {
    return buildErrorCashflowResult({
      errorCode: 'INVALID_INPUT',
      errorMessage:
        'Cash-flow projection timestamps (asOfRecordedAt, evaluatedAt) must exactly match the omission evaluation timestamps.',
      tenantId: om.tenantId,
      legalEntityId: om.legalEntityId,
      projectIds: om.projectIds,
      anchorWeekStartDate: req.anchorWeekStartDate,
      asOfRecordedAt: req.asOfRecordedAt,
      evaluatedAt: req.evaluatedAt,
    });
  }

  // 1. Verify Ed25519 Company + Project Scoped Authorization (including cashflow:project_13w)
  const authCheck = verifyProjectReviewAuthorization({
    authorization: input.authorization,
    authorityRegistry: input.authorityRegistry,
    expectedTenantId: om.tenantId,
    expectedLegalEntityId: om.legalEntityId,
    requestedProjectIds: om.projectIds,
    requiredScopes: ['cashflow:project_13w'],
    evaluatedAt: req.evaluatedAt,
  });
  if (!authCheck.authorized) {
    const mappedCode =
      authCheck.code === 'CROSS_ENTITY_ISOLATION_VIOLATION'
        ? 'CROSS_ENTITY_ISOLATION_VIOLATION'
        : authCheck.code === 'CROSS_PROJECT_ISOLATION_VIOLATION'
          ? 'CROSS_PROJECT_ISOLATION_VIOLATION'
          : 'AUTHORIZATION_DENIED';
    return buildErrorCashflowResult({
      errorCode: mappedCode,
      errorMessage: `${authCheck.code}: ${authCheck.reason}`,
      tenantId: om.tenantId,
      legalEntityId: om.legalEntityId,
      projectIds: om.projectIds,
      anchorWeekStartDate: req.anchorWeekStartDate,
      asOfRecordedAt: req.asOfRecordedAt,
      evaluatedAt: req.evaluatedAt,
    });
  }

  // 2. Enforce strict company + project isolation on bank balance, commitments, and snapshots
  if (
    req.confirmedBankBalance.tenantId !== om.tenantId ||
    req.confirmedBankBalance.legalEntityId !== om.legalEntityId
  ) {
    return buildErrorCashflowResult({
      errorCode: 'CROSS_ENTITY_ISOLATION_VIOLATION',
      errorMessage: 'Confirmed bank balance belongs to another company.',
      tenantId: om.tenantId,
      legalEntityId: om.legalEntityId,
      projectIds: om.projectIds,
      anchorWeekStartDate: req.anchorWeekStartDate,
      asOfRecordedAt: req.asOfRecordedAt,
      evaluatedAt: req.evaluatedAt,
    });
  }

  const allowedProjectSet = new Set(om.projectIds);
  for (const c of req.scheduledCommitments) {
    if (c.tenantId !== om.tenantId || c.legalEntityId !== om.legalEntityId) {
      return buildErrorCashflowResult({
        errorCode: 'CROSS_ENTITY_ISOLATION_VIOLATION',
        errorMessage: `Scheduled commitment '${c.commitmentId}' belongs to another company.`,
        tenantId: om.tenantId,
        legalEntityId: om.legalEntityId,
        projectIds: om.projectIds,
        anchorWeekStartDate: req.anchorWeekStartDate,
        asOfRecordedAt: req.asOfRecordedAt,
        evaluatedAt: req.evaluatedAt,
      });
    }
    if (!allowedProjectSet.has(c.projectId)) {
      return buildErrorCashflowResult({
        errorCode: 'CROSS_PROJECT_ISOLATION_VIOLATION',
        errorMessage: `Scheduled commitment '${c.commitmentId}' belongs to unauthorized project '${c.projectId}'.`,
        tenantId: om.tenantId,
        legalEntityId: om.legalEntityId,
        projectIds: om.projectIds,
        anchorWeekStartDate: req.anchorWeekStartDate,
        asOfRecordedAt: req.asOfRecordedAt,
        evaluatedAt: req.evaluatedAt,
      });
    }
  }

  for (const snap of req.ledgerSnapshots) {
    if (snap.tenantId !== om.tenantId || snap.legalEntityId !== om.legalEntityId) {
      return buildErrorCashflowResult({
        errorCode: 'CROSS_ENTITY_ISOLATION_VIOLATION',
        errorMessage: `Ledger snapshot '${snap.snapshotId}' belongs to another company.`,
        tenantId: om.tenantId,
        legalEntityId: om.legalEntityId,
        projectIds: om.projectIds,
        anchorWeekStartDate: req.anchorWeekStartDate,
        asOfRecordedAt: req.asOfRecordedAt,
        evaluatedAt: req.evaluatedAt,
      });
    }
    if (snap.projectId !== null && !allowedProjectSet.has(snap.projectId)) {
      return buildErrorCashflowResult({
        errorCode: 'CROSS_PROJECT_ISOLATION_VIOLATION',
        errorMessage: `Ledger snapshot '${snap.snapshotId}' belongs to unauthorized project '${snap.projectId}'.`,
        tenantId: om.tenantId,
        legalEntityId: om.legalEntityId,
        projectIds: om.projectIds,
        anchorWeekStartDate: req.anchorWeekStartDate,
        asOfRecordedAt: req.asOfRecordedAt,
        evaluatedAt: req.evaluatedAt,
      });
    }
  }

  const dupCashflowIdErrors = [
    assertUniqueIds(req.scheduledCommitments, (c) => c.commitmentId, 'scheduledCommitment'),
    assertUniqueIds(req.ledgerSnapshots, (s) => s.snapshotId, 'ledgerSnapshot'),
  ].filter((e): e is string => e !== null);
  if (dupCashflowIdErrors.length > 0) {
    return buildErrorCashflowResult({
      errorCode: 'INVALID_INPUT',
      errorMessage: dupCashflowIdErrors.join('; '),
      tenantId: om.tenantId,
      legalEntityId: om.legalEntityId,
      projectIds: om.projectIds,
      anchorWeekStartDate: req.anchorWeekStartDate,
      asOfRecordedAt: req.asOfRecordedAt,
      evaluatedAt: req.evaluatedAt,
    });
  }

  const anchorMs = parseIsoDateUtcMs(req.anchorWeekStartDate);
  const asOfRecordedAtMs = parseIsoUtcMs(req.asOfRecordedAt);
  const evaluatedAtMs = parseIsoUtcMs(req.evaluatedAt);

  if (parseIsoUtcMs(req.confirmedBankBalance.recordedAt) > asOfRecordedAtMs) {
    return buildErrorCashflowResult({
      errorCode: 'INVALID_INPUT',
      errorMessage: `Confirmed bank balance '${req.confirmedBankBalance.balanceId}' recordedAt (${req.confirmedBankBalance.recordedAt}) is after asOfRecordedAt (${req.asOfRecordedAt}).`,
      tenantId: om.tenantId,
      legalEntityId: om.legalEntityId,
      projectIds: om.projectIds,
      anchorWeekStartDate: req.anchorWeekStartDate,
      asOfRecordedAt: req.asOfRecordedAt,
      evaluatedAt: req.evaluatedAt,
    });
  }
  if (parseIsoDateUtcMs(req.confirmedBankBalance.asOfDate) > evaluatedAtMs) {
    return buildErrorCashflowResult({
      errorCode: 'INVALID_INPUT',
      errorMessage: `Confirmed bank balance '${req.confirmedBankBalance.balanceId}' asOfDate (${req.confirmedBankBalance.asOfDate}) is after evaluatedAt (${req.evaluatedAt}).`,
      tenantId: om.tenantId,
      legalEntityId: om.legalEntityId,
      projectIds: om.projectIds,
      anchorWeekStartDate: req.anchorWeekStartDate,
      asOfRecordedAt: req.asOfRecordedAt,
      evaluatedAt: req.evaluatedAt,
    });
  }

  // 3. Check evidence freshness & completeness -> suspend conclusions if ANY required data is expired/incomplete
  const suspendedReasonSet = new Set<string>(om.suspendedReasons);
  const bankBalanceExpired =
    parseIsoUtcMs(req.confirmedBankBalance.validUntil) <= evaluatedAtMs;
  if (bankBalanceExpired) {
    suspendedReasonSet.add(`BANK_BALANCE_SNAPSHOT_EXPIRED:${req.confirmedBankBalance.snapshotId}`);
  }
  if (req.confirmedBankBalance.completeness !== 'complete') {
    suspendedReasonSet.add(`BANK_BALANCE_INCOMPLETE:${req.confirmedBankBalance.snapshotId}`);
  }
  if (
    om.latestReconciledPaymentSettledDate !== null &&
    parseIsoDateUtcMs(req.confirmedBankBalance.asOfDate) <
      parseIsoDateUtcMs(om.latestReconciledPaymentSettledDate)
  ) {
    suspendedReasonSet.add(
      `BANK_BALANCE_PREDATES_RECONCILED_PAYMENTS:${req.confirmedBankBalance.asOfDate}<${om.latestReconciledPaymentSettledDate}`,
    );
  }

  const visibleSnapshotById = new Map<string, EvidenceLedgerSnapshot>();
  for (const snap of req.ledgerSnapshots) {
    if (parseIsoUtcMs(snap.recordedAt) <= asOfRecordedAtMs) {
      visibleSnapshotById.set(snap.snapshotId, snap);
    }
  }

  const bankSnap = visibleSnapshotById.get(req.confirmedBankBalance.snapshotId);
  if (!bankSnap || bankSnap.sourceKind !== 'bank_balance') {
    suspendedReasonSet.add(`BANK_BALANCE_SNAPSHOT_MISSING:${req.confirmedBankBalance.snapshotId}`);
  } else {
    if (parseIsoUtcMs(bankSnap.validUntil) <= evaluatedAtMs) {
      suspendedReasonSet.add(`BANK_BALANCE_SNAPSHOT_EXPIRED:${bankSnap.snapshotId}`);
    }
    if (bankSnap.completeness !== 'complete') {
      suspendedReasonSet.add(`BANK_BALANCE_INCOMPLETE:${bankSnap.snapshotId}`);
    }
  }

  // Validate required payable_commitments ledger snapshot for every requested project
  // independently of whether scheduledCommitments contains any rows, so a missing,
  // incomplete, or expired payable ledger can never masquerade as zero liabilities.
  for (const projectId of om.projectIds) {
    const projectPayableSnap = selectLatestVisibleSnapshot(
      req.ledgerSnapshots,
      'payable_commitments',
      projectId,
      asOfRecordedAtMs,
    );
    if (projectPayableSnap === null) {
      suspendedReasonSet.add(`PAYABLE_COMMITMENTS_SNAPSHOT_MISSING:${projectId}`);
    } else {
      if (projectPayableSnap.completeness !== 'complete') {
        suspendedReasonSet.add(
          `PAYABLE_COMMITMENTS_SNAPSHOT_INCOMPLETE:${projectPayableSnap.snapshotId}`,
        );
      }
      if (parseIsoUtcMs(projectPayableSnap.validUntil) <= evaluatedAtMs) {
        suspendedReasonSet.add(
          `PAYABLE_COMMITMENTS_SNAPSHOT_EXPIRED:${projectPayableSnap.snapshotId}`,
        );
      }
    }
  }

  const visibleCommitments = req.scheduledCommitments
    .filter(
      (c) =>
        parseIsoUtcMs(c.recordedAt) <= asOfRecordedAtMs &&
        parseIsoUtcMs(c.effectiveAt) <= evaluatedAtMs,
    )
    .sort((a, b) => compareBitemporalRecords(a, b, a.commitmentId, b.commitmentId));

  for (const c of visibleCommitments) {
    const snap = visibleSnapshotById.get(c.snapshotId);
    if (
      !snap ||
      snap.sourceKind !== 'payable_commitments' ||
      (snap.projectId !== null && snap.projectId !== c.projectId) ||
      snap.completeness !== 'complete'
    ) {
      suspendedReasonSet.add(`COMMITMENT_SNAPSHOT_MISSING_OR_INCOMPLETE:${c.snapshotId}`);
    } else if (parseIsoUtcMs(snap.validUntil) <= evaluatedAtMs) {
      suspendedReasonSet.add(`COMMITMENT_SNAPSHOT_EXPIRED:${snap.snapshotId}`);
    }
  }

  const suspendedReasons = [...suspendedReasonSet].sort();
  const conclusionsSuspended = suspendedReasons.length > 0;
  const suspendedWeekIndices = conclusionsSuspended
    ? Array.from({ length: PROJECTION_WEEKS }, (_, idx) => idx + 1)
    : [];

  // 4. Build base committed weekly adjustments (derived invoice receivables + visible scheduled commitments)
  const committedByWeek = new Map<number, CashflowAdjustmentLineage[]>();
  for (let w = 1; w <= PROJECTION_WEEKS; w += 1) {
    committedByWeek.set(w, []);
  }
  const beyondHorizonCommitments: CashflowAdjustmentLineage[] = [];
  // Track ALL reconciled invoices (including fully paid, voided, and credit-note-offset)
  // so their reconciled balance (including zero) always takes precedence over scheduled copies.
  const reconciledInvoiceIds = new Set<string>(om.reconciledInvoiceIds ?? []);
  const receivableAdjustmentIds = new Set<string>();

  for (const rec of om.derivedInvoiceReceivables) {
    reconciledInvoiceIds.add(rec.invoiceId);
    const { weekIndex, overdueRolledToWeek1 } = resolveWeekBucketIndex(rec.dueDate, anchorMs);
    const adj: CashflowAdjustmentLineage = {
      adjustmentId: `adj-${sha256HexOfCanonical(['rec', rec.invoiceId, weekIndex]).slice(0, 12)}`,
      weekIndex,
      layer: 'commitment',
      direction: 'inflow',
      amountClp: rec.remainingReceivableClp,
      projectId: rec.projectId,
      sourceKind: 'sales_invoice',
      sourceRecordId: rec.invoiceId,
      evidenceSha256: rec.evidenceSha256,
      explanation:
        `Cobro comprometido por factura emitida '${rec.invoiceNumber}' (${rec.invoiceId}, orden '${rec.orderId}', vencimiento ${rec.dueDate})` +
        (overdueRolledToWeek1 ? ' [vencida: asignada a semana 1]' : ''),
    };
    receivableAdjustmentIds.add(adj.adjustmentId);
    if (weekIndex <= PROJECTION_WEEKS) {
      committedByWeek.get(weekIndex)!.push(adj);
    } else {
      beyondHorizonCommitments.push(adj);
    }
  }

  for (const c of visibleCommitments) {
    // Avoid duplicating or resurrecting an invoice already reconciled by the 6-stage chain
    if (c.category === 'issued_invoice_receivable' && reconciledInvoiceIds.has(c.sourceRecordId)) {
      continue;
    }
    const { weekIndex, overdueRolledToWeek1 } = resolveWeekBucketIndex(c.dueDate, anchorMs);
    const adj: CashflowAdjustmentLineage = {
      adjustmentId: `adj-${sha256HexOfCanonical(['cmt', c.commitmentId, weekIndex]).slice(0, 12)}`,
      weekIndex,
      layer: 'commitment',
      direction: c.direction,
      amountClp: c.amountClp,
      projectId: c.projectId,
      sourceKind: 'scheduled_commitment',
      sourceRecordId: c.commitmentId,
      evidenceSha256: c.evidenceSha256,
      explanation:
        `Compromiso '${c.category}' (${c.description}, fuente '${c.sourceRecordId}', vencimiento ${c.dueDate})` +
        (overdueRolledToWeek1 ? ' [vencido: asignado a semana 1]' : ''),
    };
    if (c.category === 'issued_invoice_receivable' && c.direction === 'inflow') {
      receivableAdjustmentIds.add(adj.adjustmentId);
    }
    if (weekIndex <= PROJECTION_WEEKS) {
      committedByWeek.get(weekIndex)!.push(adj);
    } else {
      beyondHorizonCommitments.push(adj);
    }
  }

  // Build 13 CommittedWeekBuckets
  const commitments: CommittedWeekBucket[] = [];
  let runningCommittedBalance = req.confirmedBankBalance.observedBalanceClp;
  for (let w = 1; w <= PROJECTION_WEEKS; w += 1) {
    const weekStartMs = anchorMs + (w - 1) * 7 * MS_PER_DAY;
    const weekEndMs = anchorMs + (w * 7 - 1) * MS_PER_DAY;
    const adjs = committedByWeek.get(w)!;
    let inflows = 0;
    let outflows = 0;
    for (const a of adjs) {
      if (a.direction === 'inflow') {
        inflows = safeAddInt(inflows, a.amountClp, `week ${w} committed inflows`);
      } else {
        outflows = safeAddInt(outflows, a.amountClp, `week ${w} committed outflows`);
      }
    }
    const net = safeSubInt(inflows, outflows, `week ${w} committed net`);
    runningCommittedBalance = safeAddInt(
      runningCommittedBalance,
      net,
      `week ${w} ending committed balance`,
    );
    commitments.push({
      weekIndex: w,
      weekStartDate: formatUtcDateMs(weekStartMs),
      weekEndDate: formatUtcDateMs(weekEndMs),
      committedInflowsClp: inflows,
      committedOutflowsClp: outflows,
      netCommittedClp: net,
      endingCommittedBalanceClp: runningCommittedBalance,
      adjustments: adjs,
    });
  }

  // Helper to materialize a 13-week ScenarioProjection from extra scenario adjustments
  // and optional base adjustment exclusions (keeping deferred-out lineage separate from gross totals)
  const buildScenarioProjection = (params: {
    readonly scenarioId: CashflowScenarioProjection['scenarioId'];
    readonly label: string;
    readonly extraByWeek: Map<number, CashflowAdjustmentLineage[]>;
    readonly extraBeyondHorizon: readonly CashflowAdjustmentLineage[];
    readonly excludedBaseAdjustmentIds?: ReadonlySet<string>;
    readonly deferredOutByWeek?: Map<number, CashflowAdjustmentLineage[]>;
  }): CashflowScenarioProjection => {
    const weeks: ScenarioWeekBucket[] = [];
    let runningScenarioBalance = req.confirmedBankBalance.observedBalanceClp;
    let minBalance = Number.MAX_SAFE_INTEGER;
    let minBalanceWeek = 1;
    let hasUnconfirmedScenarioFlow = false;

    for (let w = 1; w <= PROJECTION_WEEKS; w += 1) {
      const baseWeek = commitments[w - 1]!;
      const keptBaseAdjustments = params.excludedBaseAdjustmentIds
        ? baseWeek.adjustments.filter((a) => !params.excludedBaseAdjustmentIds!.has(a.adjustmentId))
        : baseWeek.adjustments;
      if (keptBaseAdjustments.length !== baseWeek.adjustments.length) {
        hasUnconfirmedScenarioFlow = true;
      }
      const extras = params.extraByWeek.get(w) ?? [];
      if (extras.length > 0) {
        hasUnconfirmedScenarioFlow = true;
      }
      const combined = [...keptBaseAdjustments, ...extras];
      let inflows = 0;
      let outflows = 0;
      for (const a of combined) {
        if (a.direction === 'inflow') {
          inflows = safeAddInt(inflows, a.amountClp, `${params.scenarioId} week ${w} inflows`);
        } else {
          outflows = safeAddInt(outflows, a.amountClp, `${params.scenarioId} week ${w} outflows`);
        }
      }
      const net = safeSubInt(inflows, outflows, `${params.scenarioId} week ${w} net`);
      runningScenarioBalance = safeAddInt(
        runningScenarioBalance,
        net,
        `${params.scenarioId} week ${w} ending balance`,
      );
      if (runningScenarioBalance < minBalance) {
        minBalance = runningScenarioBalance;
        minBalanceWeek = w;
      }
      const weeklyDelta = safeSubInt(
        net,
        baseWeek.netCommittedClp,
        `${params.scenarioId} week ${w} delta`,
      );
      const cumulativeDelta = safeSubInt(
        runningScenarioBalance,
        baseWeek.endingCommittedBalanceClp,
        `${params.scenarioId} week ${w} cumulative delta`,
      );
      weeks.push({
        weekIndex: w,
        weekStartDate: baseWeek.weekStartDate,
        weekEndDate: baseWeek.weekEndDate,
        scenarioInflowsClp: inflows,
        scenarioOutflowsClp: outflows,
        netScenarioClp: net,
        endingScenarioBalanceClp: runningScenarioBalance,
        weeklyDeltaVsBaseCommittedClp: weeklyDelta,
        cumulativeDeltaVsBaseCommittedClp: cumulativeDelta,
        adjustments: combined,
        deferredOutAdjustments: params.deferredOutByWeek?.get(w) ?? [],
      });
    }

    const beyondHorizonAdjustments = [...beyondHorizonCommitments, ...params.extraBeyondHorizon];
    if (params.extraBeyondHorizon.length > 0) {
      hasUnconfirmedScenarioFlow = true;
    }

    return {
      scenarioId: params.scenarioId,
      label: params.label,
      isScenario: true,
      includesProjectedUnconfirmedFlows: hasUnconfirmedScenarioFlow,
      authorizesCollection: false,
      authorizesPayment: false,
      canIssueInvoice: false,
      canContactThirdParty: false,
      minimumEndingBalanceClp: minBalance,
      minimumBalanceWeekIndex: minBalanceWeek,
      week13EndingBalanceClp: weeks[PROJECTION_WEEKS - 1]!.endingScenarioBalanceClp,
      weeks,
      beyondHorizonAdjustments,
    };
  };

  // Scenario A: Base Committed (confirmed observed balance + legal commitments only)
  const baseScenario = buildScenarioProjection({
    scenarioId: 'base_committed',
    label: 'Base comprometida (saldo bancario confirmado + compromisos vigentes)',
    extraByWeek: new Map(),
    extraBeyondHorizon: [],
  });

  // Scenario B: With Confirmed Omissions Recovered (ONLY confirmed omissions, NEVER missing/duplicate,
  // and ZERO recovery injected if conclusions are suspended due to expired/incomplete evidence!)
  const omissionExtraByWeek = new Map<number, CashflowAdjustmentLineage[]>();
  const omissionBeyondHorizon: CashflowAdjustmentLineage[] = [];
  if (!conclusionsSuspended) {
    for (const prop of om.confirmedOmissions) {
      const baseBucket = resolveWeekBucketIndex(prop.expectedBillingDate, anchorMs);
      const targetWeek = baseBucket.weekIndex + req.omissionRecoveryLagWeeks;
      const primaryEvidenceSha = prop.evidenceRefs[0]?.evidenceSha256 ?? sha256HexOfCanonical(prop);
      const adj: CashflowAdjustmentLineage = {
        adjustmentId: `adj-${sha256HexOfCanonical(['omrec', prop.proposalId, targetWeek]).slice(0, 12)}`,
        weekIndex: targetWeek <= PROJECTION_WEEKS ? targetWeek : PROJECTION_WEEKS + 1,
        layer: 'scenario_omission_recovery',
        direction: 'inflow',
        amountClp: prop.omittedAmountClp,
        projectId: prop.projectId,
        sourceKind: 'confirmed_omitted_revenue',
        sourceRecordId: prop.proposalId,
        evidenceSha256: primaryEvidenceSha,
        explanation:
          `Escenario de recuperación tras revisión humana de omisión comprobada '${prop.proposalId}' ` +
          `(orden '${prop.orderId}', desfase estimado +${req.omissionRecoveryLagWeeks} semanas; NO autoriza facturación ni cobro).`,
      };
      if (targetWeek <= PROJECTION_WEEKS) {
        const list = omissionExtraByWeek.get(targetWeek) ?? [];
        list.push(adj);
        omissionExtraByWeek.set(targetWeek, list);
      } else {
        omissionBeyondHorizon.push(adj);
      }
    }
  }
  const omissionRecoveryScenario = buildScenarioProjection({
    scenarioId: 'with_confirmed_omissions_recovered',
    label:
      'Escenario recuperación de omisiones comprobadas (solo simulación tras revisión humana)',
    extraByWeek: omissionExtraByWeek,
    extraBeyondHorizon: omissionBeyondHorizon,
  });

  // Scenario C: Delayed Collection Stress (moves committed invoice receivables by delayedCollectionShiftWeeks
  // by removing them from the original week's inflows and adding them to the shifted week, keeping
  // deferral lineage separate from gross inflow/outflow totals)
  const delayExtraByWeek = new Map<number, CashflowAdjustmentLineage[]>();
  const delayDeferredOutByWeek = new Map<number, CashflowAdjustmentLineage[]>();
  const delayedSourceAdjustmentIds = new Set<string>();
  const delayBeyondHorizon: CashflowAdjustmentLineage[] = [];
  for (let w = 1; w <= PROJECTION_WEEKS; w += 1) {
    const baseWeek = commitments[w - 1]!;
    for (const adj of baseWeek.adjustments) {
      if (!receivableAdjustmentIds.has(adj.adjustmentId) || adj.direction !== 'inflow') continue;
      const shiftedWeek = w + req.delayedCollectionShiftWeeks;
      delayedSourceAdjustmentIds.add(adj.adjustmentId);

      const deferralLineage: CashflowAdjustmentLineage = {
        adjustmentId: `adj-${sha256HexOfCanonical(['delay-out', adj.sourceRecordId, w]).slice(0, 12)}`,
        weekIndex: w,
        layer: 'scenario_collection_delay',
        direction: 'inflow',
        amountClp: adj.amountClp,
        projectId: adj.projectId,
        sourceKind: 'stress_delay_shift',
        sourceRecordId: adj.sourceRecordId,
        evidenceSha256: adj.evidenceSha256,
        explanation:
          `Estrés por atraso de ${req.delayedCollectionShiftWeeks} semanas en cobranza de '${adj.sourceRecordId}' ` +
          `(removido de ingresos de semana ${w} y trasladado hacia ${shiftedWeek <= PROJECTION_WEEKS ? `semana ${shiftedWeek}` : 'fuera de horizonte >13s'}).`,
      };
      const origList = delayDeferredOutByWeek.get(w) ?? [];
      origList.push(deferralLineage);
      delayDeferredOutByWeek.set(w, origList);

      const addToShifted: CashflowAdjustmentLineage = {
        adjustmentId: `adj-${sha256HexOfCanonical(['delay-in', adj.sourceRecordId, shiftedWeek]).slice(0, 12)}`,
        weekIndex: shiftedWeek <= PROJECTION_WEEKS ? shiftedWeek : PROJECTION_WEEKS + 1,
        layer: 'scenario_collection_delay',
        direction: 'inflow',
        amountClp: adj.amountClp,
        projectId: adj.projectId,
        sourceKind: 'stress_delay_shift',
        sourceRecordId: adj.sourceRecordId,
        evidenceSha256: adj.evidenceSha256,
        explanation:
          `Cobranza diferida de '${adj.sourceRecordId}' por estrés de +${req.delayedCollectionShiftWeeks} semanas (desplazada desde semana ${w}).`,
      };
      if (shiftedWeek <= PROJECTION_WEEKS) {
        const destList = delayExtraByWeek.get(shiftedWeek) ?? [];
        destList.push(addToShifted);
        delayExtraByWeek.set(shiftedWeek, destList);
      } else {
        delayBeyondHorizon.push(addToShifted);
      }
    }
  }
  const delayedStressScenario = buildScenarioProjection({
    scenarioId: 'delayed_collection_stress',
    label: `Escenario estrés de cobranza (+${req.delayedCollectionShiftWeeks} semanas en facturas emitidas)`,
    extraByWeek: delayExtraByWeek,
    extraBeyondHorizon: delayBeyondHorizon,
    excludedBaseAdjustmentIds: delayedSourceAdjustmentIds,
    deferredOutByWeek: delayDeferredOutByWeek,
  });

  return structuredClone({
    ok: true,
    schemaVersion: OMITTED_REVENUE_13W_SCHEMA_VERSION,
    boundaries: REVENUE_REVIEW_BOUNDARIES,
    errorCode: null,
    errorMessage: null,
    tenantId: om.tenantId,
    legalEntityId: om.legalEntityId,
    projectIds: [...om.projectIds],
    anchorWeekStartDate: req.anchorWeekStartDate,
    asOfRecordedAt: req.asOfRecordedAt,
    evaluatedAt: req.evaluatedAt,
    conclusionsSuspended,
    actionable: !conclusionsSuspended,
    suspendedReasons,
    suspendedWeekIndices,
    decisionBanner: conclusionsSuspended
      ? `CONCLUSIONES SUSPENDIDAS: existen datos vencidos o incompletos (${suspendedReasons.join(', ')}); renueve la evidencia antes de decidir.`
      : 'Evidencia vigente y completa. Los escenarios son informativos y nunca autorizan cobros ni pagos.',
    confirmedObservedBalance: {
      balanceId: req.confirmedBankBalance.balanceId,
      accountRef: req.confirmedBankBalance.accountRef,
      observedBalanceClp: req.confirmedBankBalance.observedBalanceClp,
      asOfDate: req.confirmedBankBalance.asOfDate,
      snapshotId: req.confirmedBankBalance.snapshotId,
      completeness: req.confirmedBankBalance.completeness,
      validUntil: req.confirmedBankBalance.validUntil,
      isExpired: bankBalanceExpired,
      evidenceSha256: req.confirmedBankBalance.evidenceSha256,
      includesCommitments: false,
      includesScenarios: false,
    },
    commitments,
    beyondHorizonCommitments,
    scenarios: [baseScenario, omissionRecoveryScenario, delayedStressScenario],
  });
}
