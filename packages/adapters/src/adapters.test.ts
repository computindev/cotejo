import { describe, expect, it } from 'vitest';
import {
  buildPaymentBatchCsv,
  formatRut,
  isValidRut,
  normalizeRut,
  parseSiiRcvCsv,
  parseSiiRpetcCsv,
  parseSiiRpetcXml,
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
});
