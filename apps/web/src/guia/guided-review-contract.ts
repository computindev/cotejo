import { z } from 'zod';

/**
 * Contract double for Issue #15 (mobile guided review from files to an
 * understandable decision).
 *
 * HARD INVARIANTS:
 * - Zero React, zero DB, zero HTTP, zero `Date.now()` / `new Date()`.
 * - The UI NEVER decides eligibility: it only renders pre-evaluated verdicts
 *   produced by this contract (or the server contract once #9/#12 integrate).
 * - Uncertain or expired amounts are NEVER merged into `verifiedForReviewClp`.
 * - Managed file flow NEVER requests third-party credentials and NEVER enables
 *   binding approvals or payment exports from this view.
 */

export const GUIDED_REVIEW_SCHEMA_VERSION = 'cotejo.mobile_guided_review.v1' as const;

export const GuidedSourceKindSchema = z.enum(['sii_rcv', 'sii_rpetc', 'bank_feed']);
export type GuidedSourceKind = z.infer<typeof GuidedSourceKindSchema>;

export const GuidedSourceStatusSchema = z.enum(['complete', 'missing', 'partial', 'expired']);
export type GuidedSourceStatus = z.infer<typeof GuidedSourceStatusSchema>;

export const GuidedBucketSchema = z.enum([
  'blocked_exception',
  'uncertain_evidence',
  'verified_for_review',
]);
export type GuidedBucket = z.infer<typeof GuidedBucketSchema>;

export const GuidedScenarioIdSchema = z.enum([
  'missing_files_initial',
  'all_files_loaded',
  'late_cession_change',
  'expired_evidence',
]);
export type GuidedScenarioId = z.infer<typeof GuidedScenarioIdSchema>;

export const GuidedSortModeSchema = z.enum(['risk_priority', 'amount_desc', 'expiry_asc']);
export type GuidedSortMode = z.infer<typeof GuidedSortModeSchema>;

export const GuidedSourceFileRequirementSchema = z
  .object({
    source: GuidedSourceKindSchema,
    sourceLabel: z.string().min(1),
    status: GuidedSourceStatusSchema,
    expectedFileName: z.string().min(1),
    expectedFormat: z.string().min(1),
    requiredRangeLabel: z.string().min(1),
    missingSegment: z.string().nullable(),
    lastCutoffAt: z.string().nullable(),
    validUntil: z.string().nullable(),
    whereSteps: z.array(z.string().min(1)).min(1),
  })
  .strict();
export type GuidedSourceFileRequirement = z.infer<typeof GuidedSourceFileRequirementSchema>;

export const GuidedChangeDiffSchema = z
  .object({
    changedAt: z.string().min(1),
    previousVersion: z.string().min(1),
    currentVersion: z.string().min(1),
    previousBucket: GuidedBucketSchema,
    currentBucket: GuidedBucketSchema,
    previousLabel: z.string().min(1),
    currentLabel: z.string().min(1),
    previousCutoffAt: z.string().nullable(),
    currentCutoffAt: z.string().nullable(),
    whatChanged: z.string().min(1),
    impactOnAvailability: z.string().min(1),
  })
  .strict();
export type GuidedChangeDiff = z.infer<typeof GuidedChangeDiffSchema>;

export const GuidedObligationVerdictSchema = z
  .object({
    obligationId: z.string().min(1),
    folio: z.string().min(1),
    supplierName: z.string().min(1),
    supplierRut: z.string().min(1),
    documentTypeLabel: z.string().min(1),
    amountClp: z.number().int().positive(),
    amountAtRiskClp: z.number().int().nonnegative(),
    bucket: GuidedBucketSchema,
    severityRank: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    statusLabel: z.string().min(1),
    blockerReason: z.string().min(1),
    sourceLabel: z.string().min(1),
    cutoffAt: z.string().nullable(),
    validUntil: z.string().nullable(),
    isExpired: z.boolean(),
    revisionId: z.string().min(1),
    policyVersion: z.number().int().positive(),
    ownerRole: z.string().min(1),
    nextStep: z.string().min(1),
    missingFileHint: z.string().nullable(),
    changeDiff: GuidedChangeDiffSchema.nullable(),
  })
  .strict();
export type GuidedObligationVerdict = z.infer<typeof GuidedObligationVerdictSchema>;

export const GuidedReviewSnapshotSchema = z
  .object({
    schemaVersion: z.literal(GUIDED_REVIEW_SCHEMA_VERSION),
    scenarioId: GuidedScenarioIdSchema,
    scenarioTitle: z.string().min(1),
    entityName: z.string().min(1),
    entityRut: z.string().min(1),
    evaluatedAt: z.string().min(1),
    connectorState: z.literal('off_file_flow'),
    managedFlow: z.literal(true),
    bindingDecisionsEnabled: z.literal(false),
    trustValidUntil: z.string().nullable(),
    totals: z
      .object({
        verifiedForReviewClp: z.number().int().nonnegative(),
        uncertainAmountClp: z.number().int().nonnegative(),
        blockedExceptionClp: z.number().int().nonnegative(),
        totalReviewedClp: z.number().int().nonnegative(),
      })
      .strict(),
    sources: z.array(GuidedSourceFileRequirementSchema).length(3),
    topChangeNotice: GuidedChangeDiffSchema.nullable(),
    items: z.array(GuidedObligationVerdictSchema).min(1),
  })
  .strict()
  .superRefine((snap, ctx) => {
    const rpetc = snap.sources.find((s) => s.source === 'sii_rpetc');
    const rcv = snap.sources.find((s) => s.source === 'sii_rcv');
    const bank = snap.sources.find((s) => s.source === 'bank_feed');
    const allFreshComplete =
      rpetc?.status === 'complete' &&
      rcv?.status === 'complete' &&
      bank?.status === 'complete';

    if (!allFreshComplete && snap.totals.verifiedForReviewClp !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['totals', 'verifiedForReviewClp'],
        message: 'Uncertain or expired evidence cannot produce a non-zero verifiedForReviewClp total',
      });
    }
    const sumVerified = snap.items
      .filter((i) => i.bucket === 'verified_for_review')
      .reduce((acc, i) => acc + i.amountClp, 0);
    const sumUncertain = snap.items
      .filter((i) => i.bucket === 'uncertain_evidence')
      .reduce((acc, i) => acc + i.amountClp, 0);
    const sumBlocked = snap.items
      .filter((i) => i.bucket === 'blocked_exception')
      .reduce((acc, i) => acc + i.amountClp, 0);
    if (
      sumVerified !== snap.totals.verifiedForReviewClp ||
      sumUncertain !== snap.totals.uncertainAmountClp ||
      sumBlocked !== snap.totals.blockedExceptionClp
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['totals'],
        message: 'Totals must exactly match the disjoint obligation buckets',
      });
    }
  });
export type GuidedReviewSnapshot = z.infer<typeof GuidedReviewSnapshotSchema>;

export interface GuidedDemoFilesState {
  readonly rcvNovemberLoaded: boolean;
  readonly rpetcCurrentLoaded: boolean;
  readonly bankLateNovLoaded: boolean;
  readonly lateCessionArrived: boolean;
  readonly rpetcExpired: boolean;
}

export const INITIAL_DEMO_FILES_STATE: GuidedDemoFilesState = Object.freeze({
  rcvNovemberLoaded: false,
  rpetcCurrentLoaded: false,
  bankLateNovLoaded: false,
  lateCessionArrived: false,
  rpetcExpired: false,
});

export function stateForPresetScenario(scenarioId: GuidedScenarioId): GuidedDemoFilesState {
  switch (scenarioId) {
    case 'missing_files_initial':
      return { ...INITIAL_DEMO_FILES_STATE };
    case 'all_files_loaded':
      return {
        rcvNovemberLoaded: true,
        rpetcCurrentLoaded: true,
        bankLateNovLoaded: true,
        lateCessionArrived: false,
        rpetcExpired: false,
      };
    case 'late_cession_change':
      return {
        rcvNovemberLoaded: true,
        rpetcCurrentLoaded: true,
        bankLateNovLoaded: true,
        lateCessionArrived: true,
        rpetcExpired: false,
      };
    case 'expired_evidence':
      return {
        rcvNovemberLoaded: true,
        rpetcCurrentLoaded: true,
        bankLateNovLoaded: true,
        lateCessionArrived: false,
        rpetcExpired: true,
      };
  }
}

const RCV_STEPS = [
  'Entra al sitio del SII (sii.cl) desde tu navegador habitual.',
  'Abre Factura electrónica → Registro de Compras y Ventas → pestaña Compras.',
  'Selecciona noviembre 2026 y pulsa Descargar detalles (CSV).',
] as const;

const RPETC_STEPS = [
  'Entra al sitio del SII (sii.cl) → Factura electrónica → Registro de cesiones (RPETC).',
  'Elige consulta como deudor para el tramo 01/10/2026 al 01/12/2026.',
  'Descarga el archivo CSV/XML oficial y súbelo el mismo día (vence en 24 horas).',
] as const;

const BANK_STEPS = [
  'Entra al portal de tu banco en tu computador o teléfono.',
  'Abre la cuenta corriente #1001 y filtra del 26/11/2026 al 01/12/2026.',
  'Descarga la cartola en CSV, Excel u OFX (sin ingresar claves en Cotejo).',
] as const;

/**
 * Pure deterministic contract double that evaluates the synthetic dossier
 * according to #8 fail-closed rules. Never uses wall clock.
 */
export function evaluateGuidedDemoDossier(
  state: GuidedDemoFilesState,
): GuidedReviewSnapshot {
  const allLoaded =
    state.rcvNovemberLoaded && state.rpetcCurrentLoaded && state.bankLateNovLoaded;
  const effectiveExpired = state.rpetcExpired && state.rpetcCurrentLoaded;
  const effectiveFresh = allLoaded && !effectiveExpired;

  const evaluatedAt = effectiveExpired
    ? '2026-12-02T14:30:00.000Z'
    : state.lateCessionArrived && allLoaded
      ? '2026-12-01T14:30:00.000Z'
      : '2026-12-01T12:00:00.000Z';

  const revisionId = effectiveExpired
    ? 'rev-2026-12-02.4'
    : state.lateCessionArrived && allLoaded
      ? 'rev-2026-12-01.3'
      : allLoaded
        ? 'rev-2026-12-01.2'
        : 'rev-2026-12-01.1';

  const scenarioId: GuidedScenarioId = effectiveExpired
    ? 'expired_evidence'
    : state.lateCessionArrived && allLoaded
      ? 'late_cession_change'
      : allLoaded
        ? 'all_files_loaded'
        : 'missing_files_initial';

  const scenarioTitle =
    scenarioId === 'expired_evidence'
      ? 'Evidencia vencida (más de 24 h desde el último corte RPETC)'
      : scenarioId === 'late_cession_change'
        ? 'Cambio reciente: llegó cesión tardía en RPETC'
        : scenarioId === 'all_files_loaded'
          ? 'Archivos completos y vigentes para revisión humana'
          : 'Faltan archivos y tramos obligatorios (nada disponible todavía)';

  const sources: GuidedSourceFileRequirement[] = [
    {
      source: 'sii_rcv',
      sourceLabel: 'Registro de Compras SII (RCV)',
      status: state.rcvNovemberLoaded ? 'complete' : 'partial',
      expectedFileName: 'RCV_Compras_2026-11.csv',
      expectedFormat: 'CSV o Excel oficial del SII',
      requiredRangeLabel: '01/10/2026 – 30/11/2026',
      missingSegment: state.rcvNovemberLoaded
        ? null
        : 'Tramo faltante: 01/11/2026 al 30/11/2026 (mes 2026-11). Solo está cargado octubre 2026.',
      lastCutoffAt: state.rcvNovemberLoaded
        ? '2026-12-01T11:45:00.000Z'
        : '2026-10-31T23:59:00.000Z',
      validUntil: state.rcvNovemberLoaded ? '2026-12-08T11:45:00.000Z' : null,
      whereSteps: [...RCV_STEPS],
    },
    {
      source: 'sii_rpetc',
      sourceLabel: 'Registro de Cesiones SII (RPETC)',
      status: !state.rpetcCurrentLoaded
        ? 'missing'
        : effectiveExpired
          ? 'expired'
          : 'complete',
      expectedFileName: 'RPETC_Cesiones_Deudor_2026-12-01.csv',
      expectedFormat: 'CSV o XML oficial de cesiones (rol deudor)',
      requiredRangeLabel: '01/10/2026 – 01/12/2026',
      missingSegment: !state.rpetcCurrentLoaded
        ? 'Archivo faltante: Cesiones RPETC deudor para tramo 01/10/2026 al 01/12/2026.'
        : effectiveExpired
          ? 'Corte vencido el 02/12 12:00 UTC: debes subir un archivo RPETC descargado hoy.'
          : null,
      lastCutoffAt: !state.rpetcCurrentLoaded
        ? null
        : state.lateCessionArrived
          ? '2026-12-01T14:20:00.000Z'
          : '2026-12-01T11:50:00.000Z',
      validUntil: !state.rpetcCurrentLoaded
        ? null
        : state.lateCessionArrived
          ? '2026-12-02T14:20:00.000Z'
          : '2026-12-02T11:50:00.000Z',
      whereSteps: [...RPETC_STEPS],
    },
    {
      source: 'bank_feed',
      sourceLabel: 'Cartola bancaria (Cuenta #1001)',
      status: state.bankLateNovLoaded ? 'complete' : 'partial',
      expectedFileName: 'Cartola_Cta1001_2026-11-26_a_12-01.csv',
      expectedFormat: 'CSV, Excel u OFX bancario',
      requiredRangeLabel: '01/11/2026 – 01/12/2026',
      missingSegment: state.bankLateNovLoaded
        ? null
        : 'Tramo faltante: 26/11/2026 al 01/12/2026 en Cuenta #1001.',
      lastCutoffAt: state.bankLateNovLoaded
        ? '2026-12-01T11:55:00.000Z'
        : '2026-11-25T21:00:00.000Z',
      validUntil: state.bankLateNovLoaded ? '2026-12-03T11:55:00.000Z' : null,
      whereSteps: [...BANK_STEPS],
    },
  ];

  const missingFilesSummary = sources
    .filter((s) => s.missingSegment !== null)
    .map((s) => `${s.expectedFileName} (${s.missingSegment})`)
    .join(' · ');

  const rpetcCutoff = sources[1]!.lastCutoffAt;
  const rpetcValidUntil = sources[1]!.validUntil;

  // Obligation 1: Folio 5101 ($4.850.000) — Ceded to factoring once RPETC is loaded!
  const folio5101: GuidedObligationVerdict = state.rpetcCurrentLoaded
    ? {
        obligationId: 'obl-demo-5101',
        folio: '5101',
        supplierName: 'Transportes Cordillera Sintética SpA',
        supplierRut: '76.000.011-6',
        documentTypeLabel: 'Factura electrónica (DTE 33)',
        amountClp: 4_850_000,
        amountAtRiskClp: 4_850_000,
        bucket: 'blocked_exception',
        severityRank: 1,
        statusLabel: 'Bloqueada: cedida a factoring',
        blockerReason:
          'El archivo RPETC confirma cesión vigente a Factoring Austral Sintético S.A. Pagar al proveedor original causaría doble desembolso.',
        sourceLabel: 'Cesiones SII (RPETC) · archivo local',
        cutoffAt: rpetcCutoff,
        validUntil: rpetcValidUntil,
        isExpired: effectiveExpired,
        revisionId,
        policyVersion: 1,
        ownerRole: 'Finanzas / Contraloría',
        nextStep:
          'No pagar al proveedor. Verificar instrucciones del cesionario Factoring Austral Sintético S.A. antes de cualquier pago.',
        missingFileHint: effectiveExpired ? sources[1]!.missingSegment : null,
        changeDiff: {
          changedAt: '2026-12-01T11:50:00.000Z',
          previousVersion: 'rev-2026-12-01.1',
          currentVersion: revisionId,
          previousBucket: 'uncertain_evidence',
          currentBucket: 'blocked_exception',
          previousLabel: 'Sin verificar (faltaba archivo RPETC)',
          currentLabel: 'Bloqueada: cedida a factoring',
          previousCutoffAt: null,
          currentCutoffAt: rpetcCutoff,
          whatChanged: 'Al cargar RPETC se detectó una cesión inscrita a favor de Factoring Austral Sintético S.A.',
          impactOnAvailability: '$4.850.000 pasó de monto incierto a bloqueado por cesión confirmada.',
        },
      }
    : {
        obligationId: 'obl-demo-5101',
        folio: '5101',
        supplierName: 'Transportes Cordillera Sintética SpA',
        supplierRut: '76.000.011-6',
        documentTypeLabel: 'Factura electrónica (DTE 33)',
        amountClp: 4_850_000,
        amountAtRiskClp: 4_850_000,
        bucket: 'uncertain_evidence',
        severityRank: 2,
        statusLabel: 'Monto incierto: falta RPETC',
        blockerReason:
          'Sin el archivo RPETC de cesiones no se puede asegurar si la factura fue cedida a un factoring.',
        sourceLabel: 'Compras SII (RCV) · octubre 2026',
        cutoffAt: sources[0]!.lastCutoffAt,
        validUntil: null,
        isExpired: false,
        revisionId,
        policyVersion: 1,
        ownerRole: 'Tesorería',
        nextStep: 'Subir RPETC_Cesiones_Deudor_2026-12-01.csv (tramo 01/10/2026 – 01/12/2026).',
        missingFileHint: sources[1]!.missingSegment,
        changeDiff: null,
      };

  // Obligation 2: Folio 5102 ($2.140.000) — Always confirmed economic duplicate!
  const folio5102: GuidedObligationVerdict = {
    obligationId: 'obl-demo-5102',
    folio: '5102',
    supplierName: 'Insumos del Sur Sintético Ltda.',
    supplierRut: '76.000.022-1',
    documentTypeLabel: 'Factura electrónica (DTE 33)',
    amountClp: 2_140_000,
    amountAtRiskClp: 2_140_000,
    bucket: 'blocked_exception',
    severityRank: 1,
    statusLabel: 'Bloqueada: posible pago doble',
    blockerReason:
      'Coincide en proveedor, monto ($2.140.000) y ventana de 7 días con el folio 5098 sin nota de crédito de anulación.',
    sourceLabel: 'Compras SII (RCV) + Cartola Cuenta #1001',
    cutoffAt: sources[2]!.lastCutoffAt,
    validUntil: sources[2]!.validUntil,
    isExpired: false,
    revisionId,
    policyVersion: 1,
    ownerRole: 'Contraloría / Cuentas por pagar',
    nextStep:
      'Retener el pago y confirmar con el proveedor si corresponde emitir nota de crédito DTE 61 o descartar duplicado.',
    missingFileHint: null,
    changeDiff: null,
  };

  // Obligation 3: Folio 5103 ($1.680.000) — Unlinked credit note keeps it uncertain!
  const folio5103: GuidedObligationVerdict = {
    obligationId: 'obl-demo-5103',
    folio: '5103',
    supplierName: 'Servicios Eléctricos Sintéticos SpA',
    supplierRut: '76.000.033-7',
    documentTypeLabel: 'Factura electrónica (DTE 33)',
    amountClp: 1_680_000,
    amountAtRiskClp: 1_680_000,
    bucket: 'uncertain_evidence',
    severityRank: 2,
    statusLabel: 'Monto incierto: nota de crédito sin asociar',
    blockerReason:
      'Existe una nota de crédito (DTE 61) por $420.000 del mismo proveedor aún sin asociar; el saldo neto a pagar es incierto.',
    sourceLabel: 'Compras SII (RCV) · archivo local',
    cutoffAt: sources[0]!.lastCutoffAt,
    validUntil: sources[0]!.validUntil,
    isExpired: false,
    revisionId,
    policyVersion: 1,
    ownerRole: 'Analista contable',
    nextStep:
      'Asociar la nota de crédito DTE 61 para confirmar el saldo neto antes de considerar este monto disponible.',
    missingFileHint: state.rcvNovemberLoaded ? null : sources[0]!.missingSegment,
    changeDiff: null,
  };

  // Obligation 4: Folio 5104 ($3.250.000) — Transitions cleanly across missing -> verified -> late cession OR expired!
  const folio5104: GuidedObligationVerdict =
    state.lateCessionArrived && allLoaded && !effectiveExpired
      ? {
          obligationId: 'obl-demo-5104',
          folio: '5104',
          supplierName: 'Maestranza Norte Sintética SpA',
          supplierRut: '76.000.044-2',
          documentTypeLabel: 'Factura electrónica (DTE 33)',
          amountClp: 3_250_000,
          amountAtRiskClp: 3_250_000,
          bucket: 'blocked_exception',
          severityRank: 1,
          statusLabel: 'Bloqueada: cesión tardía detectada',
          blockerReason:
            'Llegó una cesión posterior en RPETC a favor de Factoring Pacífico Sintético S.A. La verificación anterior quedó invalidada.',
          sourceLabel: 'Cesiones SII (RPETC) · actualización 14:20',
          cutoffAt: '2026-12-01T14:20:00.000Z',
          validUntil: '2026-12-02T14:20:00.000Z',
          isExpired: false,
          revisionId,
          policyVersion: 1,
          ownerRole: 'Finanzas / Tesorería',
          nextStep:
            'Detener el pago al proveedor original y actualizar el destinatario solo tras validar la cesión en RPETC.',
          missingFileHint: null,
          changeDiff: {
            changedAt: '2026-12-01T14:20:00.000Z',
            previousVersion: 'rev-2026-12-01.2',
            currentVersion: 'rev-2026-12-01.3',
            previousBucket: 'verified_for_review',
            currentBucket: 'blocked_exception',
            previousLabel: 'Verificada para revisar ($3.250.000)',
            currentLabel: 'Bloqueada por cesión tardía en RPETC',
            previousCutoffAt: '2026-12-01T11:50:00.000Z',
            currentCutoffAt: '2026-12-01T14:20:00.000Z',
            whatChanged:
              'Un nuevo archivo RPETC registró una cesión tardía para la factura 5104 a Factoring Pacífico Sintético S.A.',
            impactOnAvailability:
              '$3.250.000 salió de Verificado para revisar y pasó a Bloqueado por conflicto confirmado.',
          },
        }
      : effectiveFresh
        ? {
            obligationId: 'obl-demo-5104',
            folio: '5104',
            supplierName: 'Maestranza Norte Sintética SpA',
            supplierRut: '76.000.044-2',
            documentTypeLabel: 'Factura electrónica (DTE 33)',
            amountClp: 3_250_000,
            amountAtRiskClp: 0,
            bucket: 'verified_for_review',
            severityRank: 3,
            statusLabel: 'Verificada para revisión humana',
            blockerReason:
              'Sin cesiones, sin duplicados y con archivos RCV, RPETC y cartola vigentes. Pendiente de aprobación humana en flujo autenticado.',
            sourceLabel: 'RCV + RPETC + Cartola Cuenta #1001',
            cutoffAt: '2026-12-01T11:55:00.000Z',
            validUntil: '2026-12-02T11:50:00.000Z',
            isExpired: false,
            revisionId,
            policyVersion: 1,
            ownerRole: 'Aprobador designado',
            nextStep:
              'Revisar en el flujo autenticado antes del vencimiento (02/12 11:50 UTC) para decidir aprobación.',
            missingFileHint: null,
            changeDiff: {
              changedAt: '2026-12-01T11:55:00.000Z',
              previousVersion: 'rev-2026-12-01.1',
              currentVersion: 'rev-2026-12-01.2',
              previousBucket: 'uncertain_evidence',
              currentBucket: 'verified_for_review',
              previousLabel: 'Monto incierto (faltaban archivos)',
              currentLabel: 'Verificada para revisión humana',
              previousCutoffAt: null,
              currentCutoffAt: '2026-12-01T11:55:00.000Z',
              whatChanged: 'Se completaron RCV noviembre, RPETC vigente y cartola hasta el 01/12.',
              impactOnAvailability: '$3.250.000 pasó de incierto a verificado para revisión humana.',
            },
          }
        : {
            obligationId: 'obl-demo-5104',
            folio: '5104',
            supplierName: 'Maestranza Norte Sintética SpA',
            supplierRut: '76.000.044-2',
            documentTypeLabel: 'Factura electrónica (DTE 33)',
            amountClp: 3_250_000,
            amountAtRiskClp: 3_250_000,
            bucket: 'uncertain_evidence',
            severityRank: 2,
            statusLabel: effectiveExpired
              ? 'Monto incierto: evidencia RPETC vencida'
              : 'Monto incierto: faltan archivos vigentes',
            blockerReason: effectiveExpired
              ? 'La vigencia de 24 h del archivo RPETC expiró; la factura ya no puede mostrarse como disponible.'
              : 'Faltan tramos obligatorios de RCV, RPETC o cartola; no se presenta como monto disponible.',
            sourceLabel: effectiveExpired
              ? 'Cesiones SII (RPETC) · corte vencido'
              : 'Expediente incompleto · archivos locales',
            cutoffAt: effectiveExpired ? '2026-12-01T11:50:00.000Z' : sources[0]!.lastCutoffAt,
            validUntil: effectiveExpired ? '2026-12-02T11:50:00.000Z' : null,
            isExpired: effectiveExpired,
            revisionId,
            policyVersion: 1,
            ownerRole: 'Tesorería',
            nextStep: effectiveExpired
              ? 'Descargar un nuevo archivo RPETC de cesiones con fecha de corte de hoy y cargarlo.'
              : 'Completar los archivos y tramos faltantes indicados arriba.',
            missingFileHint: missingFilesSummary || null,
            changeDiff: effectiveExpired
              ? {
                  changedAt: '2026-12-02T14:30:00.000Z',
                  previousVersion: 'rev-2026-12-01.2',
                  currentVersion: 'rev-2026-12-02.4',
                  previousBucket: 'verified_for_review',
                  currentBucket: 'uncertain_evidence',
                  previousLabel: 'Verificada para revisar ($3.250.000)',
                  currentLabel: 'Monto incierto por evidencia RPETC vencida',
                  previousCutoffAt: '2026-12-01T11:50:00.000Z',
                  currentCutoffAt: '2026-12-01T11:50:00.000Z',
                  whatChanged: 'Pasaron más de 24 horas desde el último archivo RPETC sin una nueva carga.',
                  impactOnAvailability:
                    '$3.250.000 dejó de figurar como verificado y volvió a monto incierto (disponible = $0).',
                }
              : null,
          };

  // Obligation 5: Folio 5105 ($920.000) — Exempt invoice DTE 34, verified when all fresh!
  const folio5105: GuidedObligationVerdict = effectiveFresh
    ? {
        obligationId: 'obl-demo-5105',
        folio: '5105',
        supplierName: 'Papelería Central Sintética Ltda.',
        supplierRut: '76.000.055-8',
        documentTypeLabel: 'Factura exenta (DTE 34)',
        amountClp: 920_000,
        amountAtRiskClp: 0,
        bucket: 'verified_for_review',
        severityRank: 3,
        statusLabel: 'Verificada para revisión humana',
        blockerReason:
          'Evidencia completa y vigente en RCV, RPETC y cartola. Aún requiere confirmación humana autenticada.',
        sourceLabel: 'RCV + RPETC + Cartola Cuenta #1001',
        cutoffAt: state.lateCessionArrived
          ? '2026-12-01T14:20:00.000Z'
          : '2026-12-01T11:55:00.000Z',
        validUntil: state.lateCessionArrived
          ? '2026-12-02T14:20:00.000Z'
          : '2026-12-02T11:50:00.000Z',
        isExpired: false,
        revisionId,
        policyVersion: 1,
        ownerRole: 'Aprobador designado',
        nextStep:
          'Confirmar aprobación en el flujo autenticado mientras la verificación siga vigente.',
        missingFileHint: null,
        changeDiff: null,
      }
    : {
        obligationId: 'obl-demo-5105',
        folio: '5105',
        supplierName: 'Papelería Central Sintética Ltda.',
        supplierRut: '76.000.055-8',
        documentTypeLabel: 'Factura exenta (DTE 34)',
        amountClp: 920_000,
        amountAtRiskClp: 920_000,
        bucket: 'uncertain_evidence',
        severityRank: 2,
        statusLabel: effectiveExpired
          ? 'Monto incierto: evidencia RPETC vencida'
          : 'Monto incierto: faltan archivos vigentes',
        blockerReason: effectiveExpired
          ? 'El archivo RPETC venció; no se puede confiar en el resumen hasta renovarlo.'
          : 'Falta completar los archivos obligatorios para verificar cesiones y pagos previos.',
        sourceLabel: effectiveExpired
          ? 'Cesiones SII (RPETC) · corte vencido'
          : 'Expediente incompleto · archivos locales',
        cutoffAt: effectiveExpired ? '2026-12-01T11:50:00.000Z' : sources[0]!.lastCutoffAt,
        validUntil: effectiveExpired ? '2026-12-02T11:50:00.000Z' : null,
        isExpired: effectiveExpired,
        revisionId,
        policyVersion: 1,
        ownerRole: 'Tesorería',
        nextStep: effectiveExpired
          ? 'Subir archivo RPETC actualizado hoy para recuperar vigencia.'
          : 'Completar RCV, RPETC y cartola faltantes antes de revisar.',
        missingFileHint: missingFilesSummary || null,
        changeDiff: effectiveExpired
          ? {
              changedAt: '2026-12-02T14:30:00.000Z',
              previousVersion: 'rev-2026-12-01.2',
              currentVersion: 'rev-2026-12-02.4',
              previousBucket: 'verified_for_review',
              currentBucket: 'uncertain_evidence',
              previousLabel: 'Verificada para revisar ($920.000)',
              currentLabel: 'Monto incierto por evidencia RPETC vencida',
              previousCutoffAt: '2026-12-01T11:50:00.000Z',
              currentCutoffAt: '2026-12-01T11:50:00.000Z',
              whatChanged: 'Venció la ventana de 24 h del archivo RPETC.',
              impactOnAvailability: '$920.000 dejó de mostrarse como verificado (disponible = $0).',
            }
          : null,
      };

  const items = sortGuidedObligations(
    [folio5101, folio5102, folio5103, folio5104, folio5105],
    'risk_priority',
  );

  const verifiedForReviewClp = items
    .filter((i) => i.bucket === 'verified_for_review')
    .reduce((acc, i) => acc + i.amountClp, 0);
  const uncertainAmountClp = items
    .filter((i) => i.bucket === 'uncertain_evidence')
    .reduce((acc, i) => acc + i.amountClp, 0);
  const blockedExceptionClp = items
    .filter((i) => i.bucket === 'blocked_exception')
    .reduce((acc, i) => acc + i.amountClp, 0);

  const topChangeNotice: GuidedChangeDiff | null =
    scenarioId === 'late_cession_change'
      ? folio5104.changeDiff
      : scenarioId === 'expired_evidence'
        ? {
            changedAt: '2026-12-02T14:30:00.000Z',
            previousVersion: 'rev-2026-12-01.2',
            currentVersion: 'rev-2026-12-02.4',
            previousBucket: 'verified_for_review',
            currentBucket: 'uncertain_evidence',
            previousLabel: 'Resumen confiable ($4.170.000 verificados para revisar)',
            currentLabel: 'Evidencia RPETC vencida ($0 verificados; $5.850.000 inciertos)',
            previousCutoffAt: '2026-12-01T11:50:00.000Z',
            currentCutoffAt: '2026-12-01T11:50:00.000Z',
            whatChanged: 'El archivo RPETC superó las 24 h de vigencia el 02/12 a las 11:50 UTC.',
            impactOnAvailability:
              'Todo el monto previamente verificado pasó a incierto. No se muestra ningún monto como disponible.',
          }
        : scenarioId === 'all_files_loaded'
          ? {
              changedAt: '2026-12-01T11:55:00.000Z',
              previousVersion: 'rev-2026-12-01.1',
              currentVersion: 'rev-2026-12-01.2',
              previousBucket: 'uncertain_evidence',
              currentBucket: 'verified_for_review',
              previousLabel: '$0 verificados · faltaban RCV nov, RPETC y cartola 26/11–01/12',
              currentLabel: '$4.170.000 verificados para revisar · $6.990.000 bloqueados',
              previousCutoffAt: '2026-10-31T23:59:00.000Z',
              currentCutoffAt: '2026-12-01T11:55:00.000Z',
              whatChanged:
                'Al completar RCV noviembre, RPETC y cartola reciente se detectó cesión en folio 5101 y se habilitaron 2 facturas para revisión humana.',
              impactOnAvailability:
                '$4.170.000 pasó a Verificado para revisar; $1.680.000 sigue incierto por nota de crédito sin asociar.',
            }
          : null;

  return GuidedReviewSnapshotSchema.parse({
    schemaVersion: GUIDED_REVIEW_SCHEMA_VERSION,
    scenarioId,
    scenarioTitle,
    entityName: 'Comercial del Pacífico SpA (Demo sintética)',
    entityRut: '76.000.091-K',
    evaluatedAt,
    connectorState: 'off_file_flow',
    managedFlow: true,
    bindingDecisionsEnabled: false,
    trustValidUntil: effectiveFresh ? sources[1]!.validUntil : null,
    totals: {
      verifiedForReviewClp,
      uncertainAmountClp,
      blockedExceptionClp,
      totalReviewedClp: verifiedForReviewClp + uncertainAmountClp + blockedExceptionClp,
    },
    sources,
    topChangeNotice,
    items,
  });
}

function expirySortValue(item: GuidedObligationVerdict): number {
  if (item.isExpired) return -1;
  if (!item.validUntil) return Number.MAX_SAFE_INTEGER;
  const ms = Date.parse(item.validUntil);
  return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
}

/**
 * Deterministic ordering by risk (exception + uncertain + amount + expiry),
 * pure amount at risk, or earliest expiry.
 */
export function sortGuidedObligations(
  items: readonly GuidedObligationVerdict[],
  mode: GuidedSortMode,
): GuidedObligationVerdict[] {
  const copy = [...items];
  copy.sort((a, b) => {
    if (mode === 'amount_desc') {
      if (b.amountAtRiskClp !== a.amountAtRiskClp) return b.amountAtRiskClp - a.amountAtRiskClp;
      if (b.amountClp !== a.amountClp) return b.amountClp - a.amountClp;
      if (a.severityRank !== b.severityRank) return a.severityRank - b.severityRank;
      return a.folio.localeCompare(b.folio);
    }
    if (mode === 'expiry_asc') {
      const expDiff = expirySortValue(a) - expirySortValue(b);
      if (expDiff !== 0) return expDiff;
      if (a.severityRank !== b.severityRank) return a.severityRank - b.severityRank;
      if (b.amountAtRiskClp !== a.amountAtRiskClp) return b.amountAtRiskClp - a.amountAtRiskClp;
      return a.folio.localeCompare(b.folio);
    }
    // Default `risk_priority`: confirmed exceptions -> uncertain evidence -> verified for review,
    // then highest amount at risk, then earliest expiry.
    if (a.severityRank !== b.severityRank) return a.severityRank - b.severityRank;
    if (b.amountAtRiskClp !== a.amountAtRiskClp) return b.amountAtRiskClp - a.amountAtRiskClp;
    const expDiff = expirySortValue(a) - expirySortValue(b);
    if (expDiff !== 0) return expDiff;
    return a.folio.localeCompare(b.folio);
  });
  return copy;
}
