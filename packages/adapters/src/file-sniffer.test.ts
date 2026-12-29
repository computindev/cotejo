import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeChileanText } from './decode-text.js';
import {
  XLSX_LIMITS,
  XlsxExtractionError,
  excelSerialToChileanDate,
  extractXlsxFirstSheetToCsv,
} from './xlsx-sheet-reader.js';
import {
  CHILEAN_BANK_PROFILES,
  detectChileanBankProfile,
  type ChileanBankProfileId,
} from './bank-profiles.js';
import {
  FILE_FORMAT_COMPATIBILITY_MATRIX,
  SNIFFER_LIMITS,
  detectBankStatementEntityMismatch,
  extractFileFormatMatrixBlock,
  renderFileFormatCompatibilityMarkdown,
  sniffFinancialFile,
} from './file-sniffer.js';
import { parseBankStatementCsv, parseBankStatementOfx } from './bank-statement-parser.js';
import { parseSiiRcvCsv } from './sii-rcv-parser.js';
import { computeRutDv } from './rut.js';
import { parseSiiRpetcCsv, parseSiiRpetcXml, rpetcQueryWindow } from './sii-rpetc-parser.js';

// ---------------------------------------------------------------------------
// Test fixtures: minimal ZIP / XLSX writer (stored + deflate) using node:zlib only.
// ---------------------------------------------------------------------------

interface ZipFixtureEntry {
  name: string;
  data: Uint8Array | string;
  method?: 0 | 8;
  /** Lie about the uncompressed size in both headers (zip-bomb fixtures). */
  declaredSize?: number;
}

function u16(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff];
}
function u32(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

function buildZip(entries: readonly ZipFixtureEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: number[][] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = typeof entry.data === 'string' ? new TextEncoder().encode(entry.data) : entry.data;
    const method = entry.method ?? 8;
    const payload = method === 8 ? new Uint8Array(zlib.deflateRawSync(raw)) : raw;
    const crc = zlib.crc32(raw) >>> 0;
    const size = entry.declaredSize ?? raw.length;
    const name = new TextEncoder().encode(entry.name);
    const local = new Uint8Array([
      ...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(method), ...u16(0), ...u16(0),
      ...u32(crc), ...u32(payload.length), ...u32(size), ...u16(name.length), ...u16(0),
      ...name,
    ]);
    central.push([
      ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(method), ...u16(0),
      ...u16(0), ...u32(crc), ...u32(payload.length), ...u32(size), ...u16(name.length),
      ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...name,
    ]);
    chunks.push(local, payload);
    offset += local.length + payload.length;
  }
  const cd = new Uint8Array(central.flat());
  const eocd = new Uint8Array([
    ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length),
    ...u32(cd.length), ...u32(offset), ...u16(0),
  ]);
  const total = new Uint8Array(offset + cd.length + eocd.length);
  let p = 0;
  for (const c of [...chunks, cd, eocd]) {
    total.set(c, p);
    p += c.length;
  }
  return total;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

type FixtureCell = string | number | { date: number } | null;

function buildXlsx(
  rows: readonly (readonly FixtureCell[])[],
  options: { sheetName?: string; method?: 0 | 8; sheetXmlOverride?: string; extraEntries?: ZipFixtureEntry[] } = {},
): Uint8Array {
  const shared: string[] = [];
  const sharedIdx = (s: string): number => {
    const i = shared.indexOf(s);
    if (i >= 0) return i;
    shared.push(s);
    return shared.length - 1;
  };
  const colName = (i: number): string => String.fromCharCode(65 + i);
  const rowXml = rows
    .map((row, r) => {
      const cells = row
        .map((cell, c) => {
          const ref = `${colName(c)}${r + 1}`;
          if (cell === null) return '';
          if (typeof cell === 'number') return `<c r="${ref}"><v>${cell}</v></c>`;
          if (typeof cell === 'object') return `<c r="${ref}" s="1"><v>${cell.date}</v></c>`;
          return `<c r="${ref}" t="s"><v>${sharedIdx(cell)}</v></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join('');
  const sheetXml =
    options.sheetXmlOverride ??
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;
  const sharedXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared
    .map((s) => `<si><t xml:space="preserve">${xmlEscape(s)}</t></si>`)
    .join('')}</sst>`;
  const method = options.method ?? 8;
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      method,
    },
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${options.sheetName ?? 'Movimientos'}" sheetId="1" r:id="rId1"/><sheet name="Otra" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      method,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      method,
    },
    {
      name: 'xl/styles.xml',
      data: '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy;@"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>',
      method,
    },
    { name: 'xl/sharedStrings.xml', data: sharedXml, method },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml, method },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>NO</t></is></c></row></sheetData></worksheet>',
      method,
    },
    ...(options.extraEntries ?? []),
  ]);
}

/** Excel serial for a calendar date (1900 system). */
function serial(y: number, m: number, d: number): number {
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000);
}

function validRut(body: string): string {
  return `${body}-${computeRutDv(body)}`;
}

const EXPECTED_ENTITY_RUT = validRut('76086428'); // 76086428-5
const OTHER_COMPANY_RUT = validRut('77111222');

function latin1Bytes(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'latin1'));
}

// ---------------------------------------------------------------------------
// 1. Encoding
// ---------------------------------------------------------------------------

describe('decodeChileanText — UTF-8 / BOM / UTF-16 / Windows-1252 without mojibake', () => {
  it('decodes strict UTF-8, UTF-8 BOM, UTF-16LE/BE BOM and falls back to Windows-1252', () => {
    const sample = 'Descripción;Razón Social;Cesión €';
    expect(decodeChileanText(new TextEncoder().encode(sample))).toEqual({
      text: sample,
      encoding: 'utf-8',
      hadReplacementChars: false,
    });

    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(sample)]);
    expect(decodeChileanText(bom)).toMatchObject({ text: sample, encoding: 'utf-8-bom' });

    const le = new Uint8Array([0xff, 0xfe, ...Buffer.from(sample, 'utf16le')]);
    expect(decodeChileanText(le)).toMatchObject({ text: sample, encoding: 'utf-16le' });

    const leBody = Buffer.from(sample, 'utf16le');
    const beBody = new Uint8Array(leBody.length);
    for (let i = 0; i < leBody.length; i += 2) {
      beBody[i] = leBody[i + 1]!;
      beBody[i + 1] = leBody[i]!;
    }
    expect(decodeChileanText(new Uint8Array([0xfe, 0xff, ...beBody]))).toMatchObject({
      text: sample,
      encoding: 'utf-16be',
    });

    // Windows-1252: ó = 0xF3, € = 0x80 (not representable in latin1, so set the byte directly).
    const cp1252 = latin1Bytes('Descripción;Razón Social;Cesión X');
    cp1252[cp1252.length - 1] = 0x80;
    expect(decodeChileanText(cp1252)).toEqual({
      text: sample,
      encoding: 'windows-1252',
      hadReplacementChars: false,
    });
  });

  it('sniffs a Windows-1252 bank cartola into a clean bank_csv with intact accents', () => {
    const csv = [
      'Cartola Cuenta Corriente Banco Santander',
      'Fecha;Descripción;Cargo;Abono',
      '03/11/2026;Pago Razón Social Logística Austral F-5050;8.900.000;',
      '04/11/2026;Depósito cliente Ñuñoa;;1.200.000',
    ].join('\r\n');
    const bytes = latin1Bytes(csv);
    const res = sniffFinancialFile({ filename: 'cartola.csv', bytes });
    expect(res.kind).toBe('bank_csv');
    expect(res.encoding).toBe('windows-1252');
    expect(res.bankProfileId).toBe('santander');
    expect(res.recordCount).toBe(2);
    expect(res.warnings).toEqual([]);
    expect(res.willDowngradeToPartial).toBe(false);
    expect(res.decodedText).toContain('Razón Social Logística');
    expect(res.sampleRows[1]).toMatchObject({ description: 'Depósito cliente Ñuñoa', direction: 'inflow' });
    expect(res.payloadSha256).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
  });
});

// ---------------------------------------------------------------------------
// 2. XLSX extraction + security caps
// ---------------------------------------------------------------------------

describe('extractXlsxFirstSheetToCsv — zero-dep OOXML reader with fail-closed caps', () => {
  const bankRows: FixtureCell[][] = [
    ['Banco de Chile - Cartola Histórica'],
    ['Fecha', 'Descripción', 'Cargos (CLP)', 'Abonos (CLP)', 'Saldo (CLP)'],
    [{ date: serial(2026, 11, 3) }, 'TEF Logística; Austral "SpA" F-5050', 8900000, null, 1000000],
    [{ date: serial(2026, 11, 4) }, 'Abono cliente', null, 12000000, 13000000],
    ['Total cargos', null, 8900000],
  ];

  it('extracts the first sheet (tab order, via rels) with shared strings, date styles and CSV quoting', () => {
    for (const method of [8, 0] as const) {
      const xlsx = buildXlsx(bankRows, { method });
      const res = extractXlsxFirstSheetToCsv(xlsx);
      expect(res.sheetName).toBe('Movimientos');
      expect(res.rowCount).toBe(5);
      expect(res.warnings).toEqual([]);
      expect(res.csv.split('\n')).toEqual([
        'Banco de Chile - Cartola Histórica',
        'Fecha;Descripción;Cargos (CLP);Abonos (CLP);Saldo (CLP)',
        '03/11/2026;"TEF Logística; Austral ""SpA"" F-5050";8900000;;1000000',
        '04/11/2026;Abono cliente;;12000000;13000000',
        'Total cargos;;8900000',
      ]);
    }
  });

  it('converts Excel serial dates including the 1900 leap-year bug and time fractions', () => {
    expect(excelSerialToChileanDate(serial(2026, 11, 3))).toBe('03/11/2026');
    expect(excelSerialToChileanDate(59)).toBe('28/02/1900');
    expect(excelSerialToChileanDate(61)).toBe('01/03/1900');
    expect(excelSerialToChileanDate(serial(2026, 1, 15) + 0.5)).toBe('15/01/2026 12:00:00');
  });

  it('sniffs an .xlsx cartola end-to-end into bank_csv (Banco de Chile profile, footer skipped)', () => {
    const xlsx = buildXlsx(bankRows);
    const res = sniffFinancialFile({ filename: 'cartola.xlsx', bytes: xlsx });
    expect(res.kind).toBe('bank_csv');
    expect(res.container).toBe('xlsx');
    expect(res.xlsxSheetName).toBe('Movimientos');
    expect(res.bankProfileId).toBe('banco_chile');
    expect(res.recordCount).toBe(2);
    // Case H: the second sheet is never ignored. It may be another account.
    expect(res.warnings).toEqual(['Hoja 2: Cotejo solo lee la primera hoja']);
    expect(res.bank!.notRead[0]).toMatchObject({ place: 'hoja', row: 2, text: 'Otra (1 fila): NO', needsAnswer: true });
    expect(res.willDowngradeToPartial).toBe(true);
    expect(res.sampleRows[0]).toMatchObject({ amountClp: 8900000, referenceFolio: '5050', direction: 'outflow' });
  });

  it('rejects XXE (DOCTYPE / ENTITY) XML parts', () => {
    const xxeSheet =
      '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row></sheetData></worksheet>';
    const xlsx = buildXlsx([], { sheetXmlOverride: xxeSheet });
    expect(() => extractXlsxFirstSheetToCsv(xlsx)).toThrow(/XLSX_XXE_REJECTED/);

    const res = sniffFinancialFile({ filename: 'evil.xlsx', bytes: xlsx });
    expect(res.kind).toBe('unsupported');
    expect(res.reasonCode).toBe('XLSX_UNREADABLE');
    expect(res.guidance).toContain('XLSX_XXE_REJECTED');
    expect(res.willDowngradeToPartial).toBe(true);
  });

  it('rejects oversized archives, declared and actual zip bombs, too many entries and too many rows', () => {
    const tooBig = new Uint8Array(XLSX_LIMITS.maxCompressedBytes + 1);
    tooBig.set([0x50, 0x4b, 0x03, 0x04]);
    expect(() => extractXlsxFirstSheetToCsv(tooBig)).toThrow(/XLSX_TOO_LARGE/);
    expect(sniffFinancialFile({ bytes: tooBig })).toMatchObject({
      kind: 'unsupported',
      reasonCode: 'FILE_TOO_LARGE',
    });

    // Declared bomb: central directory claims 30 MiB uncompressed.
    const declaredBomb = buildZip([
      { name: 'xl/worksheets/sheet1.xml', data: '<worksheet/>', declaredSize: 30 * 1024 * 1024 },
    ]);
    expect(() => extractXlsxFirstSheetToCsv(declaredBomb)).toThrow(/XLSX_UNCOMPRESSED_LIMIT/);

    // Lying bomb: declares 100 bytes but inflates to 21 MiB of zeros.
    const lyingBomb = buildZip([
      { name: 'xl/worksheets/sheet1.xml', data: new Uint8Array(21 * 1024 * 1024), declaredSize: 100 },
    ]);
    expect(lyingBomb.length).toBeLessThan(XLSX_LIMITS.maxCompressedBytes);
    let bombError: unknown;
    try {
      extractXlsxFirstSheetToCsv(lyingBomb);
    } catch (err) {
      bombError = err;
    }
    expect(bombError).toBeInstanceOf(XlsxExtractionError);
    expect((bombError as XlsxExtractionError).code).toBe('XLSX_UNCOMPRESSED_LIMIT');

    const manyEntries = buildZip(
      Array.from({ length: XLSX_LIMITS.maxEntries + 1 }, (_, i) => ({ name: `f${i}.xml`, data: 'x' })),
    );
    expect(() => extractXlsxFirstSheetToCsv(manyEntries)).toThrow(/XLSX_TOO_MANY_ENTRIES/);

    const manyRowsSheet = `<worksheet><sheetData>${'<row/>'.repeat(XLSX_LIMITS.maxRows + 1)}</sheetData></worksheet>`;
    expect(() => extractXlsxFirstSheetToCsv(buildXlsx([], { sheetXmlOverride: manyRowsSheet }))).toThrow(
      /XLSX_TOO_MANY_ROWS/,
    );

    // Corrupt payload (CRC mismatch) is rejected rather than half-parsed.
    const good = buildXlsx(bankRows, { method: 0 });
    const corrupted = new Uint8Array(good);
    const idx = Buffer.from(corrupted).indexOf('Abono cliente');
    corrupted[idx] = 0x58;
    expect(() => extractXlsxFirstSheetToCsv(corrupted)).toThrow(/XLSX_CRC_MISMATCH/);
  });
});

// ---------------------------------------------------------------------------
// 3. SII RCV / RPETC
// ---------------------------------------------------------------------------

describe('SII RCV Compras vs Ventas and RPETC detection', () => {
  const comprasCsv = [
    'Nro;Tipo Doc;Tipo Compra;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Exento;Monto Neto;Monto Total',
    '1;33;Del Giro;76.086.428-5;  Logística   Austral SpA ;5050;01/11/2026;02/11/2026 10:00:00;0;7.478.992;8.900.000',
  ].join('\n');

  it('parses RCV Compras with exact rut_proveedor and a clean issuerName', () => {
    const parsed = parseSiiRcvCsv(comprasCsv);
    expect(parsed.error).toBeUndefined();
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rows[0]).toMatchObject({
      issuerRut: '76086428-5',
      issuerName: 'Logística Austral SpA',
      folio: '5050',
      amountClp: 8_900_000,
    });

    const res = sniffFinancialFile({ filename: `RCV_COMPRA_REGISTRO_${EXPECTED_ENTITY_RUT}_202611.csv`, contentText: comprasCsv, expectedEntityRut: '76.086.428-5' });
    expect(res.kind).toBe('sii_rcv_csv');
    expect(res.recordCount).toBe(1);
    expect(res.willDowngradeToPartial).toBe(false);
    expect(res.crossRutMismatch).toBeNull();
    expect(res.sampleRows[0]).toMatchObject({ issuerName: 'Logística Austral SpA' });
  });

  it('rejects RCV Ventas (rut_cliente without rut_proveedor) in both parser and sniffer', () => {
    const ventasCsv = [
      'Nro;Tipo Doc;Tipo Venta;Rut cliente;Razon Social;Folio;Fecha Docto;Monto Total',
      '1;33;Del Giro;76.086.428-5;Cliente SpA;9001;01/11/2026;1.000.000',
    ].join('\n');
    const parsed = parseSiiRcvCsv(ventasCsv);
    expect(parsed.rows).toEqual([]);
    expect(parsed.error?.code).toBe('RCV_VENTAS_NOT_SUPPORTED');
    expect(parsed.error?.guidanceEs).toContain('Este archivo es de Ventas');

    const res = sniffFinancialFile({ contentText: ventasCsv });
    expect(res.kind).toBe('unsupported');
    expect(res.reasonCode).toBe('RCV_VENTAS_NOT_SUPPORTED');
    expect(res.guidance).toContain('sube tu Registro de Compras');
  });

  it('never throws on malformed RCV headers and never treats a generic "rut" column as issuer', () => {
    const generic = ['Tipo Doc;RUT;Folio;Fecha Docto;Monto Total', '33;76.086.428-5;1;01/11/2026;1.000'].join('\n');
    const parsed = parseSiiRcvCsv(generic);
    expect(parsed.rows).toEqual([]);
    expect(parsed.error?.code).toBe('RCV_MISSING_REQUIRED_COLUMNS');
    expect(parsed.warnings[0]).toMatch(/RCV_MISSING_REQUIRED_COLUMNS/);
    expect(() => parseSiiRcvCsv('garbage')).not.toThrow();
  });

  it('detects RPETC CSV and RPETC XML (with receptor-based cross-RUT check)', () => {
    const rpetcCsv = [
      'RUT Emisor;Tipo DTE;Folio;RUT Cesionario;Razon Social Cesionario;Fecha Cesion',
      '76.086.428-5;33;5050;96.888.777-K;Factoring Sur S.A.;01/11/2026',
    ].join('\n');
    expect(sniffFinancialFile({ contentText: rpetcCsv })).toMatchObject({
      kind: 'sii_rpetc_csv',
      recordCount: 1,
      reasonCode: 'RPETC_QUERY_MISSING',
      coveredPeriod: null,
    });

    const xml = `<?xml version="1.0" encoding="ISO-8859-1"?><AEC><Cesion><IdDTE><TipoDTE>33</TipoDTE><RUTEmisor>11.111.111-1</RUTEmisor><RUTReceptor>${OTHER_COMPANY_RUT}</RUTReceptor><Folio>5050</Folio></IdDTE><Cesionario><RUT>96.888.777-K</RUT><RazonSocial>Factoring Sur S.A.</RazonSocial></Cesionario><FchCesion>2026-11-01</FchCesion></Cesion></AEC>`;
    const res = sniffFinancialFile({ contentText: xml, expectedEntityRut: EXPECTED_ENTITY_RUT });
    expect(res.kind).toBe('sii_rpetc_xml');
    expect(res.recordCount).toBe(1);
    expect(res.crossRutMismatch).toEqual({ expectedRut: EXPECTED_ENTITY_RUT, detectedRut: OTHER_COMPANY_RUT });
    expect(res.willDowngradeToPartial).toBe(true);
  });

  // Layout from the open-source cl-sii parser (cordada/lib-cl-sii-python); values are invented.
  const SII_TXT_HEADER =
    'VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;MNT_CESION;FCH_VENCIMIENTO';
  const queryLine = (rut = EXPECTED_ENTITY_RUT, role = 'DEUDOR') =>
    `DATOS_CONSULTA; RUT=${rut};TIPO_CONSULTA=${role};DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=30112026`;
  // Assigned twice: CEDENTE is already a factoring company, and one mail cell holds two addresses.
  const siiRow = `${OTHER_COMPANY_RUT};Cesion Vigente;${EXPECTED_ENTITY_RUT};null;33;Factura Electronica;05050;2026-11-01;1000000;88888888-8;PRIMER FACTORING SPA;a@uno.example;96888777-K;SEGUNDO FACTORING SPA;b@dos.example;c@dos.example;2026-11-05 19:56;1000000;2026-12-16`;

  it('reads the SII cessions TXT with rows and header-only', () => {
    const full = [queryLine(), SII_TXT_HEADER, siiRow, ''].join('\r\n');
    const parsed = parseSiiRpetcCsv(full);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.query).toEqual({
      holderRut: EXPECTED_ENTITY_RUT, role: 'DEUDOR', from: '2026-11-01', to: '2026-11-30',
    });
    expect(parsed.cessions).toMatchObject([
      {
        issuerRut: OTHER_COMPANY_RUT, documentType: 'dte_33', folio: '5050',
        cessionaireRut: '96888777-K', cessionaireName: 'SEGUNDO FACTORING SPA',
      },
    ]);
    expect(rpetcQueryWindow(parsed.query!)).toEqual({
      windowStart: new Date('2026-11-01T00:00:00Z'), windowEnd: new Date('2026-12-01T00:00:00Z'),
    });

    for (const [contentText, recordCount] of [[full, 1], [`${queryLine()}\n${SII_TXT_HEADER}\n`, 0]] as const) {
      expect(sniffFinancialFile({ contentText, expectedEntityRut: EXPECTED_ENTITY_RUT })).toMatchObject({
        kind: 'sii_rpetc_csv', recordCount, reasonCode: null, willDowngradeToPartial: false,
        crossRutMismatch: null, coveredPeriod: { from: '2026-11-01', to: '2026-11-30' },
      });
    }
  });

  it('never accepts a cessions TXT of another company, another role, or with unreadable dates or rows', () => {
    const sniff = (...lines: string[]) =>
      sniffFinancialFile({ contentText: lines.join('\n'), expectedEntityRut: EXPECTED_ENTITY_RUT });
    expect(sniff(queryLine(OTHER_COMPANY_RUT), SII_TXT_HEADER).crossRutMismatch).toEqual({
      expectedRut: EXPECTED_ENTITY_RUT, detectedRut: OTHER_COMPANY_RUT,
    });
    expect(sniff(queryLine(EXPECTED_ENTITY_RUT, 'CEDENTE'), SII_TXT_HEADER).reasonCode).toBe('RPETC_NOT_DEBTOR_QUERY');
    expect(sniff(queryLine().replace('01112026', '99992026'), SII_TXT_HEADER).reasonCode).toBe('RPETC_QUERY_MISSING');
    expect(sniff(SII_TXT_HEADER, siiRow).reasonCode).toBe('RPETC_QUERY_MISSING');
    expect(sniff(queryLine(), SII_TXT_HEADER, siiRow.replace(';1000000;2026-12-16', '')).willDowngradeToPartial).toBe(true);
  });

  it('takes the document type of a per-type RCV file from its SII filename only', () => {
    const contentText = [
      'Nro;Tipo Compra;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Fecha Acuse;Monto Exento;Monto Neto;Monto IVA Recuperable;Monto Total',
      '1;Del Giro;77111222-3;Proveedor SpA;5050;01/11/2026;02/11/2026 10:00:00;;0;1000000;190000;1190000',
    ].join('\n').replace('77111222-3', OTHER_COMPANY_RUT);
    const name = `RCV_COMPRA_REGISTRO_${EXPECTED_ENTITY_RUT}_202611`;
    for (const [suffix, documentType] of [['_33', 'dte_33'], ['_34 (1)', 'dte_34']]) {
      const parsed = parseSiiRcvCsv(contentText, { filename: `${name}${suffix}.csv` });
      expect(parsed.rows).toMatchObject([{ documentType, folio: '5050', amountClp: 1_190_000 }]);
    }
    for (const filename of [`${name}.csv`, 'compras_33.csv']) {
      expect(sniffFinancialFile({ filename, contentText })).toMatchObject({
        reasonCode: 'RCV_MISSING_REQUIRED_COLUMNS', recordCount: 0,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Chilean bank profiles + footer handling
// ---------------------------------------------------------------------------

describe('Chilean bank profiles, footers and amount hardening', () => {
  const fixtures: Record<Exclude<ChileanBankProfileId, 'generic_csv'>, string[]> = {
    banco_chile: [
      'Banco de Chile;Cartola Histórica',
      'Fecha;Descripción;Canal o Sucursal;Cargos (CLP);Abonos (CLP);Saldo (CLP)',
      '03/11/2026;TEF Logistica F-5050;Internet;8.900.000;;1.000.000',
      '04/11/2026;Abono cliente;Internet;;1.200.000;2.200.000',
      'Total cargos;;;8.900.000;;',
      'Saldo final;;;;;2.200.000',
    ],
    santander: [
      'Santander Empresas - Movimientos',
      'Fecha;Sucursal;Descripción;Monto Cargo;Monto Abono;Saldo',
      '03/11/2026;Online;Pago proveedor;8.900.000;;1.000.000',
      '04/11/2026;Online;Abono cliente;;1.200.000;2.200.000',
      'Totales;;;8.900.000;1.200.000;',
    ],
    bci: [
      'Bci Empresas',
      'Fecha Contable;Oficina;Descripción;N° Operación;Cargo;Abono;Saldo',
      '03/11/2026;Central;Pago proveedor;OP-1;8.900.000;;1.000.000',
      '04/11/2026;Central;Abono cliente;OP-2;;1.200.000;2.200.000',
      'Resumen del período;;;;;;',
    ],
    bancoestado: [
      'BancoEstado - Cuenta Corriente',
      'Fecha;N° Documento;Descripción;Cheques y otros cargos;Depósitos y abonos;Saldo',
      '03/11/2026;1001;Pago proveedor;8.900.000;;1.000.000',
      '04/11/2026;1002;Depósito;;1.200.000;2.200.000',
      'Total abonos;;;;1.200.000;',
    ],
    itau: [
      'Itaú Chile - Cartola',
      'Fecha;Descripción;Cargo CLP;Abono CLP;Saldo',
      '03/11/2026;Pago proveedor;8.900.000;;1.000.000',
      '04/11/2026;Abono cliente;;1.200.000;2.200.000',
      'Saldo disponible;;;;2.200.000',
    ],
    scotiabank: [
      'Scotiabank Chile',
      'Fecha;Nro Doc;Descripción;Giros;Depósitos;Saldo',
      '03/11/2026;77;Pago proveedor;8.900.000;;1.000.000',
      '04/11/2026;78;Depósito;;1.200.000;2.200.000',
      'Total de movimientos;;;;;',
    ],
  };

  it('detects all 6 Chilean bank profiles and skips their known footers without degrading coverage', () => {
    for (const [profileId, lines] of Object.entries(fixtures)) {
      const res = sniffFinancialFile({ filename: 'cartola.csv', contentText: lines.join('\n') });
      expect(res.kind, profileId).toBe('bank_csv');
      expect(res.bankProfileId, profileId).toBe(profileId);
      expect(res.bankProfileName).toBe(CHILEAN_BANK_PROFILES[profileId as ChileanBankProfileId].displayName);
      expect(res.recordCount, profileId).toBe(2);
      expect(res.warnings, profileId).toEqual([]);
      expect(res.willDowngradeToPartial, profileId).toBe(false);
      expect(res.sampleRows[0], profileId).toMatchObject({ direction: 'outflow', amountClp: 8_900_000 });
      expect(res.sampleRows[1], profileId).toMatchObject({ direction: 'inflow', amountClp: 1_200_000 });
    }

    const parsed = parseBankStatementCsv(fixtures.banco_chile.join('\n'));
    expect(parsed.notRead.map((r) => [r.row, r.needsAnswer])).toEqual([[5, false], [6, false]]);
    expect(parsed.bankProfile?.profileId).toBe('banco_chile');
  });

  it('falls back to generic_csv by headers only and still warns on genuinely malformed rows', () => {
    expect(detectChileanBankProfile(['Fecha', 'Glosa', 'Monto'], [])).toEqual({
      profileId: 'generic_csv',
      displayName: CHILEAN_BANK_PROFILES.generic_csv.displayName,
      matchedSignals: [],
    });
    const csv = [
      'Fecha;Glosa;Cargo;Abono',
      '03/11/2026;Pago;1.000;',
      'Linea basura sin fecha;;5.000;',
      '04/11/2026;Irregular grouping;1234.567;',
      ';;;',
    ].join('\n');
    const res = sniffFinancialFile({ contentText: csv });
    expect(res.kind).toBe('bank_csv');
    expect(res.bankProfileId).toBe('generic_csv');
    expect(res.recordCount).toBe(1);
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings[1]).toBe('Fila 4: el monto no se entiende');
    expect(res.willDowngradeToPartial).toBe(true);
  });

  it('flags OFX TRNAMT "-150.000" as ambiguous (skipped + partial) instead of parsing CLP 150', () => {
    const ofx = [
      'OFXHEADER:100',
      '<OFX><BANKTRANLIST>',
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103<TRNAMT>-150.000<FITID>A1<NAME>Proveedor</STMTTRN>',
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103<TRNAMT>-1.500.000,00<FITID>A2<NAME>Proveedor</STMTTRN>',
      '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261104<TRNAMT>2500.50<FITID>A3<NAME>Cliente</STMTTRN>',
      '</BANKTRANLIST></OFX>',
    ].join('\n');
    const parsed = parseBankStatementOfx(ofx);
    expect(parsed.transactions.map((t) => [t.fitId, t.amountClp])).toEqual([
      ['A2', 1_500_000],
      ['A3', 2_501],
    ]);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toBe('Movimiento 1: el monto no se entiende');

    const res = sniffFinancialFile({ contentText: ofx });
    expect(res.kind).toBe('bank_ofx');
    expect(res.recordCount).toBe(2);
    expect(res.willDowngradeToPartial).toBe(true);
  });

  it('never previews indistinguishable repeated operation IDs as complete', () => {
    const line = '03/11/2026;Pago;1.000;;1001';
    const res = sniffFinancialFile({ contentText: ['Fecha;Descripcion;Cargo;Abono;ID Operacion', line, line].join('\n') });
    expect(res.recordCount).toBe(1);
    expect(res.warnings).toHaveLength(1);
    expect(res.willDowngradeToPartial).toBe(true);
  });

  it('produces identical synthetic FITIDs for the same movement across overlapping cartolas', () => {
    const header = 'Fecha;Descripción;Cargo;Abono';
    const d1 = '01/11/2026;Pago A;100.000;';
    const d2 = '02/11/2026;Pago B  Factura 7;200.000;';
    const d3 = '03/11/2026;Pago C;300.000;';
    const d3twin = '03/11/2026;Pago C;300.000;';
    const d4 = '04/11/2026;Pago D;400.000;';
    const a = parseBankStatementCsv([header, d1, d2, d3, d3twin].join('\n'));
    const b = parseBankStatementCsv(['Banco Bci', header, d2, d3, d3twin, d4].join('\n'));
    const idsA = a.transactions.map((t) => t.fitId);
    const idsB = b.transactions.map((t) => t.fitId);
    expect(idsA).toHaveLength(4);
    expect(idsB).toHaveLength(4);
    // Overlap (d2, d3, d3twin) has identical IDs regardless of row position / preamble.
    expect(idsA.slice(1)).toEqual(idsB.slice(0, 3));
    // Two genuinely identical movements on the same day stay distinct.
    expect(new Set(idsA).size).toBe(4);
    expect(idsA[2]).toMatch(/^csv-[0-9a-f]{16}-1$/);
    expect(idsA[3]).toMatch(/^csv-[0-9a-f]{16}-2$/);
  });
});

// ---------------------------------------------------------------------------
// 5. Realistic statement layouts: a new bank format is one more row
// ---------------------------------------------------------------------------

interface StatementLayout {
  name: string;
  /** Lines of a text file, or the cells of an Excel sheet. */
  file: readonly string[] | readonly (readonly FixtureCell[])[];
  /** Account numbers without leading zeros or separators; '' = the file does not state it. */
  accounts: string[];
  period: { from: string; to: string; declared: boolean } | null;
  /** Direction, amount and counterparty RUT: for an outflow, who was paid. */
  movements: ['outflow' | 'inflow', number, string | null][];
  /** Rows listed as not read, by place and number. `?` = the person must say it is not a payment. */
  unread?: string[];
  /** Any warning makes the statement partial, unless the person answers for its row. */
  warnings?: RegExp[];
}

const SUPPLIER = '76.543.210-3';
const SUPPLIER_RUT = '76543210-3';
const PAID: StatementLayout['movements'] = [['outflow', 500_000, SUPPLIER_RUT]];
const DEC_2 = { from: '2026-12-02', to: '2026-12-02', declared: false };
const COLUMNS = 'Fecha;Descripción;Cargo;Abono;RUT;Saldo';
const PAYMENT = `02/12/2026;TEF Proveedor;500.000;;${SUPPLIER};1.000.000`;

/** The same statement with another account line above its columns. */
const accountLine = (line: string, accounts = ['1234567809']): StatementLayout => ({
  name: `account line "${line}"`, file: [line, COLUMNS, PAYMENT], accounts, period: DEC_2, movements: PAID,
});
/** The same statement with one more row. */
const extraRow = (name: string, row: string, extra: Partial<StatementLayout> = {}): StatementLayout => ({
  name, file: ['Cuenta: 1111', COLUMNS, PAYMENT, row], accounts: ['1111'], period: DEC_2, movements: PAID, ...extra,
});
/** Not read, and only a person can say that it is not a payment. */
const ASK = { unread: ['fila 4?'], warnings: [/^Fila 4: /] };
/** One amount column plus a type. */
const typed = (name: string, rows: string[], extra: Partial<StatementLayout>): StatementLayout => ({
  name, file: ['Cuenta: 1111', 'Fecha;Descripción;Monto;Tipo', ...rows], accounts: ['1111'], period: DEC_2, movements: [], ...extra,
});

const trn = (day: string, amount = '-500000') =>
  `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${day}<TRNAMT>${amount}<FITID>${day}<NAME>Proveedor RUT ${SUPPLIER}</STMTTRN>`;
const ofxAccount = (account: string, from: string, to: string, body = '') =>
  `<STMTRS><BANKACCTFROM>${account && `<ACCTID>${account}`}</BANKACCTFROM><BANKTRANLIST><DTSTART>${from}<DTEND>${to}${body}</BANKTRANLIST></STMTRS>`;
const DECEMBER = { from: '2026-12-01', to: '2026-12-10', declared: true };

const LAYOUTS: StatementLayout[] = [
  {
    name: 'Banco de Chile Excel, label and account in separate cells',
    file: [
      ['Banco de Chile'],
      ['Cartola Histórica'],
      ['Cuenta:', '00-123-45678-09'],
      ['RUT:', '76.086.428-5'],
      ['Desde:', '01/12/2026', 'Hasta:', '15/12/2026'],
      [],
      ['Fecha', 'Descripción', 'Canal o Sucursal', 'Cargos (CLP)', 'Abonos (CLP)', 'Saldo (CLP)'],
      [{ date: serial(2026, 12, 1) }, 'SALDO INICIAL', null, null, null, 9_000_000],
      [{ date: serial(2026, 12, 2) }, `TEF A PROVEEDOR ${SUPPLIER}`, 'Internet', 500_000, null, 8_500_000],
      [{ date: serial(2026, 12, 3) }, 'Abono cliente', 'Internet', null, 200_000, 8_700_000],
      ['Total cargos', null, null, 500_000],
      ['Infórmese sobre la garantía estatal de los depósitos en su banco o en www.cmfchile.cl'],
    ],
    accounts: ['1234567809'],
    period: { from: '2026-12-01', to: '2026-12-15', declared: true },
    movements: [...PAID, ['inflow', 200_000, null]],
    unread: ['hoja 2?', 'fila 8', 'fila 11', 'fila 12'], warnings: [/^Hoja 2: /],
  },
  {
    name: 'Banco de Chile CSV with preamble',
    file: [
      'Banco de Chile;Cartola Histórica', 'Cuenta Corriente N°:;00-123-45678-09', 'Moneda:;CLP',
      'Fecha;Descripción;Canal o Sucursal;Cargos (CLP);Abonos (CLP);Saldo (CLP)',
      `02/12/2026;TEF A PROVEEDOR ${SUPPLIER};Internet;500.000;;1.000.000`,
      'Saldo final;;;;;1.000.000',
    ],
    accounts: ['1234567809'], period: DEC_2, movements: PAID, unread: ['fila 6'],
  },
  ...[
    'Cuenta: 00-123-45678-09', 'Cuenta:;00-123-45678-09', '"Cuenta:";"00-123-45678-09"', 'N° de Cuenta:;00-123-45678-09',
    'Número de cuenta: 00-123-45678-09', 'Cuenta Corriente;N°;00-123-45678-09', 'Cuenta Corriente Nro.: 00-123-45678-09',
    'Cuenta Corriente Moneda Nacional:;00-123-45678-09', 'Cta. Cte. N°:;00-123-45678-09',
  ].map((line) => accountLine(line)),
  accountLine('Banco de Chile', ['']),
  accountLine('Cuenta:;02/12/2026', ['']),
  {
    ...accountLine('Cuenta Corriente: 00 123 45678 09 01/12/2026 al 02/12/2026'),
    period: { from: '2026-12-01', to: '2026-12-02', declared: true },
  },
  accountLine('Cuenta:;00-123-45678-09;9.000.000'),
  accountLine('Saldo Cuenta Corriente:;9.000.000', ['']),
  {
    name: 'two RUT columns: both are returned and none is chosen',
    file: [
      'Cuenta: 1111', 'Fecha;Descripción;Cargo;Abono;Rut Origen;Rut Destinatario',
      `02/12/2026;TEF;500.000;;76.086.428-5;${SUPPLIER}`, `02/12/2026;TEF;;300.000;${SUPPLIER};76.086.428-5`,
    ],
    accounts: ['1111'], period: DEC_2, movements: [['outflow', 500_000, null], ['inflow', 300_000, null]],
  },
  {
    name: 'the origin RUT is never the payee, and with another in the text none is chosen',
    file: [
      'Cuenta: 1111', 'Fecha;Descripción;Cargo;Abono;Rut Origen', '02/12/2026;TEF;400.000;;76.086.428-5',
      `02/12/2026;TEF ${SUPPLIER};500.000;;76.086.428-5`,
    ],
    accounts: ['1111'], period: DEC_2, movements: [['outflow', 400_000, null], ['outflow', 500_000, null]],
  },
  {
    name: 'one unsigned amount plus its type, with accents',
    file: [
      'Cuenta: 1111', 'Fecha;Descripción;Monto;Tipo;RUT', `02/12/2026;TEF;500.000;Débito;${SUPPLIER}`,
      '02/12/2026;Abono;200.000;Crédito;', '02/12/2026;Comisión;0;Débito;',
    ],
    accounts: ['1111'], period: DEC_2, movements: [...PAID, ['inflow', 200_000, null]],
    unread: ['fila 5?'], warnings: [/^Fila 5: /],
  },
  ...['Transferencia', '', 'C', 'Abono a proveedor', 'Pago recibido'].map((type): StatementLayout => ({
    name: `unsigned Monto with unknown direction: "${type}"`,
    file: ['Cuenta: 1111', 'Fecha;Descripción;Monto;Tipo', `02/12/2026;TEF;500.000;${type}`],
    accounts: ['1111'], period: null, movements: [], unread: ['fila 3?'], warnings: [/Fila 3.*cargos y abonos/],
  })),
  {
    name: 'unsigned C and D mean credit and debit, regardless of order',
    file: ['Cuenta: 1111', 'Fecha;Descripción;Monto;Tipo', '02/12/2026;TEF;900;C', '02/12/2026;TEF;300;D'],
    accounts: ['1111'], period: DEC_2, movements: [['inflow', 900, null], ['outflow', 300, null]],
  },
  {
    name: 'unsigned C and A mean cargo and abono',
    file: ['Cuenta: 1111', 'Fecha;Descripción;Monto;Tipo', '02/12/2026;TEF;900;A', '02/12/2026;TEF;300;C'],
    accounts: ['1111'], period: DEC_2, movements: [['inflow', 900, null], ['outflow', 300, null]],
  },
  {
    name: 'unsigned C stays unknown with both A and D',
    file: ['Cuenta: 1111', 'Fecha;Descripción;Monto;Tipo', '02/12/2026;TEF;900;A', '02/12/2026;TEF;300;C', '02/12/2026;TEF;100;D'],
    accounts: ['1111'], period: DEC_2, movements: [['inflow', 900, null], ['outflow', 100, null]],
    unread: ['fila 4?'], warnings: [/Fila 4.*cargos y abonos/],
  },
  {
    name: 'a negative amount whose code means credit is a conflict',
    file: ['Cuenta: 1111', 'Fecha;Descripción;Monto;Tipo', '02/12/2026;TEF;-900;C', '02/12/2026;TEF;-300;D'],
    accounts: ['1111'], period: DEC_2, movements: [['outflow', 300, null]], unread: ['fila 3?'], warnings: [/^Fila 3: /],
  },
  {
    name: 'a later negative amount establishes signs for unrecognized movement types',
    file: ['Cuenta: 1111', 'Fecha;Descripción;Monto;Tipo', '02/12/2026;TEF;900;Transferencia', '02/12/2026;TEF;-300;Transferencia'],
    accounts: ['1111'], period: DEC_2, movements: [['inflow', 900, null], ['outflow', 300, null]],
  },
  {
    name: 'one signed amount without a type',
    file: ['Cuenta: 1111', 'Fecha,Descripción,Monto,RUT', `2026-12-02,TEF,-500000,${SUPPLIER}`, '2026-12-02,Abono,200000,'],
    accounts: ['1111'], period: DEC_2, movements: [...PAID, ['inflow', 200_000, null]],
  },
  ...[
    '10/12/2026;TRANSF ANDES;1.000.000', '2026-12-10;TRANSF ANDES;1.000.000', '"10-12-2026";"TRANSF ANDES";"1.000.000"',
    ';10/12/2026;TRANSF ANDES;1.000.000', '10/12/2026,TRANSF ANDES,1000000', '10/12;TRANSF ANDES;1.000.000',
  ].map((line): StatementLayout => ({
    name: `a dated line above the columns: ${line}`,
    file: ['Cuenta: 1111', line, COLUMNS, PAYMENT],
    accounts: ['1111'], period: DEC_2, movements: PAID, unread: ['fila 2?'], warnings: [/^Fila 2: .*títulos/],
  })),
  {
    name: 'a dated Excel row above the columns',
    file: [
      ['Cuenta:', '1111'], [{ date: serial(2026, 12, 10) }, 'TRANSF ANDES', 1_000_000],
      ['Fecha', 'Descripción', 'Cargo', 'RUT'], [{ date: serial(2026, 12, 2) }, 'TEF', 500_000, SUPPLIER],
    ],
    accounts: ['1111'], period: DEC_2, movements: PAID, unread: ['hoja 2?', 'fila 2?'], warnings: [/^Hoja 2: /, /^Fila 2: /],
  },
  { name: 'only the header (no period declared -> partial)', file: [COLUMNS], accounts: [''], period: null, movements: [], warnings: [/no transaction rows/i] },
  {
    name: 'no movements, said in the first column (with declared period -> complete)',
    file: ['Cuenta: 1111', 'Cartola del 01/12/2026 al 10/12/2026', COLUMNS, 'Sin movimientos en el período'],
    accounts: ['1111'], period: DECEMBER, movements: [], unread: ['fila 4'],
  },
  extraRow('opening balance with a date', '01/12/2026;SALDO INICIAL;;;;1.500.000', { unread: ['fila 4'] }),
  extraRow('balance on a day', 'Saldo al 15/12/2026;;;;;1.500.000', { unread: ['fila 4'] }),
  extraRow('closing balance', ';Saldo final;;;;1.000.000', { unread: ['fila 4'] }),
  extraRow('legal note', 'Infórmese sobre la garantía estatal de los depósitos;;;;;', { unread: ['fila 4'] }),
  extraRow('totals that match what was read', 'Totales;;500.000;0;;', { unread: ['fila 4'] }),
  extraRow('the same header again, on a second page', COLUMNS, { unread: ['fila 4'] }),
  extraRow('a legal note that mentions a date and a cargo', 'Los cargos se informan en su fecha contable;;;;;', { unread: ['fila 4'] }),
  extraRow('only a broken amount', ';;ERROR;;;', ASK),
  extraRow('only a description, maybe the rest of a payment', ';TEF Proveedor;;;;', ASK),
  extraRow('totals that do not match what was read', 'Totales;;900.000;0;;', ASK),
  extraRow('a payee called Total', ';Total Seguros;500.000;;;', ASK),
  extraRow('a balance that names an invoice', '03/12/2026;Saldo factura 202;;;;', ASK),
  extraRow('zero amounts', '03/12/2026;Comisión sin costo;0;0;;1.000.000', ASK),
  extraRow('case 05c: blank cargo beside a zero abono', '03/12/2026;TEF factura 202;;0;;', ASK),
  extraRow('no movements, with a date', '03/12/2026;Sin movimientos;;;;1.000.000', ASK),
  extraRow('legal note with numbers', 'Consultas al 600 000 0000, Ley N° 20.009;;;;;', ASK),
  extraRow('case E: a payment inside one text cell', 'TRASPASO A ANDES 11/12/2026 1.500.000;;;;;', ASK),
  extraRow('case 05a: no date and the text of a summary', ';Línea de crédito, pago factura 202;500.000;;;', ASK),
  extraRow('case 05b: no date and no amount', 'sin fecha;TEF factura 202;ERROR;;;', ASK),
  extraRow('an abono with a minus sign', '03/12/2026;TEF;;-500.000;;', ASK),
  extraRow('cargo and abono at once', '03/12/2026;TEF;500.000;500.000;;', ASK),
  extraRow('more cells than columns', '03/12/2026;TEF;Andes;500.000;;;;1', ASK),
  {
    name: 'another table with other columns: its rows cannot be trusted, whatever the person says',
    file: ['Cuenta: 1111', COLUMNS, PAYMENT, 'Fecha;Descripción;Abono;Cargo;RUT;Saldo'],
    accounts: ['1111'], period: DEC_2, movements: PAID, unread: ['fila 4?'], warnings: [/^Fila 4: empieza otra tabla/],
  },
  {
    name: 'a RUT in a column that Cotejo does not use is not an amount',
    file: ['Cuenta: 1111', 'Fecha;Descripción;Cargo;Identificador', '02/12/2026;TEF;300;76.543.210-3'],
    accounts: ['1111'], period: DEC_2, movements: [['outflow', 300, null]],
  },
  {
    name: 'case F: a cheque column beside the other cargos',
    file: ['Cuenta: 1111', 'Fecha;Descripcion;Cheques;Otros Cargos;Depositos', '02/12/2026;CHEQUE 1234;1.500.000;0;0',
      '02/12/2026;CHEQUE 1235;700.000;300;0', '02/12/2026;Comisión;0;900;0'],
    accounts: ['1111'], period: DEC_2, movements: [['outflow', 900, null]],
    unread: ['fila 3?', 'fila 4?'], warnings: [/^Fila 3: /, /^Fila 4: .*"Cheques"/],
  },
  {
    name: 'case 05d: a signed amount beside a blank cargo',
    file: ['Cuenta: 1111', 'Fecha;Descripción;Cargo;Monto', '02/12/2026;TEF factura 202;;-500.000', '02/12/2026;Luz;300;-300'],
    accounts: ['1111'], period: DEC_2, movements: [['outflow', 300, null]], unread: ['fila 3?'], warnings: [/^Fila 3: /],
  },
  typed('case 06a: a positive D beside negative rows', ['02/12/2026;TEF factura 202;500.000;D', '02/12/2026;Gastos;-100;D'], {
    movements: [['outflow', 100, null]], unread: ['fila 3?'], warnings: [/^Fila 3: /],
  }),
  typed('a positive amount called a payment, beside negative rows', ['02/12/2026;TEF factura 202;500.000;Pago a proveedor', '02/12/2026;Gastos;-100;Cargo'], {
    movements: [['outflow', 100, null]], unread: ['fila 3?'], warnings: [/^Fila 3: /],
  }),
  typed('case 06b: a negative amount called Abono', ['02/12/2026;TEF;-500.000;Abono', '02/12/2026;Gastos;-100;Cargo'], {
    movements: [['outflow', 100, null]], unread: ['fila 3?'], warnings: [/^Fila 3: /],
  }),
  ...['-', 'S/I', '76.543.210-9', '0-0'].map((rut) =>
    extraRow(`a payment whose RUT is "${rut}" has no RUT`, `02/12/2026;TEF;400.000;;${rut};`, {
      movements: [...PAID, ['outflow', 400_000, null]],
    })),
  ...[
    `99/12/2026;TEF;400.000;;${SUPPLIER};`, 'sin fecha;TEF;400.000;;;', ';TEF;400.000;;;', '03/12/2026;TEF;4x0;;;',
    '03/12/2026;TEF;;;;', '31/02/2026;Total Seguros SpA;400.000;;;', ';;400.000;;;', 'TEF Proveedor;400.000;;;;',
    '99/12/2026;Línea de crédito, pago;400.000;;;', '2 dic 2026;TEF Proveedor;;;;', `;TEF Proveedor;;;${SUPPLIER};`,
    'TEF Proveedor por $400.000;;;;;',
    '03/12/2026;Total Seguros SpA;;;;', '03/12/2026;Línea de crédito, pago;;;;',
  ].map((row) => extraRow(`unreadable, and it may be a payment: ${row}`, row, ASK)),
  {
    name: 'an unreadable row still names its account',
    file: ['Fecha;Cargo;Cuenta', '02/12/2026;1.000;1111', '99/12/2026;2.000;2222'],
    accounts: ['1111', '2222'], period: DEC_2, movements: [['outflow', 1_000, null]],
    unread: ['fila 3?'], warnings: [/^Fila 3: /],
  },
  {
    name: 'case 12: an unreadable row without an account, in a file that states them',
    file: ['Fecha;Cargo;Cuenta', '02/12/2026;1.000;1111', '02/12/2026;ERROR;'],
    accounts: ['1111'], period: DEC_2, movements: [['outflow', 1_000, null]], unread: ['fila 3?'], warnings: [/^Fila 3: /],
  },
  {
    name: 'case 07: an OFX tag with a space, and a pending movement',
    file: [`<OFX>${ofxAccount('1111', '20261201', '20261210', `${trn('20261202').replace('<STMTTRN>', '<STMTTRN >')}<STMTTRNP><TRNAMT>-900</STMTTRNP>`)}</OFX>`],
    accounts: ['1111'], period: DECEMBER, movements: PAID, unread: ['movimiento 2?'], warnings: [/^Movimiento 2: /],
  },
  ...['XFER', 'OTHER', 'ATM'].map((type): StatementLayout => ({
    name: `case G: a positive OFX ${type} beside a positive DEBIT`,
    file: [`<OFX>${ofxAccount('1111', '20261201', '20261210', trn('20261202', '500000') + trn('20261203', '700000').replace('DEBIT', type))}</OFX>`],
    accounts: ['1111'], period: DECEMBER, movements: PAID, unread: ['movimiento 2?'], warnings: [/^Movimiento 2: /],
  })),
  {
    name: 'an OFX sign against its type',
    file: [`<OFX>${ofxAccount('1111', '20261201', '20261210', trn('20261202') + trn('20261203', '700000') + trn('20261204').replace('DEBIT', 'CREDIT'))}</OFX>`],
    accounts: ['1111'], period: DECEMBER, movements: PAID,
    unread: ['movimiento 2?', 'movimiento 3?'], warnings: [/^Movimiento 2: /, /^Movimiento 3: /],
  },
  {
    name: 'OFX with two accounts, one without movements',
    file: [`<OFX>${ofxAccount('0001111', '20261115', '20261210', trn('20261202') + trn('20261203', '0.00'))}${ofxAccount('2222', '20261201', '20261215')}</OFX>`],
    accounts: ['1111', '2222'], period: DECEMBER, movements: PAID, unread: ['movimiento 2?'], warnings: [/^Movimiento 2: /],
  },
  {
    name: 'OFX without an account',
    file: [`<OFX>${ofxAccount('', '20261201', '20261210', trn('20261202'))}</OFX>`],
    accounts: [''], period: DECEMBER, movements: PAID,
  },
  {
    name: 'OFX cut inside a payment',
    file: ['<OFX><STMTRS><ACCTID>1111<BANKTRANLIST><DTSTART>20261201<DTEND>20261210<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261205<TRNAMT>-50'],
    accounts: ['1111'], period: DECEMBER, movements: [], unread: ['movimiento 1?'], warnings: [/incompleto/, /^Movimiento 1: /],
  },
  {
    name: 'OFX cut between payments',
    file: [`<OFX><STMTRS><ACCTID>1111<BANKTRANLIST><DTSTART>20261201<DTEND>20261210${trn('20261202')}`],
    accounts: ['1111'], period: DECEMBER, movements: PAID, warnings: [/incompleto/],
  },
  {
    name: 'OFX with an unclosed payment before a good one',
    file: [`<OFX>${ofxAccount('1111', '20261201', '20261210', `<STMTTRN><DTPOSTED>20261205<TRNAMT>-7000<BANKACCTTO><ACCTID>9999</BANKACCTTO>${trn('20261202')}`)}</OFX>`],
    accounts: ['1111'], period: DECEMBER, movements: PAID, unread: ['movimiento 1?'], warnings: [/incompleto/, /^Movimiento 1: /],
  },
  {
    name: 'OFX with an unclosed payment between two accounts',
    file: [`<OFX>${ofxAccount('1111', '20261201', '20261210', `${trn('20261202')}<STMTTRN><TRNAMT>-7000<BANKACCTTO><ACCTID>9999</BANKACCTTO>${trn('20261203')}<STMTTRN><TRNAMT>-1`)}${ofxAccount('2222', '20261201', '20261210', trn('20261204'))}</OFX>`],
    accounts: ['1111', '2222'], period: DECEMBER, movements: [...PAID, ...PAID, ...PAID],
    unread: ['movimiento 2?', 'movimiento 4?'], warnings: [/incompleto/, /^Movimiento 2: /, /^Movimiento 4: /],
  },
  {
    name: 'OFX whose accounts share no day',
    file: [`<OFX>${ofxAccount('1111', '20261101', '20261105', trn('20261103'))}${ofxAccount('2222', '20261201', '20261210', trn('20261202'))}</OFX>`],
    accounts: ['1111', '2222'], period: null, movements: [...PAID, ...PAID], warnings: [/ningún día en común/],
  },
  {
    name: 'OFX with two accounts and only one period: the person has to say the days',
    file: [`<OFX>${ofxAccount('1111', '20261101', '20261105', trn('20261103'))}${ofxAccount('2222', '', '', trn('20261202'))}</OFX>`],
    accounts: ['1111', '2222'], period: null, movements: [...PAID, ...PAID],
  },
];

describe('bank statement layouts', () => {
  it.each(LAYOUTS)('$name', ({ file, accounts, period, movements, unread = [], warnings = [] }) => {
    const isText = (rows: StatementLayout['file']): rows is readonly string[] => typeof rows[0] === 'string';
    const res = sniffFinancialFile({
      bytes: isText(file) ? new TextEncoder().encode(file.join('\n')) : buildXlsx(file),
      expectedEntityRut: EXPECTED_ENTITY_RUT,
    });
    expect(res.kind).toMatch(/^bank_/);
    const parsed = (res.kind === 'bank_ofx' ? parseBankStatementOfx : parseBankStatementCsv)(res.decodedText!);
    const keys = accounts.map((a) => a && crypto.createHash('sha256').update(a).digest('hex'));
    expect({
      accounts: parsed.accountKey.split(','),
      period: parsed.period,
      movements: parsed.transactions.map((tx) => [tx.direction, tx.amountClp, tx.counterpartyRut]),
      unread: res.bank!.notRead.map((r) => `${r.place} ${r.row}${r.needsAnswer ? '?' : ''}`),
      warnings: res.warnings,
    }).toEqual({ accounts: keys.sort(), period, movements, unread, warnings: warnings.map((w) => expect.stringMatching(w)) });
    expect(res.bank!.notRead.every((r) => r.text !== '' && r.reason !== '')).toBe(true);
    expect(res).toMatchObject({ reasonCode: null, willDowngradeToPartial: warnings.length > 0 });
  });
});

describe('other sheets of an Excel statement', () => {
  const second = (xml: string) => {
    const xlsx = buildXlsx([['Cuenta:', '1111'], ['Fecha', 'Cargo']], { extraEntries: [{ name: 'xl/worksheets/sheet2.xml', data: xml }] });
    return sniffFinancialFile({ bytes: xlsx }).bank!.notRead[0]!;
  };
  const PREFIXED =
    '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1"><x:v>500000</x:v></x:c></x:row></x:sheetData></x:worksheet>';

  it.each([
    ['namespace-prefixed XML', PREFIXED],
    ['a prefix only inside its data', PREFIXED.replaceAll('x:sheetData', 'sheetData')],
    ['a chart sheet', '<chartsheet><drawing r:id="rId1"/></chartsheet>'],
    ['XML that is cut', '<worksheet><sheetData><row r="1"><c r="A1"><v>500000</v></c>'],
    ['a formula that was never calculated', '<worksheet><sheetData><row r="1"><c r="A1"><f>B1</f></c></row></sheetData></worksheet>'],
    ['a text that is missing', '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>999</v></c></row></sheetData></worksheet>'],
  ])('never calls a sheet empty when it cannot be interpreted: %s', (_name, xml) => {
    expect(second(xml)).toEqual({ place: 'hoja', row: 2, text: 'Otra', reason: 'no se pudo abrir', needsAnswer: true });
  });

  it.each([
    ['no rows', '<worksheet><sheetData/></worksheet>'],
    ['only formatted cells', '<worksheet><sheetData><row r="1" spans="1:2"><c r="A1" s="1"/><c r="B1"></c></row></sheetData></worksheet>'],
  ])('asks nothing about an empty sheet: %s', (_name, xml) => {
    expect(second(xml)).toMatchObject({ reason: 'está vacía', needsAnswer: false });
  });

  it('refuses a first sheet that it cannot interpret, instead of calling the file empty', () => {
    const res = sniffFinancialFile({ bytes: buildXlsx([], { sheetXmlOverride: PREFIXED }) });
    expect(res).toMatchObject({ kind: 'unsupported', reasonCode: 'XLSX_UNREADABLE', willDowngradeToPartial: true });
  });

  it('says how many rows are not shown', () => {
    const rows = Array.from({ length: 5 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>Pago ${i + 1}</t></is></c></row>`);
    const sheet = `<worksheet><sheetData>${rows.join('')}</sheetData></worksheet>`;
    const xlsx = buildXlsx([['Cuenta:', '1111'], ['Fecha', 'Cargo']], { extraEntries: [{ name: 'xl/worksheets/sheet2.xml', data: sheet }] });
    expect(sniffFinancialFile({ bytes: xlsx }).bank!.notRead[0]!.text).toBe('Otra (5 filas): Pago 1 / Pago 2 / Pago 3');
  });
});

describe('other sheets of an SII Excel', () => {
  const cells = (...lines: string[]) => lines.map((line) => line.split(';'));
  const PURCHASES = cells(
    'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
    '33;76.086.428-5;Logistica Austral SpA;5050;01/11/2026;02/11/2026;8900000',
  );
  const CESSIONS = cells(
    `DATOS_CONSULTA;RUT=${EXPECTED_ENTITY_RUT};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=30112026`,
    'VENDEDOR;ESTADO_CESION;DEUDOR;TIPO_DOC;FOLIO_DOC;CESIONARIO;RZ_CESIONARIO;FCH_CESION',
  );

  it.each([
    ['purchases', 'sii_rcv_csv', PURCHASES],
    ['cessions', 'sii_rpetc_csv', CESSIONS],
  ] as const)('a second sheet makes %s partial and says what to do', (_name, kind, rows) => {
    for (const [data, reason] of [
      [undefined, 'Cotejo solo lee la primera hoja'],
      ['<x:worksheet/>', 'no se pudo abrir'],
      ['<worksheet><sheetData/></worksheet>', 'está vacía'],
    ] as const) {
      const extraEntries = data ? [{ name: 'xl/worksheets/sheet2.xml', data }] : [];
      const res = sniffFinancialFile({ bytes: buildXlsx(rows, { extraEntries }), expectedEntityRut: EXPECTED_ENTITY_RUT });
      expect(res).toMatchObject({
        kind, reasonCode: null, warnings: [`Hoja 2: ${reason}`], willDowngradeToPartial: true,
        guidance: expect.stringContaining('una sola hoja'),
      });
    }
  });
});

describe('bank statement encoding', () => {
  it('case 14: unreadable letters are a problem of the file, in any row', () => {
    const file = ['Fecha;Descripción;Car\uFFFDo;Abono', '02/12/2026;TEF;500.000;0'].join('\n');
    const res = sniffFinancialFile({ contentText: file });
    expect(res.bank!.problems).toEqual([expect.stringContaining('letras ilegibles')]);
    expect(res.willDowngradeToPartial).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. Precedence, rejections and cross-RUT
// ---------------------------------------------------------------------------

describe('sniffFinancialFile — precedence, fail-closed rejections and cross-RUT', () => {
  it('rejects PDF, legacy XLS, HTML, JSON, empty and unknown payloads with Spanish guidance', () => {
    const cases: Array<[Parameters<typeof sniffFinancialFile>[0], string, string]> = [
      [{ bytes: new TextEncoder().encode('%PDF-1.7 ...') }, 'unsupported', 'PDF_NOT_SUPPORTED'],
      [{ bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1]) }, 'unsupported', 'XLS_LEGACY_NOT_SUPPORTED'],
      [{ contentText: '<!DOCTYPE html><html><body>Sesión expirada</body></html>' }, 'unsupported', 'HTML_NOT_SUPPORTED'],
      [{ contentText: '[{"folio":1}]' }, 'unsupported', 'JSON_NOT_SUPPORTED'],
      [{ contentText: '   ' }, 'unknown', 'EMPTY_FILE'],
      [{ contentText: 'hola mundo\nsin columnas' }, 'unknown', 'UNRECOGNIZED_FORMAT'],
      [{ contentText: '<?xml version="1.0"?><Factura/>' }, 'unknown', 'UNRECOGNIZED_FORMAT'],
      [{ bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]) }, 'unsupported', 'XLSX_UNREADABLE'],
      [{ contentBase64: '***not base64***' }, 'unsupported', 'INVALID_BASE64'],
    ];
    for (const [input, kind, reasonCode] of cases) {
      const res = sniffFinancialFile(input);
      expect(res.kind, reasonCode).toBe(kind);
      expect(res.reasonCode, reasonCode).toBe(reasonCode);
      expect(res.guidance, reasonCode).toMatch(/[a-záéíóúñ]/i);
      expect(res.willDowngradeToPartial, reasonCode).toBe(true);
      expect(res.recordCount).toBe(0);
    }
    expect(sniffFinancialFile({ contentText: '{"x":1}' }).guidance).toContain(
      'Descarga las cesiones en formato TXT desde el SII',
    );
  });

  it('accepts base64 payloads and enforces the 5 MiB cap before decoding', () => {
    const csv = 'Fecha;Descripcion;Monto\n03/11/2026;Pago;-1.000';
    const res = sniffFinancialFile({ contentBase64: Buffer.from(csv, 'utf8').toString('base64') });
    expect(res.kind).toBe('bank_csv');
    expect(res.recordCount).toBe(1);
    expect(res.payloadSha256).toBe(crypto.createHash('sha256').update(csv).digest('hex'));

    const huge = 'A'.repeat(Math.ceil((5 * 1024 * 1024 * 4) / 3) + 16);
    expect(sniffFinancialFile({ contentBase64: huge })).toMatchObject({
      kind: 'unsupported',
      reasonCode: 'FILE_TOO_LARGE',
    });
  });

  it('flags a cartola whose preamble or filename declares a different company RUT', () => {
    const csv = [
      `Banco de Chile;RUT Empresa: ${OTHER_COMPANY_RUT}`,
      'Fecha;Descripción;Cargo;Abono',
      `03/11/2026;TEF a proveedor RUT ${EXPECTED_ENTITY_RUT};1.000;`,
    ].join('\n');
    const mismatch = sniffFinancialFile({ contentText: csv, expectedEntityRut: EXPECTED_ENTITY_RUT });
    expect(mismatch.kind).toBe('bank_csv');
    expect(mismatch.detectedHolderRut).toBe(OTHER_COMPANY_RUT);
    expect(mismatch.crossRutMismatch).toEqual({ expectedRut: EXPECTED_ENTITY_RUT, detectedRut: OTHER_COMPANY_RUT });
    expect(mismatch.willDowngradeToPartial).toBe(true);

    for (const label of ['RUT:;', '"Rut Titular:";"']) {
      const separateCells = sniffFinancialFile({
        contentText: csv.replace('RUT Empresa: ', label), expectedEntityRut: EXPECTED_ENTITY_RUT,
      });
      expect(separateCells.crossRutMismatch?.detectedRut, label).toBe(OTHER_COMPANY_RUT);
    }

    // Data-row RUTs (counterparties) never count as the holder.
    const ok = sniffFinancialFile({
      contentText: csv.replace(`RUT Empresa: ${OTHER_COMPANY_RUT}`, `RUT Empresa: ${EXPECTED_ENTITY_RUT}`),
      expectedEntityRut: '76.086.428-5',
    });
    expect(ok.crossRutMismatch).toBeNull();
    expect(ok.detectedHolderRut).toBe(EXPECTED_ENTITY_RUT);
    expect(ok.willDowngradeToPartial).toBe(false);

    const byFilename = sniffFinancialFile({
      filename: `RCV_COMPRA_REGISTRO_${OTHER_COMPANY_RUT}_202611.csv`,
      contentText: [
        'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
        '33;11.111.111-1;Proveedor;1;01/11/2026;1.000',
      ].join('\n'),
      expectedEntityRut: EXPECTED_ENTITY_RUT,
    });
    expect(byFilename.kind).toBe('sii_rcv_csv');
    expect(byFilename.crossRutMismatch).toEqual({ expectedRut: EXPECTED_ENTITY_RUT, detectedRut: OTHER_COMPANY_RUT });

    // Without an expected RUT, nothing is flagged.
    expect(sniffFinancialFile({ contentText: csv }).crossRutMismatch).toBeNull();
  });

  describe('Banco de Chile "Cartola Emitida": text with an .xls name', () => {
    const statement = (holder: string) => new TextEncoder().encode([
      `EMPRESA EJEMPLO SpA                         ${holder} cta:000012345678`,
      'Fecha;Detalle Movimiento;Cheque o Cargo;Deposito o Abono;Saldo;Docto. Nro.;Trn;Caja;Sucursal',
      '23/11/2026;PAGO:PROVEEDOR EJEMPLO             ;+0000003640;00000000000;+0000000031965;00000000000;0000000000;0000000000;OF. CENTRO',
      `24/11/2026;TRASPASO A:${OTHER_COMPANY_RUT}          ;+0000001965;00000000000;+0000000030000;00000000000;0000000000;0000000000;OF. CENTRO`,
      '25/11/2026;DEPOSITO EN EFECTIVO               ;00000000000;+0000020000;+0000000050000;00000000000;0000000000;0000000000;OF. CENTRO',
      '',
    ].join('\r\n'));
    const read = (holder: string, expectedEntityRut?: string) => sniffFinancialFile({
      filename: 'cartola.xls', bytes: statement(holder), ...(expectedEntityRut ? { expectedEntityRut } : {}),
    });

    it('is read whole: directions, balance, account and holder', () => {
      const res = read(`(0${EXPECTED_ENTITY_RUT})`, EXPECTED_ENTITY_RUT);
      expect(res).toMatchObject({
        kind: 'bank_csv', reasonCode: null, warnings: [], willDowngradeToPartial: false,
        detectedHolderRut: EXPECTED_ENTITY_RUT, crossRutMismatch: null,
      });
      expect(res.bank!.transactions.map((tx) => [tx.direction, tx.amountClp])).toEqual([['outflow', 3640], ['outflow', 1965], ['inflow', 20_000]]);
      expect(res.bank).toMatchObject({ notRead: [], problems: [], accountKey: crypto.createHash('sha256').update('12345678').digest('hex') });
    });

    it('is refused for another company, and accepted if one of several RUTs is the active one', () => {
      expect(read(`(0${OTHER_COMPANY_RUT})`, EXPECTED_ENTITY_RUT).crossRutMismatch).toEqual({
        expectedRut: EXPECTED_ENTITY_RUT, detectedRut: OTHER_COMPANY_RUT,
      });
      expect(read(`(0${OTHER_COMPANY_RUT}) (0${EXPECTED_ENTITY_RUT})`, EXPECTED_ENTITY_RUT).crossRutMismatch).toBeNull();
      expect(
        detectBankStatementEntityMismatch({
          contentText: new TextDecoder().decode(statement(`(0${OTHER_COMPANY_RUT})`)),
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }),
      ).toEqual({ expectedRut: EXPECTED_ENTITY_RUT, detectedRut: OTHER_COMPANY_RUT });
    });

    it('ignores RUTs in movements, also above the columns, and no holder changes nothing', () => {
      expect(read('', EXPECTED_ENTITY_RUT)).toMatchObject({ detectedHolderRut: null, crossRutMismatch: null });
      const above = [`22/11/2026;PAGO RUT ${OTHER_COMPANY_RUT};100`, 'Fecha;Descripción;Cargo;Abono', '23/11/2026;TEF;100;'].join('\n');
      expect(sniffFinancialFile({ contentText: above, expectedEntityRut: EXPECTED_ENTITY_RUT }).crossRutMismatch).toBeNull();
    });
  });

  it('refuses an unloadable credit note when the purchases file has no SII scope, and accepts header-only monthly REGISTRO files', () => {
    const unreadCn = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      `61;${OTHER_COMPANY_RUT};Proveedor SpA;701;bad-date;-500.000`,
    ].join('\n');
    expect(sniffFinancialFile({ filename: 'compras.csv', contentText: unreadCn })).toMatchObject({
      kind: 'sii_rcv_csv',
      reasonCode: 'RCV_CREDIT_NOTE_UNREADABLE',
      willDowngradeToPartial: true,
    });

    // All unread credit note types (60, 106, 112) also fail closed when the file has no SII scope.
    for (const type of ['60', '106', '112'] as const) {
      const unsupportedCn = [
        'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
        `${type};${OTHER_COMPANY_RUT};Proveedor SpA;705;01/11/2026;500.000`,
      ].join('\n');
      expect(sniffFinancialFile({ filename: 'compras.csv', contentText: unsupportedCn })).toMatchObject({
        kind: 'sii_rcv_csv',
        reasonCode: 'RCV_CREDIT_NOTE_UNREADABLE',
        guidance: expect.stringContaining(`tipo ${type}`),
        willDowngradeToPartial: true,
      });
    }

    // With original SII filename scope, it loads as partial (tracking the unread credit note).
    const scopedName = `RCV_COMPRA_REGISTRO_${EXPECTED_ENTITY_RUT}_202611.csv`;
    const scoped = sniffFinancialFile({ filename: scopedName, contentText: unreadCn, expectedEntityRut: EXPECTED_ENTITY_RUT });
    expect(scoped).toMatchObject({ kind: 'sii_rcv_csv', reasonCode: null, willDowngradeToPartial: true });
    expect(scoped.purchases?.creditNotes).toHaveLength(1);
    expect(scoped.purchases?.creditNotes[0]).toMatchObject({ type: '61', folio: '701', amountClp: 500_000 });

    // Negative DTE 61 amount parses cleanly as positive deduction amount.
    const validNegCn = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      `61;${OTHER_COMPANY_RUT};Proveedor SpA;702;01/11/2026;-$300.000`,
    ].join('\n');
    expect(parseSiiRcvCsv(validNegCn, { filename: scopedName }).rows).toMatchObject([
      { documentType: 'dte_61', folio: '702', amountClp: 300_000 },
    ]);

    // Header-only monthly REGISTRO file is valid with 0 rows.
    const headerOnly = 'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total\n';
    expect(parseSiiRcvCsv(headerOnly, { filename: scopedName })).toMatchObject({
      rows: [],
      warnings: [],
      scope: { section: 'REGISTRO', month: '202611', documentType: null },
    });
  });

  it('sanitizes preview rows (formula prefixes, control chars) and caps them at 5', () => {
    const rows = Array.from({ length: 8 }, (_, i) => `0${i + 1}/11/2026;=HYPERLINK(x)\tline${i};${i + 1}.000;`);
    const res = sniffFinancialFile({ contentText: ['Fecha;Glosa;Cargo;Abono', ...rows].join('\n') });
    expect(res.recordCount).toBe(8);
    expect(res.sampleRows).toHaveLength(5);
    expect(res.sampleRows[0]!['description']).toBe("'=HYPERLINK(x) line0");
    expect(res.sampleRows[0]!['amountClp']).toBe(1000);
  });

  it('refuses non-REGISTRO RCV sections and rows with Fecha Reclamo', () => {
    const claimedNoTypeCol = [
      'Nro;Tipo Compra;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Fecha Acuse;Fecha Reclamo;Monto Total',
      `1;Del Giro;${OTHER_COMPANY_RUT};Proveedor SpA;901;01/11/2026;02/11/2026;;05/11/2026;1000000`,
    ].join('\n');
    const claimedWithTypeCol = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Reclamo;Monto Total',
      `33;${OTHER_COMPANY_RUT};Proveedor SpA;901;01/11/2026;05/11/2026;1000000`,
    ].join('\n');

    for (const filename of [
      `RCV_COMPRA_RECLAMADO_${EXPECTED_ENTITY_RUT}_202611_33.csv`,
      `RCV_COMPRA_RECLAMADO_${EXPECTED_ENTITY_RUT}_202611.csv`,
      `RCV_COMPRA_PENDIENTE_${EXPECTED_ENTITY_RUT}_202611_33.csv`,
      `RCV_COMPRA_NO_INCLUIR_${EXPECTED_ENTITY_RUT}_202611_33.csv`,
    ]) {
      const parsed = parseSiiRcvCsv(claimedWithTypeCol, { filename });
      expect(parsed.rows).toEqual([]);
      expect(parsed.error?.code).toBe('RCV_NON_REGISTRO_SECTION');
      expect(sniffFinancialFile({ filename, contentText: claimedWithTypeCol })).toMatchObject({
        reasonCode: 'RCV_NON_REGISTRO_SECTION',
        recordCount: 0,
        willDowngradeToPartial: true,
      });
    }

    // Even when renamed (no RECLAMADO in filename), a row with Fecha Reclamo is refused.
    const renamed = parseSiiRcvCsv(claimedWithTypeCol, { filename: 'compras.csv' });
    expect(renamed.rows).toEqual([]);
    expect(renamed.error?.code).toBe('RCV_CLAIMED_INVOICES_NOT_PAYABLE');
    expect(sniffFinancialFile({ filename: 'compras.csv', contentText: claimedWithTypeCol })).toMatchObject({
      reasonCode: 'RCV_CLAIMED_INVOICES_NOT_PAYABLE',
      recordCount: 0,
      willDowngradeToPartial: true,
    });

    // Per-type RECLAMADO file without Tipo Doc column is also refused.
    expect(
      sniffFinancialFile({
        filename: `RCV_COMPRA_RECLAMADO_${EXPECTED_ENTITY_RUT}_202611_33.csv`,
        contentText: claimedNoTypeCol,
      }),
    ).toMatchObject({ reasonCode: 'RCV_NON_REGISTRO_SECTION', recordCount: 0 });
  });

  it('detectBankStatementEntityMismatch catches another company RUT in preamble', () => {
    const csv = [
      'RUT: 77.111.222-6',
      'Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion',
      '03/11/2026;Pago 913;1.000.000;;66.666.666-6;913;OP-913',
    ].join('\n');
    expect(
      detectBankStatementEntityMismatch({ contentText: csv, expectedEntityRut: '76111222-8' }),
    ).toEqual({ expectedRut: '76111222-8', detectedRut: '77111222-6' });
    expect(
      detectBankStatementEntityMismatch({ contentText: csv, expectedEntityRut: '77111222-6' }),
    ).toBeNull();
  });

  it('Issue #9: flags partial RPETC filters, unconfirmed layouts, unknown doc types, RCV doc-type mismatch, empty bank CSV, gzip, and row limits', () => {
    const SII_TXT_HEADER =
      'VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;MNT_CESION;FCH_VENCIMIENTO';
    const syntheticRow = `66666666-6;Cesion Vigente;${EXPECTED_ENTITY_RUT};null;33;Factura Electronica;5050;2026-11-01;1000000;66666666-6;PROVEEDOR SINTETICO SPA;a@s.example;88888888-8;FACTORING SINTETICO SPA;b@s.example;2026-11-05 10:00;1000000;2026-12-05`;

    // 1. Partial filters in DATOS_CONSULTA must prevent complete while preserving positive cessions.
    for (const extraFilter of [
      'CEDENTE=66666666-6',
      'RUT_CEDENTE=66666666-6',
      'CESIONARIO=88888888-8',
      'FOLIO=5050',
      'TIPO_DOC=33',
      'ESTADO=VIGENTE',
    ]) {
      const txt = [
        `DATOS_CONSULTA; RUT=${EXPECTED_ENTITY_RUT};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=30112026;${extraFilter}`,
        SII_TXT_HEADER,
        syntheticRow,
      ].join('\r\n');
      const parsed = parseSiiRpetcCsv(txt);
      expect(parsed.cessions).toHaveLength(1);
      expect(parsed.query?.partialFilters).toEqual([extraFilter]);
      expect(parsed.warnings.some((w) => w.startsWith('RPETC_PARTIAL_FILTER'))).toBe(true);

      const sniffed = sniffFinancialFile({ contentText: txt, expectedEntityRut: EXPECTED_ENTITY_RUT });
      expect(sniffed).toMatchObject({
        kind: 'sii_rpetc_csv',
        recordCount: 1,
        reasonCode: 'RPETC_PARTIAL_FILTER',
        willDowngradeToPartial: true,
        coveredPeriod: null,
      });
    }

    // 2. DATOS_CONSULTA paired with a non-official 6-column CSV layout -> RPETC_UNCONFIRMED_LAYOUT
    const unconfirmedLayout = [
      `DATOS_CONSULTA; RUT=${EXPECTED_ENTITY_RUT};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=30112026`,
      'RUT Emisor;Tipo DTE;Folio;RUT Cesionario;Razon Social Cesionario;Fecha Cesion',
      '66666666-6;33;5050;88888888-8;Factoring Sintetico S.A.;01/11/2026',
    ].join('\n');
    expect(
      sniffFinancialFile({ contentText: unconfirmedLayout, expectedEntityRut: EXPECTED_ENTITY_RUT }),
    ).toMatchObject({
      kind: 'sii_rpetc_csv',
      reasonCode: 'RPETC_UNCONFIRMED_LAYOUT',
      willDowngradeToPartial: true,
      coveredPeriod: null,
    });

    // 3. Unknown TIPO_DOC in RPETC TXT and XML emits warning (never silent complete)
    const unknownDocTxt = [
      `DATOS_CONSULTA; RUT=${EXPECTED_ENTITY_RUT};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=30112026`,
      SII_TXT_HEADER,
      syntheticRow.replace(';33;', ';99;'),
    ].join('\r\n');
    expect(parseSiiRpetcCsv(unknownDocTxt).warnings.some((w) => /unknown SII document type/i.test(w))).toBe(true);
    expect(
      sniffFinancialFile({ contentText: unknownDocTxt, expectedEntityRut: EXPECTED_ENTITY_RUT })
        .willDowngradeToPartial,
    ).toBe(true);

    const unknownDocXml = `<?xml version="1.0" encoding="ISO-8859-1"?><AEC><Cesion><IdDTE><TipoDTE>99</TipoDTE><RUTEmisor>66666666-6</RUTEmisor><RUTReceptor>${EXPECTED_ENTITY_RUT}</RUTReceptor><Folio>5050</Folio></IdDTE><Cesionario><RUT>88888888-8</RUT><RazonSocial>Factoring Sintetico S.A.</RazonSocial></Cesionario><FchCesion>2026-11-01</FchCesion></Cesion></AEC>`;
    expect(parseSiiRpetcXml(unknownDocXml).warnings.some((w) => /unknown SII document type/i.test(w))).toBe(true);

    // 4. RCV filename document type disagreeing with Tipo Doc column emits warning (downgrades to partial)
    const mismatchRcv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '34;66666666-6;Proveedor Sintetico SpA;5050;01/11/2026;1000000',
    ].join('\n');
    const parsedMismatch = parseSiiRcvCsv(mismatchRcv, {
      filename: `RCV_COMPRA_REGISTRO_${EXPECTED_ENTITY_RUT}_202611_33.csv`,
    });
    expect(parsedMismatch.rows).toHaveLength(1);
    expect(parsedMismatch.warnings.some((w) => /does not match filename type/i.test(w))).toBe(true);
    expect(
      sniffFinancialFile({
        filename: `RCV_COMPRA_REGISTRO_${EXPECTED_ENTITY_RUT}_202611_33.csv`,
        contentText: mismatchRcv,
        expectedEntityRut: EXPECTED_ENTITY_RUT,
      }).willDowngradeToPartial,
    ).toBe(true);

    // 5. Empty bank CSV (header + footer, 0 transactions) emits warning (degrades to partial)
    const emptyBankCsv = [
      'Banco de Chile;Cartola Histórica',
      'Fecha;Descripción;Canal o Sucursal;Cargos (CLP);Abonos (CLP);Saldo (CLP)',
      'Total cargos;;;0;;',
    ].join('\n');
    const parsedEmptyBank = parseBankStatementCsv(emptyBankCsv);
    expect(parsedEmptyBank.transactions).toEqual([]);
    expect(parsedEmptyBank.warnings.some((w) => /no transaction rows/i.test(w))).toBe(true);
    expect(sniffFinancialFile({ contentText: emptyBankCsv })).toMatchObject({
      kind: 'bank_csv',
      recordCount: 0,
      willDowngradeToPartial: true,
    });

    // 6. Gzip archive is rejected atomically with GZIP_NOT_SUPPORTED
    const gzipBytes = zlib.gzipSync(Buffer.from('hello,world\n', 'utf8'));
    expect(sniffFinancialFile({ filename: 'compras.csv.gz', bytes: gzipBytes })).toMatchObject({
      kind: 'unsupported',
      container: 'binary',
      reasonCode: 'GZIP_NOT_SUPPORTED',
      willDowngradeToPartial: true,
    });

    // 7. Text files exceeding SNIFFER_LIMITS.maxRows are rejected atomically with FILE_TOO_MANY_ROWS
    const tooManyRows = `${'a\n'.repeat(SNIFFER_LIMITS.maxRows)}b\n`;
    expect(sniffFinancialFile({ filename: 'huge.csv', contentText: tooManyRows })).toMatchObject({
      kind: 'unsupported',
      reasonCode: 'FILE_TOO_MANY_ROWS',
      willDowngradeToPartial: true,
    });

    // 8. Public compatibility matrix marks zero formats as enabled for pilots before private corroboration
    //    and stays 100% synchronized byte-for-byte with docs/FILE-COVERAGE-COMPATIBILITY.md
    expect(FILE_FORMAT_COMPATIBILITY_MATRIX.length).toBeGreaterThanOrEqual(6);
    expect(
      FILE_FORMAT_COMPATIBILITY_MATRIX.every(
        (entry) =>
          (entry.pilotStatus === 'uncorroborated_disabled' ||
            entry.pilotStatus === 'rejected_atomically') &&
          entry.pilotCorroboration === entry.pilotStatus &&
          typeof entry.recognizedFormat === 'boolean',
      ),
    ).toBe(true);
    expect(
      FILE_FORMAT_COMPATIBILITY_MATRIX.filter((entry) => entry.canEnableClean).map((e) => e.id),
    ).toEqual(['sii_rpetc_txt_deudor_unfiltered']);

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const docPath = path.join(repoRoot, 'docs/FILE-COVERAGE-COMPATIBILITY.md');
    const docBlock = extractFileFormatMatrixBlock(fs.readFileSync(docPath, 'utf8'));
    expect(docBlock).toBe(renderFileFormatCompatibilityMarkdown(FILE_FORMAT_COMPATIBILITY_MATRIX));
  });

  describe('bank CSV heading holder RUT (unlabeled and leading-zero RUTs)', () => {
    const makeBankCsv = (headingLine: string) =>
      [
        headingLine,
        'Fecha;Detalle Movimiento;Cheque o Cargo;Deposito o Abono;Saldo',
        `23/11/2026;PAGO:PROVEEDOR ${OTHER_COMPANY_RUT};3640;0;31965`,
        '25/11/2026;DEPOSITO EN EFECTIVO;0;20000;51965',
      ].join('\r\n');

    it('accepts unlabeled leading-zero RUT matching the active company and refuses another company on both sniff and detect helpers', () => {
      const ownCsv = makeBankCsv(`EMPRESA EJEMPLO SpA (0${EXPECTED_ENTITY_RUT}) cta:000012345678`);
      expect(
        sniffFinancialFile({
          filename: 'cartola.xls',
          contentText: ownCsv,
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }),
      ).toMatchObject({
        kind: 'bank_csv',
        detectedHolderRut: EXPECTED_ENTITY_RUT,
        crossRutMismatch: null,
      });
      expect(
        detectBankStatementEntityMismatch({
          filename: 'cartola.xls',
          contentText: ownCsv,
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }),
      ).toBeNull();

      const otherCsv = makeBankCsv(`OTRA EMPRESA SpA (0${OTHER_COMPANY_RUT}) cta:000012345678`);
      expect(
        sniffFinancialFile({
          filename: 'cartola.xls',
          contentText: otherCsv,
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }).crossRutMismatch,
      ).toEqual({
        expectedRut: EXPECTED_ENTITY_RUT,
        detectedRut: OTHER_COMPANY_RUT,
      });
      expect(
        detectBankStatementEntityMismatch({
          filename: 'cartola.xls',
          contentText: otherCsv,
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }),
      ).toEqual({
        expectedRut: EXPECTED_ENTITY_RUT,
        detectedRut: OTHER_COMPANY_RUT,
      });
    });

    it('accepts when multiple heading RUTs include the active company and ignores dated movement lines above columns', () => {
      const multiCsv = makeBankCsv(
        `EMPRESA EJEMPLO SpA (0${OTHER_COMPANY_RUT}) (0${EXPECTED_ENTITY_RUT})`,
      );
      expect(
        sniffFinancialFile({ contentText: multiCsv, expectedEntityRut: EXPECTED_ENTITY_RUT })
          .crossRutMismatch,
      ).toBeNull();
      expect(
        detectBankStatementEntityMismatch({
          contentText: multiCsv,
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }),
      ).toBeNull();

      const datedAbove = [
        `22/11/2026;PAGO RUT ${OTHER_COMPANY_RUT};100`,
        'Fecha;Descripción;Cargo;Abono',
        '23/11/2026;TEF;100;',
      ].join('\n');
      expect(
        sniffFinancialFile({ contentText: datedAbove, expectedEntityRut: EXPECTED_ENTITY_RUT })
          .crossRutMismatch,
      ).toBeNull();
      expect(
        detectBankStatementEntityMismatch({
          contentText: datedAbove,
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }),
      ).toBeNull();
    });

    it('never treats supplier RUTs inside OFX/QFX <NAME>/<MEMO> tags as the account holder', () => {
      const ofxWithSupplierRut = [
        'OFXHEADER:100',
        'DATA:OFXSGML',
        '<OFX>',
        '<BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>',
        '<STMTTRN>',
        '<TRNTYPE>DEBIT</TRNTYPE>',
        '<DTPOSTED>20261123</DTPOSTED>',
        '<TRNAMT>-500000</TRNAMT>',
        '<FITID>TX-OFX-1</FITID>',
        `<NAME>Proveedor ${OTHER_COMPANY_RUT}</NAME>`,
        `<MEMO>Pago factura RUT ${OTHER_COMPANY_RUT}</MEMO>`,
        '</STMTTRN>',
        '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1>',
        '</OFX>',
      ].join('\n');
      expect(
        detectBankStatementEntityMismatch({
          filename: 'cartola.ofx',
          contentText: ofxWithSupplierRut,
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }),
      ).toBeNull();
      expect(
        sniffFinancialFile({
          filename: 'cartola.ofx',
          contentText: ofxWithSupplierRut,
          expectedEntityRut: EXPECTED_ENTITY_RUT,
        }).crossRutMismatch,
      ).toBeNull();
    });
  });
});
