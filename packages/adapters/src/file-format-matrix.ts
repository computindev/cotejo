/**
 * Canonical, single-source-of-truth public file format compatibility matrix (Issue #79).
 *
 * Explicitly separates three independent dimensions for every entry:
 * 1. `recognizedFormat`: whether the sniffer recognizes the financial format structure.
 * 2. `controlSufficiency`: whether and for which deterministic control the format can supply
 *    sufficient evidence (never conflating `sii_rcv` / `bank_feed` coverage with RPETC `clean`).
 * 3. `pilotCorroboration` (`pilotStatus`): whether the format is corroborated against real
 *    authorized provider exports — MUST remain `uncorroborated_disabled` or
 *    `rejected_atomically` until private authorized corroboration is recorded.
 *
 * `docs/FILE-COVERAGE-COMPATIBILITY.md` embeds the exact table produced by
 * `renderFileFormatCompatibilityMarkdown()`, verified byte-for-byte offline by
 * `scripts/verify-file-format-matrix.mjs`.
 */

export const FILE_FORMAT_MAX_BYTES = 5 * 1024 * 1024;

export type FileFormatSourceBucket = 'sii_rcv' | 'sii_rpetc' | 'bank_feed' | 'rejected';

export type FileFormatControlSufficiency =
  | 'sufficient_for_cession_clean'
  | 'sufficient_for_source_control'
  | 'positive_evidence_only'
  | 'never_sufficient';

export type FileFormatPilotCorroboration = 'uncorroborated_disabled' | 'rejected_atomically';

export interface FileFormatCompatibilityEntry {
  id: string;
  sourceBucket: FileFormatSourceBucket;
  container: string;
  format: string;
  /** Whether the sniffer recognizes this financial format structure (vs unknown/unsupported container). */
  recognizedFormat: boolean;
  /** Exact sufficiency level for deterministic controls. */
  controlSufficiency: FileFormatControlSufficiency;
  /** Human-readable Spanish summary of which control (if any) this format satisfies. */
  controlSufficiencySummary: string;
  /** True ONLY when this format can satisfy Control #1 (`cl.sii.rpetc_cession`) `clean` coverage. */
  canEnableClean: boolean;
  /** Current pilot corroboration status (alias kept for backwards compatibility). */
  pilotStatus: FileFormatPilotCorroboration;
  /** Explicit pilot corroboration dimension (`uncorroborated_disabled` or `rejected_atomically`). */
  pilotCorroboration: FileFormatPilotCorroboration;
  maxBytes: number;
  notes: string;
}

export const FILE_FORMAT_COMPATIBILITY_MATRIX: readonly FileFormatCompatibilityEntry[] = [
  {
    id: 'sii_rcv_registro_csv',
    sourceBucket: 'sii_rcv',
    container: 'CSV (`;`, UTF-8 / Windows-1252)',
    format: 'SII RCV Compras REGISTRO CSV (con Tipo Doc o sufijo `_33`/`_34`/`_61`/`_56`)',
    recognizedFormat: true,
    controlSufficiency: 'sufficient_for_source_control',
    controlSufficiencySummary:
      'Suficiente para `sii_rcv` (duplicados y plazo 8d; nunca habilita `clean` de cesiones)',
    canEnableClean: false,
    pilotStatus: 'uncorroborated_disabled',
    pilotCorroboration: 'uncorroborated_disabled',
    maxBytes: FILE_FORMAT_MAX_BYTES,
    notes:
      'Solo sección `REGISTRO` sin `Fecha Reclamo` y sin warnings. Con nombre oficial `RCV_COMPRA_REGISTRO_<RUT>_<YYYYMM>.csv` acredita mes cubierto; filas descartadas degradan a `partial`.',
  },
  {
    id: 'sii_rcv_non_registro_or_claimed',
    sourceBucket: 'rejected',
    container: 'CSV (`RECLAMADO`, `PENDIENTE`, `NO_INCLUIR`)',
    format: 'SII RCV secciones no pagables o filas con Fecha Reclamo',
    recognizedFormat: true,
    controlSufficiency: 'never_sufficient',
    controlSufficiencySummary: 'Nunca suficiente (rechazo atómico `400`/`422`, 0 escrituras)',
    canEnableClean: false,
    pilotStatus: 'rejected_atomically',
    pilotCorroboration: 'rejected_atomically',
    maxBytes: FILE_FORMAT_MAX_BYTES,
    notes:
      'Descartado atómicamente (`RCV_NON_REGISTRO_SECTION` / `RCV_CLAIMED_INVOICES_NOT_PAYABLE`) con cero escrituras en BD.',
  },
  {
    id: 'sii_rcv_ventas_csv',
    sourceBucket: 'rejected',
    container: 'CSV (`RUT Cliente` sin `RUT Proveedor`)',
    format: 'SII Registro de Ventas CSV',
    recognizedFormat: true,
    controlSufficiency: 'never_sufficient',
    controlSufficiencySummary: 'Nunca suficiente (rechazo atómico `400`/`422`, 0 escrituras)',
    canEnableClean: false,
    pilotStatus: 'rejected_atomically',
    pilotCorroboration: 'rejected_atomically',
    maxBytes: FILE_FORMAT_MAX_BYTES,
    notes:
      'Detectado como Registro de Ventas (`RCV_VENTAS_NOT_SUPPORTED`). Descarte atómico con cero escrituras.',
  },
  {
    id: 'sii_rpetc_txt_deudor_unfiltered',
    sourceBucket: 'sii_rpetc',
    container: 'TXT (`;`, 18 columnas, UTF-8 / ISO-8859-1 / Windows-1252)',
    format: 'SII RPETC TXT Consulta de Cesiones en Período (`DATOS_CONSULTA` `DEUDOR` sin filtros)',
    recognizedFormat: true,
    controlSufficiency: 'sufficient_for_cession_clean',
    controlSufficiencySummary:
      'Suficiente para `sii_rpetc` (`clean` de cesiones solo si cumple §2: RUT, `DEUDOR`, sin filtros, contiguo y `<=24h`)',
    canEnableClean: true,
    pilotStatus: 'uncorroborated_disabled',
    pilotCorroboration: 'uncorroborated_disabled',
    maxBytes: FILE_FORMAT_MAX_BYTES,
    notes:
      'Exige `downloadedAt` atestiguado, RUT empresa, rol `DEUDOR`, layout oficial de 18 columnas y cero filtros parciales. Pendiente corroboración privada de descarga oficial y semántica de 0 filas.',
  },
  {
    id: 'sii_rpetc_filtered_or_other_role_or_xml',
    sourceBucket: 'sii_rpetc',
    container: 'TXT / CSV / XML',
    format: 'SII RPETC con filtros parciales / `CEDENTE` / `CESIONARIO` / sin `DATOS_CONSULTA` / XML AEC',
    recognizedFormat: true,
    controlSufficiency: 'positive_evidence_only',
    controlSufficiencySummary:
      'Solo evidencia positiva (en API bloquea cesiones detectadas como `partial`; nunca habilita `clean`)',
    canEnableClean: false,
    pilotStatus: 'uncorroborated_disabled',
    pilotCorroboration: 'uncorroborated_disabled',
    maxBytes: FILE_FORMAT_MAX_BYTES,
    notes:
      'Rechazado en carga guiada (`/api/uploads/*`); en `POST /api/ingest/rpetc` degrada a `partial` (`RPETC_QUERY_MISSING`, `RPETC_NOT_DEBTOR_QUERY`, `RPETC_PARTIAL_FILTER`, `RPETC_UNCONFIRMED_LAYOUT`).',
  },
  {
    id: 'bank_statement_csv_xlsx_ofx',
    sourceBucket: 'bank_feed',
    container: 'CSV (`;`, `,`, `\\t`) / XLSX (primera hoja) / OFX-QFX',
    format: 'Cartola bancaria chilena CSV / XLSX / OFX-QFX',
    recognizedFormat: true,
    controlSufficiency: 'sufficient_for_source_control',
    controlSufficiencySummary:
      'Suficiente para `bank_feed` (conciliación bancaria con `>=1` movimiento y 0 warnings; nunca habilita `clean` de cesiones)',
    canEnableClean: false,
    pilotStatus: 'uncorroborated_disabled',
    pilotCorroboration: 'uncorroborated_disabled',
    maxBytes: FILE_FORMAT_MAX_BYTES,
    notes:
      'Valida RUT titular (`422 UPLOAD_WRONG_ENTITY`), protege XLSX contra XXE/zip-bomb, deduplica solapamientos y acota período a días calendario en Chile (`America/Santiago`).',
  },
  {
    id: 'gzip_archive',
    sourceBucket: 'rejected',
    container: '`.gz` (magic bytes `1F 8B`)',
    format: 'Archivo comprimido GZIP',
    recognizedFormat: false,
    controlSufficiency: 'never_sufficient',
    controlSufficiencySummary: 'Nunca suficiente (rechazo atómico `422`, 0 escrituras)',
    canEnableClean: false,
    pilotStatus: 'rejected_atomically',
    pilotCorroboration: 'rejected_atomically',
    maxBytes: FILE_FORMAT_MAX_BYTES,
    notes: '`GZIP_NOT_SUPPORTED`: debe descomprimirse antes de subir. Cero escrituras en BD.',
  },
  {
    id: 'unsupported_containers',
    sourceBucket: 'rejected',
    container: '`.pdf`, `.xls` (BIFF), `.html`, `.json`, binarios, >5 MiB o >50.000 filas',
    format: 'Contenedores no soportados o fuera de límites',
    recognizedFormat: false,
    controlSufficiency: 'never_sufficient',
    controlSufficiencySummary: 'Nunca suficiente (rechazo atómico `413`/`422`, 0 escrituras)',
    canEnableClean: false,
    pilotStatus: 'rejected_atomically',
    pilotCorroboration: 'rejected_atomically',
    maxBytes: FILE_FORMAT_MAX_BYTES,
    notes:
      '`PDF_NOT_SUPPORTED`, `XLS_LEGACY_NOT_SUPPORTED`, `HTML_NOT_SUPPORTED`, `JSON_NOT_SUPPORTED`, `EMPTY_FILE`, `FILE_TOO_LARGE`, `FILE_TOO_MANY_ROWS`, `UNRECOGNIZED_FORMAT`.',
  },
] as const;

export const FILE_FORMAT_MATRIX_START_MARKER = '<!-- BEGIN:FILE_FORMAT_COMPATIBILITY_MATRIX -->';
export const FILE_FORMAT_MATRIX_END_MARKER = '<!-- END:FILE_FORMAT_COMPATIBILITY_MATRIX -->';

const PILOT_LABEL: Record<FileFormatPilotCorroboration, string> = {
  uncorroborated_disabled: '**Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada',
  rejected_atomically: '**Rechazado atómicamente (`rejected_atomically`)**',
};

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * Renders the canonical GFM Markdown table from `FILE_FORMAT_COMPATIBILITY_MATRIX` so
 * `docs/FILE-COVERAGE-COMPATIBILITY.md` stays 100% synchronized with executable code.
 */
export function renderFileFormatCompatibilityMarkdown(
  matrix: readonly FileFormatCompatibilityEntry[] = FILE_FORMAT_COMPATIBILITY_MATRIX,
): string {
  const header =
    '| ID de formato | Fuente (`source`) | Contenedor / Extensión | Formato reconocido | Suficiencia para control | Corroboración para piloto | Criterio de validación / descarte |';
  const separator = '|---|---|---|---|---|---|---|';
  const rows = matrix.map((entry) => {
    const sourceLabel = entry.sourceBucket === 'rejected' ? '— (`rejected`)' : `\`${entry.sourceBucket}\``;
    const recognizedLabel = entry.recognizedFormat ? 'Sí (`recognized`)' : 'No (`unsupported`)';
    return [
      `\`${entry.id}\``,
      sourceLabel,
      escapeCell(entry.container),
      recognizedLabel,
      escapeCell(entry.controlSufficiencySummary),
      PILOT_LABEL[entry.pilotCorroboration],
      escapeCell(entry.notes),
    ]
      .map((cell) => ` ${cell} `)
      .join('|')
      .replace(/^/, '|')
      .replace(/$/, '|');
  });
  return [header, separator, ...rows].join('\n');
}

/**
 * Extracts the trimmed content between `FILE_FORMAT_MATRIX_START_MARKER` and
 * `FILE_FORMAT_MATRIX_END_MARKER` in a markdown document, or returns `null` if absent/malformed.
 */
export function extractFileFormatMatrixBlock(markdown: string): string | null {
  const startIdx = markdown.indexOf(FILE_FORMAT_MATRIX_START_MARKER);
  const endIdx = markdown.indexOf(FILE_FORMAT_MATRIX_END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return null;
  return markdown.slice(startIdx + FILE_FORMAT_MATRIX_START_MARKER.length, endIdx).trim();
}
