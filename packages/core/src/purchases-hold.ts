import { z } from 'zod';

/**
 * A purchases file that lost rows may have lost a credit note, and then an invoice would look payable
 * in full. Until that is settled, every open invoice of the company is held.
 */

/** Credit notes that Cotejo cannot apply yet. No later file and no answer releases them. */
export const UNSUPPORTED_CREDIT_NOTE_TYPES: ReadonlySet<string> = new Set(['60', '106', '112']);

export const UnreadCreditNoteSchema = z.object({
  type: z.enum(['60', '61', '106', '112']),
  row: z.number().int().positive(),
  /** Null when it could not be read. */
  supplierRut: z.string().max(12).nullable(),
  supplierName: z.string().max(100).nullable(),
  folio: z.string().max(20).nullable(),
  amountClp: z.number().int().nonnegative().nullable(),
});
export type UnreadCreditNote = z.infer<typeof UnreadCreditNoteSchema>;

/** Read from the original SII filename. A null type covers every type of that month. */
export const RcvScopeSchema = z.object({
  section: z.string().max(40),
  month: z.string().regex(/^\d{6}$/),
  documentType: z.string().max(3).nullable(),
});
export type RcvScope = z.infer<typeof RcvScopeSchema>;

export const MAX_STORED_CREDIT_NOTES = 100;

export const RcvReadingSchema = z.object({
  filename: z.string().max(255).nullable(),
  /** The same for a file and its pasted text. */
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  scope: RcvScopeSchema.nullable(),
  notReadCount: z.number().int().nonnegative(),
  /** "Ninguna de estas filas es una nota de crédito". */
  answered: z.boolean(),
  creditNotes: z.array(UnreadCreditNoteSchema).max(MAX_STORED_CREDIT_NOTES),
  /** Rows in the file, read or not. Files stored without it were never empty. */
  documentCount: z.number().int().nonnegative().optional(),
  /** When a person downloaded it from the SII. Without it, the file covers no month. */
  downloadedAt: z.string().datetime().optional(),
});
export type RcvReading = z.infer<typeof RcvReadingSchema>;

export interface RecordedRcvReading {
  recordedAt: Date;
  /** Null when the stored value has an unknown shape: it holds, because nobody knows what it lost. */
  reading: RcvReading | null;
}

/** When a `dte_61` of this supplier and folio was last loaded. */
export type CreditNoteLoadedAt = (supplierRut: string, folio: string) => Date | undefined;

function covers(file: RcvScope | null, held: RcvScope | null): boolean {
  return file !== null && held !== null && file.section === held.section && file.month === held.month &&
    (file.documentType === null || file.documentType === held.documentType);
}

const clp = (amount: number) => `$${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;

function nameNote({ type, row, supplierRut, supplierName, folio, amountClp }: UnreadCreditNote): string {
  const supplier = supplierName ? `${supplierName}${supplierRut ? ` (${supplierRut})` : ''}` : supplierRut;
  return [
    `la nota de crédito tipo ${type}`,
    folio ? `folio ${folio}` : `de la fila ${row}`,
    supplier ? `de ${supplier}` : '',
    amountClp === null ? '' : `por ${clp(amountClp)}`,
  ].filter(Boolean).join(' ');
}

function nameNotes(notes: readonly UnreadCreditNote[]): string {
  const more = notes.length - 3;
  return notes.slice(0, 3).map(nameNote).join('; ') + (more > 0 ? ` y ${more} más` : '');
}

function explain(reading: RcvReading, missing: readonly UnreadCreditNote[]): string {
  const { filename, scope, notReadCount } = reading;
  const file = filename ? `El archivo de compras ${filename}` : 'El archivo de compras que se pegó sin nombre';
  const unsupported = missing.filter((note) => UNSUPPORTED_CREDIT_NOTE_TYPES.has(note.type));
  if (unsupported.length > 0) {
    return `${file} trae ${nameNotes(unsupported)}. Cotejo todavía no puede aplicar este tipo de nota de crédito. Las facturas de la empresa quedan retenidas, y cargar el mes de nuevo no lo resuelve.`;
  }
  const month = scope && `${scope.month.slice(4)}-${scope.month.slice(0, 4)}`;
  const again = scope &&
    `descarga de nuevo desde el SII las compras de ${month}${scope.documentType ? ` (tipo ${scope.documentType})` : ''} y súbelas en Cargar archivos con su nombre original`;
  if (missing.length > 0) {
    return `Falta ${nameNotes(missing)}: Cotejo no pudo leerla en las compras. No pagues completas las facturas de ese proveedor hasta cargarla. Para liberar las facturas, ${again}. El archivo debe incluir esa nota.`;
  }
  const rows = notReadCount === 1 ? '1 parte que Cotejo no leyó' : `${notReadCount} partes que Cotejo no leyó`;
  const answer = 'sube el mismo archivo en Cargar archivos y responde si alguna es una nota de crédito';
  return again
    ? `${file} tiene ${rows} y puede faltar una nota de crédito. Para liberar las facturas, ${again}, o ${answer}.`
    : `${file} tiene ${rows} y puede faltar una nota de crédito. Para liberar las facturas, ${answer}. No se sabe de qué mes es, así que cargar otro archivo no lo resuelve.`;
}

/** Why the open invoices of the company are held, in Spanish, or null. Readings go from oldest to newest. */
export function resolvePurchasesHold(
  readings: readonly RecordedRcvReading[],
  loadedAt: CreditNoteLoadedAt,
): string | null {
  const messages = readings.flatMap(({ reading, recordedAt }, i) => {
    if (!reading) {
      return 'No pudimos leer el registro de una carga de compras, y puede faltar una nota de crédito. Las facturas quedan retenidas: pide ayuda a soporte.';
    }
    if (reading.notReadCount === 0 || reading.answered) return [];
    const later = readings.slice(i + 1).flatMap((r) => r.reading ?? []);
    const { creditNotes } = reading;
    if (!creditNotes.some((note) => UNSUPPORTED_CREDIT_NOTE_TYPES.has(note.type))) {
      const missing = creditNotes.filter(({ supplierRut, folio }) =>
        supplierRut !== null && folio !== null && !((loadedAt(supplierRut, folio)?.getTime() ?? 0) > recordedAt.getTime()));
      const reloaded = later.some((file) => file.notReadCount === 0 && covers(file.scope, reading.scope));
      if (reloaded && missing.length === 0) return [];
      if (creditNotes.length === 0 && later.some((file) => file.answered && file.contentSha256 === reading.contentSha256)) return [];
      if (reloaded) return explain(reading, missing);
    }
    return explain(reading, creditNotes);
  });
  const unique = [...new Set(messages)];
  return unique.length > 0 ? unique.join(' ') : null;
}
