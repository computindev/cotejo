import { ApiError, type DecisionAction } from './api';
import type {
  BankCoverage,
  Coverage,
  ReadinessCheck,
  ReadinessControl,
  ReadinessLight,
  ReadinessState,
  RpetcPeriod,
  SemaforoItem,
} from './cockpit-api';

/** Single es-CL dictionary: raw enums and error codes never reach the main screens. */

export const LIGHT_COPY: Record<ReadinessLight, { icon: string; label: string; hint: string }> = {
  verde: { icon: '🟢', label: 'Se pueden pagar', hint: 'Sin cesiones informadas ni conflictos' },
  amarillo: { icon: '🟡', label: 'Por revisar', hint: 'Falta información o una decisión' },
  rojo: { icon: '🔴', label: 'No pagar', hint: 'Hay un conflicto confirmado' },
  gris: { icon: '⚪', label: 'Sin pago pendiente', hint: 'Pagadas, en nómina o sin saldo' },
};

export const CONTROL_COPY: Record<ReadinessControl, string> = {
  cession: 'Cesión',
  creditNotes: 'N. crédito',
  bank: 'Banco',
  duplicate: 'Duplicado',
  approval: 'Aprobación',
};

export const CHECK_COPY: Record<ReadinessCheck, string> = {
  ok: 'Revisado',
  missing: 'Falta',
  review: 'Por revisar',
  conflict: 'No pagar',
};

/** This state depends on neither the cessions files nor complete statements: the rest may be ceded or already paid. */
const PARTIAL_PAYMENT =
  'La cartola muestra un pago por menos del total. Cotejo no aprueba el saldo. Antes de pagar la diferencia, revisa las cartolas anteriores, porque puede haber otro pago, y confirma con el proveedor cuánto falta. Revisa también en el SII que la factura no esté cedida.';

export const STATE_COPY: Record<ReadinessState, { label: string; explain: string }> = {
  lista: { label: 'Lista para pagar', explain: 'Sin cesiones informadas y aprobada.' },
  por_aprobar: { label: 'Lista para aprobar', explain: 'No tiene problemas. Falta que alguien la apruebe.' },
  cedida: { label: 'Cedida a factoring', explain: 'No le pagues al proveedor: el pago va al factoring.' },
  duplicada: { label: 'Posible pago doble', explain: 'Parece duplicada o ya pagada una vez.' },
  nota_credito: {
    label: 'Nota de crédito en conflicto',
    explain: 'La nota de crédito es posterior a la cesión y no se puede descontar al factoring.',
  },
  sin_verificar: { label: 'Falta verificar', explain: 'Faltan archivos de cesiones del SII. En Cargar archivos verás qué meses pedir.' },
  vence_pronto: { label: 'Verificación por vencer', explain: 'La revisión de cesiones vence en menos de 2 horas.' },
  pago_parcial: { label: 'Pago parcial', explain: PARTIAL_PAYMENT },
  retenida: { label: 'Retenida', explain: 'La retuvo una persona o el plazo de reclamo del SII.' },
  pagada: { label: 'Pagada', explain: 'Ya aparece pagada en la cartola.' },
  en_nomina: { label: 'En nómina', explain: 'Ya salió en una nómina. Para volver a pagarla, apruébala de nuevo.' },
  sin_saldo: { label: 'Sin saldo', explain: 'Las notas de crédito cubren el total.' },
  no_aplica: { label: 'No se paga', explain: 'Es un documento que no genera un pago.' },
};

const AMBIGUOUS_PAYMENT =
  'Un pago de la cartola podría corresponder a esta factura. Revisa el comprobante antes de pagar.';

const UNLINKED_NOTE =
  'Este proveedor tiene una nota de crédito sin vincular. Vincúlala a su factura en Conciliación. Si no aparece la factura, carga las compras de ese mes.';

const PURCHASES_INCOMPLETE =
  'Puede faltar una nota de crédito en las compras del SII. En Pagos, cada factura dice qué falta.';

const PURCHASES_MONTH_MISSING =
  'Faltan las compras del SII de algún mes desde su emisión hasta hoy. En Cargar archivos verás cuáles.';

export function explainReadiness(readiness: SemaforoItem['readiness']): string {
  const { blockers, state, bankCoverage, purchasesCoverage, purchasesHold } = readiness;
  const holds = [
    ...(blockers.includes('AMBIGUOUS_BANK_PAYMENT') ? [AMBIGUOUS_PAYMENT] : []),
    ...(blockers.includes('UNLINKED_CREDIT_NOTE') ? [UNLINKED_NOTE] : []),
    ...(blockers.includes('PURCHASES_INCOMPLETE') && purchasesHold ? [purchasesHold] : []),
  ];
  if (holds.length > 0) return holds.join(' ');
  if (state !== 'sin_verificar') return STATE_COPY[state].explain;
  const parts = [
    ...(blockers.some((blocker) => blocker.startsWith('RPETC_')) ? [STATE_COPY[state].explain] : []),
    ...[bankCoverage, purchasesCoverage].flatMap((source) =>
      source && !source.covered ? [source.messageEs] : [],
    ),
  ];
  return parts.length > 0 ? parts.join(' ') : STATE_COPY[state].explain;
}

export const ACTION_COPY: Record<DecisionAction, string> = {
  approve_for_payment: 'Aprobar para pago',
  hold_payment: 'Retener el pago',
  redirect_to_cessionaire: 'Pagar al factoring',
  mark_duplicate: 'Marcar como duplicada',
  escalate: 'Escalar a otra persona',
};

/** Past tense, for links that were already answered. */
export const ACTION_DONE_COPY: Record<DecisionAction, string> = {
  approve_for_payment: 'Aprobada para pago',
  hold_payment: 'Pago retenido',
  redirect_to_cessionaire: 'Pago redirigido al factoring',
  mark_duplicate: 'Marcada como duplicada',
  escalate: 'Escalada',
};

export const SOURCE_COPY = {
  sii_rcv: 'Compras SII',
  sii_rpetc: 'Cesiones',
  bank_feed: 'Cartola',
} as const;

export const FILE_KIND_COPY: Record<string, string> = {
  sii_rcv_csv: 'Registro de Compras del SII',
  sii_rpetc_csv: 'Cesiones del SII (RPETC)',
  sii_rpetc_xml: 'Cesiones del SII (RPETC)',
  bank_csv: 'Cartola bancaria',
  bank_ofx: 'Cartola bancaria (OFX)',
  unsupported: 'Archivo no compatible',
  unknown: 'Archivo no reconocido',
};

const BLOCK_REASON_COPY: readonly [prefix: string, label: string][] = [
  ['ASSESSMENT_NOT_CLEAN:exception:LATE_CESSION_DETECTED', 'Cesión tardía detectada en el SII (RPETC). No le pagues al proveedor: el pago va al factoring.'],
  ['ASSESSMENT_NOT_CLEAN:exception:CESSION_REGISTERED_IN_RPETC', 'Factura cedida a factoring según RPETC del SII. No le pagues al proveedor.'],
  ['ASSESSMENT_NOT_CLEAN:exception:CESSION_DETECTED', 'Factura cedida a factoring según RPETC del SII. No le pagues al proveedor.'],
  ['ASSESSMENT_NOT_CLEAN:missing_evidence', 'Falta una verificación vigente de cesiones del SII (RPETC).'],
  ['ASSESSMENT_NOT_CLEAN', 'La verificación de cesiones no está limpia (excepción o evidencia incompleta).'],
  ['CLEAN_TTL_EXPIRED', 'La vigencia de la verificación de cesiones venció. Actualiza el archivo RPETC del SII.'],
  ['NO_ACTIVE_APPROVAL:superseded_by_recheck', 'La aprobación anterior quedó sin efecto tras una nueva verificación de evidencia.'],
  ['NO_ACTIVE_APPROVAL:revoked', 'La aprobación anterior fue revocada.'],
  ['NO_ACTIVE_APPROVAL', 'Falta una aprobación humana activa para pagar esta factura.'],
  ['APPROVAL_BINDING_INVALID', 'La aprobación vinculada perdió validez por cambio de evidencia, empresa o permisos.'],
  ['UNCERTAIN_BATCH_RECONCILIATION', 'Pertenece a una nómina previa cuya conciliación bancaria sigue pendiente.'],
  ['NO_ASSESSMENT', 'No tiene una evaluación determinística vigente.'],
  ['ALREADY_PAID', 'Ya está pagada según la cartola.'],
  ['ALREADY_SETTLED_AT_BANK_CONFIRMED', 'Ya quedó confirmada como pagada en el banco.'],
  ['POST_EXPORT_RECONCILIATION_REQUIRED', 'La nómina anterior quedó superada y exige conciliación antes de continuar.'],
  ['PARTIAL_PAYMENT', PARTIAL_PAYMENT],
  ['ALREADY_IN_PAYMENT_BATCH', 'Ya salió en una nómina.'],
  ['NET_PAYABLE_ZERO', 'No tiene saldo por pagar.'],
  ['UNASSESSED_RPETC_CESSION_EVIDENCE', 'Llegó una cesión nueva. No la pagues.'],
  ['DUPLICATE_OBLIGATION_BLOCKED', 'Parece duplicada.'],
  ['CLAIM_WINDOW_BLOCKED', 'Tiene un conflicto con el plazo de reclamo o una nota de crédito.'],
  ['RECONCILIATION_BLOCKED', 'La cartola muestra un posible pago doble.'],
  ['UNLINKED_CREDIT_NOTE', UNLINKED_NOTE],
  ['AMBIGUOUS_BANK_PAYMENT', AMBIGUOUS_PAYMENT],
  ['PURCHASES_INCOMPLETE', PURCHASES_INCOMPLETE],
  ['PURCHASES_MONTH_MISSING', PURCHASES_MONTH_MISSING],
  ['BANK_STATEMENT_PARTIAL', 'La cartola bancaria está incompleta o tiene advertencias de lectura.'],
  ['RCV_SNAPSHOT_PARTIAL', 'El archivo de compras tiene filas que no se pudieron leer.'],
  ['NET_PAYABLE_CHANGED', 'El monto neto por pagar cambió después de generar la nómina.'],
];

export function describeBlockReason(reason: string): string {
  return (
    BLOCK_REASON_COPY.find(([prefix]) => reason.startsWith(prefix))?.[1] ??
    'Le falta una verificación de cesiones vigente o una aprobación activa.'
  );
}

const ERROR_COPY: Record<string, string> = {
  UNAUTHENTICATED: 'Tu sesión terminó. Inicia sesión de nuevo.',
  INVALID_EMAIL_OR_PASSWORD: 'El correo o la contraseña no coinciden.',
  FORBIDDEN_ROLE: 'Tu rol no permite hacer esto. Pídeselo a alguien de finanzas.',
  STALE_ASSESSMENT_CAS: 'La información de esta factura cambió. Actualiza y revísala de nuevo.',
  APPROVAL_REQUIRES_FRESH_CLEAN: 'No se puede aprobar: falta una verificación de cesiones vigente.',
  APPROVAL_BLOCKED: 'No se puede aprobar esta factura porque tiene una retención pendiente.',
  DRAFT_NOT_APPROVABLE: 'Esta factura ya no se puede aprobar. Revisa su estado.',
  DRAFT_ALREADY_USED: 'Este enlace ya fue respondido.',
  DRAFT_TOKEN_EXPIRED: 'Este enlace venció. Pide uno nuevo.',
  INVALID_DRAFT: 'Este enlace no es válido. Pide uno nuevo.',
  INVALID_DRAFT_TOKEN_FORMAT: 'Este enlace está incompleto. Ábrelo de nuevo desde el mensaje original.',
  INVALID_DRAFT_TOKEN_SIGNATURE: 'Este enlace no es válido. Pide uno nuevo.',
  DRAFT_SCOPE_MISMATCH: 'Este enlace es de otra empresa.',
  OBLIGATION_NOT_FOUND: 'No encontramos esta factura en la empresa activa.',
  PAYLOAD_TOO_LARGE: 'El archivo es muy grande. El máximo es 5 MB.',
  UPLOAD_PREVIEW_MISMATCH: 'El archivo cambió después de revisarlo. Selecciónalo de nuevo.',
  UPLOAD_ENTITY_MISMATCH:
    'Cambiaste de empresa después de revisar el archivo. Selecciónalo de nuevo en la empresa correcta.',
  UPLOAD_COMPANY_CHANGED:
    'Cambiaste de empresa después de revisar el archivo. Selecciónalo de nuevo en la empresa correcta.',
  UNLINKED_CREDIT_NOTE: UNLINKED_NOTE,
  UPLOAD_WRONG_ENTITY: 'Este archivo es de otra empresa. No se cargó nada.',
  UPLOAD_NOT_SUPPORTED: 'No podemos cargar este archivo.',
  RPETC_DOWNLOAD_TIME_REQUIRED: 'Indica cuándo descargaste el archivo del SII.',
  RPETC_DOWNLOAD_TIME_IN_FUTURE: 'La fecha de descarga no puede estar en el futuro.',
  PAYMENT_BATCH_HASH_MISMATCH: 'No pudimos reconstruir esta nómina de forma idéntica, así que no se descargó.',
  ALREADY_EXPORTED_OBLIGATIONS: 'Una o más facturas ya salieron en otra nómina.',
  IDEMPOTENCY_CONFLICT: 'Esta nómina ya se generó con otras facturas. Actualiza e inténtalo de nuevo.',
  STALE_BATCH_REVISION:
    'La revisión de la nómina cambió mientras operabas. Actualizamos la vista para que revises la versión vigente.',
  BATCH_REVISION_MISMATCH:
    'La revisión devuelta por el servidor no coincide con la revisión confirmada. Operación detenida.',
  BATCH_REVISION_REQUIRES_NEW_APPROVAL:
    'Esta versión corregida exige una nueva aprobación humana explícita antes de descargar.',
  BATCH_PROPOSAL_SUPERSEDED:
    'Esta propuesta fue reemplazada por un cambio más reciente. Revisa la versión vigente.',
  BATCH_PROPOSAL_NOT_FOUND:
    'La propuesta de nómina ya no está disponible en la empresa activa. Actualiza la vista.',
  CAPABILITY_NOT_GRANTED:
    'Tus permisos vigentes no permiten aprobar o descargar nóminas en esta empresa.',
  MALFORMED_BATCH_RESPONSE:
    'La respuesta del servidor llegó incompleta o inválida. Por seguridad, no se aprobó ni descargó nada.',
  ACTIVE_ENTITY_MISMATCH:
    'La empresa activa cambió en otra pestaña o sesión. Actualiza para confirmar en qué RUT estás operando.',
  INVITATION_REVOKED:
    'Tu acceso a esta empresa fue revocado. Ya no se entrega información posterior de este RUT.',
  INVITATION_EXPIRED:
    'El plazo de tu invitación para esta empresa venció. Solicita una nueva invitación acotada.',
  FORBIDDEN_ENTITY_SCOPE:
    'Tu sesión ya no tiene acceso a la empresa seleccionada. Elige otra empresa vigente.',
  FORBIDDEN_TARGET_ENTITY_SCOPE:
    'No tienes permiso vigente en la empresa destino para replicar esta plantilla.',
  TEMPLATE_CONTAINS_ENTITY_DATA:
    'La plantilla contiene datos de una empresa (RUT, correos, credenciales o expedientes) y fue rechazada.',
};

export function describeError(err: unknown): string {
  const code = err instanceof ApiError ? err.code : '';
  return ERROR_COPY[code] ?? 'Algo salió mal. Inténtalo de nuevo en unos segundos.';
}

export function formatClp(amount: number): string {
  return `$${amount.toLocaleString('es-CL')}`;
}

export function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString('es-CL', {
    timeZone: 'America/Santiago',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/** `2026-11-30` -> `30-11-2026` */
export function formatDay(day: string): string {
  return day.split('-').reverse().join('-');
}

export interface SourceStatus {
  ok: boolean;
  text: string;
  /** When the first of these files expires; only while `ok`. */
  validUntil?: string;
}

const BANK_GAP_COPY: Record<string, string> = {
  BANK_STATEMENT_MISSING: 'falta subir',
  BANK_STATEMENT_INCOMPLETE: 'incompleta',
  BANK_STATEMENT_EXPIRED: 'vencida',
  BANK_PERIOD_NOT_COVERED: 'faltan días',
};

/** Each source depends on every day or month it must cover, not on its newest file. */
export function describeSource(
  source: keyof typeof SOURCE_COPY,
  coverage: Coverage,
  rpetcPeriods: readonly RpetcPeriod[],
  bank?: BankCoverage,
  purchasesHold?: string | null,
): SourceStatus {
  if (source === 'bank_feed' && bank) {
    return bank.covered
      ? {
          ok: true,
          text: `pagos revisados hasta el ${formatDay(bank.through)}, vigente hasta ${formatWhen(bank.validUntil)}`,
          validUntil: bank.validUntil,
        }
      : { ok: false, text: BANK_GAP_COPY[bank.gap] ?? 'falta subir' };
  }
  if (source === 'sii_rpetc' && rpetcPeriods.length > 0) {
    const missing = rpetcPeriods.filter((p) => !p.covered).length;
    if (missing > 0) {
      return { ok: false, text: missing === 1 ? 'falta 1 mes' : `faltan ${missing} meses` };
    }
    const firstToExpire = rpetcPeriods.flatMap((p) => p.validUntil ?? []).sort()[0];
    return firstToExpire
      ? { ok: true, text: `al día hasta ${formatWhen(firstToExpire)}`, validUntil: firstToExpire }
      : { ok: true, text: 'al día' };
  }
  if (source === 'sii_rcv' && purchasesHold) return { ok: false, text: 'incompleto' };
  if (source === 'sii_rcv' && coverage.purchases) {
    const { purchases } = coverage;
    return purchases.covered
      ? {
          ok: true,
          text: `al día hasta ${formatWhen(purchases.validUntil)}`,
          validUntil: purchases.validUntil,
        }
      : {
          ok: false,
          text:
            purchases.months.length === 1
              ? `falta ${purchases.monthsEs}`
              : `faltan ${purchases.months.length} meses`,
        };
  }
  const snapshot = coverage[source];
  if (!snapshot) return { ok: false, text: 'falta subir' };
  if (snapshot.status !== 'complete') return { ok: false, text: 'incompleto' };
  if (!snapshot.fresh) return { ok: false, text: 'vencido' };
  return {
    ok: true,
    text: `al día hasta ${formatWhen(snapshot.validUntil)}`,
    validUntil: snapshot.validUntil,
  };
}

export function invoiceCount(n: number): string {
  return n === 1 ? '1 factura' : `${n} facturas`;
}
