import crypto from 'node:crypto';
import type { Ed25519PublicJwk } from '@cotejo/core';
import { computeEd25519JwkThumbprint } from '../review-receipt-crypto.js';
import {
  evaluateOmittedRevenue,
  project13WeekCashflow,
  type Cashflow13WeekProjectionResult,
  type Cashflow13WeekRequest,
  type OmittedRevenueDataset,
  type OmittedRevenueEvaluationResult,
} from './engine.js';
import {
  createSignedProjectReviewAuthorization,
  sha256HexOfCanonical,
  type ProjectReviewAuthorization,
  type ProjectReviewAuthorityRegistry,
} from './types.js';

export interface SyntheticSectorFixture {
  readonly sector: 'event_production' | 'field_services';
  readonly sectorLabel: string;
  readonly companyLabel: string;
  readonly isolatedSecondaryProjectId: string;
  readonly dataset: OmittedRevenueDataset;
  readonly cashflowRequest: Cashflow13WeekRequest;
  readonly authorization: ProjectReviewAuthorization;
  readonly authorityRegistry: ProjectReviewAuthorityRegistry;
  readonly authorityPrivateKeyPem: string;
  readonly authorityPublicKeyJwk: Ed25519PublicJwk;
}

export interface SyntheticSectorRunResult {
  readonly sector: 'event_production' | 'field_services';
  readonly sectorLabel: string;
  readonly companyLabel: string;
  readonly omissionEvaluation: OmittedRevenueEvaluationResult;
  readonly cashflowProjection: Cashflow13WeekProjectionResult;
}

export interface ControlledContrastsReport {
  readonly baseline: {
    readonly totalConfirmedOmittedClp: number;
    readonly confirmedOmissionOrderIds: readonly string[];
    readonly discardedAlertCount: number;
    readonly baseWeek13EndingClp: number;
    readonly recoveryWeek13EndingClp: number;
    readonly conclusionsSuspended: boolean;
  };
  readonly missingRequiredEvidence: {
    readonly removedRecordId: string;
    readonly totalConfirmedOmittedClp: number;
    readonly omittedDeltaVsBaselineClp: number;
    readonly confirmedOmissionOrderIds: readonly string[];
    readonly newMissingEvidenceAlertFound: boolean;
    readonly recoveryWeek13DeltaVsBaselineClp: number;
  };
  readonly lateCorrection: {
    readonly lateInvoiceId: string;
    readonly t1AsOfRecordedAt: string;
    readonly t2AsOfRecordedAt: string;
    readonly t1ConfirmedOmittedClp: number;
    readonly t2ConfirmedOmittedClp: number;
    readonly t1BaseCommittedReceivablesClp: number;
    readonly t2BaseCommittedReceivablesClp: number;
    readonly t1BaseWeek13EndingClp: number;
    readonly t2BaseWeek13EndingClp: number;
    readonly t1RecoveryWeek13EndingClp: number;
    readonly t2RecoveryWeek13EndingClp: number;
  };
  readonly duplicateOrder: {
    readonly injectedDuplicateOrderId: string;
    readonly baselineDiscardedAlertCount: number;
    readonly withDuplicateDiscardedAlertCount: number;
    readonly omittedDeltaVsBaselineClp: number;
    readonly week13BaseDeltaVsBaselineClp: number;
    readonly week13RecoveryDeltaVsBaselineClp: number;
  };
  readonly expiredEvidenceSuspension: {
    readonly evaluatedAtAfterExpiry: string;
    readonly omissionConclusionsSuspended: boolean;
    readonly cashflowConclusionsSuspended: boolean;
    readonly cashflowActionable: boolean;
    readonly suspendedReasons: readonly string[];
    readonly recoveryScenarioAddsZeroWhileSuspended: boolean;
  };
}

function makeEvidenceHash(seed: string): string {
  return sha256HexOfCanonical({ syntheticSeed: seed });
}

function generateSyntheticAuthority(params: {
  readonly authorityId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly actorId: string;
  readonly allowedProjectIds: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
}): {
  readonly authorityRegistry: ProjectReviewAuthorityRegistry;
  readonly authorization: ProjectReviewAuthorization;
  readonly privateKeyPem: string;
  readonly publicKeyJwk: Ed25519PublicJwk;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyJwk = publicKey.export({ format: 'jwk' }) as Ed25519PublicJwk;
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const keyThumbprint = computeEd25519JwkThumbprint(publicKeyJwk);

  const authorityRegistry: ProjectReviewAuthorityRegistry = {
    schemaVersion: 'cotejo.project_review_authority_registry.v1',
    authorities: [
      {
        authorityId: params.authorityId,
        tenantId: params.tenantId,
        legalEntityId: params.legalEntityId,
        publicKeyJwk,
        keyThumbprint,
        status: 'active',
      },
    ],
  };

  const authorization = createSignedProjectReviewAuthorization({
    authorizationId: `auth-${params.authorityId}`,
    authorityId: params.authorityId,
    tenantId: params.tenantId,
    legalEntityId: params.legalEntityId,
    actorId: params.actorId,
    allowedProjectIds: params.allowedProjectIds,
    scopes: ['revenue:read_evidence', 'revenue:propose_human_review', 'cashflow:project_13w'],
    issuedAt: params.issuedAt,
    expiresAt: params.expiresAt,
    privateKeyPem,
    publicKeyJwk,
  });

  return { authorityRegistry, authorization, privateKeyPem, publicKeyJwk };
}

/**
 * Sector 1: Event Production (Producción de Eventos) — 100% synthetic fixture.
 */
export function buildEventProductionFixture(): SyntheticSectorFixture {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const legalEntityId = '22222222-2222-4222-8222-222222222222';
  const projectId = 'proj-ev-festival-sur';
  const isolatedSecondaryProjectId = 'proj-ev-gala-privada';
  const anchorWeekStartDate = '2026-11-02';
  const asOfRecordedAt = '2026-11-03T14:00:00.000Z';
  const evaluatedAt = '2026-11-03T14:00:00.000Z';

  const auth = generateSyntheticAuthority({
    authorityId: 'auth-ev-company-01',
    tenantId,
    legalEntityId,
    actorId: 'usr-ev-controller-01',
    allowedProjectIds: [projectId],
    issuedAt: '2026-11-01T00:00:00.000Z',
    expiresAt: '2026-12-31T23:59:59.000Z',
  });

  const ledgerSnapshots: OmittedRevenueDataset['ledgerSnapshots'] = [
    {
      snapshotId: 'snap-ev-inv-001',
      sourceKind: 'invoice_ledger',
      tenantId,
      legalEntityId,
      projectId,
      completeness: 'complete',
      recordedAt: '2026-11-03T12:00:00.000Z',
      validUntil: '2026-11-10T23:59:59.000Z',
      evidenceSha256: makeEvidenceHash('snap-ev-inv-001'),
    },
    {
      snapshotId: 'snap-ev-bank-001',
      sourceKind: 'bank_balance',
      tenantId,
      legalEntityId,
      projectId: null,
      completeness: 'complete',
      recordedAt: '2026-11-03T12:00:00.000Z',
      validUntil: '2026-11-10T23:59:59.000Z',
      evidenceSha256: makeEvidenceHash('snap-ev-bank-001'),
    },
    {
      snapshotId: 'snap-ev-pay-001',
      sourceKind: 'payable_commitments',
      tenantId,
      legalEntityId,
      projectId,
      completeness: 'complete',
      recordedAt: '2026-11-03T12:00:00.000Z',
      validUntil: '2026-11-10T23:59:59.000Z',
      evidenceSha256: makeEvidenceHash('snap-ev-pay-001'),
    },
  ];

  const dataset: OmittedRevenueDataset = {
    tenantId,
    legalEntityId,
    requestedProjectIds: [projectId],
    asOfRecordedAt,
    evaluatedAt,
    orders: [
      {
        orderId: 'ord-ev-001',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-ev-municipio-sintetico',
        externalOrderNumber: 'OC-FEST-2026-001',
        scopeKey: 'escenario-principal-iluminacion',
        description: 'Montaje escenario principal e iluminación festival sintético',
        baseAmountClp: 12_000_000,
        expectedBillingDate: '2026-11-02',
        responsibleActorId: 'resp-ev-prod-jefa',
        recordedAt: '2026-10-20T10:00:00.000Z',
        effectiveAt: '2026-10-20T10:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-ev-001'),
      },
      {
        orderId: 'ord-ev-002',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-ev-marca-sintetica',
        externalOrderNumber: 'OC-FEST-2026-002',
        scopeKey: 'streaming-multicamara-hd',
        description: 'Transmisión multicámara y grabación máster festival',
        baseAmountClp: 4_800_000,
        expectedBillingDate: '2026-11-09',
        responsibleActorId: 'resp-ev-audiovisual',
        recordedAt: '2026-10-22T11:00:00.000Z',
        effectiveAt: '2026-10-22T11:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-ev-002'),
      },
      {
        orderId: 'ord-ev-002-dup',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-ev-marca-sintetica',
        externalOrderNumber: 'OC-FEST-2026-002',
        scopeKey: 'streaming-multicamara-hd',
        description: 'Reenvío duplicado orden streaming multicámara',
        baseAmountClp: 4_800_000,
        expectedBillingDate: '2026-11-09',
        responsibleActorId: 'resp-ev-audiovisual',
        recordedAt: '2026-10-23T09:15:00.000Z',
        effectiveAt: '2026-10-22T11:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-ev-002-dup'),
      },
      {
        orderId: 'ord-ev-003',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-ev-auspiciador-sintetico',
        externalOrderNumber: 'OC-FEST-2026-003',
        scopeKey: 'catering-vip-backstage',
        description: 'Servicio de catering VIP zona backstage',
        baseAmountClp: 2_400_000,
        expectedBillingDate: '2026-11-09',
        responsibleActorId: 'resp-ev-hospitalidad',
        recordedAt: '2026-10-24T12:00:00.000Z',
        effectiveAt: '2026-10-24T12:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-ev-003'),
      },
      {
        orderId: 'ord-ev-004',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-ev-municipio-sintetico',
        externalOrderNumber: 'OC-FEST-2026-004',
        scopeKey: 'seguridad-perimetral-accesos',
        description: 'Control de accesos y seguridad perimetral',
        baseAmountClp: 3_000_000,
        expectedBillingDate: '2026-10-30',
        responsibleActorId: 'resp-ev-operaciones',
        recordedAt: '2026-10-21T08:00:00.000Z',
        effectiveAt: '2026-10-21T08:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-ev-004'),
      },
    ],
    deliveries: [
      {
        deliveryId: 'del-ev-001',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-001',
        milestoneCode: 'hito-ev-escenario-ok',
        completionStatus: 'completed',
        deliveredAmountClp: 12_000_000,
        recordedAt: '2026-10-29T18:00:00.000Z',
        effectiveAt: '2026-10-29T18:00:00.000Z',
        evidenceSha256: makeEvidenceHash('del-ev-001'),
      },
      {
        deliveryId: 'del-ev-002',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-002',
        milestoneCode: 'hito-ev-streaming-ok',
        completionStatus: 'completed',
        deliveredAmountClp: 4_800_000,
        recordedAt: '2026-10-31T21:00:00.000Z',
        effectiveAt: '2026-10-31T21:00:00.000Z',
        evidenceSha256: makeEvidenceHash('del-ev-002'),
      },
      {
        deliveryId: 'del-ev-003',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-003',
        milestoneCode: 'hito-ev-catering-ejecutado',
        completionStatus: 'completed',
        deliveredAmountClp: 2_400_000,
        recordedAt: '2026-11-01T20:00:00.000Z',
        effectiveAt: '2026-11-01T20:00:00.000Z',
        evidenceSha256: makeEvidenceHash('del-ev-003'),
      },
      {
        deliveryId: 'del-ev-004',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-004',
        milestoneCode: 'hito-ev-seguridad-ok',
        completionStatus: 'completed',
        deliveredAmountClp: 3_000_000,
        recordedAt: '2026-10-30T22:00:00.000Z',
        effectiveAt: '2026-10-30T22:00:00.000Z',
        evidenceSha256: makeEvidenceHash('del-ev-004'),
      },
    ],
    receptions: [
      {
        receptionId: 'rec-ev-001',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-001',
        acceptedByClientRef: 'client-prod-director',
        status: 'accepted',
        acceptedAmountClp: 12_000_000,
        recordedAt: '2026-10-30T10:00:00.000Z',
        effectiveAt: '2026-10-30T10:00:00.000Z',
        evidenceSha256: makeEvidenceHash('rec-ev-001'),
      },
      {
        receptionId: 'rec-ev-002',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-002',
        acceptedByClientRef: 'client-brand-lead',
        status: 'accepted',
        acceptedAmountClp: 4_800_000,
        recordedAt: '2026-11-01T11:00:00.000Z',
        effectiveAt: '2026-11-01T11:00:00.000Z',
        evidenceSha256: makeEvidenceHash('rec-ev-002'),
      },
      {
        receptionId: 'rec-ev-003',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-003',
        acceptedByClientRef: 'client-sponsor-coord',
        status: 'pending_signature',
        acceptedAmountClp: 2_400_000,
        recordedAt: '2026-11-02T09:00:00.000Z',
        effectiveAt: '2026-11-02T09:00:00.000Z',
        evidenceSha256: makeEvidenceHash('rec-ev-003'),
      },
      {
        receptionId: 'rec-ev-004',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-004',
        acceptedByClientRef: 'client-prod-director',
        status: 'accepted',
        acceptedAmountClp: 3_000_000,
        recordedAt: '2026-10-31T09:00:00.000Z',
        effectiveAt: '2026-10-31T09:00:00.000Z',
        evidenceSha256: makeEvidenceHash('rec-ev-004'),
      },
    ],
    changeOrders: [
      {
        changeOrderId: 'chg-ev-001',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-001',
        description: 'Torre de sonido adicional aprobada por dirección técnica',
        approvalStatus: 'approved',
        deltaAmountClp: 3_500_000,
        approvedByRef: 'client-prod-director',
        recordedAt: '2026-10-29T12:00:00.000Z',
        effectiveAt: '2026-10-29T12:00:00.000Z',
        evidenceSha256: makeEvidenceHash('chg-ev-001'),
      },
      {
        changeOrderId: 'chg-ev-002',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-003',
        description: 'Extensión de horario barra VIP sin firma de aprobación',
        approvalStatus: 'pending_approval',
        deltaAmountClp: 900_000,
        approvedByRef: null,
        recordedAt: '2026-11-02T10:00:00.000Z',
        effectiveAt: '2026-11-02T10:00:00.000Z',
        evidenceSha256: makeEvidenceHash('chg-ev-002'),
      },
    ],
    invoices: [
      {
        invoiceId: 'inv-ev-001',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-001',
        coveredChangeOrderIds: [],
        invoiceNumber: 'F-EV-1001',
        status: 'issued',
        amountClp: 12_000_000,
        dueDate: '2026-11-18', // Week 3
        recordedAt: '2026-10-31T15:00:00.000Z',
        effectiveAt: '2026-10-31T15:00:00.000Z',
        evidenceSha256: makeEvidenceHash('inv-ev-001'),
      },
      {
        invoiceId: 'inv-ev-004',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-004',
        coveredChangeOrderIds: [],
        invoiceNumber: 'F-EV-1004',
        status: 'issued',
        amountClp: 3_000_000,
        dueDate: '2026-11-01',
        recordedAt: '2026-10-31T16:00:00.000Z',
        effectiveAt: '2026-10-31T16:00:00.000Z',
        evidenceSha256: makeEvidenceHash('inv-ev-004'),
      },
    ],
    payments: [
      {
        paymentId: 'pay-ev-001',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-001',
        invoiceId: 'inv-ev-001',
        amountClp: 6_000_000,
        settlementStatus: 'confirmed',
        settledDate: '2026-11-02',
        recordedAt: '2026-11-02T16:00:00.000Z',
        effectiveAt: '2026-11-02T16:00:00.000Z',
        evidenceSha256: makeEvidenceHash('pay-ev-001'),
      },
      {
        paymentId: 'pay-ev-004',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-ev-004',
        invoiceId: 'inv-ev-004',
        amountClp: 3_000_000,
        settlementStatus: 'confirmed',
        settledDate: '2026-11-02',
        recordedAt: '2026-11-02T17:00:00.000Z',
        effectiveAt: '2026-11-02T17:00:00.000Z',
        evidenceSha256: makeEvidenceHash('pay-ev-004'),
      },
    ],
    ledgerSnapshots,
  };

  const cashflowRequest: Cashflow13WeekRequest = {
    anchorWeekStartDate,
    asOfRecordedAt,
    evaluatedAt,
    confirmedBankBalance: {
      balanceId: 'bal-ev-001',
      tenantId,
      legalEntityId,
      accountRef: 'cta-ev-corriente-01',
      observedBalanceClp: 18_500_000,
      asOfDate: '2026-11-02',
      snapshotId: 'snap-ev-bank-001',
      completeness: 'complete',
      recordedAt: '2026-11-03T12:00:00.000Z',
      validUntil: '2026-11-10T23:59:59.000Z',
      evidenceSha256: makeEvidenceHash('bal-ev-001'),
    },
    scheduledCommitments: [
      {
        commitmentId: 'cmt-ev-001',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'supplier_payable',
        counterpartyRef: 'prov-ev-luces-audio',
        description: 'Arriendo iluminación y consolas de sonido',
        amountClp: 7_500_000,
        dueDate: '2026-11-06', // Week 1
        sourceRecordId: 'ocp-ev-luces-01',
        snapshotId: 'snap-ev-pay-001',
        recordedAt: '2026-11-01T10:00:00.000Z',
        effectiveAt: '2026-11-01T10:00:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-ev-001'),
      },
      {
        commitmentId: 'cmt-ev-002',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'payroll_commitment',
        counterpartyRef: 'nomina-ev-tecnicos',
        description: 'Honorarios equipo técnico y montaje',
        amountClp: 5_200_000,
        dueDate: '2026-11-13', // Week 2
        sourceRecordId: 'nom-ev-2026-11a',
        snapshotId: 'snap-ev-pay-001',
        recordedAt: '2026-11-01T10:05:00.000Z',
        effectiveAt: '2026-11-01T10:05:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-ev-002'),
      },
      {
        commitmentId: 'cmt-ev-003',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'tax_commitment',
        counterpartyRef: 'tesoreria-f29-sintetica',
        description: 'Declaración mensual IVA estimada',
        amountClp: 2_800_000,
        dueDate: '2026-11-26', // Week 4
        sourceRecordId: 'f29-ev-2026-11',
        snapshotId: 'snap-ev-pay-001',
        recordedAt: '2026-11-01T10:10:00.000Z',
        effectiveAt: '2026-11-01T10:10:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-ev-003'),
      },
      {
        commitmentId: 'cmt-ev-004',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'supplier_payable',
        counterpartyRef: 'prov-ev-recinto-sur',
        description: 'Segunda cuota arriendo recinto',
        amountClp: 6_000_000,
        dueDate: '2026-12-10', // Week 6
        sourceRecordId: 'cto-ev-recinto-02',
        snapshotId: 'snap-ev-pay-001',
        recordedAt: '2026-11-01T10:15:00.000Z',
        effectiveAt: '2026-11-01T10:15:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-ev-004'),
      },
      {
        commitmentId: 'cmt-ev-005',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'payroll_commitment',
        counterpartyRef: 'nomina-ev-cierre',
        description: 'Nómina cierre temporada diciembre',
        amountClp: 4_500_000,
        dueDate: '2026-12-30', // Week 9
        sourceRecordId: 'nom-ev-2026-12',
        snapshotId: 'snap-ev-pay-001',
        recordedAt: '2026-11-01T10:20:00.000Z',
        effectiveAt: '2026-11-01T10:20:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-ev-005'),
      },
    ],
    ledgerSnapshots,
    omissionRecoveryLagWeeks: 2,
    delayedCollectionShiftWeeks: 2,
  };

  return {
    sector: 'event_production',
    sectorLabel: 'Producción de Eventos',
    companyLabel: 'Producciones Austral Sintética SpA',
    isolatedSecondaryProjectId,
    dataset,
    cashflowRequest,
    authorization: auth.authorization,
    authorityRegistry: auth.authorityRegistry,
    authorityPrivateKeyPem: auth.privateKeyPem,
    authorityPublicKeyJwk: auth.publicKeyJwk,
  };
}

/**
 * Sector 2: Field Services (Servicios en Terreno) — 100% synthetic fixture.
 */
export function buildFieldServicesFixture(): SyntheticSectorFixture {
  const tenantId = '33333333-3333-4333-8333-333333333333';
  const legalEntityId = '44444444-4444-4444-8444-444444444444';
  const projectId = 'proj-fs-mantencion-norte';
  const isolatedSecondaryProjectId = 'proj-fs-subestacion-este';
  const anchorWeekStartDate = '2026-11-02';
  const asOfRecordedAt = '2026-11-03T14:00:00.000Z';
  const evaluatedAt = '2026-11-03T14:00:00.000Z';

  const auth = generateSyntheticAuthority({
    authorityId: 'auth-fs-company-01',
    tenantId,
    legalEntityId,
    actorId: 'usr-fs-controller-01',
    allowedProjectIds: [projectId],
    issuedAt: '2026-11-01T00:00:00.000Z',
    expiresAt: '2026-12-31T23:59:59.000Z',
  });

  const ledgerSnapshots: OmittedRevenueDataset['ledgerSnapshots'] = [
    {
      snapshotId: 'snap-fs-inv-001',
      sourceKind: 'invoice_ledger',
      tenantId,
      legalEntityId,
      projectId,
      completeness: 'complete',
      recordedAt: '2026-11-03T12:00:00.000Z',
      validUntil: '2026-11-10T23:59:59.000Z',
      evidenceSha256: makeEvidenceHash('snap-fs-inv-001'),
    },
    {
      snapshotId: 'snap-fs-bank-001',
      sourceKind: 'bank_balance',
      tenantId,
      legalEntityId,
      projectId: null,
      completeness: 'complete',
      recordedAt: '2026-11-03T12:00:00.000Z',
      validUntil: '2026-11-10T23:59:59.000Z',
      evidenceSha256: makeEvidenceHash('snap-fs-bank-001'),
    },
    {
      snapshotId: 'snap-fs-pay-001',
      sourceKind: 'payable_commitments',
      tenantId,
      legalEntityId,
      projectId,
      completeness: 'complete',
      recordedAt: '2026-11-03T12:00:00.000Z',
      validUntil: '2026-11-10T23:59:59.000Z',
      evidenceSha256: makeEvidenceHash('snap-fs-pay-001'),
    },
  ];

  const dataset: OmittedRevenueDataset = {
    tenantId,
    legalEntityId,
    requestedProjectIds: [projectId],
    asOfRecordedAt,
    evaluatedAt,
    orders: [
      {
        orderId: 'ord-fs-001',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-fs-planta-hidraulica',
        externalOrderNumber: 'OT-MANT-2026-101',
        scopeKey: 'mantencion-preventiva-bombas',
        description: 'Mantención preventiva bombas industriales línea 1',
        baseAmountClp: 6_500_000,
        expectedBillingDate: '2026-11-04', // Week 1
        responsibleActorId: 'resp-fs-jefe-terreno',
        recordedAt: '2026-10-18T09:00:00.000Z',
        effectiveAt: '2026-10-18T09:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-fs-001'),
      },
      {
        orderId: 'ord-fs-001-dup',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-fs-planta-hidraulica',
        externalOrderNumber: 'OT-MANT-2026-101-REENVIO',
        scopeKey: 'mantencion-preventiva-bombas',
        description: 'Orden duplicada semánticamente por reingreso en terreno',
        baseAmountClp: 6_500_000,
        expectedBillingDate: '2026-11-04',
        responsibleActorId: 'resp-fs-jefe-terreno',
        recordedAt: '2026-10-19T08:30:00.000Z',
        effectiveAt: '2026-10-18T09:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-fs-001-dup'),
      },
      {
        orderId: 'ord-fs-002',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-fs-parque-solar',
        externalOrderNumber: 'OT-MANT-2026-102',
        scopeKey: 'inspeccion-termografica-urgente',
        description: 'Inspección termográfica de emergencia sin acta firmada',
        baseAmountClp: 2_200_000,
        expectedBillingDate: '2026-11-05',
        responsibleActorId: 'resp-fs-supervisor-norte',
        recordedAt: '2026-10-25T11:00:00.000Z',
        effectiveAt: '2026-10-25T11:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-fs-002'),
      },
      {
        orderId: 'ord-fs-003',
        tenantId,
        legalEntityId,
        projectId,
        clientRef: 'cli-fs-planta-hidraulica',
        externalOrderNumber: 'OT-MANT-2026-103',
        scopeKey: 'calibracion-tableros-planta-b',
        description: 'Calibración y certificación de tableros planta B',
        baseAmountClp: 5_000_000,
        expectedBillingDate: '2026-10-28',
        responsibleActorId: 'resp-fs-jefe-terreno',
        recordedAt: '2026-10-15T10:00:00.000Z',
        effectiveAt: '2026-10-15T10:00:00.000Z',
        evidenceSha256: makeEvidenceHash('ord-fs-003'),
      },
    ],
    deliveries: [
      {
        deliveryId: 'del-fs-001',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-fs-001',
        milestoneCode: 'hito-fs-bombas-operativas',
        completionStatus: 'completed',
        deliveredAmountClp: 6_500_000,
        recordedAt: '2026-10-30T17:00:00.000Z',
        effectiveAt: '2026-10-30T17:00:00.000Z',
        evidenceSha256: makeEvidenceHash('del-fs-001'),
      },
      {
        deliveryId: 'del-fs-002',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-fs-002',
        milestoneCode: 'hito-fs-termografia-ejecutada',
        completionStatus: 'completed',
        deliveredAmountClp: 2_200_000,
        recordedAt: '2026-11-01T16:00:00.000Z',
        effectiveAt: '2026-11-01T16:00:00.000Z',
        evidenceSha256: makeEvidenceHash('del-fs-002'),
      },
      {
        deliveryId: 'del-fs-003',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-fs-003',
        milestoneCode: 'hito-fs-tableros-calibrados',
        completionStatus: 'completed',
        deliveredAmountClp: 5_000_000,
        recordedAt: '2026-10-26T18:00:00.000Z',
        effectiveAt: '2026-10-26T18:00:00.000Z',
        evidenceSha256: makeEvidenceHash('del-fs-003'),
      },
    ],
    receptions: [
      {
        receptionId: 'rec-fs-001',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-fs-001',
        acceptedByClientRef: 'client-plant-chief',
        status: 'accepted',
        acceptedAmountClp: 6_500_000,
        recordedAt: '2026-10-31T10:00:00.000Z',
        effectiveAt: '2026-10-31T10:00:00.000Z',
        evidenceSha256: makeEvidenceHash('rec-fs-001'),
      },
      {
        receptionId: 'rec-fs-003',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-fs-003',
        acceptedByClientRef: 'client-plant-chief',
        status: 'accepted',
        acceptedAmountClp: 5_000_000,
        recordedAt: '2026-10-27T11:00:00.000Z',
        effectiveAt: '2026-10-27T11:00:00.000Z',
        evidenceSha256: makeEvidenceHash('rec-fs-003'),
      },
    ],
    changeOrders: [
      {
        changeOrderId: 'chg-fs-001',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-fs-001',
        description: 'Cambio de sellos y repuestos críticos aprobado en planta',
        approvalStatus: 'approved',
        deltaAmountClp: 1_900_000,
        approvedByRef: 'client-plant-chief',
        recordedAt: '2026-10-30T14:00:00.000Z',
        effectiveAt: '2026-10-30T14:00:00.000Z',
        evidenceSha256: makeEvidenceHash('chg-fs-001'),
      },
    ],
    invoices: [
      {
        invoiceId: 'inv-fs-003',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-fs-003',
        coveredChangeOrderIds: [],
        invoiceNumber: 'F-FS-2003',
        status: 'issued',
        amountClp: 5_000_000,
        dueDate: '2026-11-12', // Week 2
        recordedAt: '2026-10-28T12:00:00.000Z',
        effectiveAt: '2026-10-28T12:00:00.000Z',
        evidenceSha256: makeEvidenceHash('inv-fs-003'),
      },
    ],
    payments: [
      {
        paymentId: 'pay-fs-003',
        tenantId,
        legalEntityId,
        projectId,
        orderId: 'ord-fs-003',
        invoiceId: 'inv-fs-003',
        amountClp: 2_000_000,
        settlementStatus: 'confirmed',
        settledDate: '2026-11-02',
        recordedAt: '2026-11-02T15:00:00.000Z',
        effectiveAt: '2026-11-02T15:00:00.000Z',
        evidenceSha256: makeEvidenceHash('pay-fs-003'),
      },
    ],
    ledgerSnapshots,
  };

  const cashflowRequest: Cashflow13WeekRequest = {
    anchorWeekStartDate,
    asOfRecordedAt,
    evaluatedAt,
    confirmedBankBalance: {
      balanceId: 'bal-fs-001',
      tenantId,
      legalEntityId,
      accountRef: 'cta-fs-operativa-01',
      observedBalanceClp: 11_200_000,
      asOfDate: '2026-11-02',
      snapshotId: 'snap-fs-bank-001',
      completeness: 'complete',
      recordedAt: '2026-11-03T12:00:00.000Z',
      validUntil: '2026-11-10T23:59:59.000Z',
      evidenceSha256: makeEvidenceHash('bal-fs-001'),
    },
    scheduledCommitments: [
      {
        commitmentId: 'cmt-fs-001',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'supplier_payable',
        counterpartyRef: 'prov-fs-repuestos-sur',
        description: 'Compra de repuestos hidráulicos y sellos',
        amountClp: 3_800_000,
        dueDate: '2026-11-06', // Week 1
        sourceRecordId: 'ocp-fs-rep-01',
        snapshotId: 'snap-fs-pay-001',
        recordedAt: '2026-11-01T09:00:00.000Z',
        effectiveAt: '2026-11-01T09:00:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-fs-001'),
      },
      {
        commitmentId: 'cmt-fs-002',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'payroll_commitment',
        counterpartyRef: 'nomina-fs-cuadrillas',
        description: 'Nómina cuadrillas técnicas en terreno',
        amountClp: 4_600_000,
        dueDate: '2026-11-20', // Week 3
        sourceRecordId: 'nom-fs-2026-11',
        snapshotId: 'snap-fs-pay-001',
        recordedAt: '2026-11-01T09:05:00.000Z',
        effectiveAt: '2026-11-01T09:05:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-fs-002'),
      },
      {
        commitmentId: 'cmt-fs-003',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'supplier_payable',
        counterpartyRef: 'prov-fs-flota-leasing',
        description: 'Cuota leasing camionetas de servicio',
        amountClp: 2_400_000,
        dueDate: '2026-12-04', // Week 5
        sourceRecordId: 'cto-fs-flota-12',
        snapshotId: 'snap-fs-pay-001',
        recordedAt: '2026-11-01T09:10:00.000Z',
        effectiveAt: '2026-11-01T09:10:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-fs-003'),
      },
      {
        commitmentId: 'cmt-fs-004',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'payroll_commitment',
        counterpartyRef: 'nomina-fs-diciembre',
        description: 'Nómina y cierre operativo diciembre',
        amountClp: 4_900_000,
        dueDate: '2026-12-23', // Week 8
        sourceRecordId: 'nom-fs-2026-12',
        snapshotId: 'snap-fs-pay-001',
        recordedAt: '2026-11-01T09:15:00.000Z',
        effectiveAt: '2026-11-01T09:15:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-fs-004'),
      },
      {
        commitmentId: 'cmt-fs-005',
        tenantId,
        legalEntityId,
        projectId,
        direction: 'outflow',
        category: 'tax_commitment',
        counterpartyRef: 'tesoreria-f29-fs',
        description: 'Impuestos mensuales y cotizaciones previsionales',
        amountClp: 1_800_000,
        dueDate: '2027-01-14', // Week 11
        sourceRecordId: 'f29-fs-2027-01',
        snapshotId: 'snap-fs-pay-001',
        recordedAt: '2026-11-01T09:20:00.000Z',
        effectiveAt: '2026-11-01T09:20:00.000Z',
        evidenceSha256: makeEvidenceHash('cmt-fs-005'),
      },
    ],
    ledgerSnapshots,
    omissionRecoveryLagWeeks: 2,
    delayedCollectionShiftWeeks: 2,
  };

  return {
    sector: 'field_services',
    sectorLabel: 'Servicios en Terreno',
    companyLabel: 'Servicios Técnicos Cordillera Sintética SpA',
    isolatedSecondaryProjectId,
    dataset,
    cashflowRequest,
    authorization: auth.authorization,
    authorityRegistry: auth.authorityRegistry,
    authorityPrivateKeyPem: auth.privateKeyPem,
    authorityPublicKeyJwk: auth.publicKeyJwk,
  };
}

export function runSyntheticSectorScenario(
  fixture: SyntheticSectorFixture,
): SyntheticSectorRunResult {
  const omissionEvaluation = evaluateOmittedRevenue({
    dataset: fixture.dataset,
    authorization: fixture.authorization,
    authorityRegistry: fixture.authorityRegistry,
  });
  const cashflowProjection = project13WeekCashflow({
    request: fixture.cashflowRequest,
    omissionEvaluation,
    authorization: fixture.authorization,
    authorityRegistry: fixture.authorityRegistry,
  });
  return {
    sector: fixture.sector,
    sectorLabel: fixture.sectorLabel,
    companyLabel: fixture.companyLabel,
    omissionEvaluation,
    cashflowProjection,
  };
}

/**
 * Runs all 4 required controlled contrasts deterministically against the Event Production fixture:
 * 1. With vs without a required evidence item (removing accepted reception `rec-ev-002`).
 * 2. Late correction (bitemporal T1 vs T2 when late invoice `inv-ev-002-late` arrives after T1).
 * 3. Duplicate order injection (verifying discarded alert without double-counting).
 * 4. Expired evidence suspension (advancing evaluatedAt past snapshot validUntil).
 */
export function runControlledContrasts(): ControlledContrastsReport {
  const baseFixture = buildEventProductionFixture();
  const baseRun = runSyntheticSectorScenario(baseFixture);
  const baseScenario = baseRun.cashflowProjection.scenarios.find(
    (s) => s.scenarioId === 'base_committed',
  )!;
  const recoveryScenario = baseRun.cashflowProjection.scenarios.find(
    (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
  )!;

  // Contrast 1: Remove required reception `rec-ev-002`
  const missingRecDataset: OmittedRevenueDataset = {
    ...baseFixture.dataset,
    receptions: baseFixture.dataset.receptions.filter((r) => r.receptionId !== 'rec-ev-002'),
  };
  const missingRecOmission = evaluateOmittedRevenue({
    dataset: missingRecDataset,
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });
  const missingRecCashflow = project13WeekCashflow({
    request: baseFixture.cashflowRequest,
    omissionEvaluation: missingRecOmission,
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });
  const missingRecRecovery = missingRecCashflow.scenarios.find(
    (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
  )!;

  // Contrast 2: Late correction (late invoice recorded at T2 > T1)
  const t1 = baseFixture.dataset.asOfRecordedAt; // 2026-11-03T14:00:00.000Z
  const t2 = '2026-11-05T12:00:00.000Z';
  const lateInvoiceId = 'inv-ev-002-late';
  const datasetWithLateInvoice: OmittedRevenueDataset = {
    ...baseFixture.dataset,
    invoices: [
      ...baseFixture.dataset.invoices,
      {
        invoiceId: lateInvoiceId,
        tenantId: baseFixture.dataset.tenantId,
        legalEntityId: baseFixture.dataset.legalEntityId,
        projectId: baseFixture.dataset.requestedProjectIds[0]!,
        orderId: 'ord-ev-002',
        coveredChangeOrderIds: [],
        invoiceNumber: 'F-EV-1002-LATE',
        status: 'issued',
        amountClp: 4_800_000,
        dueDate: '2026-11-24', // Week 4
        recordedAt: '2026-11-05T10:00:00.000Z',
        effectiveAt: '2026-11-05T10:00:00.000Z',
        evidenceSha256: makeEvidenceHash(lateInvoiceId),
      },
    ],
  };

  // At T1, the late invoice MUST be invisible
  const t1Omission = evaluateOmittedRevenue({
    dataset: { ...datasetWithLateInvoice, asOfRecordedAt: t1, evaluatedAt: t1 },
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });
  const t1Cashflow = project13WeekCashflow({
    request: { ...baseFixture.cashflowRequest, asOfRecordedAt: t1, evaluatedAt: t1 },
    omissionEvaluation: t1Omission,
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });

  // At T2, the late invoice becomes visible and resolves the omission for ord-ev-002
  const t2Omission = evaluateOmittedRevenue({
    dataset: { ...datasetWithLateInvoice, asOfRecordedAt: t2, evaluatedAt: t2 },
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });
  const t2Cashflow = project13WeekCashflow({
    request: { ...baseFixture.cashflowRequest, asOfRecordedAt: t2, evaluatedAt: t2 },
    omissionEvaluation: t2Omission,
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });

  // Contrast 3: Inject an additional duplicate order (`ord-ev-001-dup-contrast`)
  const injectedDuplicateOrderId = 'ord-ev-001-dup-contrast';
  const duplicateDataset: OmittedRevenueDataset = {
    ...baseFixture.dataset,
    orders: [
      ...baseFixture.dataset.orders,
      {
        ...baseFixture.dataset.orders[0]!,
        orderId: injectedDuplicateOrderId,
        recordedAt: '2026-10-21T14:00:00.000Z',
        evidenceSha256: makeEvidenceHash(injectedDuplicateOrderId),
      },
    ],
  };
  const dupOmission = evaluateOmittedRevenue({
    dataset: duplicateDataset,
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });
  const dupCashflow = project13WeekCashflow({
    request: baseFixture.cashflowRequest,
    omissionEvaluation: dupOmission,
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });
  const dupBaseScenario = dupCashflow.scenarios.find((s) => s.scenarioId === 'base_committed')!;
  const dupRecoveryScenario = dupCashflow.scenarios.find(
    (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
  )!;

  // Contrast 4: Expired evidence suspension (evaluatedAt after validUntil = 2026-11-10T23:59:59Z)
  const evaluatedAtAfterExpiry = '2026-11-12T09:00:00.000Z';
  const expiredOmission = evaluateOmittedRevenue({
    dataset: { ...baseFixture.dataset, evaluatedAt: evaluatedAtAfterExpiry },
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });
  const expiredCashflow = project13WeekCashflow({
    request: { ...baseFixture.cashflowRequest, evaluatedAt: evaluatedAtAfterExpiry },
    omissionEvaluation: expiredOmission,
    authorization: baseFixture.authorization,
    authorityRegistry: baseFixture.authorityRegistry,
  });
  const expiredBase = expiredCashflow.scenarios.find((s) => s.scenarioId === 'base_committed')!;
  const expiredRecovery = expiredCashflow.scenarios.find(
    (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
  )!;

  return {
    baseline: {
      totalConfirmedOmittedClp: baseRun.omissionEvaluation.totalConfirmedOmittedClp,
      confirmedOmissionOrderIds: baseRun.omissionEvaluation.confirmedOmissions.map((p) => p.orderId),
      discardedAlertCount: baseRun.omissionEvaluation.discardedAlerts.length,
      baseWeek13EndingClp: baseScenario.week13EndingBalanceClp,
      recoveryWeek13EndingClp: recoveryScenario.week13EndingBalanceClp,
      conclusionsSuspended: baseRun.cashflowProjection.conclusionsSuspended,
    },
    missingRequiredEvidence: {
      removedRecordId: 'rec-ev-002',
      totalConfirmedOmittedClp: missingRecOmission.totalConfirmedOmittedClp,
      omittedDeltaVsBaselineClp:
        missingRecOmission.totalConfirmedOmittedClp -
        baseRun.omissionEvaluation.totalConfirmedOmittedClp,
      confirmedOmissionOrderIds: missingRecOmission.confirmedOmissions.map((p) => p.orderId),
      newMissingEvidenceAlertFound: missingRecOmission.discardedAlerts.some(
        (a) => a.orderId === 'ord-ev-002' && a.reasonCode === 'MISSING_REQUIRED_RECEPTION',
      ),
      recoveryWeek13DeltaVsBaselineClp:
        missingRecRecovery.week13EndingBalanceClp - recoveryScenario.week13EndingBalanceClp,
    },
    lateCorrection: {
      lateInvoiceId,
      t1AsOfRecordedAt: t1,
      t2AsOfRecordedAt: t2,
      t1ConfirmedOmittedClp: t1Omission.totalConfirmedOmittedClp,
      t2ConfirmedOmittedClp: t2Omission.totalConfirmedOmittedClp,
      t1BaseCommittedReceivablesClp: t1Omission.totalCommittedReceivablesClp,
      t2BaseCommittedReceivablesClp: t2Omission.totalCommittedReceivablesClp,
      t1BaseWeek13EndingClp: t1Cashflow.scenarios.find((s) => s.scenarioId === 'base_committed')!
        .week13EndingBalanceClp,
      t2BaseWeek13EndingClp: t2Cashflow.scenarios.find((s) => s.scenarioId === 'base_committed')!
        .week13EndingBalanceClp,
      t1RecoveryWeek13EndingClp: t1Cashflow.scenarios.find(
        (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
      )!.week13EndingBalanceClp,
      t2RecoveryWeek13EndingClp: t2Cashflow.scenarios.find(
        (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
      )!.week13EndingBalanceClp,
    },
    duplicateOrder: {
      injectedDuplicateOrderId,
      baselineDiscardedAlertCount: baseRun.omissionEvaluation.discardedAlerts.length,
      withDuplicateDiscardedAlertCount: dupOmission.discardedAlerts.length,
      omittedDeltaVsBaselineClp:
        dupOmission.totalConfirmedOmittedClp - baseRun.omissionEvaluation.totalConfirmedOmittedClp,
      week13BaseDeltaVsBaselineClp:
        dupBaseScenario.week13EndingBalanceClp - baseScenario.week13EndingBalanceClp,
      week13RecoveryDeltaVsBaselineClp:
        dupRecoveryScenario.week13EndingBalanceClp - recoveryScenario.week13EndingBalanceClp,
    },
    expiredEvidenceSuspension: {
      evaluatedAtAfterExpiry,
      omissionConclusionsSuspended: expiredOmission.conclusionsSuspended,
      cashflowConclusionsSuspended: expiredCashflow.conclusionsSuspended,
      cashflowActionable: expiredCashflow.actionable,
      suspendedReasons: expiredCashflow.suspendedReasons,
      recoveryScenarioAddsZeroWhileSuspended:
        expiredRecovery.week13EndingBalanceClp === expiredBase.week13EndingBalanceClp &&
        !expiredRecovery.includesProjectedUnconfirmedFlows,
    },
  };
}
