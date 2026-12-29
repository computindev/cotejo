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

  it.each(['Cuenta', 'Cuenta Corriente', 'Cuenta Vista', 'Cuenta RUT', 'CuentaRUT', 'Chequera Electrónica'])(
    'reads %s account numbers from the preamble without exposing them', (label) => {
      const key = (separator: string, account: string) => parseBankStatementCsv([
        'Banco de Chile', `${label}${separator}${account}`, 'Fecha;Cargo', '04/11/2026;1.000',
      ].join('\n')).transactions[0]?.accountKey;
      const expected = key(': ', '12345678');
      expect(expected).toMatch(/^[a-f0-9]{64}$/);
      expect(key(' N° ', '12-345-678')).toBe(expected);
      expect(key(';', '12345678')).toBe(expected);
      expect(key(';', '87654321')).not.toBe(expected);
    },
  );

  it('uses the account number alone across CSV and OFX and never reads a period as an account', () => {
    const key = (...header: string[]) => parseBankStatementCsv([
      ...header, 'Fecha;Cargo', '04/11/2026;1.000',
    ].join('\n')).transactions[0]?.accountKey;
    const expected = key('CUENTA VISTA;12345678');
    expect(expected).toMatch(/^[a-f0-9]{64}$/);
    expect.soft(key('Banco de Chile', 'Cuenta Vista N° 00-12345678')).toBe(expected);
    const ofx = '<OFX><BANKID>999<ACCTID>00012345678<STMTTRN><DTPOSTED>20261104<TRNAMT>-1000</STMTTRN></OFX>';
    expect.soft(parseBankStatementOfx(ofx).transactions[0]?.accountKey).toBe(expected);
    expect.soft(key('Cartola Cuenta Corriente', '01/11/2026 al 30/11/2026')).toBeUndefined();
    for (const date of ['01/11/2026', '1-11-2026', '2026-11-01', '01.11.2026']) {
      expect.soft(key(`Cuenta: ${date}`)).toBeUndefined();
    }
  });

  it('reads the declared period, otherwise the first and last movement, and every account in the file', () => {
    const parse = (...header: string[]) => parseBankStatementCsv([
      ...header, 'Fecha;Cargo;Abono', '04/11/2026;1.000;', '20/11/2026;;500',
    ].join('\n'));
    expect.soft(parse().period).toEqual({ from: '2026-11-04', to: '2026-11-20', declared: false });
    for (const header of ['Cartola del 01/11/2026 al 30/11/2026', 'Desde;01-11-2026;Hasta;30-11-2026', 'Periodo: 2026-11-01 - 2026-11-30']) {
      expect.soft(parse(header).period).toEqual({ from: '2026-11-01', to: '2026-11-30', declared: true });
    }
    expect.soft(parse('Fecha desde: 01/11/2026', 'Fecha hasta: 30/11/2026').period?.declared).toBe(true);
    // A range that leaves movements out is not this file's period.
    expect.soft(parse('Promoción del 01/01/2026 al 31/01/2026').period?.declared).toBe(false);
    expect.soft(parse().accountKey).toBe('');
    expect.soft(parse('Cuenta: 1111').accountKey).toMatch(/^[a-f0-9]{64}$/);
    const mixed = parseBankStatementCsv('Fecha;Cargo;Cuenta\n04/11/2026;1.000;1111\n04/11/2026;1.000;');
    expect.soft(mixed.accountKey.split(',')).toEqual(['', parse('Cuenta: 1111').accountKey]);

    const list = (account: string, body = '') =>
      `<STMTRS><ACCTID>${account}<BANKTRANLIST><DTSTART>20261101000000[0:GMT]<DTEND>20261130${body}</BANKTRANLIST></STMTRS>`;
    const tx = '<STMTTRN><DTPOSTED>20261104<TRNAMT>-1000<BANKACCTTO><ACCTID>9999</BANKACCTTO></STMTTRN>';
    const ofx = parseBankStatementOfx(`<OFX>${list('1111', tx)}${list('2222')}</OFX>`);
    expect.soft(ofx.period).toEqual({ from: '2026-11-01', to: '2026-11-30', declared: true });
    expect.soft(ofx.accountKey.split(',').sort()).toEqual(
      [parse('Cuenta: 1111').accountKey, parse('Cuenta: 2222').accountKey].sort(),
    );
  });

  it('keeps unzoned bank times on their Santiago day even at the autumn clock change', () => {
    const parsed = parseBankStatementCsv('Fecha;Cargo\n05/04/2026 00:15:00;1000');
    expect(parsed.transactions[0]?.postedAt.toISOString()).toBe('2026-04-05T04:15:00.000Z');
    expect(parseOfxDate('20260405001500').toISOString()).toBe('2026-04-05T04:15:00.000Z');
    expect(parseOfxDate('20260405001500Z').toISOString()).toBe('2026-04-05T00:15:00.000Z');
    // During the spring gap, the clock jumps from 23:59 to 01:00.
    expect(parseOfxDate('20260906001500').toISOString()).toBe('2026-09-06T04:15:00.000Z');
  });

  it('keeps distinct CSV payments sharing an operation ID and gives each a unique matcher ID', () => {
    const parsed = parseBankStatementCsv([
      'Fecha;N° Operacion;Cargo;Folio;Cuenta',
      '04/11/2026;1001;1.000;21;1111',
      '04/11/2026;1001;1.000;22;1111',
      '04/11/2026;1001;1.000;22;2222',
      '05/11/2026;1001;1.000;22;2222',
      '05/11/2026;1001;2.000;22;2222',
    ].join('\n'));
    expect(parsed.transactions.map((tx) => tx.amountClp)).toEqual([1000, 1000, 1000, 1000, 2000]);
    expect(new Set(parsed.transactions.map((tx) => tx.id)).size).toBe(5);
    expect(parsed.deduplicatedFitIds).toEqual([]);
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
    expect(res1.warnings).toHaveLength(3); // The zero row too: its amount may have been lost.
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

describe('bank statement balances', () => {
  const HEADER = 'Fecha;Descripción;Cargo;Abono;Saldo';
  const ROWS = ['02/12/2026;A;100;;900', '03/12/2026;B;;50;950', '04/12/2026;C;300;;650'];
  const problems = (...lines: string[]) => parseBankStatementCsv(lines.join('\n')).problems;

  it('accepts movements that explain every balance, oldest or newest first, with gaps', () => {
    expect.soft(problems(HEADER, ...ROWS)).toEqual([]);
    expect.soft(problems(HEADER, ...[...ROWS].reverse())).toEqual([]);
    // Only the last movement of each day carries a balance.
    expect.soft(problems(HEADER, ROWS[0]!, '03/12/2026;B;;50;', ROWS[2]!)).toEqual([]);
    expect.soft(problems('Saldo inicial: $1.000', HEADER, ...ROWS, 'Saldo final;;;;650')).toEqual([]);
    expect.soft(problems('Saldo anterior;1.000', HEADER, ...[...ROWS].reverse())).toEqual([]);
  });

  it('names the first row whose balance the movements do not explain', () => {
    expect.soft(problems(HEADER, ROWS[0]!, ROWS[2]!)).toEqual([expect.stringMatching(/^Fila 3: el saldo no cuadra/)]);
    expect.soft(problems(HEADER, ROWS[2]!, ROWS[0]!, '01/12/2026;Z;;1.000;1.000')).toEqual([expect.stringMatching(/^Fila 2: el saldo no cuadra/)]);
    // The payment is in the file, but nobody could read its amount.
    expect.soft(problems(HEADER, ROWS[0]!, ROWS[1]!, '04/12/2026;C;ERROR;;650')).toEqual([
      expect.stringMatching(/^Fila 4: el saldo no cuadra/),
    ]);
  });

  it('checks the opening and closing balances when the rows carry none', () => {
    const rows = ['Fecha;Cargo;Abono', '02/12/2026;100;', '03/12/2026;;50'];
    expect.soft(problems('Saldo inicial: 1.000;Saldo final: 950', ...rows)).toEqual([]);
    expect.soft(problems('Saldo inicial: 1.000', ...rows, 'Saldo final: 950')).toEqual([]);
    expect.soft(problems('Saldo inicial: 1.000', ...rows, 'Saldo final: 450')).toEqual([
      expect.stringMatching(/^Fila 5: el saldo inicial más los movimientos/),
    ]);
  });

  it('never takes a balance from the text of a payment', () => {
    expect(problems('Saldo inicial: 1.000', 'Fecha;Descripción;Cargo', '02/12/2026;Pago saldo final;100')).toEqual([]);
  });

  it('keeps the balances of each account apart', () => {
    expect(problems('Fecha;Cargo;Saldo;Cuenta', '02/12/2026;100;900;1111', '02/12/2026;5;95;2222', '03/12/2026;100;800;1111')).toEqual([]);
  });
});

it.each(['N° Documento', 'Documento', 'Referencia', 'N° Doc'])('%s can add a hold, never an invoice match', (column) => {
  const [bank, invoice] = parseBankStatementCsv([`Fecha;Descripción;Cargo;${column}`,
    '02/12/2026;Documento 101;500000;101', '02/12/2026;Factura 202;300000;101',
  ].join('\n')).transactions;
  expect(bank).toMatchObject({ referenceFolio: null, folios: ['101'] });
  expect(invoice).toMatchObject({ referenceFolio: '202', folios: ['202', '101'] });
});

it.each(['Factura', 'N° Factura', 'Folio Factura'])('%s is an invoice reference', (column) => {
  const [row] = parseBankStatementCsv(`Fecha;Cargo;${column}\n02/12/2026;500000;00101`).transactions;
  expect(row?.referenceFolio).toBe('101');
});

it('keeps every invoice reference in structured columns and free text, not the bank operation number or RUT', () => {
  const row = parseBankStatementCsv(['Fecha;Descripción;Cargo;RUT;Folio;N° Documento;Observación;ID Operacion',
    '02/12/2026;Pago factura 101 y 202 RUT 76.086.428-5;500000;76086428-5;101;303 y 404;Factura 505;1234',
  ].join('\n')).transactions[0];
  expect(row).toMatchObject({ referenceFolio: '101', folios: ['101', '202', '303', '404', '505'] });
  const ofx = '<OFX><STMTTRN><DTPOSTED>20261202<TRNAMT>-500000<FITID>1234<NAME>Factura 101 76086428-5</NAME>' +
    '<MEMO>TEF<REFNUM>202<PAYEE><NAME>Factura 303 76543210-3</NAME></PAYEE></STMTTRN></OFX>';
  expect(parseBankStatementOfx(ofx).transactions[0]).toMatchObject({
    counterpartyRut: null, referenceFolio: '101', folios: ['101', '202', '303'],
    ruts: [{ rut: '76086428-5', source: 'texto' }, { rut: '76543210-3', source: 'texto' }],
  });
});

describe('RUTs in a movement', () => {
  it('returns every valid RUT with the title of its column or "texto", and never chooses between two', () => {
    const [sender, payee] = ['76086428-5', '76543210-3'];
    const parsed = parseBankStatementCsv([
      'Fecha;Descripción;Cargo;Abono;Rut Emisor;Rut Destinatario',
      `02/12/2026;TEF origen ${sender} destino ${payee};100;;${sender};76.543.210-3`,
      `02/12/2026;TEF;200;;${sender};`,
      `02/12/2026;TEF;300;;;76.543.210-0`,
      `02/12/2026;TEF ${payee};400;;;${payee}`,
      `02/12/2026;Cliente;;500;${sender};`,
    ].join('\n'));
    const other = parseBankStatementCsv(`Fecha;Cargo;Identificador\n02/12/2026;100;${payee}`);
    expect(other.transactions[0]).toMatchObject({ counterpartyRut: null, ruts: [{ rut: payee, source: 'Identificador' }] });
    expect(parsed.transactions.map((tx) => [tx.counterpartyRut, tx.ruts.map((r) => `${r.source}: ${r.rut}`)])).toEqual([
      [null, [`Rut Emisor: ${sender}`, `Rut Destinatario: ${payee}`, `texto: ${sender}`, `texto: ${payee}`]],
      [null, [`Rut Emisor: ${sender}`]],
      [null, []],
      [payee, [`Rut Destinatario: ${payee}`, `texto: ${payee}`]],
      [sender, [`Rut Emisor: ${sender}`]],
    ]);
    const ofx = `<OFX><STMTTRN><DTPOSTED>20261202<TRNAMT>-100<NAME>${sender}<MEMO>${payee}</STMTTRN></OFX>`;
    expect(parseBankStatementOfx(ofx).transactions[0]).toMatchObject({
      counterpartyRut: null, ruts: [{ rut: sender, source: 'texto' }, { rut: payee, source: 'texto' }],
    });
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

  it('retains the same FITID across different OFX accounts, dates and amounts', () => {
    const row = (date: string, amount: number) =>
      `<STMTTRN><DTPOSTED>${date}<TRNAMT>-${amount}<FITID>1001</STMTTRN>`;
    const parsed = parseBankStatementOfx([
      '<OFX><STMTRS><BANKACCTFROM><ACCTID>1111</BANKACCTFROM><BANKTRANLIST>',
      row('20261103', 1000), row('20261104', 1000), row('20261104', 2000),
      '</BANKTRANLIST></STMTRS><STMTRS><BANKACCTFROM><ACCTID>2222</BANKACCTFROM><BANKTRANLIST>',
      row('20261104', 2000), '</BANKTRANLIST></STMTRS></OFX>',
    ].join('\n'));
    expect(parsed.transactions).toHaveLength(4);
    expect(new Set(parsed.transactions.map((tx) => tx.id)).size).toBe(4);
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
