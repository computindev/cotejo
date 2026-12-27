import { normalizeFreeText, normalizeHeader } from './csv-utils.js';

/**
 * Chilean bank cartola profiles used by the file sniffer and the bank CSV parser.
 *
 * Profiles are deliberately conservative: a bank is identified by an explicit bank name in
 * the preamble / filename (strong signal) or by its distinctive column headers (weaker
 * signal). Every profile shares the generic header aliases understood by
 * `parseBankStatementCsv`; the profile adds known footer/summary row patterns so totals and
 * closing balances at the bottom of a real cartola do not degrade a clean file to `partial`.
 */

export type ChileanBankProfileId =
  | 'banco_chile'
  | 'santander'
  | 'bci'
  | 'bancoestado'
  | 'itau'
  | 'scotiabank'
  | 'generic_csv';

export interface ChileanBankProfile {
  id: ChileanBankProfileId;
  displayName: string;
  /** Regexes matched against normalized (lowercase, accent-free) preamble lines / filename. */
  nameHints: readonly RegExp[];
  /** Normalized header names that are distinctive for this bank's export. */
  distinctiveHeaders: readonly string[];
  /** Normalized header aliases (documentation + detection) for the core columns. */
  headerAliases: {
    date: readonly string[];
    description: readonly string[];
    cargo: readonly string[];
    abono: readonly string[];
    monto: readonly string[];
    folio: readonly string[];
    operationId: readonly string[];
    balance: readonly string[];
  };
  /** Patterns matched against the normalized leading text of footer / summary rows. */
  footerPatterns: readonly RegExp[];
  /** Preamble labels that typically precede the account holder RUT / account number. */
  accountHints: readonly string[];
}

const GENERIC_HEADER_ALIASES: ChileanBankProfile['headerAliases'] = {
  date: ['fecha', 'fecha_movimiento', 'fecha_contable', 'fecha_transaccion', 'fecha_operacion', 'date'],
  description: ['descripcion', 'glosa', 'detalle', 'concepto', 'memo', 'movimiento', 'descripcion_movimiento'],
  cargo: [
    'cargo',
    'cargos',
    'cargos_clp',
    'cargo_clp',
    'monto_cargo',
    'cheques_y_otros_cargos',
    'debito',
    'debitos',
    'egreso',
    'egresos',
    'giro',
    'giros',
    'retiro',
  ],
  abono: [
    'abono',
    'abonos',
    'abonos_clp',
    'abono_clp',
    'monto_abono',
    'depositos_y_abonos',
    'credito',
    'creditos',
    'ingreso',
    'ingresos',
    'deposito',
    'depositos',
  ],
  monto: ['monto', 'importe', 'valor', 'amount', 'monto_clp'],
  folio: ['folio', 'n_documento', 'nro_documento', 'num_documento', 'nro_doc', 'n_doc', 'documento', 'referencia'],
  operationId: ['n_operacion', 'nro_operacion', 'numero_operacion', 'id_transaccion', 'fitid'],
  balance: ['saldo', 'saldo_clp', 'saldo_diario', 'saldo_contable', 'saldo_disponible'],
};

/** Footer / summary rows that appear at the bottom (or top) of Chilean cartolas. */
const GENERIC_FOOTER_PATTERNS: readonly RegExp[] = [
  /^totales?\b/,
  /^sub\s?totales?\b/,
  /^total (de )?(cargos|abonos|debitos|creditos|giros|depositos|movimientos)\b/,
  /^saldo (inicial|final|anterior|disponible|contable|actual|al cierre|de cierre)\b/,
  /^resumen\b/,
  /^(cantidad|numero|n) de (movimientos|transacciones|cargos|abonos)\b/,
  /^fin (de|del) (cartola|informe|reporte)\b/,
  /^(retenciones|linea de credito|cupo)\b/,
];

const ACCOUNT_HINTS = ['rut', 'rut titular', 'rut empresa', 'cliente', 'titular', 'cuenta', 'cuenta corriente', 'n de cuenta'];

export const CHILEAN_BANK_PROFILES: Readonly<Record<ChileanBankProfileId, ChileanBankProfile>> = {
  banco_chile: {
    id: 'banco_chile',
    displayName: 'Banco de Chile / Edwards',
    nameHints: [/\bbanco de chile\b/, /\bbancochile\b/, /\bbanco edwards\b/, /\bbanchile\b/],
    distinctiveHeaders: ['canal_o_sucursal', 'cargos_clp', 'abonos_clp', 'saldo_clp'],
    headerAliases: GENERIC_HEADER_ALIASES,
    footerPatterns: [...GENERIC_FOOTER_PATTERNS, /^movimientos (no )?facturados\b/],
    accountHints: ACCOUNT_HINTS,
  },
  santander: {
    id: 'santander',
    displayName: 'Banco Santander Chile',
    nameHints: [/\bsantander\b/],
    distinctiveHeaders: ['monto_cargo', 'monto_abono', 'sucursal'],
    headerAliases: GENERIC_HEADER_ALIASES,
    footerPatterns: [...GENERIC_FOOTER_PATTERNS],
    accountHints: ACCOUNT_HINTS,
  },
  bci: {
    id: 'bci',
    displayName: 'Bci',
    nameHints: [/\bbci\b/, /\bbanco de credito e inversiones\b/, /\bbci empresas\b/],
    distinctiveHeaders: ['fecha_contable', 'n_operacion', 'oficina'],
    headerAliases: GENERIC_HEADER_ALIASES,
    footerPatterns: [...GENERIC_FOOTER_PATTERNS],
    accountHints: ACCOUNT_HINTS,
  },
  bancoestado: {
    id: 'bancoestado',
    displayName: 'BancoEstado',
    nameHints: [/\bbanco ?estado\b/, /\bcuenta ?rut\b/, /\bchequera electronica\b/],
    distinctiveHeaders: ['cheques_y_otros_cargos', 'depositos_y_abonos'],
    headerAliases: GENERIC_HEADER_ALIASES,
    footerPatterns: [...GENERIC_FOOTER_PATTERNS],
    accountHints: ACCOUNT_HINTS,
  },
  itau: {
    id: 'itau',
    displayName: 'Itaú Chile',
    nameHints: [/\bitau\b/, /\bcorpbanca\b/],
    distinctiveHeaders: ['cargo_clp', 'abono_clp'],
    headerAliases: GENERIC_HEADER_ALIASES,
    footerPatterns: [...GENERIC_FOOTER_PATTERNS],
    accountHints: ACCOUNT_HINTS,
  },
  scotiabank: {
    id: 'scotiabank',
    displayName: 'Scotiabank Chile',
    nameHints: [/\bscotiabank\b/, /\bscotia\b/, /\bbbva\b/],
    distinctiveHeaders: ['nro_doc', 'giros', 'depositos'],
    headerAliases: GENERIC_HEADER_ALIASES,
    footerPatterns: [...GENERIC_FOOTER_PATTERNS],
    accountHints: ACCOUNT_HINTS,
  },
  generic_csv: {
    id: 'generic_csv',
    displayName: 'Cartola CSV genérica',
    nameHints: [],
    distinctiveHeaders: [],
    headerAliases: GENERIC_HEADER_ALIASES,
    footerPatterns: GENERIC_FOOTER_PATTERNS,
    accountHints: ACCOUNT_HINTS,
  },
};

const BANK_PROFILE_ORDER: readonly ChileanBankProfileId[] = [
  'banco_chile',
  'santander',
  'bci',
  'bancoestado',
  'itau',
  'scotiabank',
];

export interface DetectedChileanBankProfile {
  profileId: ChileanBankProfileId;
  displayName: string;
  matchedSignals: string[];
}

/**
 * Detects the Chilean bank that produced a cartola from its header row and preamble lines
 * (lines before the header and/or the filename). A bank-name hint scores 3, each distinctive
 * header scores 1; the highest score >= 2 wins, otherwise `generic_csv`.
 */
export function detectChileanBankProfile(
  headers: readonly string[],
  preambleLines: readonly string[],
): DetectedChileanBankProfile {
  const normalizedHeaders = new Set(headers.map((h) => normalizeHeader(h)));
  const normalizedPreamble = preambleLines.map((l) =>
    normalizeFreeText(l.replace(/[_;,|]+/g, ' ')),
  );

  let best: { id: ChileanBankProfileId; score: number; signals: string[] } | null = null;
  for (const id of BANK_PROFILE_ORDER) {
    const profile = CHILEAN_BANK_PROFILES[id];
    const signals: string[] = [];
    let score = 0;
    for (const hint of profile.nameHints) {
      if (normalizedPreamble.some((line) => hint.test(line))) {
        signals.push(`preamble:${hint.source}`);
        score += 3;
        break;
      }
    }
    for (const header of profile.distinctiveHeaders) {
      if (normalizedHeaders.has(header)) {
        signals.push(`header:${header}`);
        score += 1;
      }
    }
    if (score >= 2 && (best === null || score > best.score)) {
      best = { id, score, signals };
    }
  }

  if (best) {
    return {
      profileId: best.id,
      displayName: CHILEAN_BANK_PROFILES[best.id].displayName,
      matchedSignals: best.signals,
    };
  }
  return {
    profileId: 'generic_csv',
    displayName: CHILEAN_BANK_PROFILES.generic_csv.displayName,
    matchedSignals: [],
  };
}

/**
 * True when a CSV row is a known cartola footer / summary row (e.g. `Total cargos`,
 * `Saldo final`, `Resumen`) for the given profile. Only the first non-empty text cells are
 * examined; callers must still verify the row has no parseable posting date.
 */
export function isKnownBankFooterRow(
  cells: readonly string[],
  profileId: ChileanBankProfileId = 'generic_csv',
): boolean {
  const patterns = CHILEAN_BANK_PROFILES[profileId].footerPatterns;
  const leading = cells
    .map((c) => normalizeFreeText(c.replace(/[:.]+$/g, '')))
    .filter((c) => c.length > 0 && !/^[-$()\d.,\s]+$/.test(c))
    .slice(0, 2);
  return leading.some((text) => patterns.some((p) => p.test(text)));
}
