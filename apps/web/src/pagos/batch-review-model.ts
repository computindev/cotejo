import { z } from 'zod';
import {
  ApiError,
  type BatchRevisionId,
  type BlockedPaymentItem,
  type PaymentBatchExportOutcome,
  type ReplacementBatchProposal,
} from '../api';
import {
  BatchProposalBlockedError,
  type BatchPreview,
  type BatchProposalRecord,
  type SemaforoItem,
} from '../cockpit-api';
import { describeBlockReason, formatClp, invoiceCount } from '../copy-es';

/** Minimum trimmed characters required by the server for proposal approval rationale. */
export const MIN_PROPOSAL_RATIONALE_LENGTH = 3;

let batchReviewMountSeq = 0;

/** Monotonic per-mount identifier so reopening BatchReview always fetches fresh server state. */
export function nextBatchReviewMountId(): number {
  batchReviewMountSeq += 1;
  return batchReviewMountSeq;
}

export function buildBatchReviewQueryKey(
  scopeKey: string,
  mountId: number,
  refreshSeq: number,
): readonly ['batchReview', string, number, number] {
  return ['batchReview', scopeKey, mountId, refreshSeq] as const;
}

export interface BatchIdempotencyState {
  readonly revisionId: BatchRevisionId | null;
  readonly key: string;
}

export function createBatchIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `web-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Keeps the exact same idempotency key while retrying exports for the same batch revision,
 * and rotates to a fresh key whenever the active revision genuinely changes.
 */
export function ensureIdempotencyKeyForRevision(
  current: BatchIdempotencyState,
  revisionId: BatchRevisionId | null,
  createKey: () => string = createBatchIdempotencyKey,
): BatchIdempotencyState {
  if (revisionId !== null && current.revisionId === revisionId) {
    return current;
  }
  return { revisionId, key: createKey() };
}

/** Always mints a fresh idempotency key (e.g., on company switch or explicit reset). */
export function rotateIdempotencyKey(
  revisionId: BatchRevisionId | null,
  createKey: () => string = createBatchIdempotencyKey,
): BatchIdempotencyState {
  return { revisionId, key: createKey() };
}

export interface SingleFlightGuard {
  isBusy: () => boolean;
  run: <T>(fn: () => Promise<T>) => Promise<{ skipped: true } | { skipped: false; value: T }>;
}

/** Synchronous in-flight gate preventing double clicks before React disables buttons. */
export function createSingleFlightGuard(): SingleFlightGuard {
  let busy = false;
  return {
    isBusy: () => busy,
    async run<T>(fn: () => Promise<T>) {
      if (busy) return { skipped: true as const };
      busy = true;
      try {
        const value = await fn();
        return { skipped: false as const, value };
      } finally {
        busy = false;
      }
    },
  };
}

export interface BatchRevisionSnapshot {
  readonly batchRevisionId: BatchRevisionId;
  readonly rowCount: number;
  readonly totalAmountClp: number;
  readonly evaluatedAt: string;
  readonly obligationIds: readonly string[];
  readonly items: readonly SemaforoItem[];
}

export function snapshotFromPreview(preview: BatchPreview): BatchRevisionSnapshot {
  const rowCount = preview.exportable ? preview.readyCount : preview.items.length;
  const totalAmountClp = preview.exportable
    ? preview.readyTotalClp
    : preview.items.reduce((sum, item) => sum + item.readiness.netPayableClp, 0);
  return {
    batchRevisionId: preview.batchRevisionId,
    rowCount,
    totalAmountClp,
    evaluatedAt: preview.evaluatedAt,
    obligationIds: preview.items.map((item) => item.obligationId),
    items: preview.items,
  };
}

export interface BatchBlockedDetail {
  readonly obligationId: string;
  readonly folio: string;
  readonly issuerLabel: string | null;
  readonly amountClp: number | null;
  readonly reasonCode: string;
  readonly causeEs: string;
}

export interface BatchChangeSummary {
  readonly beforeCount: number;
  readonly beforeTotalClp: number;
  readonly beforeRevisionId: BatchRevisionId;
  readonly afterCount: number;
  readonly afterTotalClp: number;
  readonly afterRevisionId: BatchRevisionId | null;
  readonly countDelta: number;
  readonly amountDeltaClp: number;
  readonly cutoffAt: string;
  readonly blockedDetails: readonly BatchBlockedDetail[];
  readonly proposedRevision: ReplacementBatchProposal | null;
  readonly proposedItems: readonly SemaforoItem[];
  readonly nextStepEs: string;
}

export function buildBatchChangeSummary(input: {
  readonly beforeSnapshot: BatchRevisionSnapshot;
  readonly blockedItems: readonly BlockedPaymentItem[];
  readonly proposedRevision: ReplacementBatchProposal | null;
  readonly cutoffAt: string;
}): BatchChangeSummary {
  const itemById = new Map(input.beforeSnapshot.items.map((item) => [item.obligationId, item]));
  const seen = new Set<string>();
  const blockedDetails: BatchBlockedDetail[] = [];

  for (const blocked of input.blockedItems) {
    const key = `${blocked.obligationId}:${blocked.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const known = itemById.get(blocked.obligationId);
    blockedDetails.push({
      obligationId: blocked.obligationId,
      folio: blocked.folio,
      issuerLabel: known ? (known.issuerName ?? known.issuerRut) : null,
      amountClp: known ? known.readiness.netPayableClp : null,
      reasonCode: blocked.reason,
      causeEs: describeBlockReason(blocked.reason),
    });
  }

  const beforeCount = input.beforeSnapshot.rowCount;
  const beforeTotalClp = input.beforeSnapshot.totalAmountClp;
  const beforeRevisionId =
    input.proposedRevision?.previousBatchRevisionId ?? input.beforeSnapshot.batchRevisionId;

  if (input.proposedRevision) {
    const proposedSet = new Set(input.proposedRevision.proposedObligationIds);
    const proposedItems = input.beforeSnapshot.items.filter((item) =>
      proposedSet.has(item.obligationId),
    );
    const afterCount = input.proposedRevision.rowCount;
    const afterTotalClp = input.proposedRevision.totalAmountClp;
    const countDelta = Math.max(0, beforeCount - afterCount);
    const amountDeltaClp = Math.max(0, beforeTotalClp - afterTotalClp);

    return {
      beforeCount,
      beforeTotalClp,
      beforeRevisionId,
      afterCount,
      afterTotalClp,
      afterRevisionId: input.proposedRevision.proposedBatchRevisionId,
      countDelta,
      amountDeltaClp,
      cutoffAt: input.cutoffAt,
      blockedDetails,
      proposedRevision: input.proposedRevision,
      proposedItems,
      nextStepEs: `Revisa la nueva propuesta del servidor de ${invoiceCount(afterCount)} por ${formatClp(afterTotalClp)}, escribe el motivo y apruébala explícitamente antes de descargar. Cotejo nunca reduce una nómina en silencio.`,
    };
  }

  return {
    beforeCount,
    beforeTotalClp,
    beforeRevisionId,
    afterCount: 0,
    afterTotalClp: 0,
    afterRevisionId: null,
    countDelta: beforeCount,
    amountDeltaClp: beforeTotalClp,
    cutoffAt: input.cutoffAt,
    blockedDetails,
    proposedRevision: null,
    proposedItems: [],
    nextStepEs:
      'No existe una versión alternativa pagable mientras persistan estos bloqueos. Corrige los archivos o controles pendientes y vuelve a revisar la nómina.',
  };
}

export function proposalRecordToReplacementProposal(
  record: BatchProposalRecord,
): ReplacementBatchProposal {
  return {
    proposalId: record.id,
    previousBatchRevisionId: record.previousBatchRevisionId,
    proposedBatchRevisionId: record.proposedBatchRevisionId,
    requestedObligationIds: record.requestedObligationIds,
    proposedObligationIds: record.proposedObligationIds,
    excludedObligationIds: record.excludedObligationIds,
    rowCount: record.proposedRowCount,
    totalAmountClp: record.proposedTotalAmountClp,
    requiresNewApproval: true,
    status: 'pending_human_review',
    reasonSummaryEs: `Se propone una versión corregida de ${invoiceCount(record.proposedRowCount)} por ${formatClp(record.proposedTotalAmountClp)} que requiere aprobación humana explícita.`,
  };
}

function sameSortedIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((id, idx) => id === sortedB[idx]);
}

/**
 * Matches a server-side open (`proposed`) replacement proposal against an explicit
 * `proposalId` or exact `batchRevisionId`. When `batchRevisionId` is supplied, never falls
 * back to a set-only match for a stale revision (which would loop on `STALE_BATCH_REVISION`).
 */
export function findMatchingPendingProposal(
  proposals: readonly BatchProposalRecord[],
  criteria: {
    readonly proposalId?: string | null;
    readonly batchRevisionId?: BatchRevisionId | null;
    readonly obligationIds?: readonly string[];
  },
): BatchProposalRecord | null {
  const open = proposals.filter((p) => p.status === 'proposed');
  if (criteria.proposalId) {
    const byId = open.find((p) => p.id === criteria.proposalId);
    if (byId) return byId;
  }
  if (criteria.batchRevisionId) {
    return open.find((p) => p.proposedBatchRevisionId === criteria.batchRevisionId) ?? null;
  }
  if (criteria.obligationIds && criteria.obligationIds.length > 0) {
    const bySet = open.find((p) => sameSortedIds(p.proposedObligationIds, criteria.obligationIds!));
    if (bySet) return bySet;
  }
  return null;
}

/**
 * Detects an open (`proposed`) proposal whose obligation set matches the live preview
 * but whose `proposedBatchRevisionId` is stale relative to the live revision.
 */
export function findStalePendingProposalForObligations(
  proposals: readonly BatchProposalRecord[],
  criteria: {
    readonly liveBatchRevisionId: BatchRevisionId;
    readonly obligationIds: readonly string[];
  },
): BatchProposalRecord | null {
  if (criteria.obligationIds.length === 0) return null;
  return (
    proposals.find(
      (p) =>
        p.status === 'proposed' &&
        p.proposedBatchRevisionId !== criteria.liveBatchRevisionId &&
        sameSortedIds(p.proposedObligationIds, criteria.obligationIds),
    ) ?? null
  );
}

/**
 * Retrieves an exact required pending replacement proposal by ID (regardless of how many
 * newer proposals exist in history) and validates that it is still open (`proposed`) and
 * bound to the exact live `proposedBatchRevisionId` required by the server.
 */
export async function resolveRequiredPendingProposal(input: {
  readonly proposalId: string;
  readonly expectedBatchRevisionId: BatchRevisionId;
  readonly fetchById: (proposalId: string) => Promise<BatchProposalRecord>;
}): Promise<BatchProposalRecord | null> {
  const proposal = await input.fetchById(input.proposalId);
  if (
    proposal.status !== 'proposed' ||
    proposal.proposedBatchRevisionId !== input.expectedBatchRevisionId
  ) {
    return null;
  }
  return proposal;
}

export type BatchInvalidationKind =
  | 'entity_changed'
  | 'permissions_changed'
  | 'session_expired'
  | 'revision_changed'
  | 'evidence_blocked'
  | 'already_exported'
  | 'malformed_response';

export interface BatchInvalidationNotice {
  readonly kind: BatchInvalidationKind;
  readonly code: string;
  readonly titleEs: string;
  readonly detailEs: string;
  readonly mustRefreshSession: boolean;
  readonly mustRefetchReview: boolean;
  readonly blockedItems?: readonly BlockedPaymentItem[];
}

export function classifyBatchInvalidation(err: unknown): BatchInvalidationNotice | null {
  if (err instanceof z.ZodError) {
    return {
      kind: 'malformed_response',
      code: 'MALFORMED_BATCH_RESPONSE',
      titleEs: 'Respuesta incompleta o inválida del servidor',
      detailEs:
        'La respuesta del servidor no pasó la validación de integridad. Por seguridad, Cotejo detuvo la operación sin aprobar ni descargar nada.',
      mustRefreshSession: false,
      mustRefetchReview: false,
    };
  }

  if (err instanceof BatchProposalBlockedError) {
    return {
      kind: 'evidence_blocked',
      code: err.code,
      titleEs: 'La evidencia cambió mientras confirmabas',
      detailEs:
        'Una o más facturas quedaron bloqueadas antes de completar la aprobación. No se aprobó ni descargó nada; actualizamos la vista para que tomes una nueva decisión explícita.',
      mustRefreshSession: false,
      mustRefetchReview: true,
      blockedItems: err.blockedItems,
    };
  }

  if (!(err instanceof ApiError)) return null;

  if (err.code === 'ACTIVE_ENTITY_MISMATCH') {
    return {
      kind: 'entity_changed',
      code: err.code,
      titleEs: 'La empresa activa cambió',
      detailEs:
        'Se detectó un cambio de empresa en otra pestaña o sesión mientras confirmabas. Invalidamos esta vista para proteger el RUT correcto y consultamos la sesión vigente.',
      mustRefreshSession: true,
      mustRefetchReview: true,
    };
  }

  if (
    err.code === 'FORBIDDEN_ROLE' ||
    err.code === 'CAPABILITY_NOT_GRANTED' ||
    err.code === 'FORBIDDEN_ENTITY_SCOPE' ||
    err.code === 'INVITATION_REVOKED' ||
    err.code === 'INVITATION_EXPIRED' ||
    err.status === 403
  ) {
    return {
      kind: 'permissions_changed',
      code: err.code,
      titleEs: 'Tus permisos sobre esta empresa cambiaron',
      detailEs:
        'Tu rol o acceso vigente ya no permite confirmar ni descargar nóminas en esta empresa. Invalidamos la vista y consultamos el estado actual de tu sesión.',
      mustRefreshSession: true,
      mustRefetchReview: true,
    };
  }

  if (err.code === 'UNAUTHENTICATED' || err.status === 401) {
    return {
      kind: 'session_expired',
      code: err.code,
      titleEs: 'Tu sesión venció',
      detailEs:
        'La sesión autenticada expiró mientras confirmabas. Vuelve a iniciar sesión para revisar la versión vigente.',
      mustRefreshSession: true,
      mustRefetchReview: false,
    };
  }

  if (
    err.code === 'STALE_BATCH_REVISION' ||
    err.code === 'BATCH_PROPOSAL_SUPERSEDED' ||
    err.code === 'BATCH_PROPOSAL_NOT_FOUND' ||
    err.code === 'BATCH_REVISION_MISMATCH'
  ) {
    return {
      kind: 'revision_changed',
      code: err.code,
      titleEs: 'La revisión de la nómina cambió mientras confirmabas',
      detailEs:
        'Llegó nueva evidencia o cambió el estado de una factura antes de completar la operación. Invalidamos la vista anterior y consultamos la versión vigente; deberás aprobar nuevamente de forma explícita.',
      mustRefreshSession: false,
      mustRefetchReview: true,
    };
  }

  if (err.code === 'ALREADY_EXPORTED_OBLIGATIONS') {
    return {
      kind: 'already_exported',
      code: err.code,
      titleEs: 'Una o más facturas ya salieron en otra nómina',
      detailEs:
        'Para evitar pagos duplicados, invalidamos esta vista y consultamos nuevamente las facturas disponibles.',
      mustRefreshSession: false,
      mustRefetchReview: true,
    };
  }

  if (err.code === 'MALFORMED_BATCH_RESPONSE') {
    return {
      kind: 'malformed_response',
      code: err.code,
      titleEs: 'Respuesta incompleta o inválida del servidor',
      detailEs:
        'La respuesta del servidor no incluyó los campos obligatorios de revisión o comprobante. Por seguridad, no se aprobó ni descargó nada.',
      mustRefreshSession: false,
      mustRefetchReview: false,
    };
  }

  return null;
}

export function buildCompanySwitchInvalidation(): BatchInvalidationNotice {
  return {
    kind: 'entity_changed',
    code: 'ACTIVE_ENTITY_CHANGED_IN_SESSION',
    titleEs: 'Cambiaste de empresa',
    detailEs:
      'Invalidamos la revisión anterior porque la empresa activa cambió. Estamos consultando la nómina vigente para el nuevo RUT.',
    mustRefreshSession: false,
    mustRefetchReview: true,
  };
}

export function canSubmitProposalApproval(input: {
  readonly confirmChecked: boolean;
  readonly rationale: string;
  readonly isPending: boolean;
  readonly hasProposal: boolean;
}): boolean {
  return (
    input.hasProposal &&
    input.confirmChecked &&
    input.rationale.trim().length >= MIN_PROPOSAL_RATIONALE_LENGTH &&
    !input.isPending
  );
}

export type BatchExportReceipt = Extract<PaymentBatchExportOutcome, { ok: true }>;

export type BatchReviewPhase =
  | {
      readonly kind: 'ready';
      readonly snapshot: BatchRevisionSnapshot;
      readonly staleSupersededHint?: boolean;
    }
  | {
      readonly kind: 'blocked';
      readonly snapshot: BatchRevisionSnapshot;
      readonly change: BatchChangeSummary;
      readonly proposalId: string | null;
      readonly confirmChecked: boolean;
      readonly rationale: string;
    }
  | {
      readonly kind: 'proposal_approved';
      readonly snapshot: BatchRevisionSnapshot;
      readonly previousChange: BatchChangeSummary;
      readonly approvedProposal: BatchProposalRecord;
    }
  | {
      readonly kind: 'exported';
      readonly receipt: BatchExportReceipt;
      readonly exportedRevisionId: BatchRevisionId;
    };

export function createApprovedReplacementSnapshot(
  approved: BatchProposalRecord,
  previousChange: BatchChangeSummary,
): BatchRevisionSnapshot {
  return {
    batchRevisionId: approved.proposedBatchRevisionId,
    rowCount: approved.proposedRowCount,
    totalAmountClp: approved.proposedTotalAmountClp,
    evaluatedAt: approved.recordedAt,
    obligationIds: approved.proposedObligationIds,
    items: previousChange.proposedItems,
  };
}
