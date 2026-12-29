import { describe, expect, it } from 'vitest';
import { resolvePurchasesHold, type RcvReading, type UnreadCreditNote } from './purchases-hold.js';

const NOV = { section: 'REGISTRO', month: '202611', documentType: null };
const at = (n: number) => new Date(Date.UTC(2026, 11, n));
const file = (overrides: Partial<RcvReading> = {}): RcvReading => ({
  filename: 'compras.csv', contentSha256: 'a'.repeat(64), scope: NOV, notReadCount: 1, answered: false, creditNotes: [], ...overrides,
});
const complete = (overrides: Partial<RcvReading> = {}) => file({ contentSha256: 'b'.repeat(64), notReadCount: 0, ...overrides });
const note = (overrides: Partial<UnreadCreditNote> = {}): UnreadCreditNote => ({
  type: '61', row: 3, supplierRut: '76086428-5', supplierName: 'Austral SpA', folio: '45', amountClp: 300_000, ...overrides,
});
const hold = (readings: (RcvReading | null)[], loaded?: Date) =>
  resolvePurchasesHold(readings.map((reading, i) => ({ reading, recordedAt: at(i + 1) })), () => loaded);

describe('resolvePurchasesHold', () => {
  it.each<[string, (RcvReading | null)[], boolean]>([
    ['nothing loaded', [], false],
    ['a complete file', [complete()], false],
    ['unread rows', [file()], true],
    ['an unknown stored value', [null], true],
    ['the same file answered later', [file(), file({ answered: true })], false],
    ['the same file answered before', [file({ answered: true }), file()], true],
    ['another file answered', [file(), file({ answered: true, contentSha256: 'c'.repeat(64) })], true],
    ['the same month complete', [file(), complete()], false],
    ['the same month complete, but before', [complete(), file()], true],
    ['another month', [file(), complete({ scope: { ...NOV, month: '202612' } })], true],
    ['another section', [file(), complete({ scope: { ...NOV, section: 'NO_INCLUIR' } })], true],
    ['one type does not cover them all', [file(), complete({ scope: { ...NOV, documentType: '33' } })], true],
    ['all types cover one', [file({ scope: { ...NOV, documentType: '61' } }), complete()], false],
    ['no month in either name', [file({ scope: null }), complete({ scope: null })], true],
    ['an unsupported note, whatever comes later', [file({ creditNotes: [note({ type: '60' })] }), complete(), file({ answered: true })], true],
    ['a note whose folio was not read', [file({ creditNotes: [note({ folio: null })] }), complete()], false],
  ])('%s', (_name, readings, held) => {
    expect(hold(readings) !== null).toBe(held);
  });

  it('a readable note has to be in what was loaded later', () => {
    const readings = [file({ creditNotes: [note()] }), complete()];
    expect(hold(readings)).toMatch(/Falta la nota de crédito tipo 61 folio 45 de Austral SpA \(76086428-5\) por \$300\.000.*No pagues completas.*11-2026/);
    expect(hold(readings, at(1))).not.toBeNull();
    expect(hold(readings, at(2))).toBeNull();
    expect(hold([readings[0]!], at(2))).not.toBeNull();
  });

  it('says only the ways out that work', () => {
    expect(hold([file()])).toMatch(/compras de 11-2026.*o sube el mismo archivo/);
    expect(hold([file({ scope: null })])).toMatch(/sube el mismo archivo.*cargar otro archivo no lo resuelve/);
    const unsupported = hold([file({ creditNotes: [note({ type: '60' })] })]);
    expect(unsupported).toMatch(/tipo 60 folio 45.*todavía no puede aplicar.*cargar el mes de nuevo no lo resuelve/);
    expect(unsupported).not.toMatch(/descarga|responde|fuera de Cotejo|paga/i);
  });
});
