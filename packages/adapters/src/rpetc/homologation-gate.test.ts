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
import type { DossierPriorDecision } from './evidence-parity.js';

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
});
