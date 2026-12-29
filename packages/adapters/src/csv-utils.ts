/**
 * Shared CSV helpers for Chilean SII / bank exports (RFC-4180 quotes, header normalization).
 */

export function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** `"N° Operación"` -> `n_operacion`, `"Cargos (CLP)"` -> `cargos_clp`. */
export function normalizeHeader(h: string): string {
  return h
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/** Lowercase, accent-free, single-spaced text used for footer matching and synthetic IDs. */
export function normalizeFreeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectDelimiter(line: string): ';' | ',' {
  const semiCount = (line.match(/;/g) ?? []).length;
  const commaCount = (line.match(/,/g) ?? []).length;
  return semiCount >= commaCount && semiCount > 0 ? ';' : ',';
}

export function splitNonEmptyLines(content: string): string[] {
  return content
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** Something in the file that did not become a movement or a document. Nothing is left out without one of these. */
export interface BankRowNotRead {
  place: 'fila' | 'movimiento' | 'hoja';
  /** Line of the file, row of the sheet, or position of the OFX movement. */
  row: number;
  text: string;
  /** Plain Spanish, to follow "Fila 12: ". */
  reason: string;
  /** False only for obvious totals, balances and notes. A person has to say that the others are not payments. */
  needsAnswer: boolean;
}

export function describeNotRead({ place, row, reason }: BankRowNotRead): string {
  return `${place[0]!.toUpperCase()}${place.slice(1)} ${row}: ${reason}`;
}

export function notReadText(raw: string): string {
  const text = raw.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}
