/** How much one control's answer matters today. Pagos alone says whether an invoice can be paid. */
export const TONES = ['conflict', 'review', 'missing', 'ok', 'none'] as const;
export type Tone = (typeof TONES)[number];

export interface Reason {
  tone: Tone;
  label: string;
  explain: string;
}

type Reasons = Readonly<Record<string, Reason>>;

const EXPIRED: Reason = {
  tone: 'missing',
  label: 'La revisión venció',
  explain: 'Salió bien, pero sus archivos ya vencieron. Carga archivos nuevos para revisarla otra vez.',
};
const PURCHASES_MISSING: Reason = {
  tone: 'missing',
  label: 'Faltan las compras del SII',
  explain: 'Carga el Registro de Compras para poder revisarlas.',
};
const PURCHASES_PARTIAL: Reason = {
  tone: 'missing',
  label: 'Compras incompletas',
  explain: 'El último Registro de Compras no se leyó completo. Descárgalo de nuevo del SII y cárgalo.',
};
const PURCHASES_EXPIRED: Reason = {
  tone: 'missing',
  label: 'Compras vencidas',
  explain: 'El último Registro de Compras ya venció. Descarga uno nuevo del SII y cárgalo.',
};

export const CESSION_REASONS: Reasons = {
  CLEAN_EXPIRED: EXPIRED,
  LATE_CESSION_DETECTED: {
    tone: 'conflict',
    label: 'Cedida después de revisarla',
    explain: 'Antes no aparecía cedida y ahora sí. No le pagues al proveedor: el pago va al factoring. Si había una aprobación, quedó sin efecto.',
  },
  CESSION_DETECTED: {
    tone: 'conflict',
    label: 'Cedida a factoring',
    explain: 'No le pagues al proveedor: el pago va al factoring.',
  },
  CESSION_EVIDENCE_UNASSESSED: {
    tone: 'conflict',
    label: 'Llegó una cesión nueva',
    explain: 'No le pagues al proveedor. En el historial está el factoring que la recibió.',
  },
  NO_CESSION_WITH_COMPLETE_SNAPSHOT: {
    tone: 'ok',
    label: 'Sin cesiones',
    explain: 'Los archivos del SII cubren desde su emisión y no muestran ninguna cesión.',
  },
  RPETC_SNAPSHOT_MISSING: {
    tone: 'missing',
    label: 'Faltan las cesiones del SII',
    explain: 'En Cargar archivos verás qué meses pedir.',
  },
  RPETC_SNAPSHOT_INCOMPLETE: {
    tone: 'missing',
    label: 'Cesiones incompletas',
    explain: 'Un archivo de cesiones no se leyó completo o no se confirmó. Cárgalo de nuevo.',
  },
  RPETC_SNAPSHOT_STALE: {
    tone: 'missing',
    label: 'Cesiones vencidas',
    explain: 'Las cesiones valen 24 horas desde su descarga. Descárgalas de nuevo del SII.',
  },
  RPETC_PERIOD_NOT_COVERED: {
    tone: 'missing',
    label: 'Falta algún mes de cesiones',
    explain: 'Los archivos no cubren todos los días desde su emisión. En Cargar archivos verás qué meses faltan.',
  },
  DOCUMENT_TYPE_NOT_CEDIBLE: {
    tone: 'none',
    label: 'No se puede ceder',
    explain: 'Este tipo de documento no se puede ceder a un factoring.',
  },
};

export const RECONCILIATION_REASONS: Reasons = {
  CLEAN_EXPIRED: EXPIRED,
  DUPLICATE_PAYMENT_DETECTED: {
    tone: 'conflict',
    label: 'Posible pago doble',
    explain: 'La cartola muestra más de un pago que calza con la factura. No pagues otra vez.',
  },
  OVERPAYMENT_DETECTED: {
    tone: 'conflict',
    label: 'Pagaste de más',
    explain: 'Los pagos superan lo que había que pagar. Pide la diferencia al proveedor.',
  },
  OVERPAYMENT_IGNORING_CREDIT_NOTE: {
    tone: 'conflict',
    label: 'Pagaste sin descontar la nota de crédito',
    explain: 'Se pagó el total de la factura y no se descontó su nota de crédito. Pide la diferencia al proveedor.',
  },
  CREDIT_NOTE_INOPONIBLE_POST_CESSION: {
    tone: 'conflict',
    label: 'Nota de crédito posterior a la cesión',
    explain: 'No se puede descontar al factoring. Resuélvelo con el proveedor antes de pagar.',
  },
  CREDIT_NOTE_EXCEEDS_OBLIGATION: {
    tone: 'conflict',
    label: 'Notas de crédito por más que la factura',
    explain: 'Las notas vinculadas suman más que la factura. Revisa si corresponden.',
  },
  UNDERPAYMENT_OR_PARTIAL_PAYMENT: {
    tone: 'review',
    label: 'Pago parcial',
    explain: 'La cartola muestra un pago por menos del total. Confirma con el proveedor cuánto falta.',
  },
  // The control records this as an exception, but an invoice nobody paid yet is not a problem.
  PAYMENT_NOT_FOUND_IN_STATEMENT: {
    tone: 'none',
    label: 'Todavía sin pago',
    explain: 'Ningún pago de la cartola se asoció a estas facturas.',
  },
  BANK_SNAPSHOT_MISSING: {
    tone: 'missing',
    label: 'Falta la cartola',
    explain: 'Carga la cartola del banco para saber si ya se pagaron.',
  },
  BANK_SNAPSHOT_INCOMPLETE: {
    tone: 'missing',
    label: 'Cartola incompleta',
    explain: 'La última cartola está incompleta o sin confirmar. Puede haber pagos que no vemos.',
  },
  BANK_SNAPSHOT_EXPIRED: {
    tone: 'missing',
    label: 'Cartola vencida',
    explain: 'Puede haber pagos más nuevos. Descarga una cartola de hoy.',
  },
  RECONCILED_EXACT: { tone: 'ok', label: 'Pago exacto', explain: 'La cartola muestra un pago por el mismo monto.' },
  RECONCILED_WITH_PARTIAL_CREDIT_NOTE: {
    tone: 'ok',
    label: 'Pago exacto con nota de crédito',
    explain: 'El pago calza con la factura menos su nota de crédito.',
  },
  NON_PAYABLE_DOCUMENT_TYPE: {
    tone: 'none',
    label: 'Notas de crédito',
    explain: 'No se pagan. Vincúlalas a la factura que corrigen.',
  },
};

export const DUPLICATE_REASONS: Reasons = {
  CLEAN_EXPIRED: EXPIRED,
  ECONOMIC_DUPLICATE_CANDIDATE: {
    tone: 'conflict',
    label: 'Se parece a otra factura',
    explain: 'Mismo proveedor y monto, con pocos días de diferencia. Confirma con el proveedor si son dos compras antes de pagar.',
  },
  DOCUMENTARY_AMOUNT_MISMATCH: {
    tone: 'conflict',
    label: 'El mismo folio con dos montos',
    explain: 'Esta factura llegó en dos archivos con montos distintos. Compárala con el documento del proveedor.',
  },
  IDEMPOTENT_REINGESTION_CLEAN: {
    tone: 'ok',
    label: 'Cargada más de una vez',
    explain: 'Es la misma factura en varios archivos, con el mismo monto. Se cuenta una sola vez.',
  },
  REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT: {
    tone: 'ok',
    label: 'Reemplaza a una anulada',
    explain: 'La factura anterior se anuló con una nota de crédito.',
  },
  NO_DUPLICATE_DETECTED: { tone: 'ok', label: 'Sin duplicados', explain: 'Ninguna otra factura se le parece.' },
  RCV_SNAPSHOT_MISSING: PURCHASES_MISSING,
  RCV_SNAPSHOT_INCOMPLETE: PURCHASES_PARTIAL,
  RCV_SNAPSHOT_EXPIRED: PURCHASES_EXPIRED,
  NON_INVOICE_DOCUMENT_TYPE: {
    tone: 'none',
    label: 'Notas de crédito',
    explain: 'No se revisan como facturas duplicadas.',
  },
};

export const CLAIM_REASONS: Reasons = {
  CLEAN_EXPIRED: EXPIRED,
  CREDIT_NOTE_INOPONIBLE_LEY_19983: {
    tone: 'conflict',
    label: 'Nota de crédito que el factoring puede rechazar',
    explain: 'La factura ya está aceptada y cedida, así que el factoring puede cobrar el total. Resuélvelo con el proveedor antes de pagar (Ley 19.983).',
  },
  CLAIM_WINDOW_EXPIRING_URGENT: {
    tone: 'review',
    label: 'Por vencer',
    explain: 'Si algo está mal, reclámala en el SII antes de que termine el plazo. Después queda aceptada.',
  },
  CLAIM_WINDOW_EXPIRED: {
    tone: 'review',
    label: 'Plazo vencido sin revisar',
    explain: 'Pasaron los 8 días desde la última revisión. Revisa de nuevo para actualizar su estado.',
  },
  SII_RECEIPT_TIMESTAMP_MISSING: {
    tone: 'missing',
    label: 'Falta la fecha de recepción',
    explain: 'El archivo de compras no dice cuándo la recibió el SII. Sin esa fecha no podemos contar el plazo.',
  },
  RCV_SNAPSHOT_MISSING: PURCHASES_MISSING,
  RCV_SNAPSHOT_INCOMPLETE: PURCHASES_PARTIAL,
  RCV_SNAPSHOT_EXPIRED: PURCHASES_EXPIRED,
  WITHIN_8_DAY_CLAIM_WINDOW: { tone: 'ok', label: 'En plazo', explain: 'Todavía puedes reclamarlas en el SII.' },
  CLAIMED_WITHIN_8_DAYS: { tone: 'ok', label: 'Reclamada a tiempo', explain: 'El reclamo quedó registrado en el SII dentro del plazo.' },
  IRREVOCABLY_ACCEPTED_NO_CONFLICT: {
    tone: 'ok',
    label: 'Aceptada',
    explain: 'Pasaron los 8 días sin reclamo. Ya no se puede reclamar en el SII.',
  },
  NON_APPLICABLE_DOCUMENT_TYPE: {
    tone: 'none',
    label: 'Sin plazo de reclamo',
    explain: 'El plazo de 8 días es solo para facturas afectas.',
  },
};

/** An unknown answer is never good news. */
const UNCHECKED: Reason = { tone: 'missing', label: 'Sin revisar', explain: 'Falta revisarla con los archivos actuales.' };

export const describeReason = (reasons: Reasons, code: string): Reason => reasons[code] ?? UNCHECKED;

interface RecordedCheck {
  result: string;
  reasonCode: string;
  cleanValidUntil: string | null;
}

/** The ledger keeps the last answer as recorded; a clean one stops counting when its files expire. */
export function currentReason(recorded: RecordedCheck | null, now = Date.now()): string {
  if (!recorded) return 'NO_ASSESSMENT';
  const expired = recorded.result === 'clean' && !(recorded.cleanValidUntil && Date.parse(recorded.cleanValidUntil) > now);
  return expired ? 'CLEAN_EXPIRED' : recorded.reasonCode;
}

export interface LiveClaimWindowInput {
  documentType: string;
  daysRemaining: number | null;
  irrevocablyAccepted: boolean;
  isCeded: boolean;
  linkedCreditNoteCount: number;
  latestAssessment: RecordedCheck | null;
  live?: { result: string; reasonCode: string } | undefined;
}

/**
 * Days pass without a new persisted scan, so live deadline fields (`daysRemaining`,
 * `irrevocablyAccepted`) supersede a stale/clean recorded assessment when an invoice
 * enters the urgent claim window or its 8-day window has expired.
 */
export function deriveClaimWindowReason(
  item: LiveClaimWindowInput,
  thresholdDays = 2,
  now = Date.now(),
): string {
  if (item.live?.result === 'exception') return item.live.reasonCode;
  const recorded = currentReason(item.latestAssessment, now);
  if (item.documentType.toLowerCase() !== 'dte_33') return recorded;
  if (item.latestAssessment?.reasonCode === 'CLAIMED_WITHIN_8_DAYS') return recorded;

  // Live Ley 19.983 conflict on an accepted, ceded invoice with a linked credit note
  // takes precedence over any earlier recorded verdict (including CLAIM_WINDOW_EXPIRING_URGENT).
  if (item.irrevocablyAccepted && item.isCeded && item.linkedCreditNoteCount > 0) {
    return 'CREDIT_NOTE_INOPONIBLE_LEY_19983';
  }

  // Preserve non-time-dependent recorded exceptions.
  if (
    item.latestAssessment?.result === 'exception' &&
    item.latestAssessment.reasonCode !== 'CLAIM_WINDOW_EXPIRING_URGENT'
  ) {
    return recorded;
  }

  if (item.daysRemaining !== null) {
    if (item.daysRemaining <= 0) {
      if (
        item.irrevocablyAccepted &&
        item.latestAssessment?.reasonCode === 'IRREVOCABLY_ACCEPTED_NO_CONFLICT'
      ) {
        return recorded;
      }
      return 'CLAIM_WINDOW_EXPIRED';
    }
    if (!item.irrevocablyAccepted && item.daysRemaining <= thresholdDays) {
      return 'CLAIM_WINDOW_EXPIRING_URGENT';
    }
  }

  if (item.latestAssessment?.reasonCode === 'CLAIM_WINDOW_EXPIRING_URGENT') {
    if (item.irrevocablyAccepted) return 'CLAIM_WINDOW_EXPIRED';
    // Never synthesize an `ok` verdict from a prior exception without a fresh scan.
    if (item.daysRemaining !== null && item.daysRemaining > thresholdDays) {
      return 'NO_ASSESSMENT';
    }
  }

  return recorded;
}
