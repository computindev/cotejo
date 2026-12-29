import { z } from 'zod';
import { assertUniqueIds, compareBitemporalRecords } from '../shared/primitives.js';
import {
  ApprovedChangeOrderRecordSchema,
  EvidenceLedgerSnapshotSchema,
  OMITTED_REVENUE_13W_SCHEMA_VERSION,
  PaymentReceiptRecordSchema,
  PurchaseOrderRecordSchema,
  REVENUE_REVIEW_BOUNDARIES,
  ReceptionRecordSchema,
  SalesInvoiceRecordSchema,
  ServiceDeliveryRecordSchema,
  parseIsoDateUtcMs,
  parseIsoUtcMs,
  safeAddInt,
  safeSubInt,
  sha256HexOfCanonical,
  verifyProjectReviewAuthorization,
  type ApprovedChangeOrderRecord,
  type EvidenceLedgerSnapshot,
  type PaymentReceiptRecord,
  type ProjectReviewAuthorization,
  type ProjectReviewAuthorityRegistry,
  type PurchaseOrderRecord,
  type ReceptionRecord,
  type SalesInvoiceRecord,
  type ServiceDeliveryRecord,
} from './types.js';

const UuidSchema = z.string().uuid();
const IsoUtcSchema = z.string().datetime({ offset: true });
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
// Helpers: error result, snapshot selection, safe sums, evidence refs
// ---------------------------------------------------------------------------

function sumSafe<T>(items: readonly T[], getAmount: (item: T) => number, label: string): number {
  let total = 0;
  for (const item of items) {
    total = safeAddInt(total, getAmount(item), label);
  }
  return total;
}

function toEvidenceRefs<T extends { readonly evidenceSha256: string }>(
  kind: EvidenceRefSummary['kind'],
  items: readonly T[],
  getId: (item: T) => string,
): EvidenceRefSummary[] {
  return items.map((item) => ({ kind, recordId: getId(item), evidenceSha256: item.evidenceSha256 }));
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

export function selectLatestVisibleSnapshot(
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
  const failDs = (
    errorCode: NonNullable<OmittedRevenueEvaluationResult['errorCode']>,
    errorMessage: string,
  ): OmittedRevenueEvaluationResult =>
    buildErrorOmissionResult({
      errorCode,
      errorMessage,
      tenantId: ds.tenantId,
      legalEntityId: ds.legalEntityId,
      projectIds: ds.requestedProjectIds,
      asOfRecordedAt: ds.asOfRecordedAt,
      evaluatedAt: ds.evaluatedAt,
    });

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
    return failDs(mappedCode, `${authCheck.code}: ${authCheck.reason}`);
  }

  // 2. Enforce strict entity + project isolation across ALL records in the dataset
  const allowedProjectSet = new Set(ds.requestedProjectIds);
  const scopedCollections: ReadonlyArray<
    readonly [string, ReadonlyArray<{ readonly tenantId: string; readonly legalEntityId: string; readonly projectId: string | null }>]
  > = [
    ['orders', ds.orders],
    ['receptions', ds.receptions],
    ['deliveries', ds.deliveries],
    ['changeOrders', ds.changeOrders],
    ['invoices', ds.invoices],
    ['payments', ds.payments],
    ['ledgerSnapshots', ds.ledgerSnapshots],
  ];

  for (const [name, items] of scopedCollections) {
    for (const item of items) {
      if (item.tenantId !== ds.tenantId || item.legalEntityId !== ds.legalEntityId) {
        return failDs(
          'CROSS_ENTITY_ISOLATION_VIOLATION',
          `Record in ${name} belongs to another company (${item.tenantId}/${item.legalEntityId}).`,
        );
      }
      if (item.projectId !== null && !allowedProjectSet.has(item.projectId)) {
        return failDs(
          'CROSS_PROJECT_ISOLATION_VIOLATION',
          `Record in ${name} belongs to unauthorized or out-of-scope project '${item.projectId}'.`,
        );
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
    return failDs('DUPLICATE_RECORD_ID', dupErrors.join('; '));
  }

  const asOfRecordedAtMs = parseIsoUtcMs(ds.asOfRecordedAt);
  const evaluatedAtMs = parseIsoUtcMs(ds.evaluatedAt);

  // 4. Bitemporal visibility filter (recordedAt <= asOfRecordedAt AND effectiveAt <= evaluatedAt) + deterministic sort
  const isVisibleAt = (rec: { readonly recordedAt: string; readonly effectiveAt: string }): boolean =>
    parseIsoUtcMs(rec.recordedAt) <= asOfRecordedAtMs &&
    parseIsoUtcMs(rec.effectiveAt) <= evaluatedAtMs;

  const filterAndSort = <T extends { readonly recordedAt: string; readonly effectiveAt: string }>(
    items: readonly T[],
    getId: (item: T) => string,
  ): T[] => items.filter(isVisibleAt).sort((a, b) => compareBitemporalRecords(a, b, getId(a), getId(b)));

  const visibleOrders = filterAndSort(ds.orders, (o) => o.orderId);
  const visibleReceptions = filterAndSort(ds.receptions, (r) => r.receptionId);
  const visibleDeliveries = filterAndSort(ds.deliveries, (d) => d.deliveryId);
  const visibleChanges = filterAndSort(ds.changeOrders, (c) => c.changeOrderId);
  const visibleInvoices = filterAndSort(ds.invoices, (i) => i.invoiceId);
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

  const pushAlert = (params: {
    readonly idSeed: readonly unknown[];
    readonly projectId: string;
    readonly orderId: string;
    readonly relatedRecordId: string;
    readonly category: DiscardedAlertCategory;
    readonly reasonCode: DiscardedAlert['reasonCode'];
    readonly affectedAmountClp: number;
    readonly duplicateOfOrderId?: string | null;
    readonly explanation: string;
    readonly evidenceRefs: readonly EvidenceRefSummary[];
  }): void => {
    discardedAlerts.push({
      alertId: `alrt-${sha256HexOfCanonical(params.idSeed).slice(0, 12)}`,
      tenantId: ds.tenantId,
      legalEntityId: ds.legalEntityId,
      projectId: params.projectId,
      orderId: params.orderId,
      relatedRecordId: params.relatedRecordId,
      category: params.category,
      reasonCode: params.reasonCode,
      affectedAmountClp: params.affectedAmountClp,
      duplicateOfOrderId: params.duplicateOfOrderId ?? null,
      explanation: params.explanation,
      evidenceRefs: params.evidenceRefs,
    });
  };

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
    while (ufParent[root] !== root) root = ufParent[root]!;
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
    if (ra < rb) ufParent[rb] = ra;
    else ufParent[ra] = rb;
  };

  const firstIndexByExtKey = new Map<string, number>();
  const firstIndexBySemKey = new Map<string, number>();
  for (let i = 0; i < visibleOrders.length; i += 1) {
    const order = visibleOrders[i]!;
    const extKey = `${order.projectId}|${order.clientRef.trim().toLowerCase()}|${order.externalOrderNumber.trim().toLowerCase()}`;
    const semKey = `${order.projectId}|${order.clientRef.trim().toLowerCase()}|${order.scopeKey.trim().toLowerCase()}|${order.baseAmountClp}`;

    const prevExt = firstIndexByExtKey.get(extKey);
    if (prevExt !== undefined) ufUnion(prevExt, i);
    else firstIndexByExtKey.set(extKey, i);

    const prevSem = firstIndexBySemKey.get(semKey);
    if (prevSem !== undefined) ufUnion(prevSem, i);
    else firstIndexBySemKey.set(semKey, i);
  }

  for (let i = 0; i < visibleOrders.length; i += 1) {
    const order = visibleOrders[i]!;
    const rootIdx = ufFind(i);
    if (rootIdx !== i) {
      const duplicateOf = visibleOrders[rootIdx]!.orderId;
      duplicateOrderToCanonicalId.set(order.orderId, duplicateOf);
      pushAlert({
        idSeed: ['dup', order.orderId, duplicateOf],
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
      pushAlert({
        idSeed: ['orphan', kind, recordId],
        projectId,
        orderId,
        relatedRecordId: recordId,
        category: 'missing_evidence',
        reasonCode: 'ORPHAN_STAGE_REFERENCE',
        affectedAmountClp: Math.abs(amountClp),
        explanation: `Registro '${recordId}' (${kind}) referencia la orden '${orderId}' sin vínculo canónico en el proyecto '${projectId}'.`,
        evidenceRefs: [{ kind, recordId, evidenceSha256 }],
      });
      return null;
    }
    return canonicalOrderId;
  };

  const indexByCanonicalOrder = <
    T extends { readonly projectId: string; readonly orderId: string; readonly evidenceSha256: string },
  >(
    kind: EvidenceRefSummary['kind'],
    items: readonly T[],
    getId: (item: T) => string,
    getAmount: (item: T) => number,
  ): Map<string, T[]> => {
    const map = new Map<string, T[]>();
    for (const item of items) {
      const canonicalOrderId = resolveCanonicalOrderOrFlagOrphan(
        kind,
        getId(item),
        item.projectId,
        item.orderId,
        getAmount(item),
        item.evidenceSha256,
      );
      if (canonicalOrderId === null) continue;
      const list = map.get(canonicalOrderId) ?? [];
      list.push(item);
      map.set(canonicalOrderId, list);
    }
    return map;
  };

  const receptionsByOrder = indexByCanonicalOrder('reception', visibleReceptions, (r) => r.receptionId, (r) => r.acceptedAmountClp);
  const deliveriesByOrder = indexByCanonicalOrder('delivery', visibleDeliveries, (d) => d.deliveryId, (d) => d.deliveredAmountClp);
  const changesByOrder = indexByCanonicalOrder('approved_change_order', visibleChanges, (c) => c.changeOrderId, (c) => c.deltaAmountClp);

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
      pushAlert({
        idSeed: ['orphan-pay-inv', pay.paymentId],
        projectId: pay.projectId,
        orderId: canonicalOrderId,
        relatedRecordId: pay.paymentId,
        category: 'missing_evidence',
        reasonCode: 'ORPHAN_STAGE_REFERENCE',
        affectedAmountClp: pay.amountClp,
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

    const totalCompletedDeliveredClp = sumSafe(completedDeliveries, (d) => d.deliveredAmountClp, 'completed delivery sum');
    const totalAcceptedReceptionClp = sumSafe(acceptedReceptions, (r) => r.acceptedAmountClp, 'accepted reception sum');

    // Separate approved vs unapproved change orders
    const approvedChanges = changes.filter(
      (c) => c.approvalStatus === 'approved' && c.approvedByRef !== null,
    );
    const pendingOrRejectedChanges = changes.filter((c) => c.approvalStatus !== 'approved');

    for (const unapproved of pendingOrRejectedChanges) {
      pushAlert({
        idSeed: ['unapproved-chg', unapproved.changeOrderId],
        projectId: order.projectId,
        orderId: order.orderId,
        relatedRecordId: unapproved.changeOrderId,
        category: 'missing_evidence',
        reasonCode: 'UNAPPROVED_CHANGE_ORDER',
        affectedAmountClp: Math.abs(unapproved.deltaAmountClp),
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
      netCollectedAmountClp =
        pay.settlementStatus === 'confirmed'
          ? safeAddInt(netCollectedAmountClp, pay.amountClp, 'confirmed payment sum')
          : safeSubInt(netCollectedAmountClp, pay.amountClp, 'reversed payment sub');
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
      pushAlert({
        idSeed: ['missing-rec', order.orderId],
        projectId: order.projectId,
        orderId: order.orderId,
        relatedRecordId: receptions[0]?.receptionId ?? order.orderId,
        category: 'missing_evidence',
        reasonCode: 'MISSING_REQUIRED_RECEPTION',
        affectedAmountClp: Math.min(order.baseAmountClp, totalCompletedDeliveredClp),
        explanation: `Orden '${order.orderId}' registra prestación completada pero falta recepción aceptada por cliente; se clasifica como falta de datos y NO como cobro pendiente comprobado.`,
        evidenceRefs: [
          { kind: 'order', recordId: order.orderId, evidenceSha256: order.evidenceSha256 },
          ...toEvidenceRefs('delivery', completedDeliveries, (d) => d.deliveryId),
          ...toEvidenceRefs('reception', receptions, (r) => r.receptionId),
        ],
      });
      continue;
    }

    if (acceptedReceptions.length > 0 && completedDeliveries.length === 0) {
      pushAlert({
        idSeed: ['missing-del', order.orderId],
        projectId: order.projectId,
        orderId: order.orderId,
        relatedRecordId: deliveries[0]?.deliveryId ?? order.orderId,
        category: 'missing_evidence',
        reasonCode: 'MISSING_REQUIRED_DELIVERY',
        affectedAmountClp: Math.min(order.baseAmountClp, totalAcceptedReceptionClp),
        explanation: `Orden '${order.orderId}' registra recepción aceptada pero falta respaldo de prestación completada; se clasifica como falta de datos.`,
        evidenceRefs: [
          { kind: 'order', recordId: order.orderId, evidenceSha256: order.evidenceSha256 },
          ...toEvidenceRefs('reception', acceptedReceptions, (r) => r.receptionId),
        ],
      });
      continue;
    }

    // Verified billable amount = min(order.base, completedDeliveries, acceptedReceptions) + approvedChanges
    const verifiedBaseClp =
      completedDeliveries.length > 0 && acceptedReceptions.length > 0
        ? Math.min(order.baseAmountClp, totalCompletedDeliveredClp, totalAcceptedReceptionClp)
        : 0;

    const approvedChangesDeltaClp = sumSafe(approvedChanges, (c) => c.deltaAmountClp, 'approved change order delta sum');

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
        ...toEvidenceRefs('delivery', completedDeliveries, (d) => d.deliveryId),
        ...toEvidenceRefs('reception', acceptedReceptions, (r) => r.receptionId),
        ...toEvidenceRefs('approved_change_order', approvedChanges, (c) => c.changeOrderId),
        ...toEvidenceRefs('sales_invoice', invoices, (i) => i.invoiceId),
        ...toEvidenceRefs('payment_receipt', payments, (p) => p.paymentId),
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
        pushAlert({
          idSeed: ['ledger-missing', order.orderId],
          projectId: order.projectId,
          orderId: order.orderId,
          relatedRecordId: invoiceLedgerSnapshot?.snapshotId ?? 'missing-invoice-ledger',
          category: 'missing_evidence',
          reasonCode: 'INVOICE_LEDGER_MISSING_OR_INCOMPLETE',
          affectedAmountClp: unbilledAmountClp,
          explanation: `No existe snapshot completo del libro de facturas para proyecto '${order.projectId}'; imposible confirmar omisión en orden '${order.orderId}'.`,
          evidenceRefs,
        });
        continue;
      }

      if (snapshotExpired) {
        pushAlert({
          idSeed: ['ledger-expired', order.orderId],
          projectId: order.projectId,
          orderId: order.orderId,
          relatedRecordId: invoiceLedgerSnapshot.snapshotId,
          category: 'suspended_expired_evidence',
          reasonCode: 'INVOICE_LEDGER_SNAPSHOT_EXPIRED',
          affectedAmountClp: unbilledAmountClp,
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

  const totalConfirmedOmittedClp = sumSafe(confirmedOmissions, (p) => p.omittedAmountClp, 'total confirmed omitted');
  const totalDiscardedAmountClp = sumSafe(discardedAlerts, (a) => a.affectedAmountClp, 'total discarded alerts');
  const totalCommittedReceivablesClp = sumSafe(derivedInvoiceReceivables, (r) => r.remainingReceivableClp, 'total committed receivables');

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
