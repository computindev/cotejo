import type {
  ApprovalConfirmResponse,
  ApprovalPreviewResponse,
  ApprovalSnapshotAccount,
  AuthorizedMobilePendingItem,
  AuthorizedMobileSummary,
  StepUpChallengeResponse,
} from './multicompany-api';

export type ApprovalFlowStage =
  | 'idle'
  | 'loading_preview'
  | 'preview'
  | 'reauth'
  | 'confirm'
  | 'receipt';

export type ApprovalInvalidationReason =
  | 'ENTITY_SWITCHED'
  | 'CHALLENGE_EXPIRED'
  | 'ACCOUNT_OR_EVIDENCE_CHANGED'
  | 'CANCELLED'
  | 'REVISION_ALREADY_CONFIRMED';

export interface ApprovalInvalidationNotice {
  readonly reason: ApprovalInvalidationReason;
  readonly messageEs: string;
}

/**
 * Transient in-memory state for the 4-step approval flow.
 * Strictly NEVER holds passwords, reauth proofs, or durable authentication secrets.
 */
export interface ApprovalFlowState {
  readonly stage: ApprovalFlowStage;
  readonly entityKey: string | null;
  readonly itemRef: string | null;
  readonly obligationId: string | null;
  readonly preview: ApprovalPreviewResponse | null;
  readonly challenge: StepUpChallengeResponse | null;
  readonly idempotencyKey: string | null;
  readonly confirmInFlight: boolean;
  readonly receipt: ApprovalConfirmResponse | null;
  readonly invalidationNotice: ApprovalInvalidationNotice | null;
}

export const INITIAL_APPROVAL_FLOW_STATE: ApprovalFlowState = Object.freeze({
  stage: 'idle',
  entityKey: null,
  itemRef: null,
  obligationId: null,
  preview: null,
  challenge: null,
  idempotencyKey: null,
  confirmInFlight: false,
  receipt: null,
  invalidationNotice: null,
});

export type ApprovalFlowAction =
  | {
      readonly type: 'OPEN_PREVIEW';
      readonly entityKey: string;
      readonly itemRef: string;
      readonly obligationId: string;
    }
  | {
      readonly type: 'PREVIEW_LOADED';
      readonly entityKey: string;
      readonly obligationId: string;
      readonly preview: ApprovalPreviewResponse;
    }
  | { readonly type: 'PREVIEW_FAILED'; readonly messageEs: string }
  | { readonly type: 'START_REAUTH' }
  | {
      readonly type: 'REAUTH_VERIFIED';
      readonly entityKey: string;
      readonly challenge: StepUpChallengeResponse;
      readonly idempotencyKey: string;
    }
  | { readonly type: 'CONFIRM_STARTED' }
  | { readonly type: 'CONFIRM_FAILED_RECOVERABLE' }
  | {
      readonly type: 'CONFIRM_SUCCEEDED';
      readonly entityKey: string;
      readonly receipt: ApprovalConfirmResponse;
    }
  | {
      readonly type: 'INVALIDATE';
      readonly reason: ApprovalInvalidationReason;
      readonly messageEs: string;
    }
  | {
      readonly type: 'CHECK_CHALLENGE_EXPIRY';
      readonly nowMs: number;
    }
  | {
      readonly type: 'SYNC_WITH_SUMMARY';
      readonly summary: AuthorizedMobileSummary;
    }
  | { readonly type: 'CANCEL' }
  | { readonly type: 'CLOSE_RECEIPT' };

export function makeEntityKey(tenantId: string, legalEntityId: string): string {
  return `${tenantId}:${legalEntityId}`;
}

/**
 * Strictly in-memory-only non-sensitive marker (NEVER persisted to web storage or telemetry,
 * NEVER holds passwords or challenge proofs) so that when AppShell remounts `<main key={scopeKey}>`
 * during a mid-flow company/RUT switch, the newly mounted panel informs the user that transient
 * reauth/confirmation state was cleared.
 */
let transientMidFlowEntityKey: string | null = null;

export function markMidFlowEntityKey(entityKey: string | null): void {
  transientMidFlowEntityKey = entityKey;
}

export function consumeMidFlowSwitchNotice(
  currentEntityKey: string,
): ApprovalInvalidationNotice | null {
  if (!transientMidFlowEntityKey) return null;
  if (transientMidFlowEntityKey === currentEntityKey) return null;
  transientMidFlowEntityKey = null;
  return {
    reason: 'ENTITY_SWITCHED',
    messageEs:
      'Cambiaste de empresa/RUT. Se limpió todo el estado transitorio de reautenticación y confirmación; revisa la empresa activa antes de confirmar.',
  };
}

export function clearTransientApprovalState(
  notice: ApprovalInvalidationNotice | null,
): ApprovalFlowState {
  return {
    stage: 'idle',
    entityKey: null,
    itemRef: null,
    obligationId: null,
    preview: null,
    challenge: null,
    idempotencyKey: null,
    confirmInFlight: false,
    receipt: null,
    invalidationNotice: notice,
  };
}

export function canOpenApprovalPreview(state: ApprovalFlowState): boolean {
  return !state.confirmInFlight;
}

export function reduceApprovalFlow(
  state: ApprovalFlowState,
  action: ApprovalFlowAction,
): ApprovalFlowState {
  switch (action.type) {
    case 'OPEN_PREVIEW':
      if (state.confirmInFlight) {
        return state;
      }
      return {
        stage: 'loading_preview',
        entityKey: action.entityKey,
        itemRef: action.itemRef,
        obligationId: action.obligationId,
        preview: null,
        challenge: null,
        idempotencyKey: null,
        confirmInFlight: false,
        receipt: null,
        invalidationNotice: null,
      };

    case 'PREVIEW_LOADED': {
      if (
        state.stage !== 'loading_preview' ||
        state.entityKey !== action.entityKey ||
        state.obligationId !== action.obligationId
      ) {
        return state;
      }
      const previewEntityKey = makeEntityKey(
        action.preview.snapshot.company.tenantId,
        action.preview.snapshot.company.legalEntityId,
      );
      if (previewEntityKey !== state.entityKey) {
        return clearTransientApprovalState({
          reason: 'ENTITY_SWITCHED',
          messageEs:
            'El contexto de empresa cambió mientras se cargaba la vista previa. Inicia una nueva revisión.',
        });
      }
      return {
        ...state,
        stage: 'preview',
        preview: action.preview,
        challenge: null,
        idempotencyKey: null,
        receipt: null,
        invalidationNotice: null,
      };
    }

    case 'PREVIEW_FAILED':
      if (state.stage !== 'loading_preview' || state.confirmInFlight) {
        return state;
      }
      return clearTransientApprovalState({
        reason: 'ACCOUNT_OR_EVIDENCE_CHANGED',
        messageEs: action.messageEs,
      });

    case 'START_REAUTH': {
      if (state.stage !== 'preview' || !state.preview) return state;
      if (!state.preview.canConfirm || !state.preview.approvable) return state;
      return {
        ...state,
        stage: 'reauth',
        challenge: null,
        idempotencyKey: null,
        receipt: null,
      };
    }

    case 'REAUTH_VERIFIED': {
      if (
        state.stage !== 'reauth' ||
        !state.preview ||
        state.entityKey !== action.entityKey ||
        action.challenge.revisionId !== state.preview.revisionId
      ) {
        return clearTransientApprovalState({
          reason: 'ACCOUNT_OR_EVIDENCE_CHANGED',
          messageEs:
            'El desafío recibido no corresponde a la revisión activa. Se limpió el estado transitorio; vuelve a revisar.',
        });
      }
      return {
        ...state,
        stage: 'confirm',
        challenge: action.challenge,
        idempotencyKey: action.idempotencyKey,
        confirmInFlight: false,
        receipt: null,
      };
    }

    case 'CONFIRM_STARTED': {
      if (state.stage !== 'confirm' || !state.challenge || state.confirmInFlight) {
        return state;
      }
      return {
        ...state,
        confirmInFlight: true,
      };
    }

    case 'CONFIRM_FAILED_RECOVERABLE': {
      if (!state.confirmInFlight) return state;
      return {
        ...state,
        confirmInFlight: false,
      };
    }

    case 'CONFIRM_SUCCEEDED': {
      if (
        state.stage !== 'confirm' ||
        !state.preview ||
        state.entityKey !== action.entityKey ||
        action.receipt.revisionId !== state.preview.revisionId ||
        action.receipt.status !== 'confirmed'
      ) {
        return clearTransientApprovalState({
          reason: 'ACCOUNT_OR_EVIDENCE_CHANGED',
          messageEs:
            'La respuesta de confirmación no coincidió con la revisión exacta esperada. Vuelve a revisar el estado actual.',
        });
      }
      return {
        ...state,
        stage: 'receipt',
        challenge: null,
        idempotencyKey: null,
        confirmInFlight: false,
        receipt: action.receipt,
        invalidationNotice: null,
      };
    }

    case 'INVALIDATE':
      return clearTransientApprovalState({
        reason: action.reason,
        messageEs: action.messageEs,
      });

    case 'CHECK_CHALLENGE_EXPIRY': {
      // Never wipe an in-flight confirmation request; let the authoritative server response reconcile.
      if (state.stage !== 'confirm' || !state.challenge || state.confirmInFlight) return state;
      const expiresMs = Date.parse(state.challenge.expiresAt);
      if (!Number.isFinite(expiresMs) || action.nowMs >= expiresMs) {
        return clearTransientApprovalState({
          reason: 'CHALLENGE_EXPIRED',
          messageEs:
            'El desafío de reautenticación expiró. Se limpió el estado transitorio y no se registró ninguna decisión; inicia una nueva revisión.',
        });
      }
      return state;
    }

    case 'SYNC_WITH_SUMMARY': {
      if (state.stage === 'idle') return state;
      const summaryEntityKey = makeEntityKey(
        action.summary.entityScope.tenantId,
        action.summary.entityScope.legalEntityId,
      );
      if (state.entityKey && summaryEntityKey !== state.entityKey) {
        if (state.stage === 'receipt') {
          return INITIAL_APPROVAL_FLOW_STATE;
        }
        return clearTransientApprovalState({
          reason: 'ENTITY_SWITCHED',
          messageEs:
            'Cambiaste de empresa/RUT. Se limpió todo el estado transitorio de reautenticación y confirmación; revisa la empresa activa antes de confirmar.',
        });
      }
      if (
        state.stage === 'receipt' ||
        state.confirmInFlight ||
        !state.preview ||
        !state.obligationId
      ) {
        return state;
      }
      const matchingItem = action.summary.items.find(
        (it) => it.obligationId === state.obligationId,
      );
      if (!matchingItem) {
        return clearTransientApprovalState({
          reason: 'ACCOUNT_OR_EVIDENCE_CHANGED',
          messageEs:
            'El documento dejó de figurar como pendiente para aprobación. Se limpió el estado transitorio; requiere una nueva revisión.',
        });
      }
      const revChanged =
        matchingItem.confirmationCircuit.requiredRevisionId !== null &&
        matchingItem.confirmationCircuit.requiredRevisionId !== state.preview.revisionId;
      if (
        revChanged ||
        matchingItem.isStale ||
        matchingItem.isExpired ||
        !matchingItem.confirmationCircuit.canConfirm
      ) {
        return clearTransientApprovalState({
          reason: 'ACCOUNT_OR_EVIDENCE_CHANGED',
          messageEs:
            'Cambió la cuenta verificada, la evidencia o la vigencia del documento. Se limpió el estado transitorio; inicia una nueva vista previa.',
        });
      }
      return state;
    }

    case 'CANCEL':
      return clearTransientApprovalState({
        reason: 'CANCELLED',
        messageEs: 'Revisión cancelada. No se registró ninguna decisión.',
      });

    case 'CLOSE_RECEIPT':
      return INITIAL_APPROVAL_FLOW_STATE;
  }
}

const CHALLENGE_EXPIRED_CODES = new Set([
  'STEP_UP_AUTH_EXPIRED',
  'STEP_UP_AUTH_FUTURE',
  'STEP_UP_AUTH_REPLAYED',
  'STEP_UP_AUTH_REQUIRED',
]);

const ACCOUNT_OR_EVIDENCE_CHANGED_CODES = new Set([
  'STALE_REVISION_CONFLICT',
  'STALE_ASSESSMENT_CAS',
  'STEP_UP_AUTH_MISMATCH',
  'ACCOUNT_REVOKED',
  'ACCOUNT_SUPERSEDED',
  'ACCOUNT_UNVERIFIED',
  'ACCOUNT_MISSING',
  'PAYEE_MISSING',
  'PAYEE_EXPIRED',
  'ISSUER_MISMATCH',
  'CESSION_DETECTED',
  'CESSION_EVIDENCE_UNASSESSED',
  'APPROVAL_REQUIRES_FRESH_CLEAN',
  'DUPLICATE_OBLIGATION',
  'CLAIM_WINDOW_BLOCKING',
  'UNLINKED_CREDIT_NOTE',
  'AMBIGUOUS_BANK_PAYMENT',
  'BANK_STATEMENT_PARTIAL',
  'RCV_SNAPSHOT_PARTIAL',
  'ALREADY_PAID',
  'PARTIAL_PAYMENT',
  'NO_BALANCE',
  'DOCUMENT_NOT_PAYABLE',
  'PERMISSION_REVOKED',
  'PERMISSION_EXPIRED',
  'PERMISSION_MISMATCH',
]);

export function classifyServerApprovalError(
  errorCode: string | null | undefined,
): ApprovalInvalidationNotice | null {
  if (!errorCode) return null;
  if (errorCode === 'REVISION_ALREADY_CONFIRMED' || errorCode === 'DUPLICATE_IDEMPOTENCY_KEY') {
    return {
      reason: 'REVISION_ALREADY_CONFIRMED',
      messageEs:
        'Esta revisión ya fue confirmada previamente. Se limpió el estado transitorio para evitar duplicados.',
    };
  }
  if (CHALLENGE_EXPIRED_CODES.has(errorCode)) {
    return {
      reason: 'CHALLENGE_EXPIRED',
      messageEs:
        'El desafío de reautenticación expiró o dejó de ser válido. Se limpió el estado transitorio; inicia una nueva revisión.',
    };
  }
  if (ACCOUNT_OR_EVIDENCE_CHANGED_CODES.has(errorCode)) {
    return {
      reason: 'ACCOUNT_OR_EVIDENCE_CHANGED',
      messageEs:
        'Cambió la cuenta verificada, la evidencia o la revisión del documento antes de confirmar. Se limpió el estado transitorio y no se registró ninguna aprobación; requiere una nueva revisión.',
    };
  }
  return null;
}

const ACCOUNT_TYPE_LABELS: Record<ApprovalSnapshotAccount['accountType'], string> = {
  checking: 'Cuenta corriente',
  sight: 'Cuenta vista',
  savings: 'Cuenta de ahorro',
};

const ACCOUNT_STATUS_LABELS: Record<ApprovalSnapshotAccount['status'], string> = {
  verified: 'Verificada',
  pending_verification: 'Pendiente de verificación',
  revoked: 'Revocada',
  superseded: 'Reemplazada',
};

const VERIFICATION_CHANNEL_LABELS: Record<string, string> = {
  known_callback: 'Llamada de verificación',
  verified_email_domain: 'Correo corporativo verificado',
  signed_bank_certificate: 'Certificado bancario firmado',
  in_person_validation: 'Validación presencial',
  micro_deposit: 'Micro-depósito',
};

/**
 * Formats a strictly bounded, masked reference for a verified destination account.
 * NEVER outputs full/raw account numbers.
 */
export function formatBoundedAccountReference(account: ApprovalSnapshotAccount | null): string {
  if (!account) {
    return 'Sin cuenta bancaria verificada registrada';
  }
  const typeLabel = ACCOUNT_TYPE_LABELS[account.accountType];
  const statusLabel = ACCOUNT_STATUS_LABELS[account.status];
  const channelLabel = account.verificationChannel
    ? VERIFICATION_CHANNEL_LABELS[account.verificationChannel] ?? account.verificationChannel
    : 'Sin canal verificado';
  const shortFp = account.accountFingerprintSha256.slice(0, 12);
  return `Banco ${account.bankCode} · ${typeLabel} ••••${account.accountLast4} · ${statusLabel} (${channelLabel}) · Huella ${shortFp}…`;
}

const DOCUMENT_TYPE_LABELS: Record<string, string> = {
  dte_33: 'Factura electrónica (DTE 33)',
  dte_34: 'Factura exenta (DTE 34)',
  dte_61: 'Nota de crédito (DTE 61)',
  dte_56: 'Nota de débito (DTE 56)',
};

export function formatDocumentLabel(documentType: string, folio: string): string {
  const label = DOCUMENT_TYPE_LABELS[documentType] ?? documentType;
  return `${label} · Folio ${folio}`;
}

export const BLOCKER_LABELS_ES: Record<string, string> = {
  DEVICE_OFFLINE_OR_STALE_EVIDENCE: 'Equipo local desconectado o evidencia vencida',
  EVIDENCE_STALE_OR_EXPIRED: 'Evidencia desactualizada o vencida',
  APPROVAL_PREVIEW_REQUIRED: 'Requiere vista previa local con revisión exacta',
  APPROVAL_REQUIRES_FRESH_CLEAN: 'Requiere control de cesiones vigente (sin vencimiento)',
  ACCOUNT_MISSING: 'Falta cuenta bancaria de destino registrada',
  ACCOUNT_UNVERIFIED: 'Cuenta bancaria pendiente de verificación independiente',
  ACCOUNT_REVOKED: 'Cuenta bancaria revocada',
  PAYEE_MISSING: 'Falta registrar al beneficiario en el maestro de proveedores',
  PAYEE_EXPIRED: 'Verificación del beneficiario vencida',
  CESSION_DETECTED: 'Factura cedida a factoring',
  ROLE_CANNOT_APPROVE: 'Tu rol en esta empresa no incluye permiso de aprobación',
  LOCAL_CONFIRMATION_REQUIRED: 'La política exige completar la confirmación en el equipo local',
};

export function describeApprovalBlocker(code: string): string {
  return BLOCKER_LABELS_ES[code] ?? code;
}

export interface LocalConfirmationGuidance {
  readonly required: boolean;
  readonly reasonCode: string;
  readonly reasonEs: string;
  readonly steps: readonly string[];
}

const LOCAL_ONLY_BLOCKED_REASONS = new Set([
  'DEVICE_OFFLINE_OR_STALE_EVIDENCE',
  'EVIDENCE_STALE_OR_EXPIRED',
  'LOCAL_CONFIRMATION_REQUIRED',
  'APPROVAL_PREVIEW_REQUIRED',
  'APPROVAL_REQUIRES_FRESH_CLEAN',
  'ACCOUNT_MISSING',
  'ACCOUNT_UNVERIFIED',
  'ACCOUNT_REVOKED',
  'PAYEE_MISSING',
  'PAYEE_EXPIRED',
  'CONFIRMATION_NOT_READY',
]);

/**
 * Determines whether local-only confirmation policy guidance must be shown instead of
 * offering a remote approval action.
 */
export function resolveLocalConfirmationGuidance(input: {
  readonly entityName: string;
  readonly entityRut: string;
  readonly deviceState: AuthorizedMobileSummary['syncStatus']['deviceState'];
  readonly canApproveByRole: boolean;
  readonly item: AuthorizedMobilePendingItem;
}): LocalConfirmationGuidance | null {
  if (!input.canApproveByRole) {
    return null;
  }
  const reason = input.item.confirmationCircuit.blockedReason;
  const deviceRequiresLocal = input.deviceState === 'device_offline';
  const blockedRequiresLocal = reason !== null && LOCAL_ONLY_BLOCKED_REASONS.has(reason);

  if (input.item.confirmationCircuit.canConfirm && !deviceRequiresLocal) {
    return null;
  }
  if (!deviceRequiresLocal && !blockedRequiresLocal) {
    return null;
  }

  const effectiveCode =
    reason ??
    (input.deviceState === 'device_offline'
      ? 'DEVICE_OFFLINE_OR_STALE_EVIDENCE'
      : 'LOCAL_CONFIRMATION_REQUIRED');

  return {
    required: true,
    reasonCode: effectiveCode,
    reasonEs: describeApprovalBlocker(effectiveCode),
    steps: [
      `Abre tu estación local de Cotejo en la empresa ${input.entityName} (RUT ${input.entityRut}).`,
      'Actualiza los archivos oficiales vigentes (RCV, RPETC y cartola) o completa la verificación independiente de cuenta bancaria.',
      'Reabre la vista previa de esta factura para obtener la revisión exacta vigente, reautentícate y confirma allí. La firma bancaria permanece fuera de Cotejo.',
    ],
  };
}
