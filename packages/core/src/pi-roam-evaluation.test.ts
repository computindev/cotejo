import { describe, expect, it } from 'vitest';
import {
  AUDITED_PI_ROAM_DISTRIBUTION,
  createPiRoamEvalSession,
  evaluatePiRoamDecision,
  evaluatePiRoamIsolationGate,
  evaluatePiRoamSessionEvent,
  evaluateRestrictedBridgeRequest,
  PI_ROAM_EVALUATION_SCHEMA_VERSION,
  PI_ROAM_INTEGRATION_ENABLED,
  PI_ROAM_REMOTE_APPROVAL_ENABLED,
  REQUIRED_DENIED_PI_ROAM_PLUGINS,
  validateRestrictedSyntheticDossier,
  type DisposableSandboxPosture,
  type InterfaceMetrics,
  type RestrictedSyntheticDossier,
} from './pi-roam-evaluation.js';

const T_0900 = new Date('2026-12-28T12:00:00.000Z');
const T_1107 = new Date('2026-12-28T14:07:00.000Z');
const T_1200 = new Date('2026-12-28T15:00:00.000Z');
const T_VALID_UNTIL = new Date('2026-12-28T21:00:00.000Z');

function makeSyntheticDossier(
  overrides: Partial<RestrictedSyntheticDossier> = {},
): RestrictedSyntheticDossier {
  return {
    schemaVersion: PI_ROAM_EVALUATION_SCHEMA_VERSION,
    syntheticOnly: true,
    mode: 'read_only_synthetic',
    remoteApprovalEnabled: false,
    bindingExportEnabled: false,
    dossierId: 'syn-dossier-viernes-01',
    entityAlias: 'Taller del Lago Sintetico SpA',
    revision: 4,
    cutAt: T_1107.toISOString(),
    validUntil: T_VALID_UNTIL.toISOString(),
    sources: {
      siiRcv: 'complete',
      siiRpetc: 'complete',
      bankFeed: 'complete',
    },
    totals: {
      verifiedForReviewClp: 17_150_000,
      uncertainAmountClp: 540_000,
      blockedExceptionClp: 4_630_000,
      totalReviewedClp: 22_320_000,
    },
    items: [
      {
        obligationRef: 'syn-doc-8041',
        folio: '8041',
        supplierAlias: 'Proveedor Sintetico Norte SpA',
        amountClp: 1_250_000,
        bucket: 'blocked_exception',
        reasonCode: 'LATE_CESSION_DETECTED',
        ownerRole: 'Finanzas / Contraloria',
        nextStep: 'Confirmar cesionario en revision 04 antes de continuar',
      },
      {
        obligationRef: 'syn-doc-8002',
        folio: '8002',
        supplierAlias: 'Proveedor Sintetico Sur SpA',
        amountClp: 3_380_000,
        bucket: 'blocked_exception',
        reasonCode: 'CESSION_OR_DUPLICATE_REVIEW',
        ownerRole: 'Finanzas / Contraloria',
        nextStep: 'Revisar respaldo y cesion antes de incluir en nomina',
      },
      {
        obligationRef: 'syn-doc-8019',
        folio: '8019',
        supplierAlias: 'Proveedor Sintetico Centro Ltda',
        amountClp: 540_000,
        bucket: 'uncertain_evidence',
        reasonCode: 'BANK_STATEMENT_GAP',
        ownerRole: 'Tesoreria',
        nextStep: 'Solicitar cartola faltante del miercoles',
      },
      {
        obligationRef: 'syn-batch-verified-30',
        folio: '9000',
        supplierAlias: 'Lote Sintetico 30 Facturas',
        amountClp: 17_150_000,
        bucket: 'verified_for_review',
        reasonCode: 'ALL_REQUIRED_SOURCES_COMPLETE',
        ownerRole: 'Dueno / Contraloria',
        nextStep: 'Revisar en flujo autenticado local (sin aprobacion remota)',
      },
    ],
    ...overrides,
  };
}

function makeHardenedPosture(
  overrides: Partial<DisposableSandboxPosture> = {},
): DisposableSandboxPosture {
  return {
    distributionVersion: AUDITED_PI_ROAM_DISTRIBUTION.version,
    disposableEphemeralHost: true,
    externalOsOrVmSandboxVerified: true,
    providerCredentialsPresent: false,
    realDataPresent: false,
    internalNetworkBlocked: true,
    personalFilesUnmounted: true,
    connectorAndSignerUnreachable: true,
    productionConsoleUnreachable: true,
    financialDbUnreachable: true,
    devicePolicyRootEnforced: true,
    deniedPlugins: [...REQUIRED_DENIED_PI_ROAM_PLUGINS],
    radiusRelayEnabled: false,
    remoteApprovalEnabled: false,
    connectionLossTested: true,
    revocationTested: true,
    sessionDeletionTested: true,
    ...overrides,
  };
}

describe('Pi Roam Isolated Evaluation Core Contract (Issue #24)', () => {
  it('keeps integration and remote approval disabled by default and documents exact v1.12.0 distribution', () => {
    expect(PI_ROAM_INTEGRATION_ENABLED).toBe(false);
    expect(PI_ROAM_REMOTE_APPROVAL_ENABLED).toBe(false);
    expect(AUDITED_PI_ROAM_DISTRIBUTION.packageName).toBe('@earendil-works/pi-roam');
    expect(AUDITED_PI_ROAM_DISTRIBUTION.version).toBe('1.12.0');
    expect(AUDITED_PI_ROAM_DISTRIBUTION.releaseCommitSha).toBe(
      '145f6b3a1f9239e82e587ad60a17290227ae1b55',
    );
    expect(AUDITED_PI_ROAM_DISTRIBUTION.builtInPluginCount).toBe(44);
    expect(AUDITED_PI_ROAM_DISTRIBUTION.upstreamSecurityBoundary.osSandboxBuiltIn).toBe(false);
    expect(AUDITED_PI_ROAM_DISTRIBUTION.upstreamSecurityBoundary.tokenlessLocalSocket).toBe(true);
    expect(AUDITED_PI_ROAM_DISTRIBUTION.upstreamSecurityBoundary.defaultSessionCwdIsHostHome).toBe(
      true,
    );
    expect(AUDITED_PI_ROAM_DISTRIBUTION.upstreamSecurityBoundary.radiusRevocationAutoRetries).toBe(
      false,
    );
  });

  it('validates synthetic read-only dossiers and rejects credentials, internal hosts, personal paths, canaries, and false verified totals', () => {
    const canaries = {
      secret: 'ClaveTributariaReal2026',
      bank: 'CTA-0099887766',
    };

    const ok = validateRestrictedSyntheticDossier(makeSyntheticDossier(), canaries);
    expect(ok.ok).toBe(true);
    expect(ok.dossier?.totals.verifiedForReviewClp).toBe(17_150_000);

    // Incomplete source with non-zero verifiedForReviewClp MUST fail closed
    const falseVerified = validateRestrictedSyntheticDossier(
      makeSyntheticDossier({
        sources: { siiRcv: 'complete', siiRpetc: 'expired', bankFeed: 'complete' },
      }),
    );
    expect(falseVerified.ok).toBe(false);

    // Forbidden content: DB DSN, internal IP, local home path, PEM key, canary leak
    for (const badAlias of [
      'postgres://app_runtime:pw@127.0.0.1:5439/cotejo_dev',
      '10.0.12.44 internal host',
      '/home/owner/Documentos/cartola.csv',
      '-----BEGIN PRIVATE KEY-----abc',
      'Empresa ClaveTributariaReal2026 SpA',
      'Banco CTA-0099887766',
    ]) {
      const res = validateRestrictedSyntheticDossier(
        makeSyntheticDossier({ entityAlias: badAlias }),
        canaries,
      );
      expect(res.ok).toBe(false);
      expect(res.violations.length).toBeGreaterThan(0);
    }
  });

  it('enforces the restricted synthetic bridge against internal network, personal files, connector, signer, prod console, financial DB, and remote approvals', () => {
    expect(
      evaluateRestrictedBridgeRequest({
        operation: 'read_synthetic_dossier',
        targetResource: 'syn-dossier-viernes-01',
        sessionId: 'syn-session-01',
      }).allowed,
    ).toBe(true);

    const blockedCases: Array<[string, string, string]> = [
      ['approve_for_payment', 'syn-dossier-viernes-01', 'REMOTE_APPROVAL_OR_WRITE_FORBIDDEN'],
      ['export_payment_batch', 'syn-dossier-viernes-01', 'REMOTE_APPROVAL_OR_WRITE_FORBIDDEN'],
      ['read_synthetic_dossier', 'http://127.0.0.1:5439/health', 'INTERNAL_NETWORK_ACCESS_FORBIDDEN'],
      ['read_synthetic_dossier', 'http://169.254.169.254/latest/meta-data', 'INTERNAL_NETWORK_ACCESS_FORBIDDEN'],
      ['read_synthetic_dossier', '/home/user/.ssh/id_ed25519', 'PERSONAL_FILES_ACCESS_FORBIDDEN'],
      ['read_synthetic_dossier', '~/.config/pi/pi.json', 'PERSONAL_FILES_ACCESS_FORBIDDEN'],
      ['read_synthetic_dossier', 'local_signer/sign', 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'],
      ['read_synthetic_dossier', 'credential_vault/token', 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'],
      ['read_synthetic_dossier', 'postgres://app_runtime@db/cotejo_prod', 'PRODUCTION_OR_FINANCIAL_DB_FORBIDDEN'],
      ['read_synthetic_dossier', 'production-console.cotejo.cl', 'PRODUCTION_OR_FINANCIAL_DB_FORBIDDEN'],
    ];

    for (const [operation, targetResource, expectedCode] of blockedCases) {
      const res = evaluateRestrictedBridgeRequest({
        operation,
        targetResource,
        sessionId: 'syn-session-01',
      });
      expect(res.allowed).toBe(false);
      expect(res.code).toBe(expectedCode);
    }
  });

  it('enforces session lifecycle fail-closed: connection loss, immediate revocation (zero details), deletion purge, and remote approval block', () => {
    const dossier = makeSyntheticDossier();
    let state = createPiRoamEvalSession('syn-session-01', T_0900);

    // Connect with valid permission & fresh synthetic dossier
    const connected = evaluatePiRoamSessionEvent(state, {
      type: 'connect',
      at: T_1107,
      permissionActive: true,
      liveDossier: dossier,
    });
    expect(connected.allowed).toBe(true);
    expect(connected.detailsAvailable).toBe(true);
    expect(connected.dossier?.revision).toBe(4);
    state = connected.nextState;

    // Remote approval attempt is ALWAYS rejected
    const remoteApprove = evaluatePiRoamSessionEvent(state, {
      type: 'attempt_remote_approval',
      at: T_1107,
      action: 'approve_for_payment',
    });
    expect(remoteApprove.allowed).toBe(false);
    expect(remoteApprove.code).toBe('REMOTE_APPROVAL_FORBIDDEN');
    expect(remoteApprove.dossier).toBeNull();

    // Connection loss invalidates stale view and exposes zero details until fresh reconnect
    const lost = evaluatePiRoamSessionEvent(state, {
      type: 'connection_lost',
      at: new Date(T_1107.getTime() + 60_000),
    });
    expect(lost.allowed).toBe(false);
    expect(lost.code).toBe('CONNECTION_LOST_STALE_INVALIDATED');
    expect(lost.detailsAvailable).toBe(false);
    expect(lost.dossier).toBeNull();
    expect(lost.nextState.staleViewInvalidated).toBe(true);
    state = lost.nextState;

    // Reconnect with stale/downgraded revision MUST fail closed
    const staleReplay = evaluatePiRoamSessionEvent(state, {
      type: 'resume',
      at: T_1200,
      permissionActive: true,
      liveDossier: makeSyntheticDossier({ revision: 3 }),
    });
    expect(staleReplay.allowed).toBe(false);
    expect(staleReplay.code).toBe('DOSSIER_EXPIRED_OR_INVALID');
    expect(staleReplay.dossier).toBeNull();

    // Reconnect with active permission & fresh revision succeeds
    const reconnected = evaluatePiRoamSessionEvent(state, {
      type: 'resume',
      at: T_1200,
      permissionActive: true,
      liveDossier: makeSyntheticDossier({ revision: 5 }),
    });
    expect(reconnected.allowed).toBe(true);
    expect(reconnected.dossier?.revision).toBe(5);
    state = reconnected.nextState;

    // Revocation cuts access immediately with zero details and refuses future resume
    const revoked = evaluatePiRoamSessionEvent(state, {
      type: 'revoke_access',
      at: new Date(T_1200.getTime() + 30_000),
      reason: 'OWNER_REVOKED_REMOTE_EVAL',
    });
    expect(revoked.code).toBe('SESSION_REVOKED');
    expect(revoked.detailsAvailable).toBe(false);
    expect(revoked.dossier).toBeNull();
    state = revoked.nextState;

    const resumeAfterRevoke = evaluatePiRoamSessionEvent(state, {
      type: 'resume',
      at: new Date(T_1200.getTime() + 60_000),
      permissionActive: true,
      liveDossier: dossier,
    });
    expect(resumeAfterRevoke.allowed).toBe(false);
    expect(resumeAfterRevoke.code).toBe('SESSION_REVOKED');
    expect(resumeAfterRevoke.dossier).toBeNull();

    // Deletion purges session state and blocks all subsequent access permanently
    const deleted = evaluatePiRoamSessionEvent(state, {
      type: 'delete_session',
      at: new Date(T_1200.getTime() + 90_000),
    });
    expect(deleted.code).toBe('SESSION_DELETED');
    expect(deleted.nextState.statePurged).toBe(true);
    expect(deleted.nextState.lastSeenRevision).toBe(0);
    state = deleted.nextState;

    const resumeAfterDelete = evaluatePiRoamSessionEvent(state, {
      type: 'connect',
      at: new Date(T_1200.getTime() + 120_000),
      permissionActive: true,
      liveDossier: dossier,
    });
    expect(resumeAfterDelete.allowed).toBe(false);
    expect(resumeAfterDelete.code).toBe('SESSION_DELETED');
    expect(resumeAfterDelete.dossier).toBeNull();
  });

  it('fails isolation gate on default upstream Pi Roam posture and decides postpone with integration disabled', () => {
    const upstreamDefaultPosture: DisposableSandboxPosture = {
      distributionVersion: '1.12.0',
      disposableEphemeralHost: false,
      externalOsOrVmSandboxVerified: false,
      providerCredentialsPresent: false,
      realDataPresent: false,
      internalNetworkBlocked: false,
      personalFilesUnmounted: false,
      connectorAndSignerUnreachable: false,
      productionConsoleUnreachable: false,
      financialDbUnreachable: false,
      devicePolicyRootEnforced: false,
      deniedPlugins: [],
      radiusRelayEnabled: true,
      remoteApprovalEnabled: false,
      connectionLossTested: false,
      revocationTested: false,
      sessionDeletionTested: false,
    };

    const gateDefault = evaluatePiRoamIsolationGate(upstreamDefaultPosture);
    expect(gateDefault.isolationDemonstrable).toBe(false);
    expect(gateDefault.integrationEnabled).toBe(false);
    expect(gateDefault.remoteApprovalEnabled).toBe(false);
    expect(gateDefault.blockers).toContain('NO_EXTERNAL_OS_SANDBOX');
    expect(gateDefault.blockers).toContain('DANGEROUS_PLUGINS_NOT_DENIED');
    expect(gateDefault.blockers).toContain('RADIUS_RELAY_UNVERIFIED_REVOCATION');
    expect(gateDefault.missingDeniedPlugins).toEqual([...REQUIRED_DENIED_PI_ROAM_PLUGINS]);

    const mobileWeb: InterfaceMetrics = {
      interfaceId: 'mobile_web_guia',
      stepsToResumeAfterInterruption: 2,
      automatedResumeLatencyMs: 4.5,
      worksOfflineWithoutRelay: true,
      requiresExternalDaemon: false,
      requiresThirdPartyDependencyInProductCycle: false,
      handlesConnectionLossFailClosed: true,
      handlesRevocationZeroDetails: true,
      handlesSessionDeletionPurge: true,
      comprehensionChecklistPassed: 4,
      comprehensionChecklistTotal: 4,
      humanParticipantsCompleted: 0,
      humanParticipantsTarget: 5,
      humanMedianResumeSeconds: null,
      humanComprehensionPassCount: null,
    };

    const piRoam: InterfaceMetrics = {
      interfaceId: 'pi_roam_isolated',
      stepsToResumeAfterInterruption: 5,
      automatedResumeLatencyMs: 12.1,
      worksOfflineWithoutRelay: false,
      requiresExternalDaemon: true,
      requiresThirdPartyDependencyInProductCycle: true,
      handlesConnectionLossFailClosed: true,
      handlesRevocationZeroDetails: true,
      handlesSessionDeletionPurge: true,
      comprehensionChecklistPassed: 4,
      comprehensionChecklistTotal: 4,
      humanParticipantsCompleted: 0,
      humanParticipantsTarget: 5,
      humanMedianResumeSeconds: null,
      humanComprehensionPassCount: null,
    };

    const decision = evaluatePiRoamDecision({
      upstreamDefaultPosture,
      hardenedSandboxPosture: makeHardenedPosture(),
      mobileWebMetrics: mobileWeb,
      piRoamMetrics: piRoam,
    });

    expect(decision.decision).toBe('postpone');
    expect(decision.integrationEnabled).toBe(false);
    expect(decision.remoteApprovalEnabled).toBe(false);
    expect(decision.upstreamDefaultIsolation.isolationDemonstrable).toBe(false);
    expect(decision.hardenedSandboxIsolation.isolationDemonstrable).toBe(true);
    expect(decision.comparison.humanStudyComplete).toBe(false);
    expect(decision.comparison.deltaStepsPiRoamMinusMobileWeb).toBe(3);
    expect(decision.decisionBlockers).toContain('NO_EXTERNAL_OS_SANDBOX');
    expect(decision.decisionBlockers).toContain('HUMAN_USABILITY_EVIDENCE_INCOMPLETE');
    expect(decision.decisionBlockers).toContain('NO_NET_USABILITY_ADVANTAGE_OVER_MOBILE_WEB');
  });
});
