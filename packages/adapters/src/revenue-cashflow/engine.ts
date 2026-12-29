import { z } from 'zod';
import {
  ApprovedChangeOrderRecordSchema,
  ConfirmedBankBalanceSchema,
  EvidenceLedgerSnapshotSchema,
  OMITTED_REVENUE_13W_SCHEMA_VERSION,
  PaymentReceiptRecordSchema,
  ProjectReviewAuthorizationSchema,
  ProjectReviewAuthorityRegistrySchema,
  PurchaseOrderRecordSchema,
  REVENUE_REVIEW_BOUNDARIES,
  ReceptionRecordSchema,
  SalesInvoiceRecordSchema,
  ScheduledCommitmentSchema,
  ServiceDeliveryRecordSchema,
  formatUtcDateMs,
  isValidCalendarDate,
  parseIsoDateUtcMs,
  parseIsoUtcMs,
  safeAddInt,
  safeSubInt,
  sha256HexOfCanonical,
  verifyProjectReviewAuthorization,
  type ApprovedChangeOrderRecord,
  type ConfirmedBankBalance,
  type EvidenceLedgerSnapshot,
  type PaymentReceiptRecord,
  type ProjectReviewAuthorization,
  type ProjectReviewAuthorityRegistry,
  type PurchaseOrderRecord,
  type ReceptionRecord,
  type SalesInvoiceRecord,
  type ScheduledCommitment,
  type ServiceDeliveryRecord,
} from './types.js';

const MS_PER_DAY = 86_400_000;
const PROJECTION_WEEKS = 13;

const UuidSchema = z.string().uuid();
const IsoUtcSchema = z.string().datetime({ offset: true });
const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => isValidCalendarDate(v), { message: 'Invalid ISO date' });
const OpaqueIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._:@-]{2,95}$/, 'Expected lowercase opaque identifier');

export const OmittedRevenueDatasetSchema = z
  .object({
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    requestedProjectIds: z
      .array(OpaqueIdSchema)
      .min(1)
      .max(64)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'requestedProjectIds must not contain duplicates',
      }),
    asOfRecordedAt: IsoUtcSchema,
    evaluatedAt: IsoUtcSchema,
    orders: z.array(PurchaseOrderRecordSchema),
    receptions: z.array(ReceptionRecordSchema),
    deliveries: z.array(ServiceDeliveryRecordSchema),
    changeOrders: z.array(ApprovedChangeOrderRecordSchema),
    invoices: z.array(SalesInvoiceRecordSchema),
    payments: z.array(PaymentReceiptRecordSchema),
    ledgerSnapshots: z.array(EvidenceLedgerSnapshotSchema),
  })
  .strict();
export type OmittedRevenueDataset = z.infer<typeof OmittedRevenueDatasetSchema>;

export interface EvidenceRefSummary {
  readonly kind:
    | 'order'
    | 'reception'
    | 'delivery'
    | 'approved_change_order'
    | 'sales_invoice'
    | 'payment_receipt'
    | 'ledger_snapshot';
  readonly recordId: string;
  readonly evidenceSha256: string;
}

export interface HumanReviewProposal {
  readonly proposalId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly projectId: string;
  readonly orderId: string;
  readonly clientRef: string;
  readonly responsibleActorId: string;
  readonly reviewerRole: 'finance_human_reviewer';
  readonly recommendedAction: 'human_review_for_billing';
  readonly expectedBillingDate: string;
  readonly verifiedBillableAmountClp: number;
  readonly netBilledAmountClp: number;
  readonly netCollectedAmountClp: number;
  readonly omittedAmountClp: number;
  readonly evidenceRefs: readonly EvidenceRefSummary[];
  readonly explanation: string;
  readonly issuesInvoice: false;
  readonly chargesCustomer: false;
  readonly contactsThirdParty: false;
  readonly authorizesCollection: false;
  readonly authorizesPayment: false;
  readonly requiresHumanSignOff: true;
}

export type DiscardedAlertCategory =
  | 'duplicate_order_discarded'
  | 'missing_evidence'
  | 'suspended_expired_evidence';

export interface DiscardedAlert {
  readonly alertId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly projectId: string;
  readonly orderId: string;
  readonly relatedRecordId: string;
  readonly category: DiscardedAlertCategory;
  readonly reasonCode:
    | 'DUPLICATE_ORDER_DETECTED'
    | 'MISSING_REQUIRED_RECEPTION'
    | 'MISSING_REQUIRED_DELIVERY'
    | 'UNAPPROVED_CHANGE_ORDER'
    | 'INVOICE_LEDGER_MISSING_OR_INCOMPLETE'
    | 'INVOICE_LEDGER_SNAPSHOT_EXPIRED'
    | 'ORPHAN_STAGE_REFERENCE';
  readonly affectedAmountClp: number;
  readonly duplicateOfOrderId: string | null;
  readonly explanation: string;
  readonly evidenceRefs: readonly EvidenceRefSummary[];
}

export interface ReconciledOrderSummary {
  readonly orderId: string;
  readonly projectId: string;
  readonly clientRef: string;
  readonly status: 'fully_billed' | 'fully_billed_and_collected' | 'no_delivered_work';
  readonly verifiedBillableAmountClp: number;
  readonly netBilledAmountClp: number;
  readonly netCollectedAmountClp: number;
  readonly billedUncollectedAmountClp: number;
}

export interface DerivedInvoiceReceivable {
  readonly invoiceId: string;
  readonly orderId: string;
  readonly projectId: string;
  readonly clientRef: string;
  readonly invoiceNumber: string;
  readonly dueDate: string;
  readonly remainingReceivableClp: number;
  readonly evidenceSha256: string;
}

export interface OmittedRevenueEvaluationResult {
  readonly ok: boolean;
  readonly schemaVersion: typeof OMITTED_REVENUE_13W_SCHEMA_VERSION;
  readonly boundaries: typeof REVENUE_REVIEW_BOUNDARIES;
  readonly errorCode:
    | null
    | 'AUTHORIZATION_DENIED'
    | 'CROSS_ENTITY_ISOLATION_VIOLATION'
    | 'CROSS_PROJECT_ISOLATION_VIOLATION'
    | 'DUPLICATE_RECORD_ID'
    | 'INVALID_INPUT';
  readonly errorMessage: string | null;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly projectIds: readonly string[];
  readonly asOfRecordedAt: string;
  readonly evaluatedAt: string;
  readonly conclusionsSuspended: boolean;
  readonly actionable: boolean;
  readonly suspendedReasons: readonly string[];
  readonly confirmedOmissions: readonly HumanReviewProposal[];
  readonly discardedAlerts: readonly DiscardedAlert[];
  readonly reconciledOrders: readonly ReconciledOrderSummary[];
  readonly reconciledInvoiceIds: readonly string[];
  readonly latestReconciledPaymentSettledDate: string | null;
  readonly derivedInvoiceReceivables: readonly DerivedInvoiceReceivable[];
  readonly totalConfirmedOmittedClp: number;
  readonly totalDiscardedAmountClp: number;
  readonly totalCommittedReceivablesClp: number;
}

// ---------------------------------------------------------------------------
// Helpers: deterministic sort, primary-ID uniqueness, scope isolation
// ---------------------------------------------------------------------------

function compareBitemporalRecords<
  T extends { readonly recordedAt: string; readonly effectiveAt: string },
>(a: T, b: T, idA: string, idB: string): number {
  const recDiff = parseIsoUtcMs(a.recordedAt) - parseIsoUtcMs(b.recordedAt);
  if (recDiff !== 0) return recDiff;
  const effDiff = parseIsoUtcMs(a.effectiveAt) - parseIsoUtcMs(b.effectiveAt);
  if (effDiff !== 0) return effDiff;
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function assertUniqueIds<T>(items: readonly T[], getId: (item: T) => string, kind: string): string | null {
  const seen = new Set<string>();
  for (const item of items) {
    const id = getId(item);
    if (seen.has(id)) {
      return `Duplicate ${kind} id detected: ${id}`;
    }
    seen.add(id);
  }
  return null;
}

function buildErrorOmissionResult(params: {
  readonly errorCode: NonNullable<OmittedRevenueEvaluationResult['errorCode']>;
  readonly errorMessage: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly projectIds: readonly string[];
  readonly asOfRecordedAt: string;
  readonly evaluatedAt: string;
}): OmittedRevenueEvaluationResult {
  return structuredClone({
    ok: false,
    schemaVersion: OMITTED_REVENUE_13W_SCHEMA_VERSION,
    boundaries: REVENUE_REVIEW_BOUNDARIES,
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
    tenantId: params.tenantId,
    legalEntityId: params.legalEntityId,
    projectIds: [...params.projectIds],
    asOfRecordedAt: params.asOfRecordedAt,
    evaluatedAt: params.evaluatedAt,
    conclusionsSuspended: true,
    actionable: false,
    suspendedReasons: [params.errorCode],
    confirmedOmissions: [],
    discardedAlerts: [],
    reconciledOrders: [],
    reconciledInvoiceIds: [],
    latestReconciledPaymentSettledDate: null,
    derivedInvoiceReceivables: [],
    totalConfirmedOmittedClp: 0,
    totalDiscardedAmountClp: 0,
    totalCommittedReceivablesClp: 0,
  });
}

function selectLatestVisibleSnapshot(
  snapshots: readonly EvidenceLedgerSnapshot[],
  sourceKind: EvidenceLedgerSnapshot['sourceKind'],
  projectId: string | null,
  asOfRecordedAtMs: number,
): EvidenceLedgerSnapshot | null {
  const matching = snapshots
    .filter(
      (s) =>
        s.sourceKind === sourceKind &&
        (s.projectId === projectId || s.projectId === null) &&
        parseIsoUtcMs(s.recordedAt) <= asOfRecordedAtMs,
    )
    .sort((a, b) => {
      // Prefer project-specific snapshot over entity-wide snapshot when both are visible,
      // then latest recordedAt, then latest validUntil, then deterministic snapshotId tie-break.
      const specificityA = a.projectId === projectId ? 1 : 0;
      const specificityB = b.projectId === projectId ? 1 : 0;
      if (specificityA !== specificityB) return specificityB - specificityA;
      const recDiff = parseIsoUtcMs(b.recordedAt) - parseIsoUtcMs(a.recordedAt);
      if (recDiff !== 0) return recDiff;
      const validDiff = parseIsoUtcMs(b.validUntil) - parseIsoUtcMs(a.validUntil);
      if (validDiff !== 0) return validDiff;
      return a.snapshotId < b.snapshotId ? -1 : a.snapshotId > b.snapshotId ? 1 : 0;
    });
  return matching[0] ?? null;
}

// ---------------------------------------------------------------------------
// 1. Omitted Revenue Evaluation Engine
// ---------------------------------------------------------------------------

export function evaluateOmittedRevenue(input: {
  readonly dataset: OmittedRevenueDataset;
  readonly authorization: ProjectReviewAuthorization;
  readonly authorityRegistry: ProjectReviewAuthorityRegistry;
}): OmittedRevenueEvaluationResult {
  const parsedDataset = OmittedRevenueDatasetSchema.safeParse(input.dataset);
  if (!parsedDataset.success) {
    return buildErrorOmissionResult({
      errorCode: 'INVALID_INPUT',
      errorMessage: parsedDataset.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      tenantId:
        typeof input.dataset?.tenantId === 'string'
          ? input.dataset.tenantId
          : '00000000-0000-0000-0000-000000000000',
      legalEntityId:
        typeof input.dataset?.legalEntityId === 'string'
          ? input.dataset.legalEntityId
          : '00000000-0000-0000-0000-000000000000',
      projectIds: Array.isArray(input.dataset?.requestedProjectIds)
        ? input.dataset.requestedProjectIds
        : [],
      asOfRecordedAt:
        typeof input.dataset?.asOfRecordedAt === 'string' ? input.dataset.asOfRecordedAt : '',
      evaluatedAt:
        typeof input.dataset?.evaluatedAt === 'string' ? input.dataset.evaluatedAt : '',
    });
  }

  const ds = parsedDataset.data;

  // 1. Verify Ed25519 Company + Project Scoped Authorization
  const authCheck = verifyProjectReviewAuthorization({
    authorization: input.authorization,
    authorityRegistry: input.authorityRegistry,
    expectedTenantId: ds.tenantId,
    expectedLegalEntityId: ds.legalEntityId,
    requestedProjectIds: ds.requestedProjectIds,
    requiredScopes: ['revenue:read_evidence', 'revenue:propose_human_review'],
    evaluatedAt: ds.evaluatedAt,
  });
  if (!authCheck.authorized) {
    const mappedCode =
      authCheck.code === 'CROSS_ENTITY_ISOLATION_VIOLATION'
        ? 'CROSS_ENTITY_ISOLATION_VIOLATION'
        : authCheck.code === 'CROSS_PROJECT_ISOLATION_VIOLATION'
          ? 'CROSS_PROJECT_ISOLATION_VIOLATION'
          : 'AUTHORIZATION_DENIED';
    return buildErrorOmissionResult({
      errorCode: mappedCode,
      errorMessage: `${authCheck.code}: ${authCheck.reason}`,
      tenantId: ds.tenantId,
      legalEntityId: ds.legalEntityId,
      projectIds: ds.requestedProjectIds,
      asOfRecordedAt: ds.asOfRecordedAt,
      evaluatedAt: ds.evaluatedAt,
    });
  }

  // 2. Enforce strict entity + project isolation across ALL records in the dataset
  const allowedProjectSet = new Set(ds.requestedProjectIds);
  const scopedCollections: ReadonlyArray<{
    readonly name: string;
    readonly items: ReadonlyArray<{
      readonly tenantId: string;
      readonly legalEntityId: string;
      readonly projectId: string | null;
    }>;
  }> = [
    { name: 'orders', items: ds.orders },
    { name: 'receptions', items: ds.receptions },
    { name: 'deliveries', items: ds.deliveries },
    { name: 'changeOrders', items: ds.changeOrders },
    { name: 'invoices', items: ds.invoices },
    { name: 'payments', items: ds.payments },
    { name: 'ledgerSnapshots', items: ds.ledgerSnapshots },
  ];

  for (const col of scopedCollections) {
    for (const item of col.items) {
      if (item.tenantId !== ds.tenantId || item.legalEntityId !== ds.legalEntityId) {
        return buildErrorOmissionResult({
          errorCode: 'CROSS_ENTITY_ISOLATION_VIOLATION',
          errorMessage: `Record in ${col.name} belongs to another company (${item.tenantId}/${item.legalEntityId}).`,
          tenantId: ds.tenantId,
          legalEntityId: ds.legalEntityId,
          projectIds: ds.requestedProjectIds,
          asOfRecordedAt: ds.asOfRecordedAt,
          evaluatedAt: ds.evaluatedAt,
        });
      }
      if (item.projectId !== null && !allowedProjectSet.has(item.projectId)) {
        return buildErrorOmissionResult({
          errorCode: 'CROSS_PROJECT_ISOLATION_VIOLATION',
          errorMessage: `Record in ${col.name} belongs to unauthorized or out-of-scope project '${item.projectId}'.`,
          tenantId: ds.tenantId,
          legalEntityId: ds.legalEntityId,
          projectIds: ds.requestedProjectIds,
          asOfRecordedAt: ds.asOfRecordedAt,
          evaluatedAt: ds.evaluatedAt,
        });
      }
    }
  }

  // 3. Enforce unique primary record IDs (fail closed against ambiguous replay)
  const dupErrors = [
    assertUniqueIds(ds.orders, (x) => x.orderId, 'order'),
    assertUniqueIds(ds.receptions, (x) => x.receptionId, 'reception'),
    assertUniqueIds(ds.deliveries, (x) => x.deliveryId, 'delivery'),
    assertUniqueIds(ds.changeOrders, (x) => x.changeOrderId, 'changeOrder'),
    assertUniqueIds(ds.invoices, (x) => x.invoiceId, 'invoice'),
    assertUniqueIds(ds.payments, (x) => x.paymentId, 'payment'),
    assertUniqueIds(ds.ledgerSnapshots, (x) => x.snapshotId, 'ledgerSnapshot'),
  ].filter((e): e is string => e !== null);

  if (dupErrors.length > 0) {
    return buildErrorOmissionResult({
      errorCode: 'DUPLICATE_RECORD_ID',
      errorMessage: dupErrors.join('; '),
      tenantId: ds.tenantId,
      legalEntityId: ds.legalEntityId,
      projectIds: ds.requestedProjectIds,
      asOfRecordedAt: ds.asOfRecordedAt,
      evaluatedAt: ds.evaluatedAt,
    });
  }

  const asOfRecordedAtMs = parseIsoUtcMs(ds.asOfRecordedAt);
  const evaluatedAtMs = parseIsoUtcMs(ds.evaluatedAt);

  // 4. Bitemporal visibility filter (recordedAt <= asOfRecordedAt AND effectiveAt <= evaluatedAt) + deterministic sort
  const isVisibleAt = (rec: { readonly recordedAt: string; readonly effectiveAt: string }): boolean =>
    parseIsoUtcMs(rec.recordedAt) <= asOfRecordedAtMs &&
    parseIsoUtcMs(rec.effectiveAt) <= evaluatedAtMs;

  const visibleOrders = ds.orders
    .filter((o) => isVisibleAt(o))
    .sort((a, b) => compareBitemporalRecords(a, b, a.orderId, b.orderId));
  const visibleReceptions = ds.receptions
    .filter((r) => isVisibleAt(r))
    .sort((a, b) => compareBitemporalRecords(a, b, a.receptionId, b.receptionId));
  const visibleDeliveries = ds.deliveries
    .filter((d) => isVisibleAt(d))
    .sort((a, b) => compareBitemporalRecords(a, b, a.deliveryId, b.deliveryId));
  const visibleChanges = ds.changeOrders
    .filter((c) => isVisibleAt(c))
    .sort((a, b) => compareBitemporalRecords(a, b, a.changeOrderId, b.changeOrderId));
  const visibleInvoices = ds.invoices
    .filter((i) => isVisibleAt(i))
    .sort((a, b) => compareBitemporalRecords(a, b, a.invoiceId, b.invoiceId));
  const visiblePayments = ds.payments
    .filter((p) => isVisibleAt(p) && parseIsoDateUtcMs(p.settledDate) <= evaluatedAtMs)
    .sort((a, b) => compareBitemporalRecords(a, b, a.paymentId, b.paymentId));

  // 5. Deduplicate orders by externalOrderNumber OR semantic tuple (projectId, clientRef, scopeKey, baseAmountClp)
  const canonicalOrders: PurchaseOrderRecord[] = [];
  const canonicalOrderById = new Map<string, PurchaseOrderRecord>();
  const duplicateOrderToCanonicalId = new Map<string, string>();

  const confirmedOmissions: HumanReviewProposal[] = [];
  const discardedAlerts: DiscardedAlert[] = [];
  const reconciledOrders: ReconciledOrderSummary[] = [];
  const derivedInvoiceReceivables: DerivedInvoiceReceivable[] = [];
  const suspendedReasonSet = new Set<string>();

  // Check project-level invoice_ledger snapshot presence, completeness, and expiry upfront
  // so missing, incomplete, or expired ledgers ALWAYS suspend conclusions.
  for (const projectId of ds.requestedProjectIds) {
    const projectInvoiceSnap = selectLatestVisibleSnapshot(
      ds.ledgerSnapshots,
      'invoice_ledger',
      projectId,
      asOfRecordedAtMs,
    );
    if (projectInvoiceSnap === null) {
      suspendedReasonSet.add(`INVOICE_LEDGER_MISSING_OR_INCOMPLETE:${projectId}`);
    } else {
      if (projectInvoiceSnap.completeness !== 'complete') {
        suspendedReasonSet.add(
          `INVOICE_LEDGER_MISSING_OR_INCOMPLETE:${projectInvoiceSnap.snapshotId}`,
        );
      }
      if (parseIsoUtcMs(projectInvoiceSnap.validUntil) <= evaluatedAtMs) {
        suspendedReasonSet.add(`INVOICE_LEDGER_SNAPSHOT_EXPIRED:${projectInvoiceSnap.snapshotId}`);
      }
    }
  }

  // Disjoint-set (Union-Find) over sorted visibleOrders so both external-order and
  // semantic keys are always registered as aliases and transitive bridges merge cleanly
  // onto the earliest bitemporal order (minimum index) as the canonical root.
  const ufParent = visibleOrders.map((_, idx) => idx);
  const ufFind = (idx: number): number => {
    let root = idx;
    while (ufParent[root] !== root) {
      root = ufParent[root]!;
    }
    let curr = idx;
    while (ufParent[curr] !== root) {
      const next = ufParent[curr]!;
      ufParent[curr] = root;
      curr = next;
    }
    return root;
  };
  const ufUnion = (a: number, b: number): void => {
    const ra = ufFind(a);
    const rb = ufFind(b);
    if (ra === rb) return;
    if (ra < rb) {
      ufParent[rb] = ra;
    } else {
      ufParent[ra] = rb;
    }
  };

  const firstIndexByExtKey = new Map<string, number>();
  const firstIndexBySemKey = new Map<string, number>();
  for (let i = 0; i < visibleOrders.length; i += 1) {
    const order = visibleOrders[i]!;
    const extKey = `${order.projectId}|${order.clientRef.trim().toLowerCase()}|${order.externalOrderNumber.trim().toLowerCase()}`;
    const semKey = `${order.projectId}|${order.clientRef.trim().toLowerCase()}|${order.scopeKey.trim().toLowerCase()}|${order.baseAmountClp}`;

    const prevExt = firstIndexByExtKey.get(extKey);
    if (prevExt !== undefined) {
      ufUnion(prevExt, i);
    } else {
      firstIndexByExtKey.set(extKey, i);
    }

    const prevSem = firstIndexBySemKey.get(semKey);
    if (prevSem !== undefined) {
      ufUnion(prevSem, i);
    } else {
      firstIndexBySemKey.set(semKey, i);
    }
  }

  for (let i = 0; i < visibleOrders.length; i += 1) {
    const order = visibleOrders[i]!;
    const rootIdx = ufFind(i);
    if (rootIdx !== i) {
      const duplicateOf = visibleOrders[rootIdx]!.orderId;
      duplicateOrderToCanonicalId.set(order.orderId, duplicateOf);
      discardedAlerts.push({
        alertId: `alrt-${sha256HexOfCanonical(['dup', order.orderId, duplicateOf]).slice(0, 12)}`,
        tenantId: order.tenantId,
        legalEntityId: order.legalEntityId,
        projectId: order.projectId,
        orderId: order.orderId,
        relatedRecordId: order.orderId,
        category: 'duplicate_order_discarded',
        reasonCode: 'DUPLICATE_ORDER_DETECTED',
        affectedAmountClp: order.baseAmountClp,
        duplicateOfOrderId: duplicateOf,
        explanation: `Orden duplicada '${order.orderId}' descartada para evitar doble conteo; corresponde a orden canónica '${duplicateOf}'.`,
        evidenceRefs: [
          { kind: 'order', recordId: order.orderId, evidenceSha256: order.evidenceSha256 },
        ],
      });
      continue;
    }

    canonicalOrders.push(order);
    canonicalOrderById.set(order.orderId, order);
  }

  // Resolve orderId through duplicate-to-canonical mapping and flag true orphans
  const resolveCanonicalOrderOrFlagOrphan = (
    kind: EvidenceRefSummary['kind'],
    recordId: string,
    projectId: string,
    orderId: string,
    amountClp: number,
    evidenceSha256: string,
  ): string | null => {
    const canonicalOrderId = duplicateOrderToCanonicalId.get(orderId) ?? orderId;
    const parent = canonicalOrderById.get(canonicalOrderId);
    if (!parent || parent.projectId !== projectId) {
      discardedAlerts.push({
        alertId: `alrt-${sha256HexOfCanonical(['orphan', kind, recordId]).slice(0, 12)}`,
        tenantId: ds.tenantId,
        legalEntityId: ds.legalEntityId,
        projectId,
        orderId,
        relatedRecordId: recordId,
        category: 'missing_evidence',
        reasonCode: 'ORPHAN_STAGE_REFERENCE',
        affectedAmountClp: Math.abs(amountClp),
        duplicateOfOrderId: null,
        explanation: `Registro '${recordId}' (${kind}) referencia la orden '${orderId}' sin vínculo canónico en el proyecto '${projectId}'.`,
        evidenceRefs: [{ kind, recordId, evidenceSha256 }],
      });
      return null;
    }
    return canonicalOrderId;
  };

  const receptionsByOrder = new Map<string, ReceptionRecord[]>();
  for (const rec of visibleReceptions) {
    const canonicalOrderId = resolveCanonicalOrderOrFlagOrphan(
      'reception',
      rec.receptionId,
      rec.projectId,
      rec.orderId,
      rec.acceptedAmountClp,
      rec.evidenceSha256,
    );
    if (canonicalOrderId === null) continue;
    const list = receptionsByOrder.get(canonicalOrderId) ?? [];
    list.push(rec);
    receptionsByOrder.set(canonicalOrderId, list);
  }

  const deliveriesByOrder = new Map<string, ServiceDeliveryRecord[]>();
  for (const del of visibleDeliveries) {
    const canonicalOrderId = resolveCanonicalOrderOrFlagOrphan(
      'delivery',
      del.deliveryId,
      del.projectId,
      del.orderId,
      del.deliveredAmountClp,
      del.evidenceSha256,
    );
    if (canonicalOrderId === null) continue;
    const list = deliveriesByOrder.get(canonicalOrderId) ?? [];
    list.push(del);
    deliveriesByOrder.set(canonicalOrderId, list);
  }

  const changesByOrder = new Map<string, ApprovedChangeOrderRecord[]>();
  for (const chg of visibleChanges) {
    const canonicalOrderId = resolveCanonicalOrderOrFlagOrphan(
      'approved_change_order',
      chg.changeOrderId,
      chg.projectId,
      chg.orderId,
      chg.deltaAmountClp,
      chg.evidenceSha256,
    );
    if (canonicalOrderId === null) continue;
    const list = changesByOrder.get(canonicalOrderId) ?? [];
    list.push(chg);
    changesByOrder.set(canonicalOrderId, list);
  }

  const invoicesByOrder = new Map<string, SalesInvoiceRecord[]>();
  const visibleInvoiceById = new Map<string, SalesInvoiceRecord>();
  const invoiceCanonicalOrderById = new Map<string, string>();
  const reconciledInvoiceIds: string[] = [];
  for (const inv of visibleInvoices) {
    const canonicalOrderId = resolveCanonicalOrderOrFlagOrphan(
      'sales_invoice',
      inv.invoiceId,
      inv.projectId,
      inv.orderId,
      inv.amountClp,
      inv.evidenceSha256,
    );
    if (canonicalOrderId === null) continue;
    const list = invoicesByOrder.get(canonicalOrderId) ?? [];
    list.push(inv);
    invoicesByOrder.set(canonicalOrderId, list);
    visibleInvoiceById.set(inv.invoiceId, inv);
    invoiceCanonicalOrderById.set(inv.invoiceId, canonicalOrderId);
    reconciledInvoiceIds.push(inv.invoiceId);
  }

  const paymentsByOrder = new Map<string, PaymentReceiptRecord[]>();
  const paymentsByInvoice = new Map<string, PaymentReceiptRecord[]>();
  let latestReconciledPaymentSettledDate: string | null = null;
  for (const pay of visiblePayments) {
    const canonicalOrderId = resolveCanonicalOrderOrFlagOrphan(
      'payment_receipt',
      pay.paymentId,
      pay.projectId,
      pay.orderId,
      pay.amountClp,
      pay.evidenceSha256,
    );
    if (canonicalOrderId === null) continue;
    const parentInvoice = visibleInvoiceById.get(pay.invoiceId);
    const parentInvoiceCanonicalOrderId = invoiceCanonicalOrderById.get(pay.invoiceId);
    if (
      !parentInvoice ||
      parentInvoiceCanonicalOrderId !== canonicalOrderId ||
      parentInvoice.projectId !== pay.projectId
    ) {
      discardedAlerts.push({
        alertId: `alrt-${sha256HexOfCanonical(['orphan-pay-inv', pay.paymentId]).slice(0, 12)}`,
        tenantId: ds.tenantId,
        legalEntityId: ds.legalEntityId,
        projectId: pay.projectId,
        orderId: canonicalOrderId,
        relatedRecordId: pay.paymentId,
        category: 'missing_evidence',
        reasonCode: 'ORPHAN_STAGE_REFERENCE',
        affectedAmountClp: pay.amountClp,
        duplicateOfOrderId: null,
        explanation: `Abono '${pay.paymentId}' referencia la factura '${pay.invoiceId}' sin coincidencia en la orden '${canonicalOrderId}'.`,
        evidenceRefs: [
          { kind: 'payment_receipt', recordId: pay.paymentId, evidenceSha256: pay.evidenceSha256 },
        ],
      });
      continue;
    }
    const orderList = paymentsByOrder.get(canonicalOrderId) ?? [];
    orderList.push(pay);
    paymentsByOrder.set(canonicalOrderId, orderList);

    const invList = paymentsByInvoice.get(pay.invoiceId) ?? [];
    invList.push(pay);
    paymentsByInvoice.set(pay.invoiceId, invList);

    if (
      latestReconciledPaymentSettledDate === null ||
      pay.settledDate > latestReconciledPaymentSettledDate
    ) {
      latestReconciledPaymentSettledDate = pay.settledDate;
    }
  }

  // 6. Evaluate each canonical order across the 6-stage chain
  for (const order of canonicalOrders) {
    const receptions = receptionsByOrder.get(order.orderId) ?? [];
    const deliveries = deliveriesByOrder.get(order.orderId) ?? [];
    const changes = changesByOrder.get(order.orderId) ?? [];
    const invoices = invoicesByOrder.get(order.orderId) ?? [];
    const payments = paymentsByOrder.get(order.orderId) ?? [];

    const invoiceLedgerSnapshot = selectLatestVisibleSnapshot(
      ds.ledgerSnapshots,
      'invoice_ledger',
      order.projectId,
      asOfRecordedAtMs,
    );
    const snapshotMissingOrIncomplete =
      invoiceLedgerSnapshot === null || invoiceLedgerSnapshot.completeness !== 'complete';
    const snapshotExpired =
      invoiceLedgerSnapshot !== null &&
      parseIsoUtcMs(invoiceLedgerSnapshot.validUntil) <= evaluatedAtMs;

    if (snapshotExpired && invoiceLedgerSnapshot !== null) {
      suspendedReasonSet.add(`INVOICE_LEDGER_SNAPSHOT_EXPIRED:${invoiceLedgerSnapshot.snapshotId}`);
    }

    // Separate completed deliveries & accepted receptions
    const completedDeliveries = deliveries.filter((d) => d.completionStatus === 'completed');
    const acceptedReceptions = receptions.filter((r) => r.status === 'accepted');

    let totalCompletedDeliveredClp = 0;
    for (const d of completedDeliveries) {
      totalCompletedDeliveredClp = safeAddInt(
        totalCompletedDeliveredClp,
        d.deliveredAmountClp,
        'completed delivery sum',
      );
    }

    let totalAcceptedReceptionClp = 0;
    for (const r of acceptedReceptions) {
      totalAcceptedReceptionClp = safeAddInt(
        totalAcceptedReceptionClp,
        r.acceptedAmountClp,
        'accepted reception sum',
      );
    }

    // Separate approved vs unapproved change orders
    const approvedChanges = changes.filter(
      (c) => c.approvalStatus === 'approved' && c.approvedByRef !== null,
    );
    const pendingOrRejectedChanges = changes.filter((c) => c.approvalStatus !== 'approved');

    for (const unapproved of pendingOrRejectedChanges) {
      discardedAlerts.push({
        alertId: `alrt-${sha256HexOfCanonical(['unapproved-chg', unapproved.changeOrderId]).slice(0, 12)}`,
        tenantId: order.tenantId,
        legalEntityId: order.legalEntityId,
        projectId: order.projectId,
        orderId: order.orderId,
        relatedRecordId: unapproved.changeOrderId,
        category: 'missing_evidence',
        reasonCode: 'UNAPPROVED_CHANGE_ORDER',
        affectedAmountClp: Math.abs(unapproved.deltaAmountClp),
        duplicateOfOrderId: null,
        explanation: `Cambio '${unapproved.changeOrderId}' está en estado '${unapproved.approvalStatus}'; no puede contarse como ingreso omitido comprobado.`,
        evidenceRefs: [
          { kind: 'order', recordId: order.orderId, evidenceSha256: order.evidenceSha256 },
          {
            kind: 'approved_change_order',
            recordId: unapproved.changeOrderId,
            evidenceSha256: unapproved.evidenceSha256,
          },
        ],
      });
    }

    // Net billed and net collected from sales invoices and payment receipts
    let totalIssuedInvoicesClp = 0;
    let totalCreditNotesClp = 0;
    for (const inv of invoices) {
      if (inv.status === 'issued') {
        totalIssuedInvoicesClp = safeAddInt(totalIssuedInvoicesClp, inv.amountClp, 'issued invoice sum');
      } else if (inv.status === 'credit_note') {
        totalCreditNotesClp = safeAddInt(totalCreditNotesClp, inv.amountClp, 'credit note sum');
      }
    }
    const netBilledAmountClp = Math.max(
      0,
      safeSubInt(totalIssuedInvoicesClp, totalCreditNotesClp, 'net billed amount'),
    );

    let netCollectedAmountClp = 0;
    for (const pay of payments) {
      if (pay.settlementStatus === 'confirmed') {
        netCollectedAmountClp = safeAddInt(netCollectedAmountClp, pay.amountClp, 'confirmed payment sum');
      } else {
        netCollectedAmountClp = safeSubInt(netCollectedAmountClp, pay.amountClp, 'reversed payment sub');
      }
    }
    netCollectedAmountClp = Math.max(0, netCollectedAmountClp);

    // Derive committed invoice receivables for 13-week cash-flow (allocating credit notes deterministically)
    let unallocatedCreditNotes = totalCreditNotesClp;
    for (const inv of invoices) {
      if (inv.status !== 'issued') continue;
      const invPayments = paymentsByInvoice.get(inv.invoiceId) ?? [];
      let invCollected = 0;
      for (const p of invPayments) {
        invCollected =
          p.settlementStatus === 'confirmed'
            ? safeAddInt(invCollected, p.amountClp, 'inv confirmed pay')
            : safeSubInt(invCollected, p.amountClp, 'inv reversed pay');
      }
      invCollected = Math.max(0, invCollected);
      const afterPayments = Math.max(0, safeSubInt(inv.amountClp, invCollected, 'inv after pay'));
      const creditOffset = Math.min(afterPayments, unallocatedCreditNotes);
      unallocatedCreditNotes = safeSubInt(unallocatedCreditNotes, creditOffset, 'credit offset');
      const remainingReceivableClp = safeSubInt(afterPayments, creditOffset, 'inv remaining receivable');

      if (remainingReceivableClp > 0) {
        derivedInvoiceReceivables.push({
          invoiceId: inv.invoiceId,
          orderId: order.orderId,
          projectId: order.projectId,
          clientRef: order.clientRef,
          invoiceNumber: inv.invoiceNumber,
          dueDate: inv.dueDate,
          remainingReceivableClp,
          evidenceSha256: inv.evidenceSha256,
        });
      }
    }

    const billedUncollectedAmountClp = Math.max(
      0,
      safeSubInt(netBilledAmountClp, netCollectedAmountClp, 'billed uncollected'),
    );

    // Check required evidence chain: delivery + accepted reception
    if (completedDeliveries.length > 0 && acceptedReceptions.length === 0) {
      discardedAlerts.push({
        alertId: `alrt-${sha256HexOfCanonical(['missing-rec', order.orderId]).slice(0, 12)}`,
        tenantId: order.tenantId,
        legalEntityId: order.legalEntityId,
        projectId: order.projectId,
        orderId: order.orderId,
        relatedRecordId: receptions[0]?.receptionId ?? order.orderId,
        category: 'missing_evidence',
        reasonCode: 'MISSING_REQUIRED_RECEPTION',
        affectedAmountClp: Math.min(order.baseAmountClp, totalCompletedDeliveredClp),
        duplicateOfOrderId: null,
        explanation: `Orden '${order.orderId}' registra prestación completada pero falta recepción aceptada por cliente; se clasifica como falta de datos y NO como cobro pendiente comprobado.`,
        evidenceRefs: [
          { kind: 'order', recordId: order.orderId, evidenceSha256: order.evidenceSha256 },
          ...completedDeliveries.map((d) => ({
            kind: 'delivery' as const,
            recordId: d.deliveryId,
            evidenceSha256: d.evidenceSha256,
          })),
          ...receptions.map((r) => ({
            kind: 'reception' as const,
            recordId: r.receptionId,
            evidenceSha256: r.evidenceSha256,
          })),
        ],
      });
      continue;
    }

    if (acceptedReceptions.length > 0 && completedDeliveries.length === 0) {
      discardedAlerts.push({
        alertId: `alrt-${sha256HexOfCanonical(['missing-del', order.orderId]).slice(0, 12)}`,
        tenantId: order.tenantId,
        legalEntityId: order.legalEntityId,
        projectId: order.projectId,
        orderId: order.orderId,
        relatedRecordId: deliveries[0]?.deliveryId ?? order.orderId,
        category: 'missing_evidence',
        reasonCode: 'MISSING_REQUIRED_DELIVERY',
        affectedAmountClp: Math.min(order.baseAmountClp, totalAcceptedReceptionClp),
        duplicateOfOrderId: null,
        explanation: `Orden '${order.orderId}' registra recepción aceptada pero falta respaldo de prestación completada; se clasifica como falta de datos.`,
        evidenceRefs: [
          { kind: 'order', recordId: order.orderId, evidenceSha256: order.evidenceSha256 },
          ...acceptedReceptions.map((r) => ({
            kind: 'reception' as const,
            recordId: r.receptionId,
            evidenceSha256: r.evidenceSha256,
          })),
        ],
      });
      continue;
    }

    // Verified billable amount = min(order.base, completedDeliveries, acceptedReceptions) + approvedChanges
    const verifiedBaseClp =
      completedDeliveries.length > 0 && acceptedReceptions.length > 0
        ? Math.min(order.baseAmountClp, totalCompletedDeliveredClp, totalAcceptedReceptionClp)
        : 0;

    let approvedChangesDeltaClp = 0;
    for (const c of approvedChanges) {
      approvedChangesDeltaClp = safeAddInt(
        approvedChangesDeltaClp,
        c.deltaAmountClp,
        'approved change order delta sum',
      );
    }

    // Approved change orders only become billable once base work is delivered & accepted
    const verifiedBillableAmountClp =
      verifiedBaseClp > 0
        ? Math.max(0, safeAddInt(verifiedBaseClp, approvedChangesDeltaClp, 'verified billable'))
        : 0;

    const unbilledAmountClp = Math.max(
      0,
      safeSubInt(verifiedBillableAmountClp, netBilledAmountClp, 'unbilled verified amount'),
    );

    if (unbilledAmountClp > 0) {
      const evidenceRefs: EvidenceRefSummary[] = [
        { kind: 'order', recordId: order.orderId, evidenceSha256: order.evidenceSha256 },
        ...completedDeliveries.map((d) => ({
          kind: 'delivery' as const,
          recordId: d.deliveryId,
          evidenceSha256: d.evidenceSha256,
        })),
        ...acceptedReceptions.map((r) => ({
          kind: 'reception' as const,
          recordId: r.receptionId,
          evidenceSha256: r.evidenceSha256,
        })),
        ...approvedChanges.map((c) => ({
          kind: 'approved_change_order' as const,
          recordId: c.changeOrderId,
          evidenceSha256: c.evidenceSha256,
        })),
        ...invoices.map((i) => ({
          kind: 'sales_invoice' as const,
          recordId: i.invoiceId,
          evidenceSha256: i.evidenceSha256,
        })),
        ...payments.map((p) => ({
          kind: 'payment_receipt' as const,
          recordId: p.paymentId,
          evidenceSha256: p.evidenceSha256,
        })),
        ...(invoiceLedgerSnapshot !== null
          ? [
              {
                kind: 'ledger_snapshot' as const,
                recordId: invoiceLedgerSnapshot.snapshotId,
                evidenceSha256: invoiceLedgerSnapshot.evidenceSha256,
              },
            ]
          : []),
      ];

      if (snapshotMissingOrIncomplete) {
        discardedAlerts.push({
          alertId: `alrt-${sha256HexOfCanonical(['ledger-missing', order.orderId]).slice(0, 12)}`,
          tenantId: order.tenantId,
          legalEntityId: order.legalEntityId,
          projectId: order.projectId,
          orderId: order.orderId,
          relatedRecordId: invoiceLedgerSnapshot?.snapshotId ?? 'missing-invoice-ledger',
          category: 'missing_evidence',
          reasonCode: 'INVOICE_LEDGER_MISSING_OR_INCOMPLETE',
          affectedAmountClp: unbilledAmountClp,
          duplicateOfOrderId: null,
          explanation: `No existe snapshot completo del libro de facturas para proyecto '${order.projectId}'; imposible confirmar omisión en orden '${order.orderId}'.`,
          evidenceRefs,
        });
        continue;
      }

      if (snapshotExpired) {
        discardedAlerts.push({
          alertId: `alrt-${sha256HexOfCanonical(['ledger-expired', order.orderId]).slice(0, 12)}`,
          tenantId: order.tenantId,
          legalEntityId: order.legalEntityId,
          projectId: order.projectId,
          orderId: order.orderId,
          relatedRecordId: invoiceLedgerSnapshot.snapshotId,
          category: 'suspended_expired_evidence',
          reasonCode: 'INVOICE_LEDGER_SNAPSHOT_EXPIRED',
          affectedAmountClp: unbilledAmountClp,
          duplicateOfOrderId: null,
          explanation: `Snapshot '${invoiceLedgerSnapshot.snapshotId}' del libro de facturas venció en ${invoiceLedgerSnapshot.validUntil}; conclusión suspendida para orden '${order.orderId}'.`,
          evidenceRefs,
        });
        continue;
      }

      confirmedOmissions.push({
        proposalId: `prop-${sha256HexOfCanonical([
          order.tenantId,
          order.legalEntityId,
          order.projectId,
          order.orderId,
          unbilledAmountClp,
          ds.asOfRecordedAt,
        ]).slice(0, 12)}`,
        tenantId: order.tenantId,
        legalEntityId: order.legalEntityId,
        projectId: order.projectId,
        orderId: order.orderId,
        clientRef: order.clientRef,
        responsibleActorId: order.responsibleActorId,
        reviewerRole: 'finance_human_reviewer',
        recommendedAction: 'human_review_for_billing',
        expectedBillingDate: order.expectedBillingDate,
        verifiedBillableAmountClp,
        netBilledAmountClp,
        netCollectedAmountClp,
        omittedAmountClp: unbilledAmountClp,
        evidenceRefs,
        explanation:
          `Trabajo entregado y recepcionado por CLP ${verifiedBillableAmountClp} ` +
          `(facturado neto CLP ${netBilledAmountClp}) con diferencia comprobada sin facturar de CLP ${unbilledAmountClp}. ` +
          `Se propone revisión humana por '${order.responsibleActorId}' sin facturar, cobrar ni contactar a terceros.`,
        issuesInvoice: false,
        chargesCustomer: false,
        contactsThirdParty: false,
        authorizesCollection: false,
        authorizesPayment: false,
        requiresHumanSignOff: true,
      });
      continue;
    }

    reconciledOrders.push({
      orderId: order.orderId,
      projectId: order.projectId,
      clientRef: order.clientRef,
      status:
        verifiedBillableAmountClp === 0
          ? 'no_delivered_work'
          : billedUncollectedAmountClp === 0
            ? 'fully_billed_and_collected'
            : 'fully_billed',
      verifiedBillableAmountClp,
      netBilledAmountClp,
      netCollectedAmountClp,
      billedUncollectedAmountClp,
    });
  }

  let totalConfirmedOmittedClp = 0;
  for (const prop of confirmedOmissions) {
    totalConfirmedOmittedClp = safeAddInt(
      totalConfirmedOmittedClp,
      prop.omittedAmountClp,
      'total confirmed omitted',
    );
  }

  let totalDiscardedAmountClp = 0;
  for (const alert of discardedAlerts) {
    totalDiscardedAmountClp = safeAddInt(
      totalDiscardedAmountClp,
      alert.affectedAmountClp,
      'total discarded alerts',
    );
  }

  let totalCommittedReceivablesClp = 0;
  for (const rec of derivedInvoiceReceivables) {
    totalCommittedReceivablesClp = safeAddInt(
      totalCommittedReceivablesClp,
      rec.remainingReceivableClp,
      'total committed receivables',
    );
  }

  const suspendedReasons = [...suspendedReasonSet].sort();
  const conclusionsSuspended = suspendedReasons.length > 0;

  return structuredClone({
    ok: true,
    schemaVersion: OMITTED_REVENUE_13W_SCHEMA_VERSION,
    boundaries: REVENUE_REVIEW_BOUNDARIES,
    errorCode: null,
    errorMessage: null,
    tenantId: ds.tenantId,
    legalEntityId: ds.legalEntityId,
    projectIds: [...ds.requestedProjectIds],
    asOfRecordedAt: ds.asOfRecordedAt,
    evaluatedAt: ds.evaluatedAt,
    conclusionsSuspended,
    actionable: !conclusionsSuspended,
    suspendedReasons,
    confirmedOmissions,
    discardedAlerts,
    reconciledOrders,
    reconciledInvoiceIds: [...reconciledInvoiceIds].sort(),
    latestReconciledPaymentSettledDate,
    derivedInvoiceReceivables,
    totalConfirmedOmittedClp,
    totalDiscardedAmountClp,
    totalCommittedReceivablesClp,
  });
}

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

// Re-export schemas for external validation consumers
export {
  ProjectReviewAuthorizationSchema,
  ProjectReviewAuthorityRegistrySchema,
};
