import { z } from 'zod';
import { ApiError } from '../api';
import { formatClp, formatWhen, invoiceCount } from '../copy-es';
import type {
  BatchAlertRecord,
  BatchHistoryDetail,
  BatchHistoryItem,
  BatchLifecycleEvent,
  BatchLifecycleStatus,
  BatchReconcileResponse,
  HistoryBatchRevisionId,
  PostExportReconciliationOutcome,
} from './batch-history-api';

export const MIN_RECONCILE_RATIONALE_LENGTH = 3;

export const ZERO_BANK_INSTRUCTIONS_NOTICE_ES =
  'Cotejo no puede retirar un archivo ya entregado al banco ni emite instrucciones bancarias. Verifica directamente en tu banco lo ocurrido antes de registrar el resultado.';

export const RECONCILE_OUTCOME_OPTIONS: readonly {
  readonly value: PostExportReconciliationOutcome | 'still_uncertain';
  readonly labelEs: string;
  readonly descriptionEs: string;
  readonly keepsBlockActive: boolean;
}[] = [
  {
    value: 'not_submitted_to_bank',
    labelEs: 'No se envió al banco',
    descriptionEs:
      'Confirmado por tesorería que el archivo CSV nunca se cargó ni envió al banco. Libera la retención de las facturas vigentes para preparar una nueva nómina en Pagos.',
    keepsBlockActive: false,
  },
  {
    value: 'recalled_at_bank',
    labelEs: 'Anulada o retirada directamente en el banco',
    descriptionEs:
      'Confirmado directamente con el banco que la nómina fue anulada antes de ejecutarse. Libera la retención de las facturas vigentes para preparar una nueva nómina en Pagos.',
    keepsBlockActive: false,
  },
  {
    value: 'settled_at_bank_confirmed',
    labelEs: 'Pago confirmado en el banco',
    descriptionEs:
      'El banco ya ejecutó el pago de esta nómina. Registra la confirmación bancaria y mantiene bloqueadas las facturas para impedir un pago doble.',
    keepsBlockActive: true,
  },
  {
    value: 'still_uncertain',
    labelEs: 'Aún hay incertidumbre (mantener bloqueo activo)',
    descriptionEs:
      'Todavía no se confirma en el banco si el archivo fue procesado. Cotejo mantiene el bloqueo activo y no permite continuar hasta contar con confirmación real.',
    keepsBlockActive: true,
  },
];

export type ReconciliationSelection = PostExportReconciliationOutcome | 'still_uncertain';

export interface HistorySingleFlightGuard {
  isBusy: () => boolean;
  run: <T>(fn: () => Promise<T>) => Promise<{ skipped: true } | { skipped: false; value: T }>;
}

export function createHistorySingleFlightGuard(): HistorySingleFlightGuard {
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

export interface BatchBankStageSummary {
  readonly generatedFileBadgeEs: string;
  readonly generatedFileDetailEs: string;
  readonly bankSubmissionBadgeEs: string;
  readonly bankSubmissionDetailEs: string;
  readonly bankConfirmationBadgeEs: string;
  readonly bankConfirmationDetailEs: string;
}

export interface BatchTimelineItem {
  readonly id: string;
  readonly eventSeq: number;
  readonly eventType: BatchLifecycleStatus;
  readonly labelEs: string;
  readonly detailEs: string;
  readonly actorId: string;
  readonly recordedAt: string;
}

export interface BatchHistoryCardModel {
  readonly batchId: string;
  readonly versionId: HistoryBatchRevisionId | null;
  readonly versionLabelEs: string;
  readonly exportedAt: string;
  readonly responsibleActor: string;
  readonly rowCount: number;
  readonly totalAmountClp: number;
  readonly csvSha256: string;
  readonly receiptId: string | null;
  readonly receiptSha256: string | null;
  readonly receiptDisclaimerEs: string;
  readonly lifecycleStatus: BatchLifecycleStatus;
  readonly statusBadgeEs: string;
  readonly statusTone: 'ok' | 'danger' | 'warning' | 'neutral';
  readonly reconciliationRequired: boolean;
  readonly cannotRecallFromBank: boolean;
  readonly bankStages: BatchBankStageSummary;
  readonly canOperationalDownload: boolean;
  readonly downloadBlockedReasonEs: string | null;
  readonly bankExecutionHoldActive: boolean;
  readonly reconciliationOutcome: PostExportReconciliationOutcome | null;
  readonly reconciliationActorId: string | null;
  readonly reconciliationRecordedAt: string | null;
  readonly reconciliationReasonEs: string | null;
  readonly affectedItems: readonly BatchHistoryItem[];
  readonly affectedObligationCount: number;
  readonly alerts: readonly BatchAlertRecord[];
  readonly nextStepEs: string;
  readonly cannotRecallNoticeEs: string;
  readonly timeline: readonly BatchTimelineItem[];
  readonly items: readonly BatchHistoryItem[];
}

export function describeReconciliationOutcomeEs(
  outcome: PostExportReconciliationOutcome,
): string {
  switch (outcome) {
    case 'not_submitted_to_bank':
      return 'No se envió al banco';
    case 'recalled_at_bank':
      return 'Retirada o anulada en el banco';
    case 'settled_at_bank_confirmed':
      return 'Pago confirmado en el banco';
  }
}

function buildTimeline(events: readonly BatchLifecycleEvent[]): BatchTimelineItem[] {
  return [...events]
    .sort((a, b) => a.eventSeq - b.eventSeq)
    .map((ev) => {
      if (ev.eventType === 'exported') {
        return {
          id: ev.id,
          eventSeq: ev.eventSeq,
          eventType: ev.eventType,
          labelEs: 'Archivo generado',
          detailEs: 'Comprobante de archivo CSV emitido por Cotejo (envío al banco desconocido).',
          actorId: ev.actorId,
          recordedAt: ev.recordedAt,
        };
      }
      if (ev.eventType === 'superseded_post_export') {
        const count = ev.affectedObligationIds.length;
        const suffix =
          count > 0 ? ` (${invoiceCount(count)} afectada${count === 1 ? '' : 's'})` : '';
        return {
          id: ev.id,
          eventSeq: ev.eventSeq,
          eventType: ev.eventType,
          labelEs: 'Versión superada por cesión posterior',
          detailEs: `Llegó una cesión posterior a la exportación${suffix}. Requiere verificación y conciliación bancaria.`,
          actorId: ev.actorId,
          recordedAt: ev.recordedAt,
        };
      }
      const outcomeLabel = ev.reconciliationOutcome
        ? describeReconciliationOutcomeEs(ev.reconciliationOutcome)
        : 'Conciliación confirmada';
      return {
        id: ev.id,
        eventSeq: ev.eventSeq,
        eventType: ev.eventType,
        labelEs: `Conciliación registrada: ${outcomeLabel}`,
        detailEs: ev.reasonCode,
        actorId: ev.actorId,
        recordedAt: ev.recordedAt,
      };
    });
}

function findLatestEventOfType(
  events: readonly BatchLifecycleEvent[],
  type: BatchLifecycleStatus,
): BatchLifecycleEvent | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.eventType === type) return ev;
  }
  return null;
}

/**
 * Pure fail-closed view model derived strictly from the server's batch detail, receipt,
 * immutable lifecycle events, and alerts.
 */
export function buildBatchHistoryCardModel(detail: BatchHistoryDetail): BatchHistoryCardModel {
  const receipt = detail.receipt;
  const hasSupersededEvent = detail.lifecycleEvents.some(
    (ev) => ev.eventType === 'superseded_post_export',
  );
  const reconciledEvent = findLatestEventOfType(detail.lifecycleEvents, 'reconciliation_confirmed');
  const reconciliationOutcome = reconciledEvent?.reconciliationOutcome ?? null;

  const affectedIdSet = new Set<string>();
  for (const ev of detail.lifecycleEvents) {
    if (ev.eventType === 'superseded_post_export') {
      for (const oblId of ev.affectedObligationIds) affectedIdSet.add(oblId);
    }
  }
  const affectedItems = detail.items.filter((item) => affectedIdSet.has(item.obligationId));
  const alertAffectedCount = detail.alerts.reduce(
    (max, a) => Math.max(max, a.affectedObligationCount),
    0,
  );
  const affectedObligationCount = Math.max(affectedIdSet.size, alertAffectedCount);

  const exportedAt = receipt?.exportedAt ?? detail.recordedAt;
  const responsibleActor = detail.exportedByEmail || receipt?.exportedByActorRef || 'Sin registro';
  const versionId = receipt?.batchRevisionId ?? null;
  const versionLabelEs = versionId ?? 'Sin comprobante de revisión del servidor';
  const receiptDisclaimerEs =
    receipt?.disclaimerEs ??
    'Comprobante de versión exportada por Cotejo. No constituye confirmación bancaria ni acredita pago ejecutado.';

  // Fail-closed download eligibility:
  // Operational CSV download is permitted ONLY for a verified, non-superseded `exported` batch
  // with an intact server receipt, zero pending reconciliation, zero alerts, and no superseding event.
  const canOperationalDownload =
    detail.lifecycleStatus === 'exported' &&
    !detail.reconciliationRequired &&
    receipt !== null &&
    !hasSupersededEvent &&
    detail.alerts.length === 0;

  let downloadBlockedReasonEs: string | null = null;
  if (!canOperationalDownload) {
    if (detail.lifecycleStatus === 'superseded_post_export' || detail.reconciliationRequired) {
      downloadBlockedReasonEs =
        'Descarga operativa bloqueada: esta versión quedó superada por una cesión posterior y requiere conciliación bancaria.';
    } else if (
      detail.lifecycleStatus === 'reconciliation_confirmed' &&
      reconciliationOutcome === 'settled_at_bank_confirmed'
    ) {
      downloadBlockedReasonEs =
        'Descarga operativa bloqueada: el pago ya quedó confirmado en el banco. Esta versión se conserva solo como historial inmutable.';
    } else if (detail.lifecycleStatus === 'reconciliation_confirmed' || hasSupersededEvent) {
      downloadBlockedReasonEs =
        'Descarga operativa bloqueada: esta versión fue superada y se conserva únicamente como registro histórico inmutable.';
    } else if (receipt === null) {
      downloadBlockedReasonEs =
        'Descarga operativa bloqueada: falta el comprobante del servidor para verificar la versión vigente.';
    } else {
      downloadBlockedReasonEs =
        'Descarga operativa bloqueada por estado de conciliación o alerta activa.';
    }
  }

  let statusBadgeEs: string;
  let statusTone: BatchHistoryCardModel['statusTone'];
  let bankStages: BatchBankStageSummary;
  let nextStepEs: string;
  let bankExecutionHoldActive = false;

  if (detail.lifecycleStatus === 'superseded_post_export' || detail.reconciliationRequired) {
    statusBadgeEs = 'Versión superada · Requiere conciliación';
    statusTone = 'danger';
    bankExecutionHoldActive = true;
    bankStages = {
      generatedFileBadgeEs: 'Archivo generado',
      generatedFileDetailEs: `CSV generado el ${formatWhen(exportedAt)} (${invoiceCount(detail.rowCount)} · ${formatClp(detail.totalAmountClp)}).`,
      bankSubmissionBadgeEs: 'Envío desconocido',
      bankSubmissionDetailEs:
        'Cotejo no sabe si el archivo se subió o envió al banco y no puede retirarlo si ya fue entregado.',
      bankConfirmationBadgeEs: 'Sin confirmación bancaria',
      bankConfirmationDetailEs:
        'Pendiente de verificación directa en tu banco antes de levantar bloqueos.',
    };
    nextStepEs =
      'Verifica directamente en tu banco si esta nómina fue enviada, anulada o pagada. Luego registra el resultado y motivo abajo. Si aún existe incertidumbre, mantén el bloqueo activo.';
  } else if (
    detail.lifecycleStatus === 'reconciliation_confirmed' &&
    reconciliationOutcome === 'settled_at_bank_confirmed'
  ) {
    statusBadgeEs = 'Pago confirmado en el banco · Bloqueo mantenido';
    statusTone = 'warning';
    bankExecutionHoldActive = true;
    bankStages = {
      generatedFileBadgeEs: 'Archivo generado',
      generatedFileDetailEs: `Versión histórica generada el ${formatWhen(exportedAt)}.`,
      bankSubmissionBadgeEs: 'Enviado y ejecutado en el banco',
      bankSubmissionDetailEs:
        'Tesorería registró que el banco ejecutó el pago de esta nómina.',
      bankConfirmationBadgeEs: 'Confirmación bancaria registrada',
      bankConfirmationDetailEs:
        'Las facturas de esta nómina permanecen bloqueadas para impedir un pago duplicado.',
    };
    nextStepEs =
      'Las facturas permanecen bloqueadas en Cotejo para evitar doble pago. Gestiona cualquier disputa por la factura cedida directamente con el banco o el factoring; Cotejo no emite instrucciones bancarias.';
  } else if (detail.lifecycleStatus === 'reconciliation_confirmed') {
    const outcomeText = reconciliationOutcome
      ? describeReconciliationOutcomeEs(reconciliationOutcome)
      : 'Conciliación registrada';
    statusBadgeEs = `Versión superada · Conciliada (${outcomeText})`;
    statusTone = 'neutral';
    bankExecutionHoldActive = false;
    bankStages = {
      generatedFileBadgeEs: 'Archivo generado (versión superada)',
      generatedFileDetailEs: `Registro inmutable del archivo generado el ${formatWhen(exportedAt)}.`,
      bankSubmissionBadgeEs: outcomeText,
      bankSubmissionDetailEs:
        'Tesorería confirmó que la nómina superada no se ejecutó como pago en el banco.',
      bankConfirmationBadgeEs: 'Sin pago ejecutado (confirmado)',
      bankConfirmationDetailEs:
        'La retención post-exportación quedó resuelta; la factura cedida sigue bloqueada por su propio control.',
    };
    nextStepEs =
      'Esta versión superada queda archivada sin descarga operativa. Vuelve a Pagos para preparar y aprobar una nueva nómina solo con las facturas vigentes.';
  } else {
    statusBadgeEs = receipt ? 'Archivo generado' : 'Estado sin comprobante';
    statusTone = receipt ? 'ok' : 'warning';
    bankExecutionHoldActive = receipt === null;
    bankStages = {
      generatedFileBadgeEs: receipt ? 'Archivo generado' : 'Comprobante ausente',
      generatedFileDetailEs: receipt
        ? `Comprobante del servidor emitido el ${formatWhen(exportedAt)} (${invoiceCount(detail.rowCount)} · ${formatClp(detail.totalAmountClp)}).`
        : 'No se encontró un comprobante de revisión del servidor; descarga operativa bloqueada.',
      bankSubmissionBadgeEs: 'Envío desconocido',
      bankSubmissionDetailEs:
        'Cotejo genera el archivo CSV, pero desconoce si fue cargado o enviado al banco.',
      bankConfirmationBadgeEs: 'Sin confirmación bancaria',
      bankConfirmationDetailEs:
        'El comprobante de archivo generado no acredita un pago ejecutado en el banco.',
    };
    nextStepEs = receipt
      ? 'Si decides usar este archivo en tu banco, verifica luego la ejecución real en tu cartola bancaria. Cotejo no ejecuta ni instruye pagos.'
      : 'Actualiza el historial para consultar un comprobante válido del servidor antes de operar.';
  }

  return {
    batchId: detail.id,
    versionId,
    versionLabelEs,
    exportedAt,
    responsibleActor,
    rowCount: detail.rowCount,
    totalAmountClp: detail.totalAmountClp,
    csvSha256: detail.csvSha256,
    receiptId: receipt?.receiptId ?? null,
    receiptSha256: receipt?.receiptSha256 ?? null,
    receiptDisclaimerEs,
    lifecycleStatus: detail.lifecycleStatus,
    statusBadgeEs,
    statusTone,
    reconciliationRequired: detail.reconciliationRequired,
    cannotRecallFromBank: detail.cannotRecallFromBank,
    bankStages,
    canOperationalDownload,
    downloadBlockedReasonEs,
    bankExecutionHoldActive,
    reconciliationOutcome,
    reconciliationActorId: reconciledEvent?.actorId ?? null,
    reconciliationRecordedAt: reconciledEvent?.recordedAt ?? null,
    reconciliationReasonEs: reconciledEvent?.reasonCode ?? null,
    affectedItems,
    affectedObligationCount,
    alerts: detail.alerts,
    nextStepEs,
    cannotRecallNoticeEs: ZERO_BANK_INSTRUCTIONS_NOTICE_ES,
    timeline: buildTimeline(detail.lifecycleEvents),
    items: detail.items,
  };
}

export function canSubmitReconciliation(input: {
  readonly selection: ReconciliationSelection;
  readonly rationale: string;
  readonly canReconcile: boolean;
  readonly isPending: boolean;
  readonly reconciliationRequired: boolean;
}): boolean {
  if (!input.reconciliationRequired) return false;
  if (!input.canReconcile) return false;
  if (input.isPending) return false;
  if (input.selection === 'still_uncertain') return false;
  return input.rationale.trim().length >= MIN_RECONCILE_RATIONALE_LENGTH;
}

export interface HistoryNotice {
  readonly kind:
    | 'stale_superseded'
    | 'entity_changed'
    | 'permissions_changed'
    | 'session_expired'
    | 'malformed_response'
    | 'download_blocked'
    | 'generic_error';
  readonly titleEs: string;
  readonly detailEs: string;
  readonly mustRefreshSession: boolean;
  readonly mustRefetchHistory: boolean;
}

export function classifyHistoryError(err: unknown): HistoryNotice {
  if (err instanceof z.ZodError) {
    return {
      kind: 'malformed_response',
      titleEs: 'Respuesta incompleta o inválida del servidor',
      detailEs:
        'El comprobante o historial recibido no pasó la validación de integridad. Cotejo ocultó acciones operativas por seguridad.',
      mustRefreshSession: false,
      mustRefetchHistory: false,
    };
  }

  if (err instanceof ApiError) {
    if (err.code === 'ACTIVE_ENTITY_MISMATCH') {
      return {
        kind: 'entity_changed',
        titleEs: 'La empresa activa cambió',
        detailEs:
          'Se detectó un cambio de empresa en otra pestaña o sesión. Invalidamos la vista anterior y consultamos el historial del RUT vigente.',
        mustRefreshSession: true,
        mustRefetchHistory: true,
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
        titleEs: 'Sin permiso para registrar esta conciliación',
        detailEs:
          'Tu rol o invitación vigente no permite registrar resultados de conciliación en esta empresa. Consultamos tu sesión vigente.',
        mustRefreshSession: true,
        mustRefetchHistory: true,
      };
    }

    if (err.code === 'UNAUTHENTICATED' || err.status === 401) {
      return {
        kind: 'session_expired',
        titleEs: 'Tu sesión terminó',
        detailEs: 'Vuelve a iniciar sesión para revisar el historial o registrar conciliaciones.',
        mustRefreshSession: true,
        mustRefetchHistory: false,
      };
    }

    if (err.code === 'MALFORMED_HISTORY_RESPONSE') {
      return {
        kind: 'malformed_response',
        titleEs: 'Respuesta incompleta o inválida del servidor',
        detailEs:
          'La respuesta del servidor no incluyó un comprobante válido. Por seguridad, no se descargó ni registró nada.',
        mustRefreshSession: false,
        mustRefetchHistory: false,
      };
    }

    if (err.code === 'PAYMENT_BATCH_NOT_FOUND') {
      return {
        kind: 'stale_superseded',
        titleEs: 'Nómina no encontrada en la empresa activa',
        detailEs:
          'Esta nómina no pertenece a la empresa vigente o la vista quedó desactualizada. Volvimos a consultar el historial.',
        mustRefreshSession: false,
        mustRefetchHistory: true,
      };
    }
  }

  return {
    kind: 'generic_error',
    titleEs: 'No pudimos completar la operación',
    detailEs: 'Ocurrió un problema temporal al consultar el servidor. Inténtalo nuevamente.',
    mustRefreshSession: false,
    mustRefetchHistory: false,
  };
}

export function buildSupersededDownloadNotice(): HistoryNotice {
  return {
    kind: 'stale_superseded',
    titleEs: 'Descarga bloqueada: versión superada por cesión posterior',
    detailEs:
      'Llegó una cesión posterior a la exportación mientras consultabas el historial. No se descargó ningún archivo; Cotejo no puede retirar un archivo ya entregado al banco. Actualizamos el estado para que registres la conciliación bancaria.',
    mustRefreshSession: false,
    mustRefetchHistory: true,
  };
}

export function buildBlockedDownloadNotice(): HistoryNotice {
  return {
    kind: 'download_blocked',
    titleEs: 'Descarga bloqueada por los controles vigentes',
    detailEs:
      'El servidor bloqueó la descarga de esta nómina porque alguna factura ya no cumple los controles o el archivo no coincidió con su huella SHA-256. Actualizamos el historial vigente.',
    mustRefreshSession: false,
    mustRefetchHistory: true,
  };
}

export function buildCompanySwitchHistoryNotice(): HistoryNotice {
  return {
    kind: 'entity_changed',
    titleEs: 'Cambiaste de empresa',
    detailEs:
      'Limpiamos los formularios pendientes de la empresa anterior. Cada empresa conserva su propio historial independiente.',
    mustRefreshSession: false,
    mustRefetchHistory: true,
  };
}

/**
 * Merges a confirmed `POST /api/payment-batches/:id/reconcile` payload into the cached
 * `BatchHistoryDetail` so the UI immediately renders the updated settlement status and
 * immutable lifecycle events even if a subsequent background detail refetch fails.
 */
export function mergeReconciliationIntoDetail(
  prev: BatchHistoryDetail | undefined,
  updated: BatchReconcileResponse,
): BatchHistoryDetail | undefined {
  if (!prev || prev.id !== updated.batchId) return prev;
  return {
    ...prev,
    receipt: updated.receipt,
    lifecycleStatus: updated.lifecycleStatus,
    reconciliationRequired: updated.reconciliationRequired,
    cannotRecallFromBank: updated.cannotRecallFromBank,
    lifecycleEvents: updated.lifecycleEvents,
    alerts: updated.alerts,
  };
}
