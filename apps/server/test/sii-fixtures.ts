/**
 * Builds the TXT of the SII's "Consulta de Cesiones en Período". Column layout and query line
 * follow the open-source cl-sii parser (cordada/lib-cl-sii-python), not a signed-in download.
 */
const HEADER =
  'VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;MNT_CESION;FCH_VENCIMIENTO';

export const BUYER_RUT = '76111222-8';

export interface CessionRow {
  issuerRut: string;
  folio: string;
  cessionaire?: string;
  cededOn?: string;
}

const ddmmyyyy = (day: string) => day.split('-').reverse().join('');

export function siiCessionsTxt(
  rows: readonly CessionRow[] = [],
  query: { rut?: string; role?: string; from?: string; to?: string } = {},
): string {
  const rut = query.rut ?? BUYER_RUT;
  const from = query.from ?? '2026-11-01';
  const to = query.to ?? new Date().toISOString().slice(0, 10);
  return [
    `DATOS_CONSULTA; RUT=${rut};TIPO_CONSULTA=${query.role ?? 'DEUDOR'};DESDE_DDMMAAAA=${ddmmyyyy(from)};HASTA_DDMMAAAA=${ddmmyyyy(to)}`,
    HEADER,
    ...rows.map(
      ({ issuerRut, folio, cessionaire = 'Factoring Sur S.A.', cededOn = '2026-11-05' }) =>
        `${issuerRut};Cesion Vigente;${rut};null;33;Factura Electronica;${folio};2026-11-01;1000000;${issuerRut};PROVEEDOR SPA;pagos@proveedor.example;96888777-K;${cessionaire};uno@factoring.example;dos@factoring.example;${cededOn} 13:31;1000000;2026-12-16`,
    ),
    '',
  ].join('\r\n');
}
