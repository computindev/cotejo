import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Obligation } from '@cotejo/core';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RPETC_FORMAT_POLICY,
  RPETC_CONTRACT_VERSION,
  RpetcDebtorCessionRecordSchema,
  appendSegmentToDossier,
  buildClosingEvidenceParityScenarios,
  createLocalRpetcDossier,
  createRpetcDebtorSimulator,
  evaluateDossierWithSingleEngine,
  renderSyntheticRpetcPayload,
  runRpetcParityMatrix,
  validateAndNormalizeRpetcDownload,
  type DossierPriorDecision,
  type RpetcAccessContext,
  type SyntheticParityScenario,
  type SyntheticRpetcSegmentFacts,
} from './index.js';

const DEBTOR_RUT = '76000001-9';
const OTHER_DEBTOR_RUT = '76000004-3';
const ISSUER_RUT = '76000002-7';
const CESSIONAIRE_RUT = '76000003-5';
const SYNTHETIC_CERT_HASH =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeRecord(overrides: Record<string, unknown> = {}) {
  return RpetcDebtorCessionRecordSchema.parse({
    issuerRut: ISSUER_RUT,
    debtorRut: DEBTOR_RUT,
    documentType: 'dte_33',
    folio: '2001',
    amountClp: 1_750_000,
    cedentRut: ISSUER_RUT,
    cessionaireRut: CESSIONAIRE_RUT,
    cessionaireName: 'Factoring Sintético S.A.',
    dteIssuedOn: '2026-11-04',
    cessionExecutedAt: '2026-11-10T14:00:00.000Z',
    inscribedAt: '2026-11-15T16:30:00.000Z',
    inscriptionStatus: 'inscribed',
    ...overrides,
  });
}

function makeObligation(overrides: Partial<Obligation> = {}): Obligation {
  return {
    id: 'obl-2001',
    issuerRut: ISSUER_RUT,
    folio: '2001',
    documentType: 'dte_33',
    amountClp: 1_750_000,
    issuedAt: new Date('2026-11-04T00:00:00.000Z'),
    effectiveAt: new Date('2026-11-04T00:00:00.000Z'),
    recordedAt: new Date('2026-11-05T10:00:00.000Z'),
    ...overrides,
  };
}

function makeSegmentFacts(overrides: Partial<SyntheticRpetcSegmentFacts> = {}): SyntheticRpetcSegmentFacts {
  return {
    segmentId: 'seg-202611-01',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-25',
    reportCutoffAt: '2026-11-25T15:00:00.000Z',
    generatedAt: '2026-11-25T14:59:00.000Z',
    downloadedAt: '2026-11-25T15:01:00.000Z',
    ingestedAt: '2026-11-25T15:02:00.000Z',
    records: [makeRecord()],
    ...overrides,
  };
}

describe('RPETC evidence unification hygiene (zero network, zero wall-clock)', () => {
  it('contains zero network imports and zero wall-clock reads in evidence-parity.ts', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./evidence-parity.ts', import.meta.url)),
      'utf8',
    );
    expect(source).not.toMatch(/\bfrom\s+['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram|fs)['"]/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\bDate\.now\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
  });
});

describe('Criterion 1: Pre-normalization metadata, limits, format & classification checks', () => {
  it('distinguishes complete_with_records, attested_empty, empty_unverified, incomplete, filtered, and unapproved_format', () => {
    const segFacts = makeSegmentFacts();
    const portalRendered = renderSyntheticRpetcPayload(DEBTOR_RUT, segFacts, 'portal_txt');

    // 1. complete_with_records
    const complete = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-complete',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: portalRendered.fileName,
        sourceRef: 'portal:complete.txt',
        role: 'DEUDOR',
        periodFrom: segFacts.periodFrom,
        periodTo: segFacts.periodTo,
        reportCutoffAt: segFacts.reportCutoffAt,
        downloadedAt: segFacts.downloadedAt,
        ingestedAt: segFacts.ingestedAt,
      },
      payload: portalRendered.payload,
    });
    expect(complete.classification).toBe('complete_with_records');
    expect(complete.coverageStatus).toBe('complete');
    expect(complete.records).toHaveLength(1);
    expect(complete.records[0]?.cessionExecutedAt).toBe('2026-11-10T14:00:00.000Z');
    expect(complete.records[0]?.inscribedAt).toBe('2026-11-15T16:30:00.000Z');

    // 2. attested_empty (valid DATOS_CONSULTA + header with zero rows)
    const emptyFacts = makeSegmentFacts({ segmentId: 'seg-empty', records: [] });
    const emptyRendered = renderSyntheticRpetcPayload(DEBTOR_RUT, emptyFacts, 'portal_txt');
    const attestedEmpty = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-empty',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: emptyRendered.fileName,
        sourceRef: 'portal:empty.txt',
        role: 'DEUDOR',
        periodFrom: emptyFacts.periodFrom,
        periodTo: emptyFacts.periodTo,
        reportCutoffAt: emptyFacts.reportCutoffAt,
        downloadedAt: emptyFacts.downloadedAt,
        ingestedAt: emptyFacts.ingestedAt,
      },
      payload: emptyRendered.payload,
    });
    expect(attestedEmpty.classification).toBe('attested_empty');
    expect(attestedEmpty.coverageStatus).toBe('complete');
    expect(attestedEmpty.records).toHaveLength(0);

    // 3. empty_unverified (0 bytes without official empty attestation)
    const unverifiedEmpty = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-zero-bytes',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: 'empty.txt',
        sourceRef: 'portal:empty-zero.txt',
        role: 'DEUDOR',
        periodFrom: '2026-11-01',
        periodTo: '2026-11-25',
        reportCutoffAt: '2026-11-25T15:00:00.000Z',
        downloadedAt: '2026-11-25T15:01:00.000Z',
        ingestedAt: '2026-11-25T15:02:00.000Z',
      },
      payload: '',
    });
    expect(unverifiedEmpty.classification).toBe('empty_unverified');
    expect(unverifiedEmpty.coverageStatus).toBe('partial');
    expect(unverifiedEmpty.reasons).toContain('EMPTY_PAYLOAD_UNVERIFIED');

    // 4. filtered (optional cedent filter -> partial coverage, positive cessions retained)
    const filteredFacts = makeSegmentFacts({
      segmentId: 'seg-filtered',
      filters: { cedentRut: ISSUER_RUT },
    });
    const filteredRendered = renderSyntheticRpetcPayload(DEBTOR_RUT, filteredFacts, 'portal_txt');
    const filtered = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-filtered',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: filteredRendered.fileName,
        sourceRef: 'portal:filtered.txt',
        role: 'DEUDOR',
        filters: { cedentRut: ISSUER_RUT },
        periodFrom: filteredFacts.periodFrom,
        periodTo: filteredFacts.periodTo,
        reportCutoffAt: filteredFacts.reportCutoffAt,
        downloadedAt: filteredFacts.downloadedAt,
        ingestedAt: filteredFacts.ingestedAt,
      },
      payload: filteredRendered.payload,
    });
    expect(filtered.classification).toBe('filtered');
    expect(filtered.coverageStatus).toBe('partial');
    expect(filtered.reasons).toContain('FILTERED_QUERY_NO_ABSENCE_PROOF');
    expect(filtered.records).toHaveLength(1); // Positive evidence still blocks!

    // Verify filtered query blocks the matched invoice while refusing clean for an unmatched invoice
    const filteredAppend = appendSegmentToDossier(
      createLocalRpetcDossier({
        dossierId: 'dos-filtered',
        legalEntityId: 'entity-01',
        debtorRut: DEBTOR_RUT,
      }),
      filtered,
    );
    expect(filteredAppend.ok).toBe(true);
    if (filteredAppend.ok) {
      const filteredEval = evaluateDossierWithSingleEngine({
        dossier: filteredAppend.dossier,
        obligations: [
          makeObligation({ id: 'obl-matched', folio: '2001' }),
          makeObligation({ id: 'obl-unmatched', folio: '2099' }),
        ],
        asOfRecordedAt: new Date('2026-11-25T15:30:00.000Z'),
      });
      expect(filteredEval.documents.find((d) => d.obligationId === 'obl-matched')?.assessment.result).toBe(
        'exception',
      );
      expect(
        filteredEval.documents.find((d) => d.obligationId === 'obl-unmatched')?.assessment.result,
      ).toBe('missing_evidence');
      expect(filteredEval.coveredRoles).toEqual([]);
    }

    // 5. unapproved_format (candidate API format rejected under default fail-closed policy)
    const apiJsonRendered = renderSyntheticRpetcPayload(DEBTOR_RUT, segFacts, 'api_json');
    const uncorroborated = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-uncorroborated-json',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_json',
          fileName: apiJsonRendered.fileName,
          sourceRef: 'api:uncorroborated.json',
          role: 'DEUDOR',
          periodFrom: segFacts.periodFrom,
          periodTo: segFacts.periodTo,
          reportCutoffAt: segFacts.reportCutoffAt,
          downloadedAt: segFacts.downloadedAt,
          ingestedAt: segFacts.ingestedAt,
        },
        payload: apiJsonRendered.payload,
      },
      { formatPolicy: DEFAULT_RPETC_FORMAT_POLICY },
    );
    expect(uncorroborated.classification).toBe('unapproved_format');
    expect(uncorroborated.coverageStatus).toBe('partial');
    expect(uncorroborated.reasons).toContain('FORMAT_NOT_CORROBORATED');
  });

  it('rejects compressed payloads, oversized bytes, extension mismatches, HTML pages, and inferred coverage', () => {
    const baseMeta = {
      segmentId: 'seg-neg',
      legalEntityId: 'entity-01',
      expectedDebtorRut: DEBTOR_RUT,
      channel: 'portal_file' as const,
      declaredFormat: 'portal_txt',
      sourceRef: 'portal:neg',
      role: 'DEUDOR' as const,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-25',
      reportCutoffAt: '2026-11-25T15:00:00.000Z',
      downloadedAt: '2026-11-25T15:01:00.000Z',
      ingestedAt: '2026-11-25T15:02:00.000Z',
    };

    // Gzip magic bytes rejected before parsing
    const gzipped = validateAndNormalizeRpetcDownload({
      metadata: { ...baseMeta, fileName: 'cesiones.txt' },
      payload: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]),
    });
    expect(gzipped.classification).toBe('incomplete');
    expect(gzipped.reasons).toContain('COMPRESSED_PAYLOAD_REJECTED');

    // Zip magic bytes rejected before parsing
    const zipped = validateAndNormalizeRpetcDownload({
      metadata: { ...baseMeta, fileName: 'cesiones.txt' },
      payload: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
    });
    expect(zipped.classification).toBe('incomplete');
    expect(zipped.reasons).toContain('COMPRESSED_PAYLOAD_REJECTED');

    // Byte ceiling enforced before decoding
    const tooLarge = validateAndNormalizeRpetcDownload(
      {
        metadata: { ...baseMeta, fileName: 'huge.txt' },
        payload: 'A'.repeat(200),
      },
      { limits: { maxPayloadBytes: 64 } },
    );
    expect(tooLarge.classification).toBe('incomplete');
    expect(tooLarge.reasons).toContain('PAYLOAD_TOO_LARGE');

    // Extension claims .txt but bytes are JSON -> unapproved_format
    const extSpoof = validateAndNormalizeRpetcDownload({
      metadata: { ...baseMeta, fileName: 'spoof.txt' },
      payload: '{"fake":true}',
    });
    expect(extSpoof.classification).toBe('unapproved_format');
    expect(extSpoof.reasons).toContain('EXTENSION_CONTENT_MISMATCH');

    // HTML error page -> unapproved_format
    const html = validateAndNormalizeRpetcDownload({
      metadata: { ...baseMeta, fileName: 'error.txt' },
      payload: '<!doctype html><html><body>Mantenimiento SII</body></html>',
    });
    expect(html.classification).toBe('unapproved_format');
    expect(html.reasons).toContain('HTML_PAYLOAD_REJECTED');

    // Missing DATOS_CONSULTA header (trying to infer period) -> never promoted to complete
    const noQueryHeader = validateAndNormalizeRpetcDownload({
      metadata: {
        ...baseMeta,
        periodFrom: undefined,
        periodTo: undefined,
        fileName: 'no-query.txt',
      },
      payload:
        'VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;FCH_INSCRIPCION;MNT_CESION;FCH_VENCIMIENTO\r\n',
    });
    expect(noQueryHeader.classification).toBe('incomplete');
    expect(noQueryHeader.coverageStatus).toBe('partial');
    expect(noQueryHeader.reasons).toContain('INFERRED_COVERAGE_FORBIDDEN');

    // Missing reportCutoffAt -> never promoted to complete
    const validRendered = renderSyntheticRpetcPayload(DEBTOR_RUT, makeSegmentFacts({ records: [] }), 'portal_txt');
    const missingCutoff = validateAndNormalizeRpetcDownload({
      metadata: {
        ...baseMeta,
        fileName: validRendered.fileName,
        reportCutoffAt: null,
      },
      payload: validRendered.payload,
    });
    expect(missingCutoff.classification).toBe('incomplete');
    expect(missingCutoff.coverageStatus).toBe('partial');
    expect(missingCutoff.reasons).toContain('INVALID_OR_FUTURE_CUTOFF');
  });

  it('rejects truncation across byteLength, lineCount, recordCount, XML closing tag, and TXT column mismatch', () => {
    const facts = makeSegmentFacts();
    const txt = renderSyntheticRpetcPayload(DEBTOR_RUT, facts, 'portal_txt');

    // Declared byteLength mismatch
    const truncBytes = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-tb',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: txt.fileName,
        sourceRef: 'portal:tb',
        declaredByteLength: new TextEncoder().encode(txt.payload).byteLength + 10,
        reportCutoffAt: facts.reportCutoffAt,
        downloadedAt: facts.downloadedAt,
        ingestedAt: facts.ingestedAt,
      },
      payload: txt.payload,
    });
    expect(truncBytes.classification).toBe('incomplete');
    expect(truncBytes.reasons).toContain('BYTE_LENGTH_MISMATCH_TRUNCATED');

    // Declared lineCount mismatch
    const truncLines = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-tl',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: txt.fileName,
        sourceRef: 'portal:tl',
        declaredLineCount: 10,
        reportCutoffAt: facts.reportCutoffAt,
        downloadedAt: facts.downloadedAt,
        ingestedAt: facts.ingestedAt,
      },
      payload: txt.payload,
    });
    expect(truncLines.classification).toBe('incomplete');
    expect(truncLines.reasons).toContain('LINE_COUNT_MISMATCH_TRUNCATED');

    // Declared recordCount mismatch
    const truncRecords = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-tr',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: txt.fileName,
        sourceRef: 'portal:tr',
        declaredRecordCount: 5,
        reportCutoffAt: facts.reportCutoffAt,
        downloadedAt: facts.downloadedAt,
        ingestedAt: facts.ingestedAt,
      },
      payload: txt.payload,
    });
    expect(truncRecords.classification).toBe('incomplete');
    expect(truncRecords.reasons).toContain('RECORD_COUNT_MISMATCH_TRUNCATED');

    // TXT row column count mismatch (truncated mid-row without declaredByteLength)
    const txtLines = txt.payload.split('\r\n');
    const truncatedRowPayload = [txtLines[0], txtLines[1], txtLines[2]!.split(';').slice(0, 6).join(';'), ''].join(
      '\r\n',
    );
    const truncRow = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-trow',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: txt.fileName,
        sourceRef: 'portal:trow',
        reportCutoffAt: facts.reportCutoffAt,
        downloadedAt: facts.downloadedAt,
        ingestedAt: facts.ingestedAt,
      },
      payload: truncatedRowPayload,
    });
    expect(truncRow.classification).toBe('incomplete');
    expect(truncRow.reasons).toContain('TRUNCATED_ROW_OR_COLUMN_MISMATCH');

    // Truncated XML missing closing root tag
    const xml = renderSyntheticRpetcPayload(DEBTOR_RUT, facts, 'api_xml');
    const truncXml = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-txml',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_xml',
          fileName: xml.fileName,
          sourceRef: 'api:txml',
          reportCutoffAt: facts.reportCutoffAt,
          downloadedAt: facts.downloadedAt,
          ingestedAt: facts.ingestedAt,
        },
        payload: xml.payload.replace('</RpetcDeudorReporte>', ''),
      },
      { enforceCorroboratedFormat: false },
    );
    expect(truncXml.classification).toBe('incomplete');
    expect(truncXml.reasons).toContain('TRUNCATED_XML_PAYLOAD');

    // Malformed XML with unclosed inner <Cesiones> tag must NEVER attest empty or yield complete
    const unclosedInnerXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<RpetcDeudorReporte>',
      `<DatosConsulta><RutDeudor>${DEBTOR_RUT}</RutDeudor><TipoConsulta>DEUDOR</TipoConsulta><Desde>2026-11-01</Desde><Hasta>2026-11-25</Hasta><FechaCorte>${facts.reportCutoffAt}</FechaCorte></DatosConsulta>`,
      '<Cesiones>',
      '</RpetcDeudorReporte>',
    ].join('\n');
    const malformedEmptyXml = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-xml-unclosed-cesiones',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_xml',
          fileName: 'unclosed-cesiones.xml',
          sourceRef: 'api:unclosed-cesiones.xml',
          reportCutoffAt: facts.reportCutoffAt,
          downloadedAt: facts.downloadedAt,
          ingestedAt: facts.ingestedAt,
        },
        payload: unclosedInnerXml,
      },
      { enforceCorroboratedFormat: false },
    );
    expect(malformedEmptyXml.classification).toBe('incomplete');
    expect(malformedEmptyXml.coverageStatus).toBe('partial');
    expect(malformedEmptyXml.reasons).toContain('TRUNCATED_XML_PAYLOAD');

    // Malformed API JSON with invalid reportCutoffAt / periodFrom returns incomplete without throwing RangeError
    const badJsonPayload = JSON.stringify({
      contractVersion: RPETC_CONTRACT_VERSION,
      environment: 'certification',
      debtorRut: DEBTOR_RUT,
      taskId: 'task-bad-ts',
      periodFrom: 'not-a-date',
      periodTo: '2026-11-25',
      taskCreatedAt: '2026-11-25T15:00:00.000Z',
      reportCutoffAt: 'not-a-date',
      downloadedAt: '2026-11-25T15:01:00.000Z',
      formatVersion: 'rpetc.debtor_report.v1',
      payloadSha256: '0'.repeat(64),
      records: [],
    });
    const malformedJsonTs = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-json-bad-ts',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_json',
          fileName: 'bad-ts.json',
          sourceRef: 'api:bad-ts.json',
          reportCutoffAt: facts.reportCutoffAt,
          downloadedAt: facts.downloadedAt,
          ingestedAt: facts.ingestedAt,
        },
        payload: badJsonPayload,
      },
      { enforceCorroboratedFormat: false },
    );
    expect(malformedJsonTs.classification).toBe('incomplete');
    expect(malformedJsonTs.coverageStatus).toBe('partial');
    expect(malformedJsonTs.reasons).toContain('PARTIAL_ROW_ERRORS');

    // JSON report with 1 valid debtor cession + 1 malformed row keeps coverage partial while
    // retaining the valid positive cession so it still blocks payment (even if later empty arrives)
    const partialJsonPayload = JSON.stringify({
      contractVersion: RPETC_CONTRACT_VERSION,
      environment: 'certification',
      debtorRut: DEBTOR_RUT,
      taskId: 'task-partial-json',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-25',
      taskCreatedAt: '2026-11-25T15:00:00.000Z',
      reportCutoffAt: '2026-11-25T15:00:00.000Z',
      downloadedAt: '2026-11-25T15:01:00.000Z',
      formatVersion: 'rpetc.debtor_report.v1',
      payloadSha256: '0'.repeat(64),
      records: [
        makeRecord({ folio: '2001' }),
        { ...makeRecord({ folio: '2098' }), amountClp: -500 },
      ],
    });
    const partialJsonSeg = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-json-partial-positive',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_json',
          fileName: 'partial-positive.json',
          sourceRef: 'api:partial-positive.json',
          reportCutoffAt: facts.reportCutoffAt,
          downloadedAt: facts.downloadedAt,
          ingestedAt: facts.ingestedAt,
        },
        payload: partialJsonPayload,
      },
      { enforceCorroboratedFormat: false },
    );
    expect(partialJsonSeg.classification).toBe('incomplete');
    expect(partialJsonSeg.coverageStatus).toBe('partial');
    expect(partialJsonSeg.reasons).toContain('PARTIAL_ROW_ERRORS');
    expect(partialJsonSeg.records).toHaveLength(1);
    expect(partialJsonSeg.records[0]?.folio).toBe('2001');

    const partialDossier = appendSegmentToDossier(
      createLocalRpetcDossier({
        dossierId: 'dos-partial-json',
        legalEntityId: 'entity-01',
        debtorRut: DEBTOR_RUT,
      }),
      partialJsonSeg,
    );
    expect(partialDossier.ok).toBe(true);
    if (!partialDossier.ok) throw new Error('expected partial JSON segment to append');
    const partialEval = evaluateDossierWithSingleEngine({
      dossier: partialDossier.dossier,
      obligations: [
        makeObligation({ id: 'obl-2001', folio: '2001' }),
        makeObligation({ id: 'obl-2099', folio: '2099' }),
      ],
      asOfRecordedAt: new Date('2026-11-25T15:30:00.000Z'),
    });
    expect(partialEval.documents.find((d) => d.obligationId === 'obl-2001')?.assessment.result).toBe(
      'exception',
    );
    expect(partialEval.documents.find((d) => d.obligationId === 'obl-2099')?.assessment.result).toBe(
      'missing_evidence',
    );
  });

  it('treats unrecognized query parameters (e.g. ESTADO=VIGENTE) as filters and rejects unconfirmed 6-column TXT layouts for absence proof', () => {
    const emptyOfficial = renderSyntheticRpetcPayload(
      DEBTOR_RUT,
      makeSegmentFacts({ segmentId: 'seg-estado', records: [] }),
      'portal_txt',
    );
    const estadoFilteredPayload = emptyOfficial.payload.replace(
      'HASTA_DDMMAAAA=25112026',
      'HASTA_DDMMAAAA=25112026;ESTADO=VIGENTE',
    );
    const estadoSeg = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-estado-filter',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: 'estado-vigente.txt',
        sourceRef: 'portal:estado-vigente.txt',
        reportCutoffAt: '2026-11-25T15:00:00.000Z',
        downloadedAt: '2026-11-25T15:01:00.000Z',
        ingestedAt: '2026-11-25T15:02:00.000Z',
      },
      payload: estadoFilteredPayload,
    });
    expect(estadoSeg.classification).toBe('filtered');
    expect(estadoSeg.coverageStatus).toBe('partial');
    expect(estadoSeg.filtersApplied).toContain('ESTADO=VIGENTE');
    expect(estadoSeg.reasons).toContain('FILTERED_QUERY_NO_ABSENCE_PROOF');

    // Unconfirmed 6-column TXT layout with valid DATOS_CONSULTA: header-only must NEVER yield complete/clean
    const unconfirmedEmptyPayload = [
      `DATOS_CONSULTA; RUT=${DEBTOR_RUT};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=25112026`,
      'RUT Emisor;Tipo DTE;Folio;RUT Cesionario;Razon Social Cesionario;Fecha Cesion',
      '',
    ].join('\r\n');
    const unconfirmedEmpty = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-6col-empty',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: 'six-col-empty.txt',
        sourceRef: 'portal:six-col-empty.txt',
        reportCutoffAt: '2026-11-25T15:00:00.000Z',
        downloadedAt: '2026-11-25T15:01:00.000Z',
        ingestedAt: '2026-11-25T15:02:00.000Z',
      },
      payload: unconfirmedEmptyPayload,
    });
    expect(unconfirmedEmpty.classification).toBe('unapproved_format');
    expect(unconfirmedEmpty.coverageStatus).toBe('partial');
    expect(unconfirmedEmpty.reasons).toContain('UNCONFIRMED_TXT_LAYOUT');

    const emptyDossier = appendSegmentToDossier(
      createLocalRpetcDossier({
        dossierId: 'dos-6col-empty',
        legalEntityId: 'entity-01',
        debtorRut: DEBTOR_RUT,
      }),
      unconfirmedEmpty,
    );
    expect(emptyDossier.ok).toBe(true);
    if (!emptyDossier.ok) throw new Error('expected append to succeed');
    const emptyEval = evaluateDossierWithSingleEngine({
      dossier: emptyDossier.dossier,
      obligations: [makeObligation()],
      asOfRecordedAt: new Date('2026-11-25T15:30:00.000Z'),
    });
    expect(emptyEval.documents[0]?.assessment.result).toBe('missing_evidence');
    expect(emptyEval.documents[0]?.assessment.reasonCode).toBe('RPETC_SNAPSHOT_INCOMPLETE');

    // Unconfirmed 6-column TXT layout WITH a positive cession row still blocks the ceded invoice while refusing clean on others
    const unconfirmedPositivePayload = [
      `DATOS_CONSULTA; RUT=${DEBTOR_RUT};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=25112026`,
      'RUT Emisor;Tipo DTE;Folio;RUT Cesionario;Razon Social Cesionario;Fecha Cesion',
      `${ISSUER_RUT};33;2001;${CESSIONAIRE_RUT};Factoring Sintetico S.A.;2026-11-10T14:00:00.000Z`,
      '',
    ].join('\r\n');
    const unconfirmedPositive = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-6col-positive',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: 'six-col-positive.txt',
        sourceRef: 'portal:six-col-positive.txt',
        reportCutoffAt: '2026-11-25T15:00:00.000Z',
        downloadedAt: '2026-11-25T15:01:00.000Z',
        ingestedAt: '2026-11-25T15:02:00.000Z',
      },
      payload: unconfirmedPositivePayload,
    });
    expect(unconfirmedPositive.classification).toBe('unapproved_format');
    expect(unconfirmedPositive.coverageStatus).toBe('partial');
    expect(unconfirmedPositive.records).toHaveLength(1);

    const posDossier = appendSegmentToDossier(
      createLocalRpetcDossier({
        dossierId: 'dos-6col-pos',
        legalEntityId: 'entity-01',
        debtorRut: DEBTOR_RUT,
      }),
      unconfirmedPositive,
    );
    expect(posDossier.ok).toBe(true);
    if (!posDossier.ok) throw new Error('expected append to succeed');
    const posEval = evaluateDossierWithSingleEngine({
      dossier: posDossier.dossier,
      obligations: [
        makeObligation({ id: 'obl-ceded', folio: '2001' }),
        makeObligation({ id: 'obl-other', folio: '2002' }),
      ],
      asOfRecordedAt: new Date('2026-11-25T15:30:00.000Z'),
    });
    expect(posEval.documents.find((d) => d.obligationId === 'obl-ceded')?.assessment.result).toBe(
      'exception',
    );
    expect(posEval.documents.find((d) => d.obligationId === 'obl-other')?.assessment.result).toBe(
      'missing_evidence',
    );
  });

  it('never renews snapshot expiry when re-importing old bytes at a later ingestedAt', () => {
    const emptyFacts = makeSegmentFacts({
      segmentId: 'seg-reimport',
      records: [],
      reportCutoffAt: '2026-11-20T12:00:00.000Z',
      downloadedAt: '2026-11-20T12:01:00.000Z',
      // Re-imported 48 hours later!
      ingestedAt: '2026-11-22T12:05:00.000Z',
    });
    const txt = renderSyntheticRpetcPayload(DEBTOR_RUT, emptyFacts, 'portal_txt');
    const seg = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: emptyFacts.segmentId,
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: txt.fileName,
        sourceRef: 'portal:reimport.txt',
        reportCutoffAt: emptyFacts.reportCutoffAt,
        downloadedAt: emptyFacts.downloadedAt,
        ingestedAt: emptyFacts.ingestedAt,
      },
      payload: txt.payload,
    });
    expect(seg.validUntil).toBe('2026-11-21T12:00:00.000Z');

    const dossier0 = createLocalRpetcDossier({
      dossierId: 'dos-reimport',
      legalEntityId: 'entity-01',
      debtorRut: DEBTOR_RUT,
    });
    const appended = appendSegmentToDossier(dossier0, seg);
    expect(appended.ok).toBe(true);
    if (!appended.ok) return;

    const evaluated = evaluateDossierWithSingleEngine({
      dossier: appended.dossier,
      obligations: [makeObligation()],
      asOfRecordedAt: new Date('2026-11-22T12:10:00.000Z'),
    });
    expect(evaluated.segments[0]?.expired).toBe(true);
    expect(evaluated.segments[0]?.usableForCoverage).toBe(false);
    expect(evaluated.coveredDayRanges).toEqual([]);
    expect(evaluated.documents[0]?.assessment.result).toBe('missing_evidence');
    expect(evaluated.documents[0]?.assessment.reasonCode).toBe('RPETC_SNAPSHOT_STALE');
  });
});

describe('Criterion 2 & 3: Local dossier provenance, cross-entity & contradictory overlap guards, single engine', () => {
  it('rejects cross-entity mixing both in segment header and inside a hidden foreign row', () => {
    const dossier = createLocalRpetcDossier({
      dossierId: 'dos-entity-01',
      legalEntityId: 'entity-01',
      debtorRut: DEBTOR_RUT,
    });

    // Foreign company segment
    const foreignFacts = makeSegmentFacts({
      segmentId: 'seg-foreign',
      records: [makeRecord({ debtorRut: OTHER_DEBTOR_RUT })],
    });
    const foreignTxt = renderSyntheticRpetcPayload(OTHER_DEBTOR_RUT, foreignFacts, 'portal_txt');
    const foreignSeg = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-foreign',
        legalEntityId: 'entity-02',
        expectedDebtorRut: OTHER_DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: foreignTxt.fileName,
        sourceRef: 'portal:foreign.txt',
        reportCutoffAt: foreignFacts.reportCutoffAt,
        downloadedAt: foreignFacts.downloadedAt,
        ingestedAt: foreignFacts.ingestedAt,
      },
      payload: foreignTxt.payload,
    });
    const rejected = appendSegmentToDossier(dossier, foreignSeg);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.rejectionCode).toBe('CROSS_ENTITY_MIX_REJECTED');
    }

    // Hidden foreign debtor row inside a file claiming entity-01 in DATOS_CONSULTA
    const poisonedPayload = foreignTxt.payload.replace(
      `RUT=${OTHER_DEBTOR_RUT}`,
      `RUT=${DEBTOR_RUT}`,
    );
    const poisoned = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-poisoned',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: 'poisoned.txt',
        sourceRef: 'portal:poisoned.txt',
        reportCutoffAt: foreignFacts.reportCutoffAt,
        downloadedAt: foreignFacts.downloadedAt,
        ingestedAt: foreignFacts.ingestedAt,
      },
      payload: poisonedPayload,
    });
    expect(poisoned.reasons).toContain('CROSS_ENTITY_MIX_REJECTED');
    expect(poisoned.coverageStatus).toBe('failed');
    expect(poisoned.records).toEqual([]);
  });

  it('rejects contradictory overlapping segments and moves automation to observation', () => {
    const baseDossier = createLocalRpetcDossier({
      dossierId: 'dos-overlap',
      legalEntityId: 'entity-01',
      debtorRut: DEBTOR_RUT,
    });

    // Segment A: portal says 1 cession at cutoff 15:00Z
    const segAFacts = makeSegmentFacts({ segmentId: 'seg-a' });
    const segATxt = renderSyntheticRpetcPayload(DEBTOR_RUT, segAFacts, 'portal_txt');
    const segA = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-a',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: segATxt.fileName,
        sourceRef: 'portal:seg-a.txt',
        reportCutoffAt: segAFacts.reportCutoffAt,
        downloadedAt: segAFacts.downloadedAt,
        ingestedAt: segAFacts.ingestedAt,
      },
      payload: segATxt.payload,
    });
    const step1 = appendSegmentToDossier(baseDossier, segA);
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;

    // Segment B: API claims empty at the EXACT SAME cutoff 15:00Z -> contradictory!
    const segBFacts = makeSegmentFacts({ segmentId: 'seg-b', records: [] });
    const segBJson = renderSyntheticRpetcPayload(DEBTOR_RUT, segBFacts, 'api_json');
    const segB = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-b',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_json',
          fileName: segBJson.fileName,
          sourceRef: 'api:seg-b.json',
          reportCutoffAt: segBFacts.reportCutoffAt,
          downloadedAt: segBFacts.downloadedAt,
          ingestedAt: '2026-11-25T15:03:00.000Z',
        },
        payload: segBJson.payload,
      },
      { enforceCorroboratedFormat: false },
    );
    const step2 = appendSegmentToDossier(step1.dossier, segB);
    expect(step2.ok).toBe(false);
    if (!step2.ok) {
      expect(step2.rejectionCode).toBe('CONTRADICTORY_OVERLAP_REJECTED');
      expect(step2.contradictions[0]?.code).toBe('SAME_CUTOFF_CESSION_SET_MISMATCH');
      expect(step2.contradictions[0]?.detectedAt).toBe('2026-11-25T15:03:00.000Z');
      expect(step2.dossier.automationState).toBe('observation');

      // HistoricalT1Immutable: at T1 (before the contradictory segment was seen at 15:03Z),
      // the earlier complete segment remains clean for an unceded invoice!
      const historicalT1 = evaluateDossierWithSingleEngine({
        dossier: step2.dossier,
        obligations: [makeObligation({ id: 'obl-other', folio: '2999' })],
        asOfRecordedAt: new Date('2026-11-25T15:02:30.000Z'),
      });
      expect(historicalT1.documents[0]?.assessment.result).toBe('clean');
      expect(historicalT1.contradictions).toEqual([]);
      expect(historicalT1.automationState).toBe('manual_only');
      expect(historicalT1.segments[0]?.usableForCoverage).toBe(true);

      // At T2 (>= 15:03Z, once the contradiction is visible), the disputed segment can NEVER yield clean!
      const disputedEval = evaluateDossierWithSingleEngine({
        dossier: step2.dossier,
        obligations: [makeObligation({ id: 'obl-other', folio: '2999' })],
        asOfRecordedAt: new Date('2026-11-25T15:30:00.000Z'),
      });
      expect(disputedEval.documents[0]?.assessment.result).toBe('missing_evidence');
      expect(disputedEval.documents[0]?.assessment.reasonCode).toBe('RPETC_SNAPSHOT_INCOMPLETE');
      expect(disputedEval.contradictions).toHaveLength(1);
      expect(disputedEval.automationState).toBe('observation');
      expect(disputedEval.segments[0]?.usableForCoverage).toBe(false);
    }

    // Segment C: newer cutoff complete report silently drops the confirmed cession -> rejected!
    const segCFacts = makeSegmentFacts({
      segmentId: 'seg-c',
      periodTo: '2026-11-26',
      reportCutoffAt: '2026-11-26T15:00:00.000Z',
      downloadedAt: '2026-11-26T15:01:00.000Z',
      ingestedAt: '2026-11-26T15:02:00.000Z',
      records: [],
    });
    const segCTxt = renderSyntheticRpetcPayload(DEBTOR_RUT, segCFacts, 'portal_txt');
    const segC = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-c',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: segCTxt.fileName,
        sourceRef: 'portal:seg-c.txt',
        reportCutoffAt: segCFacts.reportCutoffAt,
        downloadedAt: segCFacts.downloadedAt,
        ingestedAt: segCFacts.ingestedAt,
      },
      payload: segCTxt.payload,
    });
    const step3 = appendSegmentToDossier(step1.dossier, segC);
    expect(step3.ok).toBe(false);
    if (!step3.ok) {
      expect(step3.rejectionCode).toBe('CONTRADICTORY_OVERLAP_REJECTED');
      expect(step3.contradictions[0]?.code).toBe('NEWER_COMPLETE_DROPPED_CESSION');
    }

    // Reverse scenario: empty complete segment A at T1, followed by contradictory same-cutoff
    // segment B containing a cession (rejected), followed by later empty complete segment C at T3.
    // B's positive cession MUST stay blocking (`exception`) and C MUST NOT restore `clean`!
    const emptyAFacts = makeSegmentFacts({ segmentId: 'seg-empty-a', records: [] });
    const emptyATxt = renderSyntheticRpetcPayload(DEBTOR_RUT, emptyAFacts, 'portal_txt');
    const segEmptyA = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-empty-a',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: emptyATxt.fileName,
        sourceRef: 'portal:empty-a.txt',
        reportCutoffAt: emptyAFacts.reportCutoffAt,
        downloadedAt: emptyAFacts.downloadedAt,
        ingestedAt: '2026-11-25T15:02:00.000Z',
      },
      payload: emptyATxt.payload,
    });
    const rev1 = appendSegmentToDossier(baseDossier, segEmptyA);
    expect(rev1.ok).toBe(true);
    if (!rev1.ok) throw new Error('expected empty segment A to append');

    const cededBFacts = makeSegmentFacts({
      segmentId: 'seg-ceded-b',
      ingestedAt: '2026-11-25T15:04:00.000Z',
    });
    const cededBJson = renderSyntheticRpetcPayload(DEBTOR_RUT, cededBFacts, 'api_json');
    const segCededB = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-ceded-b',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_json',
          fileName: cededBJson.fileName,
          sourceRef: 'api:ceded-b.json',
          reportCutoffAt: cededBFacts.reportCutoffAt,
          downloadedAt: cededBFacts.downloadedAt,
          ingestedAt: cededBFacts.ingestedAt,
        },
        payload: cededBJson.payload,
      },
      { enforceCorroboratedFormat: false },
    );
    const rev2 = appendSegmentToDossier(rev1.dossier, segCededB);
    expect(rev2.ok).toBe(false);
    if (rev2.ok) throw new Error('expected contradictory segment B to be rejected');
    expect(rev2.rejectionCode).toBe('CONTRADICTORY_OVERLAP_REJECTED');

    // Append a later empty complete segment C at T3 (1 day later)
    const emptyCFacts = makeSegmentFacts({
      segmentId: 'seg-empty-c',
      periodTo: '2026-11-26',
      reportCutoffAt: '2026-11-26T15:00:00.000Z',
      downloadedAt: '2026-11-26T15:01:00.000Z',
      ingestedAt: '2026-11-26T15:02:00.000Z',
      records: [],
    });
    const emptyCTxt = renderSyntheticRpetcPayload(DEBTOR_RUT, emptyCFacts, 'portal_txt');
    const segEmptyC = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-empty-c',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: emptyCTxt.fileName,
        sourceRef: 'portal:empty-c.txt',
        reportCutoffAt: emptyCFacts.reportCutoffAt,
        downloadedAt: emptyCFacts.downloadedAt,
        ingestedAt: emptyCFacts.ingestedAt,
      },
      payload: emptyCTxt.payload,
    });
    const rev3 = appendSegmentToDossier(rev2.dossier, segEmptyC);
    expect(rev3.ok).toBe(true);
    if (!rev3.ok) throw new Error('expected non-contradictory empty C against A to append');

    // Historical AS OF T1 (before B was seen at 15:04Z) remains clean
    const revHistT1 = evaluateDossierWithSingleEngine({
      dossier: rev3.dossier,
      obligations: [makeObligation({ id: 'obl-2001', folio: '2001' })],
      asOfRecordedAt: new Date('2026-11-25T15:03:00.000Z'),
    });
    expect(revHistT1.documents[0]?.assessment.result).toBe('clean');

    // At T3 (after B's contradiction and C's ingestion):
    // - Folio 2001 (present in quarantined B) MUST be blocked as `exception`!
    // - Unrelated Folio 2999 MUST NOT be restored to `clean` while contradiction is unresolved!
    const revAtT3 = evaluateDossierWithSingleEngine({
      dossier: rev3.dossier,
      obligations: [
        makeObligation({ id: 'obl-2001', folio: '2001' }),
        makeObligation({ id: 'obl-2999', folio: '2999' }),
      ],
      asOfRecordedAt: new Date('2026-11-26T15:30:00.000Z'),
    });
    expect(revAtT3.documents.find((d) => d.obligationId === 'obl-2001')?.assessment.result).toBe(
      'exception',
    );
    expect(revAtT3.documents.find((d) => d.obligationId === 'obl-2999')?.assessment.result).toBe(
      'missing_evidence',
    );
    expect(revAtT3.documents.find((d) => d.obligationId === 'obl-2999')?.assessment.reasonCode).toBe(
      'RPETC_SNAPSHOT_INCOMPLETE',
    );
    expect(revAtT3.automationState).toBe('observation');

    // Duplicate segmentId with identical TXT bytes but different coverage metadata (e.g. missing
    // cutoff first, then resubmitted with cutoff or added filters) must NOT be treated as an
    // idempotent replay — it must reject with CONTRADICTORY_OVERLAP_REJECTED!
    const segMissingCutoff = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-dup-meta',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: emptyATxt.fileName,
        sourceRef: 'portal:dup-meta-1.txt',
        reportCutoffAt: null,
        downloadedAt: emptyAFacts.downloadedAt,
        ingestedAt: '2026-11-25T15:02:00.000Z',
      },
      payload: emptyATxt.payload,
    });
    const dup1 = appendSegmentToDossier(baseDossier, segMissingCutoff);
    expect(dup1.ok).toBe(true);
    if (!dup1.ok) throw new Error('expected initial incomplete segment to append');

    const segSameBytesNewMeta = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-dup-meta',
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: emptyATxt.fileName,
        sourceRef: 'portal:dup-meta-2.txt',
        reportCutoffAt: emptyAFacts.reportCutoffAt,
        downloadedAt: emptyAFacts.downloadedAt,
        ingestedAt: '2026-11-25T15:05:00.000Z',
      },
      payload: emptyATxt.payload,
    });
    const dup2 = appendSegmentToDossier(dup1.dossier, segSameBytesNewMeta);
    expect(dup2.ok).toBe(false);
    if (dup2.ok) throw new Error('expected conflicting metadata for same segmentId to be rejected');
    expect(dup2.rejectionCode).toBe('CONTRADICTORY_OVERLAP_REJECTED');
    expect(dup2.dossier.automationState).toBe('observation');
  });

  it('explains covered days/roles/documents and blocks clean when a 1-day gap exists in split months', () => {
    const octFacts = makeSegmentFacts({
      segmentId: 'seg-oct-gap',
      periodFrom: '2026-10-01',
      periodTo: '2026-10-30', // Missing Oct 31!
      reportCutoffAt: '2026-11-20T14:00:00.000Z',
      downloadedAt: '2026-11-20T14:01:00.000Z',
      ingestedAt: '2026-11-20T14:02:00.000Z',
      records: [],
    });
    const novFacts = makeSegmentFacts({
      segmentId: 'seg-nov-gap',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T14:00:00.000Z',
      downloadedAt: '2026-11-20T14:01:00.000Z',
      ingestedAt: '2026-11-20T14:03:00.000Z',
      records: [],
    });

    let dossier = createLocalRpetcDossier({
      dossierId: 'dos-gap',
      legalEntityId: 'entity-01',
      debtorRut: DEBTOR_RUT,
    });
    for (const facts of [octFacts, novFacts]) {
      const rendered = renderSyntheticRpetcPayload(DEBTOR_RUT, facts, 'portal_txt');
      const seg = validateAndNormalizeRpetcDownload({
        metadata: {
          segmentId: facts.segmentId,
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'portal_file',
          declaredFormat: 'portal_txt',
          fileName: rendered.fileName,
          sourceRef: `portal:${rendered.fileName}`,
          reportCutoffAt: facts.reportCutoffAt,
          downloadedAt: facts.downloadedAt,
          ingestedAt: facts.ingestedAt,
        },
        payload: rendered.payload,
      });
      const res = appendSegmentToDossier(dossier, seg);
      expect(res.ok).toBe(true);
      if (res.ok) dossier = res.dossier;
    }

    const invoiceOct = makeObligation({
      id: 'obl-oct',
      folio: '3001',
      issuedAt: new Date('2026-10-15T00:00:00.000Z'),
    });
    const creditNote = makeObligation({
      id: 'obl-nc',
      folio: '3002',
      documentType: 'dte_61',
      issuedAt: new Date('2026-10-15T00:00:00.000Z'),
    });

    const explanation = evaluateDossierWithSingleEngine({
      dossier,
      obligations: [invoiceOct, creditNote],
      asOfRecordedAt: new Date('2026-11-20T15:00:00.000Z'),
    });

    expect(explanation.coveredRoles).toEqual(['DEUDOR']);
    expect(explanation.coveredDayRanges).toEqual([
      { from: '2026-10-01', to: '2026-10-30' },
      { from: '2026-11-01', to: '2026-11-20' },
    ]);

    const octDoc = explanation.documents.find((d) => d.obligationId === 'obl-oct')!;
    expect(octDoc.assessment.result).toBe('missing_evidence');
    expect(octDoc.assessment.reasonCode).toBe('RPETC_PERIOD_NOT_COVERED');
    expect(octDoc.assessment.cleanValidUntil).toBeNull();
    expect(octDoc.assessment.summary).toContain('2026-10-31');

    const ncDoc = explanation.documents.find((d) => d.obligationId === 'obl-nc')!;
    expect(ncDoc.assessment.result).toBe('not_applicable');
    expect(ncDoc.assessment.reasonCode).toBe('DOCUMENT_TYPE_NOT_CEDIBLE');
  });

  it('accepts a legitimate late arrival at T2, invalidates only the affected obligation approval, and preserves prior decisions', () => {
    const cededObligation = makeObligation({ id: 'obl-2001', folio: '2001' });
    const unrelatedObligation = makeObligation({ id: 'obl-2002', folio: '2002' });
    const priorDecisionCeded: DossierPriorDecision = {
      id: 'dec-t1-approve-2001',
      obligationId: cededObligation.id,
      assessmentId: 'asm-t1-2001',
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: new Date('2026-11-25T15:10:00.000Z'),
    };
    const priorDecisionUnrelated: DossierPriorDecision = {
      id: 'dec-t1-approve-2002',
      obligationId: unrelatedObligation.id,
      assessmentId: 'asm-t1-2002',
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: new Date('2026-11-25T15:10:00.000Z'),
    };
    const t1Facts = makeSegmentFacts({
      segmentId: 'seg-t1',
      records: [],
      reportCutoffAt: '2026-11-25T15:00:00.000Z',
      downloadedAt: '2026-11-25T15:01:00.000Z',
      ingestedAt: '2026-11-25T15:02:00.000Z',
    });
    const t2Facts = makeSegmentFacts({
      segmentId: 'seg-t2',
      periodTo: '2026-11-26',
      reportCutoffAt: '2026-11-26T15:00:00.000Z',
      downloadedAt: '2026-11-26T15:01:00.000Z',
      ingestedAt: '2026-11-26T15:02:00.000Z',
      records: [
        makeRecord({
          cessionExecutedAt: '2026-11-18T11:00:00.000Z',
          inscribedAt: '2026-11-26T09:15:00.000Z',
        }),
      ],
    });

    let dossier = createLocalRpetcDossier({
      dossierId: 'dos-late',
      legalEntityId: 'entity-01',
      debtorRut: DEBTOR_RUT,
      priorDecisions: [priorDecisionCeded, priorDecisionUnrelated],
    });

    const t1Txt = renderSyntheticRpetcPayload(DEBTOR_RUT, t1Facts, 'portal_txt');
    const seg1 = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: t1Facts.segmentId,
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: t1Txt.fileName,
        sourceRef: 'portal:t1.txt',
        reportCutoffAt: t1Facts.reportCutoffAt,
        downloadedAt: t1Facts.downloadedAt,
        ingestedAt: t1Facts.ingestedAt,
      },
      payload: t1Txt.payload,
    });
    const a1 = appendSegmentToDossier(dossier, seg1);
    expect(a1.ok).toBe(true);
    if (!a1.ok) return;
    dossier = a1.dossier;

    const t2Txt = renderSyntheticRpetcPayload(DEBTOR_RUT, t2Facts, 'portal_txt');
    const seg2 = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: t2Facts.segmentId,
        legalEntityId: 'entity-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: t2Txt.fileName,
        sourceRef: 'portal:t2.txt',
        reportCutoffAt: t2Facts.reportCutoffAt,
        downloadedAt: t2Facts.downloadedAt,
        ingestedAt: t2Facts.ingestedAt,
      },
      payload: t2Txt.payload,
    });
    const a2 = appendSegmentToDossier(dossier, seg2);
    expect(a2.ok).toBe(true);
    if (!a2.ok) return;
    expect(a2.lateArrivalDetected).toBe(true);
    dossier = a2.dossier;

    // Historical AS OF T1 remains clean for both obligations!
    const atT1 = evaluateDossierWithSingleEngine({
      dossier,
      obligations: [cededObligation, unrelatedObligation],
      asOfRecordedAt: new Date('2026-11-25T15:30:00.000Z'),
    });
    expect(atT1.documents.find((d) => d.obligationId === 'obl-2001')?.assessment.result).toBe('clean');
    expect(atT1.documents.find((d) => d.obligationId === 'obl-2002')?.assessment.result).toBe('clean');

    // At T2: late cession on 2001 invalidates ONLY dec-t1-approve-2001, never dec-t1-approve-2002!
    const atT2 = evaluateDossierWithSingleEngine({
      dossier,
      obligations: [cededObligation, unrelatedObligation],
      asOfRecordedAt: new Date('2026-11-26T15:30:00.000Z'),
    });
    const docCeded = atT2.documents.find((d) => d.obligationId === 'obl-2001')!;
    expect(docCeded.assessment.result).toBe('exception');
    expect(docCeded.assessment.reasonCode).toBe('LATE_CESSION_DETECTED');
    expect(docCeded.invalidatedPriorDecisionIds).toEqual(['dec-t1-approve-2001']);
    expect(docCeded.preservedPriorDecisions).toEqual([priorDecisionCeded]);
    expect(docCeded.requiresHumanReview).toBe(true);
    expect(docCeded.distinctInscriptionAndCessionDates).toBe(true);

    const docUnrelated = atT2.documents.find((d) => d.obligationId === 'obl-2002')!;
    expect(docUnrelated.assessment.result).toBe('clean');
    expect(docUnrelated.invalidatedPriorDecisionIds).toEqual([]);
    expect(docUnrelated.preservedPriorDecisions).toEqual([priorDecisionUnrelated]);
    expect(docUnrelated.requiresHumanReview).toBe(false);
  });

  it('preserves legal cession chronology when an older monthly window is imported after a newer monthly window', () => {
    const invoice = makeObligation({
      id: 'obl-chain-4001',
      folio: '4001',
      issuedAt: new Date('2026-10-05T00:00:00.000Z'),
    });

    // November transfer to Factoring B (current assignee) imported FIRST at 10:00Z
    const novFacts = makeSegmentFacts({
      segmentId: 'seg-chain-nov',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-25',
      reportCutoffAt: '2026-11-26T09:50:00.000Z',
      downloadedAt: '2026-11-26T09:55:00.000Z',
      ingestedAt: '2026-11-26T10:00:00.000Z',
      records: [
        makeRecord({
          folio: '4001',
          dteIssuedOn: '2026-10-05',
          cedentRut: CESSIONAIRE_RUT,
          cessionaireRut: '76000099-K',
          cessionaireName: 'Factoring B Actual S.A.',
          cessionExecutedAt: '2026-11-12T10:00:00.000Z',
          inscribedAt: '2026-11-15T12:00:00.000Z',
        }),
      ],
    });
    // October transfer to Factoring A (former assignee) imported SECOND at 10:05Z
    const octFacts = makeSegmentFacts({
      segmentId: 'seg-chain-oct',
      periodFrom: '2026-10-01',
      periodTo: '2026-10-31',
      reportCutoffAt: '2026-11-26T09:50:00.000Z',
      downloadedAt: '2026-11-26T10:01:00.000Z',
      ingestedAt: '2026-11-26T10:05:00.000Z',
      records: [
        makeRecord({
          folio: '4001',
          dteIssuedOn: '2026-10-05',
          cedentRut: ISSUER_RUT,
          cessionaireRut: CESSIONAIRE_RUT,
          cessionaireName: 'Factoring A Anterior S.A.',
          cessionExecutedAt: '2026-10-18T10:00:00.000Z',
          inscribedAt: '2026-10-20T12:00:00.000Z',
        }),
      ],
    });

    let dossier = createLocalRpetcDossier({
      dossierId: 'dos-chain',
      legalEntityId: 'entity-01',
      debtorRut: DEBTOR_RUT,
    });
    for (const facts of [novFacts, octFacts]) {
      const rendered = renderSyntheticRpetcPayload(DEBTOR_RUT, facts, 'portal_txt');
      const seg = validateAndNormalizeRpetcDownload({
        metadata: {
          segmentId: facts.segmentId,
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'portal_file',
          declaredFormat: 'portal_txt',
          fileName: rendered.fileName,
          sourceRef: `portal:${rendered.fileName}`,
          reportCutoffAt: facts.reportCutoffAt,
          downloadedAt: facts.downloadedAt,
          ingestedAt: facts.ingestedAt,
        },
        payload: rendered.payload,
      });
      const res = appendSegmentToDossier(dossier, seg);
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('expected disjoint monthly segment to append');
      dossier = res.dossier;
    }

    const evaluated = evaluateDossierWithSingleEngine({
      dossier,
      obligations: [invoice],
      asOfRecordedAt: new Date('2026-11-26T10:10:00.000Z'),
    });
    const doc = evaluated.documents[0]!;
    expect(doc.assessment.result).toBe('exception');
    // Current assignee MUST be Factoring B (Nov 15), NOT Factoring A (Oct 20) uploaded later!
    expect(doc.assessment.summary).toContain('Factoring B Actual S.A.');
    expect(doc.assessment.summary).toContain('76000099-K');
    expect(doc.matchingCessions.map((c) => c.cessionaireName)).toEqual([
      'Factoring A Anterior S.A.',
      'Factoring B Actual S.A.',
    ]);
  });
});

describe('Criterion 4 & Closing Evidence: Portal vs API parity matrix & observation gate', () => {
  it('achieves 100% parity across all 5 closing scenarios for portal_txt vs api_txt, api_json, and api_xml', () => {
    const scenarios = buildClosingEvidenceParityScenarios();
    expect(scenarios.map((s) => s.scenarioId)).toEqual([
      'split_month_coverage',
      'distinct_inscription_and_cession_date',
      'truncation_detected',
      'attested_empty_result',
      'late_arrival_after_approval',
    ]);

    const matrix = runRpetcParityMatrix(scenarios);

    expect(matrix.totalMaterialDivergences).toBe(0);
    expect(matrix.enabledFormats).toEqual(['portal_txt', 'api_txt', 'api_json', 'api_xml']);
    expect(matrix.disabledFormats).toEqual([]);
    // Even with zero synthetic divergences, live automatic channel remains blocked until #18 closes
    expect(matrix.automaticChannelStatus).toBe('manual_only_pending_live_verification');
    expect(matrix.automationBlocked).toBe(true);

    // Check exact expected verdicts per scenario
    const byKey = (scenarioId: string, format: 'api_txt' | 'api_json' | 'api_xml') =>
      matrix.comparisons.find((c) => c.scenarioId === scenarioId && c.format === format)!;

    for (const fmt of ['api_txt', 'api_json', 'api_xml'] as const) {
      const split = byKey('split_month_coverage', fmt);
      expect(split.matched).toBe(true);
      expect(split.portalExplanation.documents[0]?.assessment.result).toBe('clean');
      expect(split.apiExplanation.documents[0]?.assessment.result).toBe('clean');
      expect(split.apiExplanation.documents[0]?.assessment.reasonCode).toBe(
        'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
      );

      const distinct = byKey('distinct_inscription_and_cession_date', fmt);
      expect(distinct.matched).toBe(true);
      expect(distinct.portalExplanation.documents[0]?.assessment.result).toBe('exception');
      expect(distinct.apiExplanation.documents[0]?.assessment.result).toBe('exception');
      expect(distinct.apiExplanation.documents[0]?.distinctInscriptionAndCessionDates).toBe(true);

      const trunc = byKey('truncation_detected', fmt);
      expect(trunc.matched).toBe(true);
      expect(trunc.portalExplanation.documents[0]?.assessment.result).toBe('missing_evidence');
      expect(trunc.apiExplanation.documents[0]?.assessment.result).toBe('missing_evidence');
      expect(trunc.apiExplanation.documents[0]?.assessment.reasonCode).toBe(
        'RPETC_SNAPSHOT_INCOMPLETE',
      );

      const empty = byKey('attested_empty_result', fmt);
      expect(empty.matched).toBe(true);
      expect(empty.portalExplanation.documents[0]?.assessment.result).toBe('clean');
      expect(empty.apiExplanation.documents[0]?.assessment.result).toBe('clean');

      const late = byKey('late_arrival_after_approval', fmt);
      expect(late.matched).toBe(true);
      expect(late.portalExplanation.documents[0]?.assessment.result).toBe('exception');
      expect(late.apiExplanation.documents[0]?.assessment.result).toBe('exception');
      expect(late.apiExplanation.documents[0]?.assessment.reasonCode).toBe('LATE_CESSION_DETECTED');
      expect(late.apiExplanation.documents[0]?.invalidatedPriorDecisionIds).toEqual([
        'dec-prior-approval-1005',
      ]);
      expect(late.apiExplanation.documents[0]?.preservedPriorDecisions).toHaveLength(1);
    }

    // Derived policy enables corroborated API JSON for subsequent normalization
    const sampleFacts = makeSegmentFacts();
    const jsonRendered = renderSyntheticRpetcPayload(DEBTOR_RUT, sampleFacts, 'api_json');
    const accepted = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-corroborated-json',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_json',
          fileName: jsonRendered.fileName,
          sourceRef: 'api:corroborated.json',
          role: 'DEUDOR',
          periodFrom: sampleFacts.periodFrom,
          periodTo: sampleFacts.periodTo,
          reportCutoffAt: sampleFacts.reportCutoffAt,
          downloadedAt: sampleFacts.downloadedAt,
          ingestedAt: sampleFacts.ingestedAt,
        },
        payload: jsonRendered.payload,
      },
      { formatPolicy: matrix.derivedFormatPolicy },
    );
    expect(accepted.classification).toBe('complete_with_records');
    expect(accepted.formatCorroborated).toBe(true);

    // XML entity & numeric character reference decoding preserves exact cessionaireName across formats
    const escapedName = 'Factoring A & B "Norte" S.A.';
    const escapedScenario: SyntheticParityScenario = {
      scenarioId: 'xml_escaped_cessionaire_name',
      title: 'Decodificación de entidades XML en razón social del cesionario',
      legalEntityId: 'entity-01',
      debtorRut: DEBTOR_RUT,
      obligations: [makeObligation({ id: 'obl-esc', folio: '2055' })],
      segments: [
        makeSegmentFacts({
          segmentId: 'seg-esc',
          records: [makeRecord({ folio: '2055', cessionaireName: escapedName })],
        }),
      ],
      asOfRecordedAt: new Date('2026-11-25T15:30:00.000Z'),
    };
    const escapedMatrix = runRpetcParityMatrix([escapedScenario]);
    expect(escapedMatrix.totalMaterialDivergences).toBe(0);
    const xmlCmp = escapedMatrix.comparisons.find((c) => c.format === 'api_xml')!;
    expect(xmlCmp.matched).toBe(true);
    expect(xmlCmp.apiExplanation.documents[0]?.matchingCessions[0]?.cessionaireName).toBe(
      escapedName,
    );
    expect(xmlCmp.apiExplanation.documents[0]?.assessment.summary).toBe(
      xmlCmp.portalExplanation.documents[0]?.assessment.summary,
    );

    // Numeric character references (decimal & hex) also decode properly in XML
    const numericXml = renderSyntheticRpetcPayload(
      DEBTOR_RUT,
      makeSegmentFacts({
        segmentId: 'seg-num-xml',
        records: [makeRecord({ folio: '2056', cessionaireName: 'Factoring A & B S.A.' })],
      }),
      'api_xml',
    ).payload.replace('Factoring A &amp; B S.A.', 'Factoring A &#38; B &#x26; C S.A.');
    const parsedNumXml = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-num-xml',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_xml',
          fileName: 'num.xml',
          sourceRef: 'api:num.xml',
          reportCutoffAt: '2026-11-25T15:00:00.000Z',
          downloadedAt: '2026-11-25T15:01:00.000Z',
          ingestedAt: '2026-11-25T15:02:00.000Z',
        },
        payload: numericXml,
      },
      { enforceCorroboratedFormat: false },
    );
    expect(parsedNumXml.records[0]?.cessionaireName).toBe('Factoring A & B & C S.A.');

    // XML 1.0 permits literal '>' in text content, while forbidding literal ']]>' outside CDATA
    const literalGtXml = renderSyntheticRpetcPayload(
      DEBTOR_RUT,
      makeSegmentFacts({
        segmentId: 'seg-gt-xml',
        records: [makeRecord({ folio: '2057', cessionaireName: 'Factoring A > B S.A.' })],
      }),
      'api_xml',
    ).payload.replace('Factoring A &gt; B S.A.', 'Factoring A > B S.A.');
    const parsedGtXml = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-gt-xml',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_xml',
          fileName: 'gt.xml',
          sourceRef: 'api:gt.xml',
          reportCutoffAt: '2026-11-25T15:00:00.000Z',
          downloadedAt: '2026-11-25T15:01:00.000Z',
          ingestedAt: '2026-11-25T15:02:00.000Z',
        },
        payload: literalGtXml,
      },
      { enforceCorroboratedFormat: false },
    );
    expect(parsedGtXml.classification).toBe('complete_with_records');
    expect(parsedGtXml.records[0]?.cessionaireName).toBe('Factoring A > B S.A.');

    const forbiddenCdataEndXml = literalGtXml.replace('Factoring A > B S.A.', 'Factoring ]]> B S.A.');
    const parsedBadCdata = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-bad-cdata',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_xml',
          fileName: 'bad-cdata.xml',
          sourceRef: 'api:bad-cdata.xml',
          reportCutoffAt: '2026-11-25T15:00:00.000Z',
          downloadedAt: '2026-11-25T15:01:00.000Z',
          ingestedAt: '2026-11-25T15:02:00.000Z',
        },
        payload: forbiddenCdataEndXml,
      },
      { enforceCorroboratedFormat: false },
    );
    expect(parsedBadCdata.classification).toBe('incomplete');
    expect(parsedBadCdata.reasons).toContain('TRUNCATED_XML_PAYLOAD');

    // Commented-out unfiltered <DatosConsulta> preceding a real filtered <DatosConsulta> must be
    // ignored so the real filter prevents attested_empty / clean!
    const commentedQueryXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<RpetcDeudorReporte>',
      `<!-- <DatosConsulta><RutDeudor>${DEBTOR_RUT}</RutDeudor><TipoConsulta>DEUDOR</TipoConsulta><Desde>2026-11-01</Desde><Hasta>2026-11-25</Hasta><FechaCorte>2026-11-25T15:00:00.000Z</FechaCorte></DatosConsulta> -->`,
      `<DatosConsulta><RutDeudor>${DEBTOR_RUT}</RutDeudor><TipoConsulta>DEUDOR</TipoConsulta><Desde>2026-11-01</Desde><Hasta>2026-11-25</Hasta><FechaCorte>2026-11-25T15:00:00.000Z</FechaCorte><Folio>2001</Folio></DatosConsulta>`,
      '<Cesiones/>',
      '</RpetcDeudorReporte>',
    ].join('\n');
    const parsedCommentedXml = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-commented-xml',
          legalEntityId: 'entity-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_xml',
          fileName: 'commented.xml',
          sourceRef: 'api:commented.xml',
          reportCutoffAt: '2026-11-25T15:00:00.000Z',
          downloadedAt: '2026-11-25T15:01:00.000Z',
          ingestedAt: '2026-11-25T15:02:00.000Z',
        },
        payload: commentedQueryXml,
      },
      { enforceCorroboratedFormat: false },
    );
    expect(parsedCommentedXml.classification).toBe('filtered');
    expect(parsedCommentedXml.coverageStatus).toBe('partial');
    expect(parsedCommentedXml.filtersApplied).toContain('Folio=2001');
    expect(parsedCommentedXml.reasons).toContain('FILTERED_QUERY_NO_ABSENCE_PROOF');
  });

  it('disables only divergent candidate formats and moves automatic channel to observation on material divergence', () => {
    const baseScenarios = buildClosingEvidenceParityScenarios();
    // Inject a material divergence ONLY into `api_xml` (omitting FchInscripcion) and `api_json` (dropping a cession)
    const mutatedScenarios: SyntheticParityScenario[] = baseScenarios.map((sc) => {
      if (sc.scenarioId !== 'distinct_inscription_and_cession_date') return sc;
      return {
        ...sc,
        segments: sc.segments.map((seg) => ({
          ...seg,
          faultByFormat: {
            api_xml: 'omit_inscription_date',
            api_json: 'drop_first_record',
          },
        })),
      };
    });

    const matrix = runRpetcParityMatrix(mutatedScenarios);

    // Only portal_txt and api_txt remain enabled; api_xml and api_json are disabled!
    expect(matrix.enabledFormats).toEqual(['portal_txt', 'api_txt']);
    expect(matrix.disabledFormats).toEqual(['api_json', 'api_xml']);
    expect(matrix.automaticChannelStatus).toBe('observation');
    expect(matrix.automationBlocked).toBe(true);
    expect(matrix.blockReasons).toContain('MATERIAL_PARITY_DIVERGENCE');
    expect(matrix.totalMaterialDivergences).toBeGreaterThan(0);

    const xmlSummary = matrix.formatSummaries.find((s) => s.format === 'api_xml')!;
    expect(xmlSummary.corroborated).toBe(false);
    expect(xmlSummary.divergences.some((d) => d.code === 'INSCRIPTION_DATE_MISMATCH')).toBe(true);

    const jsonSummary = matrix.formatSummaries.find((s) => s.format === 'api_json')!;
    expect(jsonSummary.corroborated).toBe(false);
    expect(jsonSummary.divergences.some((d) => d.code === 'CONTROL_RESULT_MISMATCH')).toBe(true);
    expect(jsonSummary.divergences.some((d) => d.code === 'CESSION_SET_MISMATCH')).toBe(true);
  });

  it('produces identical single-engine decisions between offline #7 simulator downloadReport and equivalent portal TXT', () => {
    let now = new Date('2026-11-25T15:00:00.000Z');
    const simRecord = makeRecord();
    const sim = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: () => now,
      defaultScript: {
        queuedPolls: 0,
        processingPolls: 0,
        terminalState: 'ready',
        reportCutoffAt: '2026-11-25T15:00:00.000Z',
        records: [simRecord],
      },
    });
    const access: RpetcAccessContext = {
      certificateActor: {
        actorRut: '11111111-1',
        certificateSerialHash: SYNTHETIC_CERT_HASH,
        certificateEnvironment: 'certification',
      },
      debtorEntity: {
        legalEntityId: 'entity-sim-01',
        debtorRut: DEBTOR_RUT,
      },
      representation: {
        kind: 'authorized_user',
        verificationStatus: 'verified_official',
        verifiedAt: '2026-11-01T00:00:00.000Z',
        evidenceRef: 'sii-auth-001',
        revocationChannel: 'sii_portal_authorized_users',
      },
      permission: {
        grantId: 'grant-001',
        environment: 'certification',
        debtorRut: DEBTOR_RUT,
        actorRut: '11111111-1',
        scopes: [
          'rpetc:debtor:report:create',
          'rpetc:debtor:report:status',
          'rpetc:debtor:report:download',
        ],
        status: 'active',
        grantedAt: '2026-11-01T00:00:00.000Z',
        validUntil: '2026-12-31T23:59:59.000Z',
        revokedAt: null,
      },
      executionMode: 'offline_simulator',
    };

    const created = sim.createDebtorReport(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'create_debtor_report',
      environment: 'certification',
      role: 'debtor',
      debtorRut: DEBTOR_RUT,
      actorRut: '11111111-1',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-25',
      idempotencyKey: 'parity-sim-001',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected simulator createDebtorReport to succeed');

    const status = sim.getReportStatus(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: DEBTOR_RUT,
      taskId: created.data.taskId,
    });
    expect(status.ok).toBe(true);
    if (!status.ok) throw new Error('expected simulator getReportStatus to succeed');
    expect(status.data.status).toBe('ready');
    if (status.data.status !== 'ready') throw new Error('expected simulator status to be ready');

    now = new Date('2026-11-25T15:01:00.000Z');
    const downloaded = sim.downloadReport(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'download_report',
      environment: 'certification',
      debtorRut: DEBTOR_RUT,
      taskId: created.data.taskId,
      downloadToken: status.data.downloadToken,
    });
    expect(downloaded.ok).toBe(true);
    if (!downloaded.ok) throw new Error('expected simulator downloadReport to succeed');

    // Normalize simulator JSON download vs equivalent Portal TXT
    const apiSeg = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: 'seg-from-sim',
          legalEntityId: 'entity-sim-01',
          expectedDebtorRut: DEBTOR_RUT,
          channel: 'rpetc_api',
          declaredFormat: 'api_json',
          fileName: 'sim-report.json',
          sourceRef: `api:${created.data.taskId}`,
          taskId: created.data.taskId,
          environment: 'certification',
          actorRut: '11111111-1',
          role: 'DEUDOR',
          periodFrom: downloaded.data.periodFrom,
          periodTo: downloaded.data.periodTo,
          declaredRecordCount: status.data.recordCount,
          reportCutoffAt: downloaded.data.reportCutoffAt,
          generatedAt: downloaded.data.taskCreatedAt,
          downloadedAt: downloaded.data.downloadedAt,
          ingestedAt: '2026-11-25T15:02:00.000Z',
        },
        payload: JSON.stringify(downloaded.data),
      },
      { enforceCorroboratedFormat: false },
    );

    const portalRendered = renderSyntheticRpetcPayload(
      DEBTOR_RUT,
      makeSegmentFacts({ segmentId: 'seg-from-portal', records: [simRecord] }),
      'portal_txt',
    );
    const portalSeg = validateAndNormalizeRpetcDownload({
      metadata: {
        segmentId: 'seg-from-portal',
        legalEntityId: 'entity-sim-01',
        expectedDebtorRut: DEBTOR_RUT,
        channel: 'portal_file',
        declaredFormat: 'portal_txt',
        fileName: portalRendered.fileName,
        sourceRef: 'portal:sim-equivalent.txt',
        role: 'DEUDOR',
        periodFrom: '2026-11-01',
        periodTo: '2026-11-25',
        reportCutoffAt: '2026-11-25T15:00:00.000Z',
        downloadedAt: '2026-11-25T15:01:00.000Z',
        ingestedAt: '2026-11-25T15:02:00.000Z',
      },
      payload: portalRendered.payload,
    });

    const apiAppend = appendSegmentToDossier(
      createLocalRpetcDossier({
        dossierId: 'dos-sim-api',
        legalEntityId: 'entity-sim-01',
        debtorRut: DEBTOR_RUT,
      }),
      apiSeg,
    );
    const portalAppend = appendSegmentToDossier(
      createLocalRpetcDossier({
        dossierId: 'dos-sim-portal',
        legalEntityId: 'entity-sim-01',
        debtorRut: DEBTOR_RUT,
      }),
      portalSeg,
    );
    expect(apiAppend.ok).toBe(true);
    expect(portalAppend.ok).toBe(true);
    if (!apiAppend.ok || !portalAppend.ok) return;

    const obligations = [
      makeObligation({ id: 'obl-ceded', folio: '2001' }),
      makeObligation({ id: 'obl-clean', folio: '2002' }),
    ];
    const asOf = new Date('2026-11-25T15:30:00.000Z');
    const apiEval = evaluateDossierWithSingleEngine({
      dossier: apiAppend.dossier,
      obligations,
      asOfRecordedAt: asOf,
    });
    const portalEval = evaluateDossierWithSingleEngine({
      dossier: portalAppend.dossier,
      obligations,
      asOfRecordedAt: asOf,
    });

    for (const obl of obligations) {
      const aDoc = apiEval.documents.find((d) => d.obligationId === obl.id)!;
      const pDoc = portalEval.documents.find((d) => d.obligationId === obl.id)!;
      expect(aDoc.assessment.result).toBe(pDoc.assessment.result);
      expect(aDoc.assessment.reasonCode).toBe(pDoc.assessment.reasonCode);
      expect(aDoc.assessment.cleanValidUntil?.toISOString() ?? null).toBe(
        pDoc.assessment.cleanValidUntil?.toISOString() ?? null,
      );
    }
    expect(apiEval.documents.find((d) => d.obligationId === 'obl-ceded')?.assessment.result).toBe(
      'exception',
    );
    expect(apiEval.documents.find((d) => d.obligationId === 'obl-clean')?.assessment.result).toBe(
      'clean',
    );
  });
});
