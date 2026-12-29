import { z } from 'zod';
import {
  BlockedPaymentItemSchema,
  DecisionActionSchema,
  getActiveEntityGuardHeaders,
  parseApiError,
  type DecisionAction,
} from './api';

/** Client for the M10 routes. Mirrors the server response shapes; does no money arithmetic. */

export const ReadinessLightSchema = z.enum(['verde', 'amarillo', 'rojo', 'gris']);
export type ReadinessLight = z.infer<typeof ReadinessLightSchema>;

export const ReadinessStateSchema = z.enum([
  'lista',
  'por_aprobar',
  'cedida',
  'duplicada',
  'nota_credito',
  'sin_verificar',
  'vence_pronto',
  'pago_parcial',
  'retenida',
  'pagada',
  'en_nomina',
  'sin_saldo',
  'no_aplica',
]);
export type ReadinessState = z.infer<typeof ReadinessStateSchema>;

export const ReadinessCheckSchema = z.enum(['ok', 'missing', 'review', 'conflict']);
export type ReadinessCheck = z.infer<typeof ReadinessCheckSchema>;

export const ReadinessChecksSchema = z.object({
  cession: ReadinessCheckSchema,
  creditNotes: ReadinessCheckSchema,
  bank: ReadinessCheckSchema,
  duplicate: ReadinessCheckSchema,
  approval: ReadinessCheckSchema,
});
export type ReadinessChecks = z.infer<typeof ReadinessChecksSchema>;
export type ReadinessControl = keyof ReadinessChecks;

const BankPaymentSummarySchema = z.object({
  id: z.string(),
  postedAt: z.string(),
  amountClp: z.number(),
  description: z.string(),
});
export type BankPaymentSummary = z.infer<typeof BankPaymentSummarySchema>;

/** Were the purchases of every month since the issue date loaded? */
const PurchasesCoverageSchema = z.discriminatedUnion('covered', [
  z.object({ covered: z.literal(true), validUntil: z.string() }),
  z.object({
    covered: z.literal(false),
    months: z.array(z.string()),
    monthsEs: z.string(),
    messageEs: z.string(),
  }),
]);
export type PurchasesCoverage = z.infer<typeof PurchasesCoverageSchema>;

/** Do the bank statements cover every day needed, in every account? Days are `YYYY-MM-DD`. */
const BankCoverageSchema = z.discriminatedUnion('covered', [
  z.object({ covered: z.literal(true), validUntil: z.string(), through: z.string() }),
  z.object({ covered: z.literal(false), gap: z.string(), messageEs: z.string() }),
]);
export type BankCoverage = z.infer<typeof BankCoverageSchema>;

const CoverageSnapshotSchema = z
  .object({
    status: z.enum(['complete', 'partial', 'failed']),
    effectiveAt: z.string(),
    validUntil: z.string(),
    recordedBy: z.string().nullable(),
    fresh: z.boolean(),
  })
  .nullable();

const CoverageSchema = z.object({
  sii_rcv: CoverageSnapshotSchema,
  sii_rpetc: CoverageSnapshotSchema,
  bank_feed: CoverageSnapshotSchema,
  purchases: PurchasesCoverageSchema.optional(),
});
export type Coverage = z.infer<typeof CoverageSchema>;

/** One monthly cessions query to run in the SII. Days are inclusive `YYYY-MM-DD`. */
const RpetcPeriodSchema = z.object({
  from: z.string(),
  to: z.string(),
  invoiceCount: z.number(),
  covered: z.boolean(),
  validUntil: z.string().nullable(),
  gap: z.string().nullable().optional(),
  missingFrom: z.string().nullable().optional(),
  missingRanges: z
    .array(z.object({ from: z.string(), to: z.string(), gap: z.string() }))
    .optional(),
  snapshotIds: z.array(z.string()).optional(),
});
export type RpetcPeriod = z.infer<typeof RpetcPeriodSchema>;

export const SemaforoItemSchema = z.object({
  obligationId: z.string(),
  issuerRut: z.string(),
  issuerName: z.string().nullable(),
  folio: z.string(),
  documentType: z.string(),
  issuedAt: z.string(),
  cessionAssessmentId: z.string().nullable(),
  cessionReasonCode: z.string().nullable(),
  cessionSources: z.array(
    z.object({
      snapshotId: z.string(),
      from: z.string().nullable(),
      to: z.string().nullable(),
      downloadedAt: z.string(),
      recordedBy: z.string().nullable(),
    }),
  ),
  readiness: z.object({
    light: ReadinessLightSchema,
    state: ReadinessStateSchema,
    exportable: z.boolean(),
    grossAmountClp: z.number(),
    creditNoteDeductionClp: z.number(),
    netPayableClp: z.number(),
    outstandingClp: z.number(),
    blockers: z.array(z.string()),
    checks: ReadinessChecksSchema,
    ambiguousBankPayments: z.array(BankPaymentSummarySchema).optional(),
    bankCoverage: BankCoverageSchema.optional(),
    purchasesCoverage: PurchasesCoverageSchema.optional(),
    purchasesHold: z.string().nullable().optional(),
    validUntil: z.string().nullable(),
  }),
});
export type SemaforoItem = z.infer<typeof SemaforoItemSchema>;

const LightTotalsSchema = z.object({
  count: z.number(),
  netClp: z.number(),
  outstandingClp: z.number(),
});

export const SemaforoResponseSchema = z.object({
  evaluatedAt: z.string(),
  coverage: CoverageSchema,
  rpetcPeriods: z.array(RpetcPeriodSchema),
  bankCoverage: BankCoverageSchema.optional(),
  purchasesHold: z.string().nullable().optional(),
  blockingPaymentCount: z.number().int().nonnegative().optional(),
  summary: z.object({
    totalCount: z.number(),
    byLight: z.object({
      verde: LightTotalsSchema,
      amarillo: LightTotalsSchema,
      rojo: LightTotalsSchema,
      gris: LightTotalsSchema,
    }),
    approvedReadyCount: z.number(),
    approvedReadyClp: z.number(),
    pendingApprovalCount: z.number(),
    pendingApprovalClp: z.number(),
  }),
  totalFiltered: z.number(),
  items: z.array(SemaforoItemSchema),
  suppliers: z.array(z.object({ rut: z.string(), name: z.string().nullable() })).optional(),
});
export type SemaforoResponse = z.infer<typeof SemaforoResponseSchema>;

export const UploadPreviewSchema = z.object({
  tenantId: z.string(),
  legalEntityId: z.string(),
  entity: z.object({ legalName: z.string(), rut: z.string().nullable() }).nullable(),
  file: z.object({
    kind: z.string(),
    guidance: z.string().nullable(),
    payloadSha256: z.string(),
    bankProfileName: z.string().nullable(),
    recordCount: z.number(),
    warnings: z.array(z.string()),
    willDowngradeToPartial: z.boolean(),
    sampleRows: z.array(z.record(z.union([z.string(), z.number(), z.null()]))),
    coveredPeriod: z.object({ from: z.string(), to: z.string() }).nullable(),
    crossRutMismatch: z.object({ expectedRut: z.string(), detectedRut: z.string() }).nullable(),
  }),
  canCommit: z.boolean(),
  requiresAttestation: z.boolean(),
});
export type UploadPreview = z.infer<typeof UploadPreviewSchema>;

export const UploadCommitSchema = z.object({
  kind: z.string(),
  status: z.string(),
  recordCount: z.number(),
  validUntil: z.string(),
  delta: z.object({ summaryLinesEs: z.array(z.string()) }),
});
export type UploadCommit = z.infer<typeof UploadCommitSchema>;

export const ConnectionsSchema = z.object({
  coverage: CoverageSchema,
  rpetcPeriods: z.array(RpetcPeriodSchema),
  bankCoverage: BankCoverageSchema.optional(),
  purchasesHold: z.string().nullable().optional(),
  connectors: z.array(
    z.object({ id: z.string(), availability: z.enum(['available', 'coming_soon']) }),
  ),
});

export const BatchPreviewSchema = z.object({
  exportable: z.boolean(),
  readyCount: z.number(),
  readyTotalClp: z.number(),
  items: z.array(SemaforoItemSchema),
  blockedItems: z.array(BlockedPaymentItemSchema),
});
export type BatchPreview = z.infer<typeof BatchPreviewSchema>;

const BatchSummarySchema = z.object({
  id: z.string(),
  rowCount: z.number(),
  totalAmountClp: z.number(),
  csvSha256: z.string(),
  exportedByEmail: z.string(),
  recordedAt: z.string(),
});

export const BatchListSchema = z.object({ batches: z.array(BatchSummarySchema) });

export const BatchDetailSchema = BatchSummarySchema.extend({
  items: z.array(
    z.object({
      obligationId: z.string(),
      folio: z.string(),
      issuerRut: z.string(),
      issuerName: z.string().nullable(),
      netAmountClp: z.number(),
    }),
  ),
});

export const DraftCreatedSchema = z.object({ reviewUrl: z.string(), expiresAt: z.string() });
export type DraftCreated = z.infer<typeof DraftCreatedSchema>;

export const DraftReviewSchema = z.object({
  draft: z.object({
    proposedAction: DecisionActionSchema,
    rationale: z.string(),
    agentLabel: z.string(),
    requestedByUser: z.string().optional(),
    expiresAtEpochMs: z.number(),
  }),
  entity: z.object({ legalName: z.string(), rut: z.string().nullable() }).nullable(),
  item: SemaforoItemSchema,
  cleanValidUntil: z.string().nullable(),
  approvable: z.boolean(),
  stale: z.boolean(),
  answered: z
    .object({ action: DecisionActionSchema, actorId: z.string(), recordedAt: z.string() })
    .nullable(),
  preparedByYou: z.boolean(),
  canDecide: z.boolean(),
});
export type DraftReview = z.infer<typeof DraftReviewSchema>;

const SwitchToSchema = z.object({
  tenantId: z.string(),
  legalEntityId: z.string(),
  legalName: z.string(),
});

export type DraftOpenResult =
  | { kind: 'ready'; review: DraftReview }
  /** `switchTo` is present only when the signed-in user really belongs to that company. */
  | { kind: 'other_company'; switchTo: z.infer<typeof SwitchToSchema> | null };

export const DigestSchema = z.object({
  whatsappText: z.string(),
  emailSubject: z.string(),
  emailBody: z.string(),
  plainText: z.string(),
});
export type Digest = z.infer<typeof DigestSchema>;

export const CopilotReplySchema = z.object({
  intent: z.string(),
  answer: z.string(),
  items: z.array(
    z.object({
      obligationId: z.string(),
      folio: z.string(),
      issuerName: z.string().nullable(),
      issuerRut: z.string(),
      detail: z.string(),
    }),
  ),
  toolsUsed: z.array(z.object({ tool: z.string(), label: z.string() })),
  draft: DraftCreatedSchema.optional(),
  shareText: z.string().optional(),
  suggestions: z.array(z.string()),
});
export type CopilotReply = z.infer<typeof CopilotReplySchema>;

async function getJson<S extends z.ZodTypeAny>(path: string, schema: S): Promise<z.infer<S>> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: getActiveEntityGuardHeaders(),
  });
  if (!res.ok) throw await parseApiError(res, 'Request failed');
  return schema.parse(await res.json());
}

function postRaw(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...getActiveEntityGuardHeaders() },
    body: JSON.stringify(body),
  });
}

async function postJson<S extends z.ZodTypeAny>(
  path: string,
  body: unknown,
  schema: S,
): Promise<z.infer<S>> {
  const res = await postRaw(path, body);
  if (!res.ok) throw await parseApiError(res, 'Request failed');
  return schema.parse(await res.json());
}

export function fetchSemaforo(
  options: { light?: ReadinessLight; limit?: number; offset?: number } = {},
): Promise<SemaforoResponse> {
  const params = new URLSearchParams();
  if (options.light) params.set('light', options.light);
  if (options.limit) params.set('limit', String(options.limit));
  if (options.offset) params.set('offset', String(options.offset));
  const query = params.toString();
  return getJson(`/api/semaforo${query ? `?${query}` : ''}`, SemaforoResponseSchema);
}

const SEMAFORO_PAGE = 500;

function compareSettledNewestFirst(a: SemaforoItem, b: SemaforoItem): number {
  const ta = Date.parse(a.issuedAt);
  const tb = Date.parse(b.issuedAt);
  if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
  if (a.issuedAt !== b.issuedAt) return a.issuedAt < b.issuedAt ? 1 : -1;
  if (a.folio !== b.folio) return a.folio < b.folio ? -1 : 1;
  return a.obligationId < b.obligationId ? -1 : a.obligationId > b.obligationId ? 1 : 0;
}

/**
 * Preserves open-invoice server order and caps settled (`gris`) items to the newest
 * `settledLimit` by `issuedAt` descending, independent of `readiness.state`.
 */
export function selectRecentSettled(
  items: readonly SemaforoItem[],
  settledLimit: number,
): SemaforoItem[] {
  const open: SemaforoItem[] = [];
  const settled: SemaforoItem[] = [];
  for (const item of items) {
    if (item.readiness.light === 'gris') settled.push(item);
    else open.push(item);
  }
  settled.sort(compareSettledNewestFirst);
  const cap = Math.max(0, Math.trunc(settledLimit));
  return [...open, ...settled.slice(0, cap)];
}

/**
 * Every open invoice (red to green, server order) and the newest `settled` (`gris`)
 * invoices by `issuedAt` descending. Since `/api/semaforo` returns `gris` rows newest-first,
 * pagination stops as soon as all open rows plus `settled` rows are loaded.
 */
export async function fetchInvoices(settled: number): Promise<SemaforoResponse> {
  const cap = Math.max(0, Math.trunc(settled));
  const first = await fetchSemaforo({ limit: SEMAFORO_PAGE });
  const items = [...first.items];
  const seen = new Set(items.map((item) => item.obligationId));
  const wanted = first.totalFiltered - Math.max(0, first.summary.byLight.gris.count - cap);
  let offset = items.length;
  while (items.length < wanted && offset < first.totalFiltered) {
    const page = await fetchSemaforo({ limit: SEMAFORO_PAGE, offset });
    if (page.items.length === 0) break;
    for (const item of page.items) {
      if (!seen.has(item.obligationId)) {
        seen.add(item.obligationId);
        items.push(item);
      }
    }
    offset += page.items.length;
  }
  return { ...first, items: selectRecentSettled(items, cap) };
}

/** Every approved, exportable invoice, across all pages. */
export async function fetchApprovedIds(): Promise<string[]> {
  const ids: string[] = [];
  for (let offset = 0; ; offset += SEMAFORO_PAGE) {
    const page = await fetchSemaforo({ light: 'verde', limit: SEMAFORO_PAGE, offset });
    ids.push(...page.items.filter((i) => i.readiness.exportable).map((i) => i.obligationId));
    if (offset + SEMAFORO_PAGE >= page.totalFiltered) return ids;
  }
}

export interface UploadPayload {
  filename: string;
  contentBase64: string;
}

export function previewUpload(payload: UploadPayload): Promise<UploadPreview> {
  return postJson('/api/uploads/preview', payload, UploadPreviewSchema);
}

export function commitUpload(
  input: UploadPayload & {
    expectedSha256: string;
    expectedKind: string;
    expectedTenantId: string;
    expectedLegalEntityId: string;
    downloadedAt?: string;
    attestComplete?: boolean;
  },
): Promise<UploadCommit> {
  return postJson('/api/uploads/commit', input, UploadCommitSchema);
}

export const fetchConnections = () => getJson('/api/connections', ConnectionsSchema);

export function previewBatch(obligationIds: string[]): Promise<BatchPreview> {
  return postJson('/api/payment-batches/preview', { obligationIds }, BatchPreviewSchema);
}

export const fetchBatches = () => getJson('/api/payment-batches', BatchListSchema);

export const fetchBatch = (id: string) =>
  getJson(`/api/payment-batches/${encodeURIComponent(id)}`, BatchDetailSchema);

export async function downloadBatchCsv(id: string): Promise<string> {
  const res = await fetch(`/api/payment-batches/${encodeURIComponent(id)}/csv`, {
    credentials: 'include',
    headers: getActiveEntityGuardHeaders(),
  });
  if (!res.ok) throw await parseApiError(res, 'Download failed');
  return res.text();
}

export function createDraft(input: {
  obligationId: string;
  expectedAssessmentId: string;
  proposedAction: DecisionAction;
  rationale: string;
}): Promise<DraftCreated> {
  return postJson('/api/drafts', input, DraftCreatedSchema);
}

export async function openDraft(token: string): Promise<DraftOpenResult> {
  const res = await postRaw('/api/drafts/verify', { token });
  if (res.ok) return { kind: 'ready', review: DraftReviewSchema.parse(await res.json()) };
  if (res.status === 403) {
    const body = z
      .object({ error: z.literal('DRAFT_SCOPE_MISMATCH'), switchTo: SwitchToSchema.optional() })
      .safeParse(await res.clone().json().catch(() => null));
    if (body.success) return { kind: 'other_company', switchTo: body.data.switchTo ?? null };
  }
  throw await parseApiError(res, 'Draft verification failed');
}

export function decideDraft(input: {
  token: string;
  outcome: 'accept' | 'reject';
  rationale?: string;
}): Promise<{ action: DecisionAction }> {
  return postJson('/api/drafts/decide', input, z.object({ action: DecisionActionSchema }));
}

export const fetchDigest = () => getJson('/api/digest/summary', DigestSchema);

export function askCopilot(input: {
  question: string;
  obligationId?: string;
}): Promise<CopilotReply> {
  return postJson('/api/copilot/ask', input, CopilotReplySchema);
}
