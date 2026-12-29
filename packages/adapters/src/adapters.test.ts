import { describe, expect, it } from 'vitest';
import { splitCsvLine } from './csv-utils.js';
import {
  buildPaymentBatchCsv,
  canonicalizeFolio,
  formatRut,
  isValidRut,
  normalizeRut,
  parseSiiRcvCsv,
  parseSiiRpetcCsv,
  parseSiiRpetcXml,
  sniffFinancialFile,
} from './index.js';

describe('Chilean RUT utilities', () => {
  it('normalizes, formats, and validates Modulo 11 RUTs including K', () => {
    expect(normalizeRut('76.123.456-k')).toBe('76123456-K');
    expect(formatRut('111111111')).toBe('11.111.111-1');
    expect(isValidRut('11.111.111-1')).toBe(true);
    expect(isValidRut('76.086.428-5')).toBe(true);
    expect(isValidRut('76.086.428-9')).toBe(false);
  });
});

describe('SII RCV CSV parser', () => {
  it('parses Chilean semicolon-delimited SII Registro de Compras CSV with BOM', () => {
    const csv = [
      '\uFEFFTipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Exento;Monto Neto;Monto Total',
      '33;76.086.428-5;Servicios Logistica Sur SpA;1042;02/11/2026;0;3781513;4500000',
      '61;76.086.428-5;Servicios Logistica Sur SpA;88;03/11/2026;0;500000;595000',
    ].join('\n');

    const res = parseSiiRcvCsv(csv);
    expect(res.warnings).toEqual([]);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]).toMatchObject({
      issuerRut: '76086428-5',
      issuerName: 'Servicios Logistica Sur SpA',
      folio: '1042',
      documentType: 'dte_33',
      amountClp: 4_500_000,
      siiReceivedAt: null,
    });
    expect(res.rows[1]?.documentType).toBe('dte_61');
    expect(res.payloadSha256).toHaveLength(64);
  });

  it('parses optional Fecha Recepcion / Fecha Acuse into siiReceivedAt without fabricating missing values', () => {
    const csv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
      '33;76.086.428-5;Servicios Logistica Sur SpA;1042;02/11/2026;03/11/2026 09:30:00;4500000',
      '33;76.086.428-5;Servicios Logistica Sur SpA;1043;02/11/2026;;1200000',
    ].join('\n');

    const res = parseSiiRcvCsv(csv);
    expect(res.warnings).toEqual([]);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]?.issuedAt).toEqual(new Date('2026-11-02T12:00:00Z'));
    expect(res.rows[0]?.siiReceivedAt).toEqual(new Date('2026-11-03T09:30:00Z'));
    expect(res.rows[1]?.siiReceivedAt).toBeNull();

    const csvAcuse = [
      'Tipo Doc;RUT Proveedor;Folio;Fecha Acuse;Fecha Docto;Monto Total',
      '33;76.086.428-5;1044;04/11/2026;02/11/2026;3000000',
    ].join('\n');
    const resAcuse = parseSiiRcvCsv(csvAcuse);
    expect(resAcuse.warnings).toEqual([]);
    expect(resAcuse.rows[0]?.issuedAt).toEqual(new Date('2026-11-02T12:00:00Z'));
    expect(resAcuse.rows[0]?.siiReceivedAt).toEqual(new Date('2026-11-04T12:00:00Z'));
  });

  it('canonicalizes leading-zero folios, enforces strict integer CLP amounts, rejects rollover dates, and warns on unknown document types', () => {
    expect(canonicalizeFolio('004002')).toBe('4002');
    expect(canonicalizeFolio('000')).toBe('0');
    expect(canonicalizeFolio('  000010  ')).toBe('10');
    expect(canonicalizeFolio('   ')).toBe('');

    const csv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '33;76.086.428-5;Proveedor OK;004002;02/11/2026;1.500.000',
      '33;76.086.428-5;Decimal Dot Bug;4003;02/11/2026;1500000.00',
      '33;76.086.428-5;Decimal Comma Bug;4004;02/11/2026;1.234,50',
      '33;76.086.428-5;Rollover Date Bug;4005;31/02/2026;500000',
      '99;76.086.428-5;Unknown Type;000;03/11/2026;250000',
    ].join('\n');

    const res = parseSiiRcvCsv(csv);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]).toMatchObject({
      folio: '4002',
      amountClp: 1_500_000,
      documentType: 'dte_33',
    });
    expect(res.rows[1]).toMatchObject({
      folio: '0',
      amountClp: 250_000,
      documentType: 'other',
    });
    // Decimal dot, decimal comma, invalid Feb 31 are unread; row 6 warns on unknown doc type 99
    expect(res.notRead.map((r) => r.row)).toEqual([3, 4, 5]);
    expect(res.warnings).toHaveLength(4);
    expect(res.warnings.some((w) => w.includes('1500000.00'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('1.234,50'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('31/02/2026'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('unknown SII document type'))).toBe(true);

    // Fail-closed: an otherwise valid file with unknown numeric docType 99 still downgrades to partial
    const unknownOnlyCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '99;76.086.428-5;Unknown Type;4006;03/11/2026;250000',
    ].join('\n');
    const sniffed = sniffFinancialFile({ filename: 'compras.csv', contentText: unknownOnlyCsv });
    expect(sniffed.kind).toBe('sii_rcv_csv');
    expect(sniffed.recordCount).toBe(1);
    expect(sniffed.willDowngradeToPartial).toBe(true);
    expect(sniffed.warnings.some((w) => w.includes('unknown SII document type'))).toBe(true);
  });
});

describe('SII RPETC CSV & XML parsers', () => {
  it('parses RPETC CSV cessions', () => {
    const csv = [
      'RUT Emisor;Tipo DTE;Folio;RUT Cesionario;Razon Social Cesionario;Fecha Cesion',
      '76.086.428-5;33;1042;96.888.777-K;Factoring Andes SpA;02/11/2026 09:15:00',
    ].join('\n');

    const res = parseSiiRpetcCsv(csv);
    expect(res.warnings).toEqual([]);
    expect(res.cessions).toHaveLength(1);
    expect(res.cessions[0]).toMatchObject({
      issuerRut: '76086428-5',
      documentType: 'dte_33',
      folio: '1042',
      cessionaireRut: '96888777-K',
      cessionaireName: 'Factoring Andes SpA',
    });
  });

  it('parses RPETC / AEC XML <Cesion> blocks', () => {
    const xml = `
      <AEC>
        <Cesion>
          <IdDTE>
            <TipoDTE>33</TipoDTE>
            <RUTEmisor>76.086.428-5</RUTEmisor>
            <Folio>1042</Folio>
            <FchEmis>2026-11-01</FchEmis>
          </IdDTE>
          <Cesionario>
            <RUT>96.777.888-9</RUT>
            <RazonSocial>Factoring Pacifico S.A.</RazonSocial>
          </Cesionario>
          <FchCesion>2026-11-02</FchCesion>
        </Cesion>
      </AEC>
    `;

    const res = parseSiiRpetcXml(xml);
    expect(res.warnings).toEqual([]);
    expect(res.cessions).toHaveLength(1);
    expect(res.cessions[0]).toMatchObject({
      issuerRut: '76086428-5',
      folio: '1042',
      cessionaireRut: '96777888-9',
      cessionaireName: 'Factoring Pacifico S.A.',
    });
  });

  it('fails closed on empty/1-line/HTML RPETC CSV and unrecognized RPETC XML, handles quoted CSV cells, and canonicalizes leading-zero folios', () => {
    // Empty CSV -> MALFORMED_RPETC_CSV warning
    const emptyCsv = parseSiiRpetcCsv('   \n  ');
    expect(emptyCsv.cessions).toEqual([]);
    expect(emptyCsv.warnings[0]).toContain('MALFORMED_RPETC_CSV');

    // 1-line garbage text -> MALFORMED_RPETC_CSV warning (never false clean!)
    const badOneLine = parseSiiRpetcCsv('SII temporalmente no disponible');
    expect(badOneLine.cessions).toEqual([]);
    expect(badOneLine.warnings[0]).toContain('MALFORMED_RPETC_CSV');

    // HTML error page -> MALFORMED_RPETC_CSV warning
    const htmlCsv = parseSiiRpetcCsv('<!DOCTYPE html><html><body>Error 503</body></html>');
    expect(htmlCsv.cessions).toEqual([]);
    expect(htmlCsv.warnings[0]).toContain('MALFORMED_RPETC_CSV');

    // Valid header-only 1-line RPETC CSV -> 0 cessions, 0 warnings
    const validHeaderOnly = parseSiiRpetcCsv(
      'RUT Emisor;Tipo DTE;Folio;RUT Cesionario;Razon Social Cesionario;Fecha Cesion',
    );
    expect(validHeaderOnly.cessions).toEqual([]);
    expect(validHeaderOnly.warnings).toEqual([]);

    // Quote-aware comma CSV with embedded comma in cessionaire name + leading-zero folio
    const quotedCsv = [
      'RUT Emisor,Tipo DTE,Folio,RUT Cesionario,Razon Social Cesionario,Fecha Cesion',
      '76.086.428-5,33,004002,96.888.777-K,"Factoring Andes, SpA",02/11/2026 09:15:00',
    ].join('\n');
    const parsedQuoted = parseSiiRpetcCsv(quotedCsv);
    expect(parsedQuoted.warnings).toEqual([]);
    expect(parsedQuoted.cessions).toHaveLength(1);
    expect(parsedQuoted.cessions[0]).toMatchObject({
      folio: '4002',
      cessionaireName: 'Factoring Andes, SpA',
    });

    // Unrecognized XML & HTML error page -> UNRECOGNIZED_RPETC_XML warning
    const htmlXml = parseSiiRpetcXml('<html><body>Login required</body></html>');
    expect(htmlXml.cessions).toEqual([]);
    expect(htmlXml.warnings[0]).toContain('UNRECOGNIZED_RPETC_XML');

    const bogusXml = parseSiiRpetcXml('<Error><Message>Unavailable</Message></Error>');
    expect(bogusXml.cessions).toEqual([]);
    expect(bogusXml.warnings[0]).toContain('UNRECOGNIZED_RPETC_XML');

    // Valid XML with leading-zero folio canonicalized
    const xmlLeadingZero = `<EnvioAEC><Cesion><IdDTE><TipoDTE>33</TipoDTE><RUTEmisor>76.086.428-5</RUTEmisor><Folio>004002</Folio></IdDTE><Cesionario><RUT>96.777.888-9</RUT><RazonSocial>Factoring Sur</RazonSocial></Cesionario><FchCesion>2026-11-02</FchCesion></Cesion></EnvioAEC>`;
    const parsedXml = parseSiiRpetcXml(xmlLeadingZero);
    expect(parsedXml.warnings).toEqual([]);
    expect(parsedXml.cessions[0]?.folio).toBe('4002');
  });
});

describe('Fail-closed Payment Batch CSV Exporter', () => {
  const now = new Date('2026-11-02T12:00:00Z');
  const validUntil = new Date('2026-11-03T12:00:00Z');

  it('exports CSV when every obligation is clean, fresh, and actively approved', () => {
    const out = buildPaymentBatchCsv(
      [
        {
          obligationId: 'obl-1',
          issuerRut: '76086428-5',
          issuerName: 'Servicios Sur SpA',
          documentType: 'dte_33',
          folio: '1042',
          amountClp: 4_500_000,
          latestAssessment: {
            id: 'ass-1',
            result: 'clean',
            reasonCode: 'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
            cleanValidUntil: validUntil,
          },
          latestDecision: {
            id: 'dec-1',
            action: 'approve_for_payment',
            status: 'active',
          },
        },
      ],
      now,
    );

    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.exportedCount).toBe(1);
      expect(out.totalAmountClp).toBe(4_500_000);
      expect(out.csv).toContain('76086428-5;Servicios Sur SpA;dte_33;1042;4500000;ass-1;dec-1;');
    }
  });

  it('blocks the ENTIRE batch if any invoice is superseded_by_recheck, expired, or missing_evidence', () => {
    const out = buildPaymentBatchCsv(
      [
        {
          obligationId: 'obl-bad-1',
          issuerRut: '76086428-5',
          documentType: 'dte_33',
          folio: '1042',
          amountClp: 4_500_000,
          latestAssessment: {
            id: 'ass-2',
            result: 'exception',
            reasonCode: 'LATE_CESSION_DETECTED',
            cleanValidUntil: null,
          },
          latestDecision: {
            id: 'dec-1',
            action: 'approve_for_payment',
            status: 'superseded_by_recheck',
          },
        },
        {
          obligationId: 'obl-bad-2',
          issuerRut: '76086428-5',
          documentType: 'dte_33',
          folio: '1043',
          amountClp: 1_000_000,
          latestAssessment: {
            id: 'ass-3',
            result: 'clean',
            reasonCode: 'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
            cleanValidUntil: new Date('2026-11-01T00:00:00Z'), // expired!
          },
          latestDecision: {
            id: 'dec-2',
            action: 'approve_for_payment',
            status: 'active',
          },
        },
      ],
      now,
    );

    expect(out.ok).toBe(false);
    expect(out.csv).toBeNull();
    expect(out.blockedItems).toHaveLength(2);
    expect(out.blockedItems[0]?.reason).toContain('ASSESSMENT_NOT_CLEAN:exception');
    expect(out.blockedItems[1]?.reason).toBe('CLEAN_TTL_EXPIRED');
  });

  it('rejects duplicate obligationIds in batch and neutralizes CSV delimiter/newline/formula injection', () => {
    const cleanCandidate = {
      obligationId: 'obl-dup-1',
      issuerRut: '76086428-5',
      issuerName: '=CMD|\' /C calc\'!A0;extra\nforged',
      documentType: 'dte_33' as const,
      folio: '+1042;999\r\nFAKE',
      amountClp: 1_500_000,
      latestAssessment: {
        id: 'ass-1',
        result: 'clean' as const,
        reasonCode: 'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
        cleanValidUntil: validUntil,
      },
      latestDecision: {
        id: 'dec-1',
        action: 'approve_for_payment',
        status: 'active',
      },
    };

    // Duplicate obligationId MUST fail-close the entire batch
    const dupOut = buildPaymentBatchCsv([cleanCandidate, cleanCandidate], now);
    expect(dupOut.ok).toBe(false);
    expect(dupOut.csv).toBeNull();
    expect(dupOut.blockedItems).toEqual([
      expect.objectContaining({
        obligationId: 'obl-dup-1',
        reason: 'DUPLICATE_OBLIGATION_ID_IN_BATCH',
      }),
    ]);

    // Single candidate escapes `;`, `\r`, `\n`, and prefixes formula triggers (`=`, `+`)
    const safeOut = buildPaymentBatchCsv([cleanCandidate], now);
    expect(safeOut.ok).toBe(true);
    if (safeOut.ok) {
      const dataLines = safeOut.csv.trim().split('\n');
      expect(dataLines).toHaveLength(2); // header + 1 data row (no forged newline row!)
      const cols = dataLines[1]!.split(';');
      expect(cols).toHaveLength(8); // exact 8 columns (no injected semicolons!)
      expect(cols[1]!.startsWith("'=CMD")).toBe(true);
      expect(cols[3]!.startsWith("'+1042")).toBe(true);
    }
  });

  it('neutralizes CSV formula injection hidden behind leading quotes and RFC-4180 escapes quoted fields', () => {
    const payloads = [
      '"=1+1"',
      '""+SUM(A1:A2)""',
      '"  -2+3"',
      '"@HYPERLINK(\\"http://evil.invalid\\")"',
      '"\t=CMD|\' /C calc\'!A0"',
    ];
    const candidates = payloads.map((issuerName, idx) => ({
      obligationId: `obl-q-${idx}`,
      issuerRut: '76086428-5',
      issuerName,
      documentType: 'dte_33' as const,
      folio: String(2000 + idx),
      amountClp: 100_000,
      latestAssessment: {
        id: `ass-q-${idx}`,
        result: 'clean' as const,
        reasonCode: 'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
        cleanValidUntil: validUntil,
      },
      latestDecision: {
        id: `dec-q-${idx}`,
        action: 'approve_for_payment',
        status: 'active',
      },
    }));

    const out = buildPaymentBatchCsv(candidates, now);
    expect(out.ok).toBe(true);
    if (!out.ok) throw new Error('expected ok');
    const lines = out.csv.trim().split('\n');
    expect(lines).toHaveLength(1 + payloads.length);
    for (let i = 1; i < lines.length; i += 1) {
      const cells = splitCsvLine(lines[i]!, ';');
      expect(cells).toHaveLength(8);
      const parsedName = cells[1]!;
      expect(parsedName.startsWith("'")).toBe(true);
      expect(/^[=+\-@\t]/.test(parsedName)).toBe(false);
    }
  });
});
