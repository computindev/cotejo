import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES,
  REQUIRED_CONTRAST_DIMENSIONS,
  RPETC_AUTHORIZATION_REQUIREMENTS,
  RPETC_HOMOLOGATION_SCHEMA_ID,
  buildSyntheticHomologationContrastObservations,
  evaluateAutomaticSourcePause,
  evaluateEnvironmentAuthorization,
  evaluateRpetcHomologationMatrix,
  rehearsePauseAndManualFallback,
  runControlledParallelObservation,
  type RpetcEnvironmentAuthorizationProfile,
  type RpetcHolderAuthorization,
} from './homologation-gate.js';
import {
  renderSyntheticRpetcPayload,
  type DossierPriorDecision,
  type SyntheticRpetcSegmentFacts,
} from './evidence-parity.js';
import { RpetcDebtorCessionRecordSchema } from './contract.js';

function makeFullyConfirmedProfile(
  environment: 'certification' | 'production',
): RpetcEnvironmentAuthorizationProfile {
  const base = DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES[environment];
  return {
    ...base,
    items: RPETC_AUTHORIZATION_REQUIREMENTS.map((requirement) => ({
      requirement,
      status: 'confirmed' as const,
      evidenceRef: `sii-homologation:${environment}:${requirement}`,
      noteEs: `Confirmado formalmente en homologacion controlada para ${environment}.`,
    })),
    openUnknownIds: [],
  };
}

function makeValidHolderAuth(
  environment: 'certification' | 'production',
  overrides: Partial<RpetcHolderAuthorization> = {},
): RpetcHolderAuthorization {
  return {
    authorizationId: `auth-holder-${environment}-01`,
    environment,
    debtorRut: '76111222-8',
    actorRut: '11111111-1',
    representationRole: 'legal_representative',
    authorizedByHolder: true,
    holderIdentityAccredited: true,
    grantedAt: '2026-11-01T00:00:00.000Z',
    validUntil: '2026-12-31T23:59:59.000Z',
    revoked: false,
    ...overrides,
  };
}

const EVALUATED_AT = new Date('2026-11-26T16:00:00.000Z');

describe('RPETC Homologation Gate, Parallel Observation & Pause/Fallback (Issue #18)', () => {
  it('models formal environment authorization profiles and leaves unconfirmed SII points explicit (fail-closed)', () => {
    const certEval = evaluateEnvironmentAuthorization(
      DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.certification,
    );
    expect(certEval.authorized).toBe(false);
    expect(certEval.unconfirmedRequirements).toEqual(
      expect.arrayContaining([
        'client_onboarding',
        'holder_representation',
        'quotas_and_rate_limits',
        'revocation_semantics',
      ]),
    );
    expect(certEval.openUnknownIds.length).toBeGreaterThan(0);

    const prodEval = evaluateEnvironmentAuthorization(
      DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.production,
    );
    expect(prodEval.authorized).toBe(false);
    expect(prodEval.blockingReasons).toContain('OPEN_CONTRACT_UNKNOWNS_REMAIN');

    // Confirming every item with evidenceRef and resolving open unknowns authorizes the profile
    const confirmed = evaluateEnvironmentAuthorization(makeFullyConfirmedProfile('certification'));
    expect(confirmed.authorized).toBe(true);
    expect(confirmed.blockingReasons).toEqual([]);

    // Rejects duplicate authorization requirement keys fail-closed
    const dupProfile = makeFullyConfirmedProfile('certification');
    dupProfile.items.push({
      requirement: 'client_onboarding',
      status: 'unconfirmed',
      evidenceRef: null,
      noteEs: 'Duplicado prohibido en esquema',
    });
    expect(() => evaluateEnvironmentAuthorization(dupProfile)).toThrow(/Duplicate authorization/i);
  });

  it('contrasts API vs portal across all 8 required dimensions in parallel without mutating payroll decisions', () => {
    const baselineDecisions: DossierPriorDecision[] = [
      {
        id: 'dec-baseline-01',
        obligationId: 'obl-hom-1',
        assessmentId: 'asm-baseline-01',
        assessmentResult: 'clean',
        action: 'approve_for_payment',
        status: 'active',
        recordedAt: new Date('2026-11-20T14:00:00.000Z'),
      },
    ];

    for (const apiFormat of ['api_txt', 'api_json', 'api_xml'] as const) {
      const observations = buildSyntheticHomologationContrastObservations({
        apiFormat,
        environment: 'certification',
      });
      const summary = runControlledParallelObservation({
        environmentProfile: makeFullyConfirmedProfile('certification'),
        holderAuthorization: makeValidHolderAuth('certification'),
        apiFormat,
        baselinePayrollDecisions: baselineDecisions,
        observations,
        evaluatedAt: EVALUATED_AT,
      });

      expect(summary.payrollDecisionsMutated).toBe(false);
      expect(summary.baselineDecisionsDigestBefore).toBe(summary.baselineDecisionsDigestAfter);
      expect(summary.sampleCount).toBe(9);
      expect(summary.coveredDimensions).toEqual([...REQUIRED_CONTRAST_DIMENSIONS].sort());
      expect(summary.missingDimensions).toEqual([]);
      expect(summary.errorCount).toBe(0);
      expect(summary.materialDiscrepancyCount).toBe(0);
      expect(summary.latencyP50Ms).toBeGreaterThan(0);
      expect(summary.latencyP95Ms).toBeGreaterThanOrEqual(summary.latencyP50Ms);
      expect(summary.sourceCanBeEnabled).toBe(true);
    }
  });

  it('forbids enabling the source on ANY material discrepancy, transport error, scope mismatch, or unaccredited identity', () => {
    // 1. Material discrepancy (API omits inscribedAt)
    const obsWithDiscrepancy = buildSyntheticHomologationContrastObservations({
      apiFormat: 'api_json',
      environment: 'certification',
      injectMaterialDiscrepancy: true,
    });
    const discrepantSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: obsWithDiscrepancy,
      evaluatedAt: EVALUATED_AT,
    });
    expect(discrepantSummary.materialDiscrepancyCount).toBeGreaterThan(0);
    expect(discrepantSummary.discrepancyCodes).toEqual(
      expect.arrayContaining(['CLASSIFICATION_MISMATCH', 'VERDICT_RESULT_MISMATCH']),
    );
    expect(discrepantSummary.sourceCanBeEnabled).toBe(false);
    expect(discrepantSummary.blockingReasons).toContain('MATERIAL_PARITY_DISCREPANCY');

    // 1b. TXT format omitting inscription date preserves row but flags INSCRIPTION_DATE_MISMATCH
    const txtDiscrepancy = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_txt',
      baselinePayrollDecisions: [],
      observations: buildSyntheticHomologationContrastObservations({
        apiFormat: 'api_txt',
        environment: 'certification',
        injectMaterialDiscrepancy: true,
      }),
      evaluatedAt: EVALUATED_AT,
    });
    expect(txtDiscrepancy.discrepancyCodes).toContain('INSCRIPTION_DATE_MISMATCH');
    expect(txtDiscrepancy.sourceCanBeEnabled).toBe(false);

    // 2. Unaccredited holder identity
    const cleanObs = buildSyntheticHomologationContrastObservations({
      apiFormat: 'api_json',
      environment: 'certification',
    });
    const unaccreditedSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification', {
        holderIdentityAccredited: false,
      }),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: cleanObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(unaccreditedSummary.holderIdentityAccredited).toBe(false);
    expect(unaccreditedSummary.sourceCanBeEnabled).toBe(false);
    expect(unaccreditedSummary.blockingReasons).toContain('HOLDER_IDENTITY_NOT_ACCREDITED');

    // 3. Pairwise scope mismatch (portal vs API queried different window)
    const mismatchedScopeObs = [...cleanObs];
    const first = mismatchedScopeObs[0]!;
    mismatchedScopeObs[0] = {
      ...first,
      apiDownloads: [
        {
          ...first.apiDownloads[0]!,
          metadata: {
            ...first.apiDownloads[0]!.metadata,
            periodFrom: '2026-11-05',
          },
        },
      ],
    };
    const scopeMismatchSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: mismatchedScopeObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(scopeMismatchSummary.materialDiscrepancyCount).toBeGreaterThan(0);
    expect(scopeMismatchSummary.discrepancyCodes).toContain('CONTRAST_SCOPE_MISMATCH');
    expect(scopeMismatchSummary.sourceCanBeEnabled).toBe(false);
  });

  it('verifies pause by version, device, and entity with fallback to manual files preserving provenance and never renewing expired data', () => {
    const drill = rehearsePauseAndManualFallback();
    expect(drill.versionPauseVerified).toBe(true);
    expect(drill.devicePauseVerified).toBe(true);
    expect(drill.entityPauseVerified).toBe(true);
    expect(drill.provenancePreserved).toBe(true);
    expect(drill.expiredDataNotRenewed).toBe(true);
    expect(drill.manualFallbackRestoredClean).toBe(true);

    // Also verify RUT-based entity pause works identically
    const rutPause = evaluateAutomaticSourcePause({
      policy: {
        pausedVersions: [],
        pausedDeviceIds: [],
        pausedEntityIds: [],
        pausedDebtorRuts: ['76.111.222-8'],
      },
      connectorVersion: '0.1.0',
      deviceId: 'dev-1',
      legalEntityId: 'ent-1',
      debtorRut: '76111222-8',
    });
    expect(rutPause.automaticChannelAllowed).toBe(false);
    expect(rutPause.activeChannel).toBe('manual_file_upload');
    expect(rutPause.pauseReasons).toEqual(['PAUSED_BY_ENTITY']);
  });

  it('produces independent decisions per (environment, format) cell and leaks zero secrets, RUTs, or raw SII responses', () => {
    const pauseDrill = rehearsePauseAndManualFallback();

    // Case A: Default repo posture (no holder auth, contract automaticChannelEnabled=false, unconfirmed SII points)
    const defaultReport = evaluateRpetcHomologationMatrix({
      environmentProfiles: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES,
      observationsByCell: [],
      pauseFallback: pauseDrill,
      evaluatedAt: '2026-12-29T00:00:00.000Z',
    });
    expect(defaultReport.schemaId).toBe(RPETC_HOMOLOGATION_SCHEMA_ID);
    expect(defaultReport.thirdPartyCredentialsAuthorized).toBe(false);
    expect(defaultReport.payrollDecisionsMutated).toBe(false);
    expect(defaultReport.cells).toHaveLength(8);
    // Portal baseline is habilitado; every API cell is pendiente with automaticEnabled=false
    for (const cell of defaultReport.cells) {
      if (cell.format === 'portal_txt') {
        expect(cell.decision).toBe('habilitado');
        expect(cell.automaticEnabled).toBe(false);
      } else {
        expect(cell.decision).toBe('pendiente');
        expect(cell.automaticEnabled).toBe(false);
      }
    }

    // Case B: Independent per-cell decisions:
    // - certification + api_json: all confirmed & 0 discrepancies -> habilitado
    // - certification + api_xml: material discrepancy -> pendiente
    // - certification + api_txt: 0 discrepancies, but unconfirmed env or contract disabled?
    //   Let's keep certification confirmed & production unconfirmed -> prod api_json becomes limitado (zero discrepancies, env unconfirmed)!
    const certJsonObs = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: buildSyntheticHomologationContrastObservations({
        apiFormat: 'api_json',
        environment: 'certification',
      }),
      evaluatedAt: EVALUATED_AT,
    });
    const certXmlBadObs = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_xml',
      baselinePayrollDecisions: [],
      observations: buildSyntheticHomologationContrastObservations({
        apiFormat: 'api_xml',
        environment: 'certification',
        injectMaterialDiscrepancy: true,
      }),
      evaluatedAt: EVALUATED_AT,
    });
    const prodJsonObs = runControlledParallelObservation({
      environmentProfile: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.production,
      holderAuthorization: makeValidHolderAuth('production'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: buildSyntheticHomologationContrastObservations({
        apiFormat: 'api_json',
        environment: 'production',
      }),
      evaluatedAt: EVALUATED_AT,
    });

    const mixedReport = evaluateRpetcHomologationMatrix({
      environmentProfiles: {
        certification: makeFullyConfirmedProfile('certification'),
        production: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.production,
      },
      observationsByCell: [certJsonObs, certXmlBadObs, prodJsonObs],
      pauseFallback: pauseDrill,
      contractAutomaticChannelEnabled: true,
      evaluatedAt: '2026-12-29T00:00:00.000Z',
    });

    const cellOf = (env: string, fmt: string) =>
      mixedReport.cells.find((c) => c.environment === env && c.format === fmt)!;
    expect(cellOf('certification', 'api_json')).toMatchObject({
      decision: 'habilitado',
      automaticEnabled: true,
    });
    expect(cellOf('certification', 'api_xml')).toMatchObject({
      decision: 'pendiente',
      automaticEnabled: false,
    });
    expect(cellOf('production', 'api_json')).toMatchObject({
      decision: 'limitado',
      automaticEnabled: false,
    });
    expect(cellOf('production', 'api_txt')).toMatchObject({
      decision: 'pendiente',
      automaticEnabled: false,
    });

    // Zero secrets, zero RUTs, zero emails, zero raw payloads in the public aggregated report
    const serialized = JSON.stringify(mixedReport);
    expect(serialized).not.toContain('76111222-8');
    expect(serialized).not.toContain('76086428-5');
    expect(serialized).not.toContain('76000003-5');
    expect(serialized).not.toContain('11111111-1');
    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain('DATOS_CONSULTA');

    // Duplicate cell observation summaries are rejected fail-closed
    expect(() =>
      evaluateRpetcHomologationMatrix({
        environmentProfiles: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES,
        observationsByCell: [certJsonObs, certJsonObs],
        pauseFallback: pauseDrill,
        evaluatedAt: '2026-12-29T00:00:00.000Z',
      }),
    ).toThrow(/DUPLICATE_HOMOLOGATION_CELL/);
  });

  it('rejects portal baseline files disguised as API samples, mismatched API formats, and wrong/missing environment provenance', () => {
    const cleanCertJsonObs = buildSyntheticHomologationContrastObservations({
      apiFormat: 'api_json',
      environment: 'certification',
    });

    // Regression 1a: apiDownloads replaced with portalDownloads MUST NOT pass parity
    const portalDisguisedAsApi = cleanCertJsonObs.map((obs) => ({
      ...obs,
      apiDownloads: obs.portalDownloads,
    }));
    const disguisedSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: portalDisguisedAsApi,
      evaluatedAt: EVALUATED_AT,
    });
    expect(disguisedSummary.materialDiscrepancyCount).toBe(portalDisguisedAsApi.length);
    expect(disguisedSummary.discrepancyCodes).toContain('CHANNEL_OR_FORMAT_MISMATCH');
    expect(disguisedSummary.sourceCanBeEnabled).toBe(false);

    // Regression 1b: api_txt samples evaluated against apiFormat='api_json' MUST be rejected
    const wrongApiFormatObs = buildSyntheticHomologationContrastObservations({
      apiFormat: 'api_txt',
      environment: 'certification',
    });
    const wrongFormatSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: wrongApiFormatObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(wrongFormatSummary.materialDiscrepancyCount).toBe(wrongApiFormatObs.length);
    expect(wrongFormatSummary.discrepancyCodes).toContain('CHANNEL_OR_FORMAT_MISMATCH');
    expect(wrongFormatSummary.sourceCanBeEnabled).toBe(false);

    // Regression 1c: API downloads placed in portalDownloads MUST also fail closed
    const apiDisguisedAsPortal = cleanCertJsonObs.map((obs) => ({
      ...obs,
      portalDownloads: obs.apiDownloads,
    }));
    const swappedPortalSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: apiDisguisedAsPortal,
      evaluatedAt: EVALUATED_AT,
    });
    expect(swappedPortalSummary.discrepancyCodes).toContain('CHANNEL_OR_FORMAT_MISMATCH');
    expect(swappedPortalSummary.sourceCanBeEnabled).toBe(false);

    // Regression 2a: certification API downloads supplied to a confirmed production profile MUST be rejected
    const certSamplesOnProd = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('production'),
      holderAuthorization: makeValidHolderAuth('production'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: cleanCertJsonObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(certSamplesOnProd.materialDiscrepancyCount).toBe(cleanCertJsonObs.length);
    expect(certSamplesOnProd.discrepancyCodes).toContain('ENVIRONMENT_PROVENANCE_MISMATCH');
    expect(certSamplesOnProd.sourceCanBeEnabled).toBe(false);

    // And the production matrix cell MUST remain pendiente / automaticEnabled=false
    const pauseDrill = rehearsePauseAndManualFallback();
    const prodCrossEnvReport = evaluateRpetcHomologationMatrix({
      environmentProfiles: {
        certification: makeFullyConfirmedProfile('certification'),
        production: makeFullyConfirmedProfile('production'),
      },
      observationsByCell: [certSamplesOnProd],
      pauseFallback: pauseDrill,
      contractAutomaticChannelEnabled: true,
      evaluatedAt: '2026-12-29T00:00:00.000Z',
    });
    expect(
      prodCrossEnvReport.cells.find(
        (c) => c.environment === 'production' && c.format === 'api_json',
      ),
    ).toMatchObject({
      decision: 'pendiente',
      automaticEnabled: false,
    });

    // Regression 2b: API downloads missing metadata.environment MUST be rejected
    const missingEnvObs = cleanCertJsonObs.map((obs) => ({
      ...obs,
      apiDownloads: obs.apiDownloads.map((dl) => {
        const { environment: _omitted, ...restMeta } = dl.metadata;
        return { ...dl, metadata: restMeta };
      }),
    }));
    const missingEnvSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: missingEnvObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(missingEnvSummary.discrepancyCodes).toContain('ENVIRONMENT_PROVENANCE_MISMATCH');
    expect(missingEnvSummary.sourceCanBeEnabled).toBe(false);
  });

  it('rechecks holder authorization validity window and live revocations at matrix evaluation time', () => {
    const pauseDrill = rehearsePauseAndManualFallback();
    const certJsonObs = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'), // validUntil: 2026-12-31T23:59:59.000Z
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: buildSyntheticHomologationContrastObservations({
        apiFormat: 'api_json',
        environment: 'certification',
      }),
      evaluatedAt: EVALUATED_AT,
    });
    expect(certJsonObs.sourceCanBeEnabled).toBe(true);
    expect(certJsonObs.holderAuthorizationGrantedAt).toBe('2026-11-01T00:00:00.000Z');
    expect(certJsonObs.holderAuthorizationValidUntil).toBe('2026-12-31T23:59:59.000Z');

    // Regression 3a: evaluating the December summary in January MUST fail closed (expired authorization)
    const expiredMatrixReport = evaluateRpetcHomologationMatrix({
      environmentProfiles: {
        certification: makeFullyConfirmedProfile('certification'),
        production: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.production,
      },
      observationsByCell: [certJsonObs],
      pauseFallback: pauseDrill,
      contractAutomaticChannelEnabled: true,
      evaluatedAt: '2027-01-05T00:00:00.000Z',
    });
    const expiredCell = expiredMatrixReport.cells.find(
      (c) => c.environment === 'certification' && c.format === 'api_json',
    )!;
    expect(expiredCell.decision).toBe('pendiente');
    expect(expiredCell.automaticEnabled).toBe(false);
    expect(expiredCell.reasons).toContain('HOLDER_AUTHORIZATION_EXPIRED');

    // Regression 3b: revoking holder authorization at matrix time MUST immediately disable the cell
    const revokedMatrixReport = evaluateRpetcHomologationMatrix({
      environmentProfiles: {
        certification: makeFullyConfirmedProfile('certification'),
        production: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.production,
      },
      observationsByCell: [certJsonObs],
      pauseFallback: pauseDrill,
      holderAuthorizationsByEnv: {
        certification: makeValidHolderAuth('certification', { revoked: true }),
      },
      contractAutomaticChannelEnabled: true,
      evaluatedAt: '2026-12-29T00:00:00.000Z',
    });
    const revokedCell = revokedMatrixReport.cells.find(
      (c) => c.environment === 'certification' && c.format === 'api_json',
    )!;
    expect(revokedCell.decision).toBe('pendiente');
    expect(revokedCell.automaticEnabled).toBe(false);
    expect(revokedCell.reasons).toContain('HOLDER_AUTHORIZATION_REVOKED');
  });

  it('blocks observations when dossier insertion rejects cross-entity segments, effective filters diverge, or both sides are narrower than the declared observation window', () => {
    const cleanCertJsonObs = buildSyntheticHomologationContrastObservations({
      apiFormat: 'api_json',
      environment: 'certification',
    });

    // Regression 4: both download lists carrying a different legalEntityId from obs.legalEntityId
    // MUST fail closed (DOSSIER_SEGMENT_REJECTED + CONTRAST_SCOPE_MISMATCH)
    const crossEntityObs = cleanCertJsonObs.map((obs) => ({
      ...obs,
      portalDownloads: obs.portalDownloads.map((dl) => ({
        ...dl,
        metadata: { ...dl.metadata, legalEntityId: 'ent-other-entity-99' },
      })),
      apiDownloads: obs.apiDownloads.map((dl) => ({
        ...dl,
        metadata: { ...dl.metadata, legalEntityId: 'ent-other-entity-99' },
      })),
    }));
    const crossEntitySummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: crossEntityObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(crossEntitySummary.materialDiscrepancyCount).toBe(crossEntityObs.length);
    expect(crossEntitySummary.discrepancyCodes).toEqual(
      expect.arrayContaining(['CONTRAST_SCOPE_MISMATCH', 'DOSSIER_SEGMENT_REJECTED']),
    );
    expect(crossEntitySummary.sourceCanBeEnabled).toBe(false);

    // Regression 5: differing effective filters (portal folio=9999 vs API folio=8888, both returning 0 rows)
    // MUST emit FILTER_MISMATCH and forbid enabling the source
    const divergentFilterObs = cleanCertJsonObs.map((obs) => {
      if (obs.dimension !== 'filters') return obs;
      return {
        ...obs,
        apiDownloads: obs.apiDownloads.map((dl) => ({
          ...dl,
          metadata: {
            ...dl.metadata,
            filters: { ...dl.metadata.filters, folio: '8888' },
          },
          payload:
            typeof dl.payload === 'string'
              ? dl.payload.replace(/9999/g, '8888')
              : Buffer.from(Buffer.from(dl.payload).toString('utf8').replace(/9999/g, '8888'), 'utf8'),
        })),
      };
    });
    const divergentFilterSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: divergentFilterObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(divergentFilterSummary.materialDiscrepancyCount).toBe(1);
    expect(divergentFilterSummary.discrepancyCodes).toContain('FILTER_MISMATCH');
    expect(divergentFilterSummary.sourceCanBeEnabled).toBe(false);

    // Regression 6 (PR Lens): both sides narrower than obs.periodFrom..obs.periodTo MUST flag CONTRAST_SCOPE_MISMATCH
    const narrowerBothSidesObs = cleanCertJsonObs.map((obs, idx) => {
      if (idx !== 0) return obs;
      return {
        ...obs,
        portalDownloads: obs.portalDownloads.map((dl) => ({
          ...dl,
          metadata: { ...dl.metadata, periodFrom: '2026-11-05', periodTo: '2026-11-15' },
        })),
        apiDownloads: obs.apiDownloads.map((dl) => ({
          ...dl,
          metadata: { ...dl.metadata, periodFrom: '2026-11-05', periodTo: '2026-11-15' },
        })),
      };
    });
    const narrowerSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: narrowerBothSidesObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(narrowerSummary.materialDiscrepancyCount).toBeGreaterThan(0);
    expect(narrowerSummary.discrepancyCodes).toContain('CONTRAST_SCOPE_MISMATCH');
    expect(narrowerSummary.sourceCanBeEnabled).toBe(false);

    // Regression 6b (Codex P2): interior gap in multi-segment observation window (Oct 1-31 + Nov 5-20
    // missing Nov 1-4 on BOTH sides) MUST flag CONTRAST_SCOPE_MISMATCH and block enablement!
    const monthBoundaryIdx = cleanCertJsonObs.findIndex((o) => o.dimension === 'month_boundaries');
    const mbObs = cleanCertJsonObs[monthBoundaryIdx]!;
    const gapSegNov: SyntheticRpetcSegmentFacts = {
      segmentId: 'seg-hom-3b-gapped',
      periodFrom: '2026-11-05',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      downloadedAt: '2026-11-20T15:01:00.000Z',
      ingestedAt: '2026-11-20T15:02:00.000Z',
      records: [],
    };
    const gapPortalNov = renderSyntheticRpetcPayload('76111222-8', gapSegNov, 'portal_txt');
    const gapApiNov = renderSyntheticRpetcPayload('76111222-8', gapSegNov, 'api_json');
    const interiorGapObs = cleanCertJsonObs.map((obs, idx) =>
      idx !== monthBoundaryIdx
        ? obs
        : {
            ...obs,
            portalDownloads: [
              mbObs.portalDownloads[0]!, // Oct 1-31
              {
                payload: gapPortalNov.payload,
                metadata: {
                  ...mbObs.portalDownloads[1]!.metadata,
                  periodFrom: '2026-11-05',
                  periodTo: '2026-11-20',
                  declaredByteLength: gapPortalNov.declaredByteLength,
                  declaredLineCount: gapPortalNov.declaredLineCount,
                },
              },
            ],
            apiDownloads: [
              mbObs.apiDownloads[0]!, // Oct 1-31
              {
                payload: gapApiNov.payload,
                metadata: {
                  ...mbObs.apiDownloads[1]!.metadata,
                  periodFrom: '2026-11-05',
                  periodTo: '2026-11-20',
                  declaredByteLength: gapApiNov.declaredByteLength,
                  declaredLineCount: gapApiNov.declaredLineCount,
                },
              },
            ],
          },
    );
    const interiorGapSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: interiorGapObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(interiorGapSummary.materialDiscrepancyCount).toBe(1);
    expect(interiorGapSummary.discrepancyCodes).toContain('CONTRAST_SCOPE_MISMATCH');
    expect(interiorGapSummary.sourceCanBeEnabled).toBe(false);
  });

  it('preserves individual cessions for multi-cession documents and binds API sample actorRut to holder authorization', () => {
    const cleanCertJsonObs = buildSyntheticHomologationContrastObservations({
      apiFormat: 'api_json',
      environment: 'certification',
    });

    // Regression 7a: API sample actorRut differs from holderAuthorization.actorRut -> ACTOR_MISMATCH
    const mismatchedActorObs = cleanCertJsonObs.map((obs) => ({
      ...obs,
      apiDownloads: obs.apiDownloads.map((dl) => ({
        ...dl,
        metadata: { ...dl.metadata, actorRut: '22222222-2' },
      })),
    }));
    const mismatchedActorSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'), // actorRut: 11111111-1
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: mismatchedActorObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(mismatchedActorSummary.materialDiscrepancyCount).toBe(mismatchedActorObs.length);
    expect(mismatchedActorSummary.discrepancyCodes).toContain('ACTOR_MISMATCH');
    expect(mismatchedActorSummary.sourceCanBeEnabled).toBe(false);

    // Regression 7b: API sample missing metadata.actorRut -> ACTOR_MISMATCH
    const missingActorObs = cleanCertJsonObs.map((obs) => ({
      ...obs,
      apiDownloads: obs.apiDownloads.map((dl) => {
        const { actorRut: _omitted, ...restMeta } = dl.metadata;
        return { ...dl, metadata: restMeta };
      }),
    }));
    const missingActorSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: missingActorObs,
      evaluatedAt: EVALUATED_AT,
    });
    expect(missingActorSummary.discrepancyCodes).toContain('ACTOR_MISMATCH');
    expect(missingActorSummary.sourceCanBeEnabled).toBe(false);

    // Regression 8: Multiple cessions on the SAME document (issuerRut, documentType, folio)
    // where the FIRST cession differs in amount/assignee or inscribedAt while the SECOND matches
    // MUST be caught (not collapsed by document key).
    const dateSemIdx = cleanCertJsonObs.findIndex((o) => o.dimension === 'date_semantics');
    const baseObs = cleanCertJsonObs[dateSemIdx]!;
    const makeRecord = (amountClp: number, inscribedAt: string) =>
      RpetcDebtorCessionRecordSchema.parse({
        issuerRut: '76086428-5',
        debtorRut: '76111222-8',
        documentType: 'dte_33',
        folio: '7002',
        amountClp,
        cedentRut: '76086428-5',
        cessionaireRut: '76000003-5',
        cessionaireName: 'Factoring Demo S.A.',
        dteIssuedOn: '2026-11-04',
        cessionExecutedAt: '2026-11-09T12:00:00.000Z',
        inscribedAt,
        inscriptionStatus: 'inscribed',
      });

    const baseSeg: Omit<SyntheticRpetcSegmentFacts, 'records'> = {
      segmentId: 'seg-hom-multi-cession',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-25',
      reportCutoffAt: '2026-11-25T16:00:00.000Z',
      downloadedAt: '2026-11-25T16:01:00.000Z',
      ingestedAt: '2026-11-25T16:02:00.000Z',
    };
    const recEarlierPortal = makeRecord(1_100_000, '2026-11-10T10:00:00.000Z');
    const recLaterShared = makeRecord(2_300_000, '2026-11-12T14:30:00.000Z');
    const recEarlierApiDiffAmount = makeRecord(1_150_000, '2026-11-10T10:00:00.000Z');
    const recEarlierApiDiffDate = makeRecord(1_100_000, '2026-11-10T12:00:00.000Z');

    const portalRendered = renderSyntheticRpetcPayload(
      '76111222-8',
      { ...baseSeg, records: [recEarlierPortal, recLaterShared] },
      'portal_txt',
    );
    const makeMultiCessionObs = (apiRecords: typeof recEarlierPortal[]) => {
      const apiRendered = renderSyntheticRpetcPayload(
        '76111222-8',
        { ...baseSeg, records: apiRecords },
        'api_json',
      );
      return cleanCertJsonObs.map((obs, idx) =>
        idx !== dateSemIdx
          ? obs
          : {
              ...obs,
              portalDownloads: [
                {
                  payload: portalRendered.payload,
                  metadata: {
                    ...baseObs.portalDownloads[0]!.metadata,
                    declaredByteLength: portalRendered.declaredByteLength,
                    declaredLineCount: portalRendered.declaredLineCount,
                  },
                },
              ],
              apiDownloads: [
                {
                  payload: apiRendered.payload,
                  metadata: {
                    ...baseObs.apiDownloads[0]!.metadata,
                    declaredByteLength: apiRendered.declaredByteLength,
                    declaredLineCount: apiRendered.declaredLineCount,
                  },
                },
              ],
            },
      );
    };

    // 8a. Reordered identical multi-cession reports match cleanly (0 discrepancies)
    const reorderedIdenticalSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: makeMultiCessionObs([recLaterShared, recEarlierPortal]),
      evaluatedAt: EVALUATED_AT,
    });
    expect(reorderedIdenticalSummary.materialDiscrepancyCount).toBe(0);
    expect(reorderedIdenticalSummary.sourceCanBeEnabled).toBe(true);

    // 8b. Differing earlier cession amount on same document MUST emit RECORD_CONTENT_MISMATCH
    const diffAmountSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: makeMultiCessionObs([recEarlierApiDiffAmount, recLaterShared]),
      evaluatedAt: EVALUATED_AT,
    });
    expect(diffAmountSummary.discrepancyCodes).toEqual(['RECORD_CONTENT_MISMATCH']);
    expect(diffAmountSummary.sourceCanBeEnabled).toBe(false);

    // 8c. Differing earlier cession inscribedAt on same document MUST emit INSCRIPTION_DATE_MISMATCH
    const diffDateSummary = runControlledParallelObservation({
      environmentProfile: makeFullyConfirmedProfile('certification'),
      holderAuthorization: makeValidHolderAuth('certification'),
      apiFormat: 'api_json',
      baselinePayrollDecisions: [],
      observations: makeMultiCessionObs([recEarlierApiDiffDate, recLaterShared]),
      evaluatedAt: EVALUATED_AT,
    });
    expect(diffDateSummary.discrepancyCodes).toEqual(['INSCRIPTION_DATE_MISMATCH']);
    expect(diffDateSummary.sourceCanBeEnabled).toBe(false);
  });
});
