import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_MINIMAL_MOBILE_FIELDS,
  FULL_AUTHORIZED_MOBILE_FIELDS,
  buildAuthorizedMobileSummary,
  buildExternalNoticeProjection,
  capabilitiesForRole,
  cloneRoutineTemplateDefinition,
  evaluateEntityInvitationAccess,
  roleHasCapability,
  sortMulticompanyPendingItems,
  verifyExternalNoticeZeroLeakage,
  type EntityInvitationState,
  type MobilePendingItemInput,
  type MobileSourceCoverage,
} from './multicompany-isolation.js';

const NOW = new Date('2026-12-28T15:00:00.000Z');
const VALID_FROM = new Date('2026-12-01T00:00:00.000Z');
const VALID_UNTIL = new Date('2027-01-31T23:59:59.000Z');

const TENANT_A = '11111111-1111-4111-8111-111111111101';
const ENTITY_A1 = '22222222-2222-4222-8222-222222222201';
const ENTITY_A2 = '22222222-2222-4222-8222-222222222202';
const INV_ID = '33333333-3333-4333-8333-333333333301';

function makeBaseInvitation(overrides: Partial<EntityInvitationState> = {}): EntityInvitationState {
  return {
    id: INV_ID,
    firmId: 'firm-estudio-norte',
    firmName: 'Estudio Contable Norte SpA',
    tenantId: TENANT_A,
    legalEntityId: ENTITY_A1,
    entityRut: '76111222-9',
    inviteeUserId: 'user-rev-1',
    inviteeEmail: 'revisora@estudionorte.cl',
    role: 'analyst',
    capabilities: ['read', 'review'],
    allowedMobileFields: [...DEFAULT_MINIMAL_MOBILE_FIELDS],
    status: 'active',
    validFrom: VALID_FROM,
    validUntil: VALID_UNTIL,
    recordedAt: VALID_FROM,
    ...overrides,
  };
}

const FRESH_COVERAGE: MobileSourceCoverage[] = [
  {
    source: 'sii_rcv',
    status: 'complete',
    lastCutoffAt: '2026-12-28T14:00:00.000Z',
    validUntil: '2027-01-04T14:00:00.000Z',
    fresh: true,
  },
  {
    source: 'sii_rpetc',
    status: 'complete',
    lastCutoffAt: '2026-12-28T14:15:00.000Z',
    validUntil: '2026-12-29T14:15:00.000Z',
    fresh: true,
  },
  {
    source: 'bank_feed',
    status: 'complete',
    lastCutoffAt: '2026-12-28T14:20:00.000Z',
    validUntil: '2026-12-30T14:20:00.000Z',
    fresh: true,
  },
];

describe('Issue #22 core: role separation & per-entity invitation isolation', () => {
  it('strictly separates read, contribute_documents, review, and approve capabilities by role', () => {
    expect(capabilitiesForRole('viewer')).toEqual(['read']);
    expect(capabilitiesForRole('document_contributor')).toEqual(['read', 'contribute_documents']);
    expect(capabilitiesForRole('analyst')).toEqual(['read', 'review']);
    expect(capabilitiesForRole('cfo')).toEqual(['read', 'contribute_documents', 'review', 'approve']);
    expect(capabilitiesForRole('owner')).toEqual([
      'read',
      'contribute_documents',
      'review',
      'approve',
    ]);

    expect(roleHasCapability('viewer', 'contribute_documents')).toBe(false);
    expect(roleHasCapability('viewer', 'review')).toBe(false);
    expect(roleHasCapability('viewer', 'approve')).toBe(false);
    expect(roleHasCapability('document_contributor', 'contribute_documents')).toBe(true);
    expect(roleHasCapability('document_contributor', 'review')).toBe(false);
    expect(roleHasCapability('document_contributor', 'approve')).toBe(false);
    expect(roleHasCapability('analyst', 'review')).toBe(true);
    expect(roleHasCapability('analyst', 'contribute_documents')).toBe(false);
    expect(roleHasCapability('analyst', 'approve')).toBe(false);
  });

  it('denies cross-entity, mismatched-RUT, revoked, removed, expired, and escalated invitations', () => {
    const active = makeBaseInvitation();

    const ok = evaluateEntityInvitationAccess(
      active,
      {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A1,
        authoritativeEntityRut: '76.111.222-9',
        userId: 'user-rev-1',
        requiredCapability: 'review',
      },
      NOW,
    );
    expect(ok.allowed).toBe(true);
    expect(ok.blockers).toEqual([]);

    // Cross-entity attempt fails closed
    const crossEntity = evaluateEntityInvitationAccess(
      active,
      {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A2,
        authoritativeEntityRut: '76.111.222-9',
        userId: 'user-rev-1',
        requiredCapability: 'read',
      },
      NOW,
    );
    expect(crossEntity.allowed).toBe(false);
    expect(crossEntity.blockers).toContain('LEGAL_ENTITY_MISMATCH');

    // Client-claimed RUT spoofing fails closed
    const spoofedRut = evaluateEntityInvitationAccess(
      active,
      {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A1,
        authoritativeEntityRut: '76111222-9',
        claimedEntityRut: '76111333-4',
        userId: 'user-rev-1',
        requiredCapability: 'read',
      },
      NOW,
    );
    expect(spoofedRut.allowed).toBe(false);
    expect(spoofedRut.blockers).toContain('CLIENT_RUT_UNTRUSTED_MISMATCH');

    // Revoked invitation denies immediately
    const revoked = evaluateEntityInvitationAccess(
      makeBaseInvitation({ status: 'revoked' }),
      {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A1,
        authoritativeEntityRut: '76111222-9',
        userId: 'user-rev-1',
        requiredCapability: 'read',
      },
      NOW,
    );
    expect(revoked.allowed).toBe(false);
    expect(revoked.blockers).toContain('INVITATION_REVOKED');
    expect(revoked.allowedMobileFields).toEqual([]);

    // Removed invitation denies immediately
    const removed = evaluateEntityInvitationAccess(
      makeBaseInvitation({ status: 'removed' }),
      {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A1,
        authoritativeEntityRut: '76111222-9',
        userId: 'user-rev-1',
        requiredCapability: 'read',
      },
      NOW,
    );
    expect(removed.allowed).toBe(false);
    expect(removed.blockers).toContain('INVITATION_REMOVED');

    // Expired invitation denies immediately
    const expired = evaluateEntityInvitationAccess(
      active,
      {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A1,
        authoritativeEntityRut: '76111222-9',
        userId: 'user-rev-1',
        requiredCapability: 'read',
      },
      new Date('2027-02-01T00:00:00.000Z'),
    );
    expect(expired.allowed).toBe(false);
    expect(expired.blockers).toContain('INVITATION_EXPIRED');

    // Role capability escalation (analyst with approve) fails closed
    const escalated = evaluateEntityInvitationAccess(
      makeBaseInvitation({ role: 'analyst', capabilities: ['read', 'review', 'approve'] }),
      {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A1,
        authoritativeEntityRut: '76111222-9',
        userId: 'user-rev-1',
        requiredCapability: 'approve',
      },
      NOW,
    );
    expect(escalated.allowed).toBe(false);
    expect(escalated.blockers).toContain('ROLE_CAPABILITY_ESCALATION_FORBIDDEN');
  });
});

describe('Issue #22 core: routine template replication without entity data', () => {
  it('clones declarative routine templates cleanly with 0 dossiers, 0 credentials, 0 permissions', () => {
    const cloned = cloneRoutineTemplateDefinition({
      templateKey: 'weekly-cession-control',
      name: 'Rutina semanal de control previo al pago',
      description: 'Verifica RCV, RPETC y cartola antes de proponer nómina de pagos.',
      scheduleCadence: 'weekly',
      requiredSources: ['bank_feed', 'sii_rcv', 'sii_rpetc', 'sii_rcv'],
      ruleSpecs: [
        {
          ruleKey: 'ceded-dte33-hold',
          definition: {
            matchDocumentType: 'dte_33',
            maxAmountClp: 5_000_000,
            recommendedAction: 'redirect_to_cessionaire',
            rationaleTemplate: 'Factura cedida detectada en RPETC; verificar cesionario.',
          },
        },
      ],
    });

    expect(cloned.ok).toBe(true);
    if (cloned.ok) {
      expect(cloned.copiedDossiers).toBe(0);
      expect(cloned.copiedCredentials).toBe(0);
      expect(cloned.copiedPermissions).toBe(0);
      expect(cloned.definition.requiredSources).toEqual(['bank_feed', 'sii_rcv', 'sii_rpetc']);
      expect(cloned.definition.ruleSpecs).toHaveLength(1);
    }
  });

  it('rejects templates embedding RUTs, emails, supplier issuerRuts, credentials, dossiers, or permissions', () => {
    const withRut = cloneRoutineTemplateDefinition({
      templateKey: 'leaky-rut-template',
      name: 'Rutina para 76.111.222-9',
      description: 'Contiene RUT de empresa origen.',
      scheduleCadence: 'weekly',
      requiredSources: ['sii_rcv', 'sii_rpetc'],
      ruleSpecs: [],
    });
    expect(withRut.ok).toBe(false);
    if (!withRut.ok) {
      expect(withRut.error).toBe('TEMPLATE_CONTAINS_ENTITY_DATA');
    }

    const withIssuerRutRule = cloneRoutineTemplateDefinition({
      templateKey: 'leaky-supplier-rule',
      name: 'Rutina semanal',
      description: 'Regla con proveedor pegado de otra empresa',
      scheduleCadence: 'weekly',
      requiredSources: ['sii_rpetc'],
      ruleSpecs: [
        {
          ruleKey: 'pinned-supplier',
          definition: {
            matchIssuerRut: '76555444-6',
            recommendedAction: 'hold_payment',
            rationaleTemplate: 'Retener',
          },
        },
      ],
    });
    expect(withIssuerRutRule.ok).toBe(false);
    if (!withIssuerRutRule.ok) {
      expect(withIssuerRutRule.error).toBe('TEMPLATE_CONTAINS_ENTITY_DATA');
    }

    const withCredentials = cloneRoutineTemplateDefinition({
      templateKey: 'leaky-creds',
      name: 'Rutina con credenciales',
      description: 'Intento de arrastrar credenciales',
      scheduleCadence: 'daily',
      requiredSources: ['sii_rpetc'],
      ruleSpecs: [],
      credentials: { siiPassword: 'secret' },
    });
    expect(withCredentials.ok).toBe(false);
    if (!withCredentials.ok) {
      expect(withCredentials.error).toBe('TEMPLATE_CONTAINS_ENTITY_DATA');
    }
  });
});

describe('Issue #22 core: pending sorting, authorized mobile summary & zero-leakage external notice', () => {
  const sampleItems: MobilePendingItemInput[] = [
    {
      obligationId: '44444444-4444-4444-8444-444444444401',
      folio: '8001',
      supplierName: 'Proveedor Verde SpA',
      supplierRut: '76555444-6',
      amountClp: 1_500_000,
      urgency: 'low',
      responsibleRole: 'Aprobador',
      statusCode: 'por_aprobar',
      statusLabel: 'Lista para aprobar',
      light: 'verde',
      validUntil: '2026-12-29T14:15:00.000Z',
      isExpired: false,
      isStale: false,
      nextStep: 'Confirmar con validación local de versión exacta.',
      canConfirmInCurrentState: true,
      confirmationBlockedReason: null,
      approvalRevisionId: 'rev_' + '1'.repeat(64),
    },
    {
      obligationId: '44444444-4444-4444-8444-444444444402',
      folio: '8041',
      supplierName: 'Maestranza Cedida SpA',
      supplierRut: '76555444-6',
      amountClp: 1_250_000,
      urgency: 'critical',
      responsibleRole: 'Contraloría',
      statusCode: 'cedida',
      statusLabel: 'Cedida a factoring',
      light: 'rojo',
      validUntil: '2026-12-29T14:15:00.000Z',
      isExpired: false,
      isStale: false,
      nextStep: 'No pagar al proveedor original.',
      canConfirmInCurrentState: false,
      confirmationBlockedReason: 'CESSION_DETECTED',
    },
    {
      obligationId: '44444444-4444-4444-8444-444444444403',
      folio: '8103',
      supplierName: 'Servicios Cartola SpA',
      supplierRut: '77234567-K',
      amountClp: 540_000,
      urgency: 'high',
      responsibleRole: 'Tesorería',
      statusCode: 'falta_cartola',
      statusLabel: 'Cartola incompleta',
      light: 'amarillo',
      validUntil: '2026-12-28T10:00:00.000Z',
      isExpired: true,
      isStale: true,
      nextStep: 'Subir cartola bancaria faltante.',
      canConfirmInCurrentState: false,
      confirmationBlockedReason: 'BANK_STATEMENT_PARTIAL',
    },
  ];

  it('orders pending items deterministically by urgency, responsible, and validity', () => {
    const base = {
      evaluatedAt: NOW,
      tenantId: TENANT_A,
      legalEntityId: ENTITY_A1,
      legalName: 'Taller del Lago SpA',
      entityRut: '77410001-6',
      activeRole: 'cfo' as const,
      capabilities: ['read', 'contribute_documents', 'review', 'approve'] as const,
      allowedMobileFields: [...FULL_AUTHORIZED_MOBILE_FIELDS],
      lastSyncAt: new Date('2026-12-28T14:20:00.000Z'),
      deviceState: 'online' as const,
      coverage: FRESH_COVERAGE,
      currentRevisionId: 'rev_' + 'a'.repeat(64),
      previousRevisionId: 'rev_' + '9'.repeat(64),
      changedCount: 1,
      items: sampleItems,
    };

    const byUrgency = buildAuthorizedMobileSummary({ ...base, sortMode: 'urgency' });
    expect(byUrgency.items.map((i) => i.folio)).toEqual(['8041', '8103', '8001']);

    const byResponsible = buildAuthorizedMobileSummary({ ...base, sortMode: 'responsible' });
    expect(byResponsible.items.map((i) => i.responsibleRole)).toEqual([
      'Aprobador',
      'Contraloría',
      'Tesorería',
    ]);

    const byValidity = buildAuthorizedMobileSummary({ ...base, sortMode: 'validity' });
    expect(byValidity.items[0]!.folio).toBe('8103');
    expect(byValidity.items[0]!.isExpired).toBe(true);

    // When a revision changed without a prior snapshot diff, changedCount is null (never fabricated)
    const unknownDelta = buildAuthorizedMobileSummary({
      ...base,
      sortMode: 'urgency',
      changedCount: null,
    });
    expect(unknownDelta.changesSinceLastReview.hasChanges).toBe(true);
    expect(unknownDelta.changesSinceLastReview.changedCount).toBeNull();
    expect(unknownDelta.changesSinceLastReview.summaryEs).toContain('Se detectaron cambios');
  });

  it('redacts unauthorized mobile fields and blocks confirmation for non-approvers or offline devices', () => {
    const revId = 'rev_' + 'b'.repeat(64);
    const minimalViewerSummary = buildAuthorizedMobileSummary({
      evaluatedAt: NOW,
      sortMode: 'urgency',
      tenantId: TENANT_A,
      legalEntityId: ENTITY_A1,
      legalName: 'Taller del Lago SpA',
      entityRut: '77410001-6',
      activeRole: 'viewer',
      capabilities: ['read'],
      allowedMobileFields: [...DEFAULT_MINIMAL_MOBILE_FIELDS],
      lastSyncAt: new Date('2026-12-28T14:20:00.000Z'),
      deviceState: 'online',
      coverage: FRESH_COVERAGE,
      currentRevisionId: revId,
      items: sampleItems,
    });

    expect(minimalViewerSummary.totals.amountsRedacted).toBe(true);
    expect(minimalViewerSummary.totals.blockedClp).toBeNull();
    expect(minimalViewerSummary.totals.verifiedReadyClp).toBeNull();
    for (const item of minimalViewerSummary.items) {
      expect(item.amountClp).toBeNull();
      expect(item.supplierName).toBeNull();
      expect(item.supplierRut).toBeNull();
      expect(item.folio).toBeNull();
      expect(item.redactedFields).toEqual(['amounts', 'supplier_name', 'folio']);
      expect(item.confirmationCircuit.canConfirm).toBe(false);
      expect(item.confirmationCircuit.blockedReason).toBe('ROLE_CANNOT_APPROVE');
      expect(item.confirmationCircuit.requiresLocalStepUp).toBe(true);
      expect(item.confirmationCircuit.previewEndpoint).toBe('/api/approvals/preview');
      expect(item.confirmationCircuit.requiredRevisionId).not.toBe(revId);
    }

    // Whole-entity revision must never satisfy per-obligation approval binding when approvalRevisionId is absent
    const missingPreviewCfo = buildAuthorizedMobileSummary({
      evaluatedAt: NOW,
      sortMode: 'urgency',
      tenantId: TENANT_A,
      legalEntityId: ENTITY_A1,
      legalName: 'Taller del Lago SpA',
      entityRut: '77410001-6',
      activeRole: 'cfo',
      capabilities: ['read', 'contribute_documents', 'review', 'approve'],
      allowedMobileFields: [...FULL_AUTHORIZED_MOBILE_FIELDS],
      lastSyncAt: new Date('2026-12-28T14:20:00.000Z'),
      deviceState: 'online',
      coverage: FRESH_COVERAGE,
      currentRevisionId: revId,
      items: [{ ...sampleItems[0]!, approvalRevisionId: null }],
    });
    expect(missingPreviewCfo.items[0]!.confirmationCircuit.canConfirm).toBe(false);
    expect(missingPreviewCfo.items[0]!.confirmationCircuit.requiredRevisionId).toBeNull();
    expect(missingPreviewCfo.items[0]!.confirmationCircuit.blockedReason).toBe(
      'APPROVAL_PREVIEW_REQUIRED',
    );

    // Pagination computes whole-entity totals over ALL items before slicing offset..offset+limit
    const pagedSummary = buildAuthorizedMobileSummary({
      evaluatedAt: NOW,
      sortMode: 'urgency',
      limit: 1,
      offset: 0,
      tenantId: TENANT_A,
      legalEntityId: ENTITY_A1,
      legalName: 'Taller del Lago SpA',
      entityRut: '77410001-6',
      activeRole: 'cfo',
      capabilities: ['read', 'contribute_documents', 'review', 'approve'],
      allowedMobileFields: [...FULL_AUTHORIZED_MOBILE_FIELDS],
      lastSyncAt: new Date('2026-12-28T14:20:00.000Z'),
      deviceState: 'online',
      coverage: FRESH_COVERAGE,
      currentRevisionId: revId,
      items: sampleItems,
    });
    expect(pagedSummary.totals.totalPendingCount).toBe(3);
    expect(pagedSummary.totals.blockedClp).toBe(1_250_000);
    expect(pagedSummary.totals.uncertainClp).toBe(540_000);
    expect(pagedSummary.totals.verifiedReadyClp).toBe(1_500_000);
    expect(pagedSummary.pagination).toEqual({
      limit: 1,
      offset: 0,
      totalPendingCount: 3,
      returnedCount: 1,
      hasMore: true,
    });
    expect(pagedSummary.items).toHaveLength(1);
    expect(pagedSummary.items[0]!.folio).toBe('8041');

    // Device offline marks entity stale, zeroes verifiedReadyClp, and blocks confirmation even for CFO
    const offlineCfoSummary = buildAuthorizedMobileSummary({
      evaluatedAt: NOW,
      sortMode: 'urgency',
      tenantId: TENANT_A,
      legalEntityId: ENTITY_A1,
      legalName: 'Taller del Lago SpA',
      entityRut: '77410001-6',
      activeRole: 'cfo',
      capabilities: ['read', 'contribute_documents', 'review', 'approve'],
      allowedMobileFields: [...FULL_AUTHORIZED_MOBILE_FIELDS],
      lastSyncAt: new Date('2026-12-28T09:00:00.000Z'),
      deviceState: 'device_offline',
      coverage: FRESH_COVERAGE,
      currentRevisionId: revId,
      items: sampleItems,
    });

    expect(offlineCfoSummary.syncStatus.deviceState).toBe('device_offline');
    expect(offlineCfoSummary.syncStatus.isStale).toBe(true);
    expect(offlineCfoSummary.syncStatus.staleReasonCodes).toContain('DEVICE_OFFLINE');
    expect(offlineCfoSummary.syncStatus.deviceOfflineWarning).toMatch(/Equipo local apagado/i);
    expect(offlineCfoSummary.totals.verifiedReadyClp).toBe(0);
    expect(offlineCfoSummary.items.every((i) => !i.confirmationCircuit.canConfirm)).toBe(true);
  });

  it('produces external notices with zero canary leakage (no amounts, RUTs, beneficiaries, or authority tokens)', () => {
    const canaries: Record<string, string> = {
      companyRut: '77410001-6',
      companyName: 'Taller del Lago SpA',
      invoiceFolio: '8041',
      amountClp: '1250000',
      bankAccount: '00-123-456789-00',
      siiPassword: 'ClaveTributariaSuperSecreta99',
      sessionToken: 'ctk_live_secret_token_9876543210',
      contactEmail: 'dueno@tallerdelago.cl',
      rawXmlSnippet: '<RUTEmisor>76555444-6</RUTEmisor>',
    };

    const notice = buildExternalNoticeProjection({
      noticeId: '55555555-5555-4555-8555-555555555501',
      correlationId: 'notice-20261228-0001',
      eventCategory: 'late_change_detected',
      urgency: 'critical',
      webBaseUrl: 'https://cotejo.local:4100/ignored?token=SECRET#frag',
      createdAt: NOW,
    });

    expect(notice.requiresAuthentication).toBe(true);
    expect(notice.containsAuthorityToken).toBe(false);
    expect(notice.authenticatedEntryUrl).toBe('https://cotejo.local:4100/?view=multicompany');
    expect(verifyExternalNoticeZeroLeakage(notice, canaries)).toEqual({
      leaked: false,
      leakedKeys: [],
    });
  });

  it('property: sortMulticompanyPendingItems is deterministic and preserves cardinality', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            itemRef: fc.uuid(),
            urgency: fc.constantFrom<'critical' | 'high' | 'medium' | 'low'>(
              'critical',
              'high',
              'medium',
              'low',
            ),
            responsibleRole: fc.constantFrom('Aprobador', 'Contraloría', 'Tesorería', 'Estudio'),
            isExpired: fc.boolean(),
            isStale: fc.boolean(),
            validUntil: fc.constantFrom<string | null>(
              '2026-12-28T12:00:00.000Z',
              '2026-12-29T12:00:00.000Z',
              null,
            ),
          }),
          { maxLength: 20 },
        ),
        fc.constantFrom<'urgency' | 'responsible' | 'validity'>(
          'urgency',
          'responsible',
          'validity',
        ),
        (items, mode) => {
          const sorted1 = sortMulticompanyPendingItems(items, mode);
          const sorted2 = sortMulticompanyPendingItems([...items].reverse(), mode);
          expect(sorted1).toHaveLength(items.length);
          expect(sorted1.map((i) => i.itemRef)).toEqual(sorted2.map((i) => i.itemRef));
        },
      ),
    );
  });
});
