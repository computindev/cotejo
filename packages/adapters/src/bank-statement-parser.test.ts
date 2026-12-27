import { describe, expect, it } from 'vitest';
import {
  extractChileanRut,
  extractFolioReference,
  parseBankStatement,
  parseBankStatementCsv,
  parseBankStatementOfx,
  parseOfxDate,
  toBankTransactionInputs,
} from './bank-statement-parser.js';

describe('Chilean Bank Statement CSV Parser', () => {
  it('parses semicolon-delimited Chilean bank CSV with UTF-8 BOM, Cargo/Abono columns, CLP formatting, RUT and folio extraction', () => {
    const csv = [
      '\uFEFFCuenta Corriente: 00-123-45678-01',
      'Fecha;Descripcion;N° Operacion;Cargo;Abono;Saldo',
      '04/11/2026;TEF Servicios Logistica Sur SpA RUT 76.086.428-5 Factura 1042;OP-9001;$4.500.000;;12.500.000',
      '05/11/2026;Abono Cliente Norte 11.111.111-1 Folio 320;OP-9002;;1.250.000,00;13.750.000',
      '06/11/2026;Pago Proveedor Sin Rut;OP-9003;1.500.000;-;12.250.000',
    ].join('\r\n');

    const res = parseBankStatementCsv(csv);
    expect(res.format).toBe('csv');
    expect(res.warnings).toEqual([]);
    expect(res.deduplicatedFitIds).toEqual([]);
    expect(res.payloadSha256).toHaveLength(64);
    expect(res.transactions).toHaveLength(3);

    expect(res.transactions[0]).toMatchObject({
      id: 'OP-9001',
      fitId: 'OP-9001',
      direction: 'outflow',
      amountClp: 4_500_000,
      counterpartyRut: '76086428-5',
      referenceFolio: '1042',
    });
    expect(res.transactions[0]!.postedAt.toISOString()).toBe('2026-11-04T12:00:00.000Z');

    expect(res.transactions[1]).toMatchObject({
      id: 'OP-9002',
      direction: 'inflow',
      amountClp: 1_250_000,
      counterpartyRut: '11111111-1',
      referenceFolio: '320',
    });

    expect(res.transactions[2]).toMatchObject({
      id: 'OP-9003',
      direction: 'outflow',
      amountClp: 1_500_000,
      counterpartyRut: null,
      referenceFolio: null,
    });
  });

  it('parses comma-delimited CSV with signed Monto, ISO dates, quoted descriptions, and structured RUT/Folio columns', () => {
    const csv = [
      'Fecha,Contraparte,RUT Beneficiario,Folio,Descripcion,Monto',
      '2026-11-04,"Servicios Sur, SpA",76.086.428-5,1042,"Transferencia pago factura",-3.750.000',
      '2026-11-05,"Devolucion Comision",11.111.111-1,,"Reembolso banco",+150.000',
      '2026-11-06,"Pago Parentesis",76.086.428-5,1043,"Pago DTE 33",(500.000)',
    ].join('\n');

    const res = parseBankStatementCsv(csv);
    expect(res.warnings).toEqual([]);
    expect(res.transactions).toHaveLength(3);

    expect(res.transactions[0]).toMatchObject({
      direction: 'outflow',
      amountClp: 3_750_000,
      counterpartyRut: '76086428-5',
      counterpartyName: 'Servicios Sur, SpA',
      referenceFolio: '1042',
    });
    expect(res.transactions[1]).toMatchObject({
      direction: 'inflow',
      amountClp: 150_000,
      counterpartyRut: '11111111-1',
    });
    expect(res.transactions[2]).toMatchObject({
      direction: 'outflow',
      amountClp: 500_000,
      referenceFolio: '1043',
    });
  });

  it('deduplicates repeated explicit operation IDs while preserving two distinct identical-amount outflows without IDs', () => {
    const csvWithExplicitDup = [
      'Fecha;N° Operacion;Descripcion;Cargo;Abono',
      '04/11/2026;OP-100;Pago Factura 1042 76.086.428-5;1.500.000;',
      '04/11/2026;OP-100;Pago Factura 1042 76.086.428-5;1.500.000;',
    ].join('\n');

    const dedupRes = parseBankStatementCsv(csvWithExplicitDup);
    expect(dedupRes.transactions).toHaveLength(1);
    expect(dedupRes.deduplicatedFitIds).toEqual(['OP-100']);
    expect(dedupRes.warnings).toHaveLength(1);

    // Without explicit operation ID: two rows for the same amount represent a real duplicate payment!
    const csvRealDuplicatePayments = [
      'Fecha;Descripcion;Cargo;Abono',
      '04/11/2026;Pago Factura 1042 76.086.428-5;1.500.000;',
      '04/11/2026;Pago Factura 1042 76.086.428-5;1.500.000;',
    ].join('\n');

    const preservedRes = parseBankStatementCsv(csvRealDuplicatePayments);
    expect(preservedRes.transactions).toHaveLength(2);
    expect(preservedRes.transactions[0]!.id).not.toBe(preservedRes.transactions[1]!.id);
  });

  it('skips malformed rows with warnings and produces identical deterministic hashes across runs', () => {
    const csv = [
      'Fecha;Descripcion;Cargo;Abono',
      'invalid-date;Bad Date Row;1.000.000;',
      '04/11/2026;Both Non-Zero;1.000.000;500.000',
      '04/11/2026;Zero Row;0;0',
      '04/11/2026;Valid Payment F-555 76.086.428-5;2.000.000;',
    ].join('\n');

    const res1 = parseBankStatementCsv(csv);
    const res2 = parseBankStatementCsv(`\uFEFF${csv}`);

    expect(res1.transactions).toHaveLength(1);
    expect(res1.transactions[0]!.referenceFolio).toBe('555');
    expect(res1.warnings).toHaveLength(3);
    expect(res1.payloadSha256).toBe(res2.payloadSha256);
    expect(res1.transactions[0]!.rawHash).toBe(res2.transactions[0]!.rawHash);
    expect(res1.transactions[0]!.id).toBe(res2.transactions[0]!.id);
  });

  it('uses exact FITID header matching so Entidad / Fecha Operacion never drop real duplicate payments, and rejects calendar rollover dates', () => {
    const csvWithEntidad = [
      'Fecha Operacion;Entidad;Descripcion;Cargo;Abono',
      '04/11/2026;Banco de Chile;Pago Factura 1042 76.086.428-5;1.500.000;',
      '04/11/2026;Banco de Chile;Pago Factura 1042 76.086.428-5;1.500.000;',
      '31/02/2026;Banco de Chile;Invalid Feb 31 Date;500.000;',
      '2026-02-31;Banco de Chile;Invalid ISO Feb 31 Date;500.000;',
    ].join('\n');

    const res = parseBankStatementCsv(csvWithEntidad);
    // Both identical-amount payments MUST be preserved (neither dropped as duplicate Entidad/Fecha Operacion!)
    expect(res.transactions).toHaveLength(2);
    expect(res.deduplicatedFitIds).toEqual([]);
    expect(res.transactions[0]!.fitId).not.toBe(res.transactions[1]!.fitId);
    // Both invalid Feb 31 rollover dates MUST be rejected with warnings
    expect(res.warnings).toHaveLength(2);
    expect(() => parseOfxDate('20260231')).toThrow(/rollover|Invalid/i);
  });
});

describe('OFX 1.x SGML & OFX 2.x XML Bank Statement Parser', () => {
  it('parses OFX 1.x SGML unclosed tags with Chilean RUT, folio, timezone offset, and FITID deduplication', () => {
    const ofx1 = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
ENCODING:UTF-8

<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<CURDEF>CLP
<BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20261104153000[-3:CLT]
<TRNAMT>-4500000
<FITID>OFX-20261104-001
<NAME>Servicios Logistica Sur SpA
<MEMO>TEF RUT 76.086.428-5 F-1042
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20261104153000[-3:CLT]
<TRNAMT>-4500000
<FITID>OFX-20261104-001
<NAME>Servicios Logistica Sur SpA
<MEMO>TEF RUT 76.086.428-5 F-1042
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20261105
<TRNAMT>1200000.00
<FITID>OFX-20261105-002
<NAME>Cliente Uno
<MEMO>Abono RUT 11.111.111-1
</STMTTRN>
</BANKTRANLIST>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>`;

    const res = parseBankStatement(ofx1);
    expect(res.format).toBe('ofx');
    expect(res.transactions).toHaveLength(2);
    expect(res.deduplicatedFitIds).toEqual(['OFX-20261104-001']);
    expect(res.warnings).toHaveLength(1);
    expect(res.payloadSha256).toHaveLength(64);

    expect(res.transactions[0]).toMatchObject({
      id: 'OFX-20261104-001',
      fitId: 'OFX-20261104-001',
      direction: 'outflow',
      amountClp: 4_500_000,
      counterpartyRut: '76086428-5',
      counterpartyName: 'Servicios Logistica Sur SpA',
      referenceFolio: '1042',
      trnType: 'DEBIT',
    });
    // 15:30:00 at UTC-3 -> 18:30:00Z
    expect(res.transactions[0]!.postedAt.toISOString()).toBe('2026-11-04T18:30:00.000Z');

    expect(res.transactions[1]).toMatchObject({
      id: 'OFX-20261105-002',
      direction: 'inflow',
      amountClp: 1_200_000,
      counterpartyRut: '11111111-1',
    });
  });

  it('parses OFX 2.x XML format with XML entities and converts cleanly via toBankTransactionInputs', () => {
    const ofx2 = `<?xml version="1.0" encoding="UTF-8"?>
<OFX>
  <BANKMSGSRSV1>
    <STMTTRNRS>
      <STMTRS>
        <BANKTRANLIST>
          <STMTTRN>
            <TRNTYPE>PAYMENT</TRNTYPE>
            <DTPOSTED>20261106100000.000[-3:CLT]</DTPOSTED>
            <TRNAMT>-3750000.00</TRNAMT>
            <FITID>XML-FIT-77</FITID>
            <NAME>Logistica &amp; Carga SpA</NAME>
            <MEMO>Pago DTE 33 Folio: 001042 RUT 76086428-5</MEMO>
          </STMTTRN>
          <STMTTRN>
            <TRNTYPE>DEBIT</TRNTYPE>
            <DTPOSTED>INVALID_DATE</DTPOSTED>
            <TRNAMT>-100</TRNAMT>
            <FITID>XML-BAD</FITID>
          </STMTTRN>
        </BANKTRANLIST>
      </STMTRS>
    </STMTTRNRS>
  </BANKMSGSRSV1>
</OFX>`;

    const res = parseBankStatementOfx(ofx2);
    expect(res.transactions).toHaveLength(1);
    expect(res.warnings).toHaveLength(1);
    expect(res.transactions[0]).toMatchObject({
      id: 'XML-FIT-77',
      direction: 'outflow',
      amountClp: 3_750_000,
      counterpartyRut: '76086428-5',
      counterpartyName: 'Logistica & Carga SpA',
      referenceFolio: '1042',
    });

    const recordedAt = new Date('2026-11-06T18:00:00Z');
    const coreInputs = toBankTransactionInputs(res.transactions, {
      sourceSnapshotId: 'bank-snap-xml',
      recordedAt,
    });
    expect(coreInputs).toHaveLength(1);
    expect(coreInputs[0]).toMatchObject({
      id: 'XML-FIT-77',
      sourceSnapshotId: 'bank-snap-xml',
      direction: 'outflow',
      amountClp: 3_750_000,
      counterpartyRut: '76086428-5',
      referenceFolio: '1042',
      recordedAt,
      reversed: false,
    });
  });

  it('validates helper edge cases for OFX date, RUT extraction (rejecting invalid checksums), and folio extraction', () => {
    expect(parseOfxDate('20261104').toISOString()).toBe('2026-11-04T12:00:00.000Z');
    expect(() => parseOfxDate('not-a-date')).toThrow();

    // Rejects invalid Mod-11 RUT checksums so random numbers are never mistaken for RUTs
    expect(extractChileanRut('Cuenta 76.086.428-9 invalida')).toBeNull();
    expect(extractChileanRut('Transferencia RUT 760864285 ok')).toBe('76086428-5');

    expect(extractFolioReference('Pago Factura N° 009876')).toBe('9876');
    expect(extractFolioReference('TEF F-4421')).toBe('4421');
    expect(extractFolioReference('DTE 33 7712')).toBe('7712');
    expect(extractFolioReference('Transferencia sin folio')).toBeNull();
  });
});
