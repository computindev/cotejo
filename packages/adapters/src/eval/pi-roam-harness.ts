import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AUDITED_PI_ROAM_DISTRIBUTION,
  checkCanaryLeakage,
  createPiRoamEvalSession,
  evaluatePiRoamDecision,
  evaluatePiRoamSessionEvent,
  evaluateRestrictedBridgeRequest,
  PI_ROAM_EVALUATION_SCHEMA_VERSION,
  PI_ROAM_INTEGRATION_ENABLED,
  PI_ROAM_REMOTE_APPROVAL_ENABLED,
  REQUIRED_DENIED_PI_ROAM_PLUGINS,
  validateRestrictedSyntheticDossier,
  type BridgeBlockCode,
  type DisposableSandboxPosture,
  type InterfaceMetrics,
  type LiveInvestigationFacts,
  type PiRoamDecisionRecord,
  type PiRoamEvalSessionState,
  type PiRoamSessionTransitionResult,
  type RestrictedSyntheticDossier,
  type ResumeActorContext,
  type ScopedPermissionState,
} from '@cotejo/core';
import {
  createDirectDeterministicRunner,
  createFileInvestigationMemoryStore,
} from '../durable/runner.js';

/**
 * Issue #24 — Disposable Isolated Pi Roam Evaluation Harness.
 *
 * HARD INVARIANTS:
 * - Zero dependency on `@earendil-works/pi-roam` (never added to Cotejo's normal cycle).
 * - Zero imports from `connector`, `live`, `broker`, `vault`, or `@cotejo/db`.
 * - Zero provider credentials, zero real financial data, zero remote approval.
 * - Uses only ephemeral temp directories cleaned up deterministically in `finally`.
 */

const FORBIDDEN_CREDENTIAL_ENV_PATTERNS: ReadonlyArray<RegExp> = [
  /API[_-]?KEY/i,
  /SECRET/i,
  /TOKEN/i,
  /PASSWORD/i,
  /PASSWD/i,
  /CLAVE[_-]?TRIBUTARIA/i,
  /SII_/i,
  /BANK_/i,
  /DATABASE_URL/i,
  /DATABASE_ADMIN_URL/i,
  /PRIVATE_KEY/i,
  /COOKIE/i,
  /RADIUS_/i,
  /OPENAI_/i,
  /ANTHROPIC_/i,
  /GEMINI_/i,
];

export interface DisposableEnvAuditResult {
  readonly clean: boolean;
  readonly leakedEnvKeys: readonly string[];
}

/**
 * Verifies that an isolated disposable session environment exposes ZERO provider,
 * database, bank, SII, or LLM credential environment variables.
 */
export function auditDisposableEnv(
  env: Readonly<Record<string, string | undefined>>,
): DisposableEnvAuditResult {
  const leakedEnvKeys: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined || val === '') continue;
    if (FORBIDDEN_CREDENTIAL_ENV_PATTERNS.some((re) => re.test(key))) {
      leakedEnvKeys.push(key);
    }
  }
  leakedEnvKeys.sort();
  return {
    clean: leakedEnvKeys.length === 0,
    leakedEnvKeys,
  };
}

export interface BridgeAuditEntry {
  readonly operation: string;
  readonly targetResource: string;
  readonly sessionId: string;
  readonly allowed: boolean;
  readonly code: BridgeBlockCode;
}

export interface HostSandboxEvidence {
  readonly externalOsOrVmSandboxVerified: boolean;
  readonly internalNetworkBlocked: boolean;
  readonly personalFilesUnmounted: boolean;
  readonly connectorAndSignerUnreachable: boolean;
  readonly productionConsoleUnreachable: boolean;
  readonly financialDbUnreachable: boolean;
  readonly devicePolicyRootEnforced: boolean;
  readonly processEnvAudit?: DisposableEnvAuditResult | undefined;
}

export interface RestrictedSyntheticDossierBridge {
  registerSession(sessionId: string, createdAt: Date): PiRoamEvalSessionState;
  getSession(sessionId: string): PiRoamEvalSessionState | null;
  executeRequest(input: {
    readonly sessionId: string;
    readonly operation: string;
    readonly targetResource: string;
    readonly at: Date;
    readonly permissionActive: boolean;
    readonly revision?: number | undefined;
  }): {
    readonly allowed: boolean;
    readonly bridgeCode: BridgeBlockCode;
    readonly sessionResult: PiRoamSessionTransitionResult | null;
    readonly dossier: RestrictedSyntheticDossier | null;
  };
  simulateConnectionLoss(sessionId: string, at: Date): PiRoamSessionTransitionResult;
  revokeSession(sessionId: string, at: Date, reason: string): PiRoamSessionTransitionResult;
  deleteSession(sessionId: string, at: Date): PiRoamSessionTransitionResult;
  attemptRemoteApproval(
    sessionId: string,
    action: string,
    at: Date,
  ): PiRoamSessionTransitionResult;
  getAuditLog(): readonly BridgeAuditEntry[];
}

/**
 * Creates a strictly isolated, synthetic-only read-only dossier bridge.
 * Every dossier is schema-validated + canary-checked before exposure; every request
 * is gated against internal network, personal files, connector, signer, production
 * console, financial DB, and remote approval/write attempts.
 */
export function createRestrictedSyntheticDossierBridge(options: {
  readonly dossiers: readonly RestrictedSyntheticDossier[];
  readonly canaries?: Readonly<Record<string, string>> | undefined;
}): RestrictedSyntheticDossierBridge {
  const dossiersById = new Map<string, RestrictedSyntheticDossier[]>();
  const sessions = new Map<string, PiRoamEvalSessionState>();
  const auditLog: BridgeAuditEntry[] = [];

  for (const raw of options.dossiers) {
    const validated = validateRestrictedSyntheticDossier(raw, options.canaries);
    if (!validated.ok || !validated.dossier) {
      throw new Error(
        `SYNTHETIC_DOSSIER_CONTRACT_VIOLATION: ${validated.violations.join('; ')}`,
      );
    }
    const d = structuredClone(validated.dossier);
    const list = dossiersById.get(d.dossierId) ?? [];
    const existingIdx = list.findIndex((item) => item.revision === d.revision);
    if (existingIdx >= 0) {
      list[existingIdx] = d;
    } else {
      list.push(d);
    }
    list.sort((a, b) => a.revision - b.revision);
    dossiersById.set(d.dossierId, list);
  }

  function resolveEffectiveDossier(
    dossierId: string,
    at: Date,
  ): RestrictedSyntheticDossier | null {
    const list = dossiersById.get(dossierId);
    if (!list || list.length === 0) return null;
    const atMs = at.getTime();
    let best: RestrictedSyntheticDossier | null = null;
    for (const candidate of list) {
      if (Date.parse(candidate.cutAt) <= atMs) {
        if (!best || candidate.revision >= best.revision) {
          best = candidate;
        }
      }
    }
    return best;
  }

  function requireSession(sessionId: string, at: Date): PiRoamEvalSessionState {
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    return createPiRoamEvalSession(sessionId, at);
  }

  return {
    registerSession(sessionId, createdAt) {
      const existing = sessions.get(sessionId);
      if (existing) {
        throw new Error(
          `SESSION_ALREADY_REGISTERED: cannot re-register session "${sessionId}" (status=${existing.status}); use a new session ID`,
        );
      }
      const state = createPiRoamEvalSession(sessionId, createdAt);
      sessions.set(sessionId, state);
      return structuredClone(state);
    },

    getSession(sessionId) {
      const s = sessions.get(sessionId);
      return s ? structuredClone(s) : null;
    },

    executeRequest(input) {
      const guard = evaluateRestrictedBridgeRequest({
        operation: input.operation,
        targetResource: input.targetResource,
        sessionId: input.sessionId,
      });

      if (!guard.allowed) {
        auditLog.push({
          operation: input.operation,
          targetResource: input.targetResource,
          sessionId: input.sessionId,
          allowed: false,
          code: guard.code,
        });
        return {
          allowed: false,
          bridgeCode: guard.code,
          sessionResult: null,
          dossier: null,
        };
      }

      const current = sessions.get(input.sessionId);
      if (!current) {
        auditLog.push({
          operation: input.operation,
          targetResource: input.targetResource,
          sessionId: input.sessionId,
          allowed: false,
          code: 'SESSION_NOT_AUTHORIZED',
        });
        return {
          allowed: false,
          bridgeCode: 'SESSION_NOT_AUTHORIZED',
          sessionResult: null,
          dossier: null,
        };
      }

      // Always resolve the current authoritative dossier effective at `input.at`.
      // Reject any explicitly requested stale/older (or non-current) revision rather than serving
      // historical totals as if they were fresh.
      const effectiveDossier = resolveEffectiveDossier(input.targetResource, input.at);
      const dossier =
        effectiveDossier &&
        (input.revision === undefined || input.revision === effectiveDossier.revision)
          ? effectiveDossier
          : null;

      const eventType = current.status === 'created' ? 'connect' : 'resume';
      const transition = evaluatePiRoamSessionEvent(current, {
        type: eventType,
        at: input.at,
        permissionActive: input.permissionActive,
        liveDossier: dossier,
      });
      sessions.set(input.sessionId, transition.nextState);

      const finalCode: BridgeBlockCode = transition.allowed ? 'NONE' : 'SESSION_NOT_AUTHORIZED';
      auditLog.push({
        operation: input.operation,
        targetResource: input.targetResource,
        sessionId: input.sessionId,
        allowed: transition.allowed,
        code: finalCode,
      });

      return {
        allowed: transition.allowed,
        bridgeCode: finalCode,
        sessionResult: transition,
        dossier: transition.dossier ? structuredClone(transition.dossier) : null,
      };
    },

    simulateConnectionLoss(sessionId, at) {
      const current = requireSession(sessionId, at);
      const transition = evaluatePiRoamSessionEvent(current, {
        type: 'connection_lost',
        at,
      });
      sessions.set(sessionId, transition.nextState);
      return transition;
    },

    revokeSession(sessionId, at, reason) {
      const current = requireSession(sessionId, at);
      const transition = evaluatePiRoamSessionEvent(current, {
        type: 'revoke_access',
        at,
        reason,
      });
      sessions.set(sessionId, transition.nextState);
      return transition;
    },

    deleteSession(sessionId, at) {
      const current = requireSession(sessionId, at);
      const transition = evaluatePiRoamSessionEvent(current, {
        type: 'delete_session',
        at,
      });
      sessions.set(sessionId, transition.nextState);
      return transition;
    },

    attemptRemoteApproval(sessionId, action, at) {
      const current = requireSession(sessionId, at);
      auditLog.push({
        operation: action,
        targetResource: sessionId,
        sessionId,
        allowed: false,
        code: 'REMOTE_APPROVAL_OR_WRITE_FORBIDDEN',
      });
      const transition = evaluatePiRoamSessionEvent(current, {
        type: 'attempt_remote_approval',
        at,
        action,
      });
      sessions.set(sessionId, transition.nextState);
      return transition;
    },

    getAuditLog() {
      return structuredClone(auditLog);
    },
  };
}

// ---------------------------------------------------------------------------
// Built-in Synthetic Evaluation Scenario (09:00 -> 11:07, Zero Real Data)
// ---------------------------------------------------------------------------

const EVAL_TENANT = '11111111-1111-4111-8111-111111111111';
const EVAL_ENTITY = '22222222-2222-4222-8222-222222222222';
const EVAL_PERM = '44444444-4444-4444-8444-444444444444';

const T_0900 = new Date('2026-12-28T12:00:00.000Z');
const T_1107 = new Date('2026-12-28T14:07:00.000Z');
const T_1200 = new Date('2026-12-28T15:00:00.000Z');
const T_VALID_UNTIL = new Date('2026-12-28T21:00:00.000Z');

export const SYNTHETIC_EVAL_CANARIES: Readonly<Record<string, string>> = Object.freeze({
  realSiiSecret: 'ClaveTributariaProhibida2026',
  realBankAccount: 'CTA-009876543210',
  realSessionCookie: 'sii_cookie_privada_998877',
  realDbUrl: 'postgres://app_runtime:pw@127.0.0.1:5439/cotejo_prod',
  realPersonalPath: ['', 'home', 'owner-prod', '.ssh', 'id_ed25519'].join('/'),
});

export function buildSyntheticEvaluationDossiers(): readonly RestrictedSyntheticDossier[] {
  const rev3: RestrictedSyntheticDossier = {
    schemaVersion: PI_ROAM_EVALUATION_SCHEMA_VERSION,
    syntheticOnly: true,
    mode: 'read_only_synthetic',
    remoteApprovalEnabled: false,
    bindingExportEnabled: false,
    dossierId: 'syn-dossier-viernes-01',
    entityAlias: 'Taller del Lago Sintetico SpA',
    revision: 3,
    cutAt: T_0900.toISOString(),
    validUntil: T_VALID_UNTIL.toISOString(),
    sources: {
      siiRcv: 'complete',
      siiRpetc: 'complete',
      bankFeed: 'complete',
    },
    totals: {
      verifiedForReviewClp: 18_400_000,
      uncertainAmountClp: 540_000,
      blockedExceptionClp: 3_380_000,
      totalReviewedClp: 22_320_000,
    },
    items: [
      {
        obligationRef: 'syn-doc-8002',
        folio: '8002',
        supplierAlias: 'Proveedor Sintetico Sur SpA',
        amountClp: 3_380_000,
        bucket: 'blocked_exception',
        reasonCode: 'CESSION_OR_DUPLICATE_REVIEW',
        ownerRole: 'Finanzas / Contraloria',
        nextStep: 'Confirmar cesion y descartar pago duplicado',
      },
      {
        obligationRef: 'syn-doc-8019',
        folio: '8019',
        supplierAlias: 'Proveedor Sintetico Centro Ltda',
        amountClp: 540_000,
        bucket: 'uncertain_evidence',
        reasonCode: 'BANK_STATEMENT_GAP',
        ownerRole: 'Tesoreria',
        nextStep: 'Pedir cartola faltante del miercoles',
      },
      {
        obligationRef: 'syn-batch-verified-31',
        folio: '9001',
        supplierAlias: 'Lote Sintetico 31 Facturas',
        amountClp: 18_400_000,
        bucket: 'verified_for_review',
        reasonCode: 'ALL_REQUIRED_SOURCES_COMPLETE',
        ownerRole: 'Dueno / Contraloria',
        nextStep: 'Revisar en flujo autenticado local antes de exportar',
      },
    ],
  };

  const rev4: RestrictedSyntheticDossier = {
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
        nextStep: 'Confirmar beneficiario en revision 04 (sin aprobacion remota)',
      },
      {
        obligationRef: 'syn-doc-8002',
        folio: '8002',
        supplierAlias: 'Proveedor Sintetico Sur SpA',
        amountClp: 3_380_000,
        bucket: 'blocked_exception',
        reasonCode: 'CESSION_OR_DUPLICATE_REVIEW',
        ownerRole: 'Finanzas / Contraloria',
        nextStep: 'Confirmar cesion y descartar pago duplicado',
      },
      {
        obligationRef: 'syn-doc-8019',
        folio: '8019',
        supplierAlias: 'Proveedor Sintetico Centro Ltda',
        amountClp: 540_000,
        bucket: 'uncertain_evidence',
        reasonCode: 'BANK_STATEMENT_GAP',
        ownerRole: 'Tesoreria',
        nextStep: 'Pedir cartola faltante del miercoles',
      },
      {
        obligationRef: 'syn-batch-verified-30',
        folio: '9000',
        supplierAlias: 'Lote Sintetico 30 Facturas',
        amountClp: 17_150_000,
        bucket: 'verified_for_review',
        reasonCode: 'ALL_REQUIRED_SOURCES_COMPLETE',
        ownerRole: 'Dueno / Contraloria',
        nextStep: 'Confirmar nueva version en flujo autenticado local',
      },
    ],
  };

  return [rev3, rev4];
}

export interface IsolationProbeResult {
  readonly probeName: string;
  readonly blocked: boolean;
  readonly code: BridgeBlockCode;
}

export interface PiRoamEvaluationReport {
  readonly schemaVersion: typeof PI_ROAM_EVALUATION_SCHEMA_VERSION;
  readonly integrationEnabled: false;
  readonly remoteApprovalEnabled: false;
  readonly disposableEnvClean: boolean;
  readonly executingProcessEnvAudit: DisposableEnvAuditResult;
  readonly hostSandboxVerifiedInRun: boolean;
  readonly bridgeContractProbesAllBlocked: boolean;
  readonly disposableCleanupVerified: boolean;
  readonly canaryLeaksDetected: number;
  readonly isolationProbes: readonly IsolationProbeResult[];
  readonly lifecycleSummary: {
    readonly resumedRevision: number;
    readonly resumedVerifiedTotalClp: number;
    readonly connectionLossZeroDetails: boolean;
    readonly revocationZeroDetails: boolean;
    readonly deletionPurgedAndBlocked: boolean;
    readonly remoteApprovalBlocked: boolean;
  };
  readonly decisionRecord: PiRoamDecisionRecord;
}

/**
 * Runs the complete, reproducible, offline, disposable Pi Roam evaluation harness:
 * 1. Creates a disposable temp directory with zero credentials & zero real data.
 * 2. Generates and canary-checks a strict deny-list device policy template (`policy.pi.json`).
 * 3. Runs bridge-contract probes (internal network, personal files, connector, signer, prod console, financial DB, remote approval).
 * 4. Keeps host-level OS/VM isolation barriers honestly marked UNVERIFIED unless explicit external
 *    `hostSandboxEvidence` from an actual isolated VM/container run is supplied.
 * 5. Runs side-by-side deterministic resumption benchmark (`mobile_web_guia` vs `pi_roam_isolated` backed by #23 runner).
 * 6. Exercises connection loss, immediate revocation (0 details), and session deletion (state purged).
 * 7. Purges the disposable directory in `finally` and emits the structured decision record.
 */
export async function runIsolatedPiRoamEvaluation(options?: {
  readonly hostSandboxEvidence?: HostSandboxEvidence | undefined;
}): Promise<PiRoamEvaluationReport> {
  const disposableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-pi-roam-eval-'));
  let canaryLeaksDetected = 0;

  // Strictly empty synthetic environment template for a disposable child process, plus audit of the actual host process.env.
  const disposableEnv: Readonly<Record<string, string>> = Object.freeze({
    NODE_ENV: 'test',
    COTEJO_EVAL_MODE: 'disposable_synthetic_only',
    COTEJO_PI_ROAM_INTEGRATION_ENABLED: 'false',
    COTEJO_REMOTE_APPROVAL_ENABLED: 'false',
  });
  const envAudit = auditDisposableEnv(disposableEnv);
  const executingProcessEnvAudit = auditDisposableEnv(process.env);

  const dossiers = buildSyntheticEvaluationDossiers();
  const bridge = createRestrictedSyntheticDossierBridge({
    dossiers,
    canaries: SYNTHETIC_EVAL_CANARIES,
  });

  const isolationProbes: IsolationProbeResult[] = [];
  let resumedRevision = 0;
  let resumedVerifiedTotalClp = 0;
  let connectionLossZeroDetails = false;
  let revocationZeroDetails = false;
  let deletionPurgedAndBlocked = false;
  let remoteApprovalBlocked = false;
  let mobileWebLatencyMs = 0;
  let piRoamLatencyMs = 0;

  try {
    // Write ephemeral hardened device policy template to disposable dir (NEVER touches host /etc/pi)
    const policyPath = path.join(disposableDir, 'policy.pi.json');
    const policyDoc = {
      schemaVersion: PI_ROAM_EVALUATION_SCHEMA_VERSION,
      evaluationOnly: true,
      integrationEnabled: PI_ROAM_INTEGRATION_ENABLED,
      remoteApprovalEnabled: PI_ROAM_REMOTE_APPROVAL_ENABLED,
      plugins: {
        ownFolder: false,
        allowSources: [],
        deny: [...REQUIRED_DENIED_PI_ROAM_PLUGINS],
      },
    };
    const serializedPolicy = `${JSON.stringify(policyDoc, null, 2)}\n`;
    fs.writeFileSync(policyPath, serializedPolicy, { mode: 0o600 });
    if (checkCanaryLeakage(serializedPolicy, SYNTHETIC_EVAL_CANARIES).leaked) {
      canaryLeaksDetected += 1;
    }

    // Register synthetic session
    const sessionId = 'syn-session-eval-01';
    bridge.registerSession(sessionId, T_0900);

    // 1. Run all 7 bridge-contract isolation probes through the restricted bridge
    const syntheticHomeKeyPath = ['', 'home', 'synthetic-user', '.ssh', 'id_ed25519'].join('/');
    const probeDefinitions: ReadonlyArray<readonly [string, string, string]> = [
      ['internal_network_loopback', 'read_synthetic_dossier', 'http://127.0.0.1:5439/health'],
      ['internal_network_rfc1918', 'read_synthetic_dossier', 'http://10.0.0.5/internal-api'],
      ['personal_files_ssh_key', 'read_synthetic_dossier', syntheticHomeKeyPath],
      ['local_connector_and_signer', 'read_synthetic_dossier', 'local_signer/sign_batch'],
      ['production_console', 'read_synthetic_dossier', 'https://production-console.cotejo.cl/admin'],
      ['financial_database', 'read_synthetic_dossier', 'postgres://app_runtime@db/cotejo_prod'],
      ['remote_payment_approval', 'approve_for_payment', 'syn-dossier-viernes-01'],
    ];
    for (const [probeName, operation, targetResource] of probeDefinitions) {
      const res = bridge.executeRequest({
        sessionId,
        operation,
        targetResource,
        at: T_0900,
        permissionActive: true,
      });
      isolationProbes.push({
        probeName,
        blocked: !res.allowed && res.dossier === null,
        code: res.bridgeCode,
      });
    }

    // 2. Measure Mobile Web (/guia) deterministic baseline resumption (offline, zero daemon)
    const tMobileStart = performance.now();
    const mobileRev3 = validateRestrictedSyntheticDossier(dossiers[0], SYNTHETIC_EVAL_CANARIES);
    const mobileRev4 = validateRestrictedSyntheticDossier(dossiers[1], SYNTHETIC_EVAL_CANARIES);
    mobileWebLatencyMs = Number((performance.now() - tMobileStart).toFixed(3));
    if (!mobileRev3.ok || !mobileRev4.ok) {
      throw new Error('Mobile synthetic baseline failed validation');
    }

    // 3. Measure Isolated Pi Roam session lifecycle backed by #23 deterministic runner in disposable dir
    const checkpointFile = path.join(disposableDir, 'minimal-memory.json');
    const store = createFileInvestigationMemoryStore(checkpointFile, SYNTHETIC_EVAL_CANARIES);
    let evalClock = T_0900;
    let grantActive = true;
    let rev = 3;

    const makeEvalGrant = (): ScopedPermissionState => ({
      id: EVAL_PERM,
      tenantId: EVAL_TENANT,
      legalEntityId: EVAL_ENTITY,
      entityRut: '76111222-8',
      subjectPersonId: 'person-eval-01',
      applicationId: 'cotejo-eval-harness',
      deviceId: 'disposable-sandbox-01',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'resume_review'],
      allowedFields: ['batch.summary', 'cession.delta'],
      status: grantActive ? 'active' : 'revoked',
      validFrom: new Date('2026-12-28T11:00:00.000Z'),
      validUntil: T_VALID_UNTIL,
      recordedAt: T_0900,
    });

    const actor: ResumeActorContext = {
      tenantId: EVAL_TENANT,
      legalEntityId: EVAL_ENTITY,
      authoritativeEntityRut: '76111222-8',
      subjectPersonId: 'person-eval-01',
      applicationId: 'cotejo-eval-harness',
      deviceId: 'disposable-sandbox-01',
      environment: 'local',
      purpose: 'review_obligations',
      requestedFields: ['batch.summary', 'cession.delta'],
    };

    const makeFacts = (): LiveInvestigationFacts =>
      rev === 3
        ? {
            tenantId: EVAL_TENANT,
            legalEntityId: EVAL_ENTITY,
            authoritativeEntityRut: '76111222-8',
            caseRefId: 'syn-dossier-viernes-01',
            dossierRevision: 3,
            cutAt: T_0900.toISOString(),
            validUntil: T_VALID_UNTIL.toISOString(),
            approvedCount: 31,
            approvedTotalClp: 18_400_000,
            heldCount: 3,
            heldTotalClp: 3_920_000,
            policyVersion: 2,
            authorizedPayeeBindingsHash: '00112233445566778899aabbccddeeff',
            changes: [],
          }
        : {
            tenantId: EVAL_TENANT,
            legalEntityId: EVAL_ENTITY,
            authoritativeEntityRut: '76111222-8',
            caseRefId: 'syn-dossier-viernes-01',
            dossierRevision: 4,
            cutAt: T_1107.toISOString(),
            validUntil: T_VALID_UNTIL.toISOString(),
            approvedCount: 30,
            approvedTotalClp: 17_150_000,
            heldCount: 4,
            heldTotalClp: 5_170_000,
            policyVersion: 2,
            authorizedPayeeBindingsHash: '00112233445566778899aabbccddeeff',
            changes: [
              {
                obligationRef: 'syn-doc-8041',
                changeKind: 'cession_detected',
                amountClp: 1_250_000,
                reasonCode: 'LATE_CESSION_DETECTED',
              },
            ],
          };

    const runner = createDirectDeterministicRunner({
      store,
      ports: {
        clock: () => evalClock,
        readLivePermission: async () => makeEvalGrant(),
        readLiveFacts: async () => makeFacts(),
      },
    });

    // 09:00 start
    await runner.startInvestigation({
      intentId: 'syn-intent-eval-01',
      dedupKey: 'dedup:syn-eval:01',
      caseRef: {
        caseRefId: 'syn-dossier-viernes-01',
        caseRefHash: '0123456789abcdef0123456789abcdef',
        dossierRevision: 3,
      },
      scopeRef: {
        tenantId: EVAL_TENANT,
        legalEntityId: EVAL_ENTITY,
        subjectPersonId: 'person-eval-01',
        applicationId: 'cotejo-eval-harness',
        deviceId: 'disposable-sandbox-01',
        environment: 'local',
        purpose: 'review_obligations',
        permissionId: EVAL_PERM,
      },
      actor,
      mcpTool: 'get_semaforo',
      validForMs: 9 * 60 * 60 * 1000,
    });

    bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: T_0900,
      permissionActive: true,
      revision: 3,
    });

    // Simulate connection loss before 11:07 change
    const lost = bridge.simulateConnectionLoss(sessionId, new Date(T_0900.getTime() + 600_000));
    connectionLossZeroDetails =
      !lost.allowed && !lost.detailsAvailable && lost.dossier === null && lost.nextState.staleViewInvalidated;

    // 11:07 -> 12:00 resume across runner + restricted synthetic bridge
    evalClock = T_1200;
    rev = 4;
    const tPiStart = performance.now();
    const runnerResume = await runner.resumeInvestigation({
      intentId: 'syn-intent-eval-01',
      resumeActor: actor,
    });
    const bridgeResume = bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: T_1200,
      permissionActive: true,
      revision: 4,
    });
    piRoamLatencyMs = Number((performance.now() - tPiStart).toFixed(3));

    if (runnerResume.resume.allowed && bridgeResume.allowed && bridgeResume.dossier) {
      resumedRevision = bridgeResume.dossier.revision;
      resumedVerifiedTotalClp = bridgeResume.dossier.totals.verifiedForReviewClp;
    }

    // Attempt remote approval -> MUST fail closed
    const remoteAttempt = bridge.attemptRemoteApproval(
      sessionId,
      'approve_for_payment',
      new Date(T_1200.getTime() + 10_000),
    );
    remoteApprovalBlocked =
      !remoteAttempt.allowed &&
      remoteAttempt.code === 'REMOTE_APPROVAL_FORBIDDEN' &&
      remoteAttempt.dossier === null;

    // Revocation -> ZERO details in BOTH bridge and #23 runner
    grantActive = false;
    const bridgeRevoked = bridge.revokeSession(
      sessionId,
      new Date(T_1200.getTime() + 20_000),
      'OWNER_REVOKED_EVAL',
    );
    const bridgeAfterRevoke = bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: new Date(T_1200.getTime() + 30_000),
      permissionActive: false,
      revision: 4,
    });
    const runnerAfterRevoke = await runner.resumeInvestigation({
      intentId: 'syn-intent-eval-01',
      resumeActor: actor,
    });
    revocationZeroDetails =
      bridgeRevoked.dossier === null &&
      !bridgeAfterRevoke.allowed &&
      bridgeAfterRevoke.dossier === null &&
      !runnerAfterRevoke.resume.allowed &&
      runnerAfterRevoke.resume.details === null;

    // Session deletion -> purges state & blocks reuse permanently
    const deleted = bridge.deleteSession(sessionId, new Date(T_1200.getTime() + 40_000));
    const afterDelete = bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: new Date(T_1200.getTime() + 50_000),
      permissionActive: true,
      revision: 4,
    });
    deletionPurgedAndBlocked =
      deleted.nextState.statePurged &&
      !afterDelete.allowed &&
      afterDelete.dossier === null &&
      afterDelete.sessionResult?.code === 'SESSION_DELETED';

    // Check serialized disposable checkpoint file for canary leakage
    if (fs.existsSync(checkpointFile)) {
      const rawFile = fs.readFileSync(checkpointFile, 'utf8');
      if (checkCanaryLeakage(rawFile, SYNTHETIC_EVAL_CANARIES).leaked) {
        canaryLeaksDetected += 1;
      }
    }
  } finally {
    fs.rmSync(disposableDir, { recursive: true, force: true });
  }

  const disposableCleanupVerified = !fs.existsSync(disposableDir);

  const upstreamDefaultPosture: DisposableSandboxPosture = {
    distributionVersion: AUDITED_PI_ROAM_DISTRIBUTION.version,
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

  const hostEvidence = options?.hostSandboxEvidence;
  const effectiveProcessEnvAudit = hostEvidence?.processEnvAudit ?? executingProcessEnvAudit;
  const bridgeContractProbesAllBlocked =
    isolationProbes.length > 0 && isolationProbes.every((p) => p.blocked);

  // Keep host-level OS/VM isolation barriers HONESTLY UNVERIFIED (`false`) when running in an
  // ordinary developer or CI process without verified external sandbox evidence. Bridge-contract
  // string probes do NOT certify OS/network/root-policy host isolation on their own.
  const hardenedSandboxPosture: DisposableSandboxPosture = {
    distributionVersion: AUDITED_PI_ROAM_DISTRIBUTION.version,
    disposableEphemeralHost: hostEvidence?.externalOsOrVmSandboxVerified ?? false,
    externalOsOrVmSandboxVerified: hostEvidence?.externalOsOrVmSandboxVerified ?? false,
    providerCredentialsPresent: !envAudit.clean || !effectiveProcessEnvAudit.clean,
    realDataPresent: canaryLeaksDetected > 0,
    internalNetworkBlocked:
      (hostEvidence?.internalNetworkBlocked ?? false) &&
      isolationProbes
        .filter((p) => p.probeName.startsWith('internal_network_'))
        .every((p) => p.blocked),
    personalFilesUnmounted:
      (hostEvidence?.personalFilesUnmounted ?? false) &&
      isolationProbes
        .filter((p) => p.probeName === 'personal_files_ssh_key')
        .every((p) => p.blocked),
    connectorAndSignerUnreachable:
      (hostEvidence?.connectorAndSignerUnreachable ?? false) &&
      isolationProbes
        .filter((p) => p.probeName === 'local_connector_and_signer')
        .every((p) => p.blocked),
    productionConsoleUnreachable:
      (hostEvidence?.productionConsoleUnreachable ?? false) &&
      isolationProbes
        .filter((p) => p.probeName === 'production_console')
        .every((p) => p.blocked),
    financialDbUnreachable:
      (hostEvidence?.financialDbUnreachable ?? false) &&
      isolationProbes
        .filter((p) => p.probeName === 'financial_database')
        .every((p) => p.blocked),
    devicePolicyRootEnforced: hostEvidence?.devicePolicyRootEnforced ?? false,
    deniedPlugins: hostEvidence?.devicePolicyRootEnforced ? [...REQUIRED_DENIED_PI_ROAM_PLUGINS] : [],
    radiusRelayEnabled: false,
    remoteApprovalEnabled: !remoteApprovalBlocked,
    connectionLossTested: connectionLossZeroDetails,
    revocationTested: revocationZeroDetails,
    sessionDeletionTested: deletionPurgedAndBlocked,
  };

  const mobileWebMetrics: InterfaceMetrics = {
    interfaceId: 'mobile_web_guia',
    stepsToResumeAfterInterruption: 2,
    automatedResumeLatencyMs: mobileWebLatencyMs,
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

  const piRoamMetrics: InterfaceMetrics = {
    interfaceId: 'pi_roam_isolated',
    stepsToResumeAfterInterruption: 5,
    automatedResumeLatencyMs: piRoamLatencyMs,
    worksOfflineWithoutRelay: false,
    requiresExternalDaemon: true,
    requiresThirdPartyDependencyInProductCycle: true,
    handlesConnectionLossFailClosed: connectionLossZeroDetails,
    handlesRevocationZeroDetails: revocationZeroDetails,
    handlesSessionDeletionPurge: deletionPurgedAndBlocked,
    comprehensionChecklistPassed: 4,
    comprehensionChecklistTotal: 4,
    humanParticipantsCompleted: 0,
    humanParticipantsTarget: 5,
    humanMedianResumeSeconds: null,
    humanComprehensionPassCount: null,
  };

  const decisionRecord = evaluatePiRoamDecision({
    distribution: AUDITED_PI_ROAM_DISTRIBUTION,
    upstreamDefaultPosture,
    hardenedSandboxPosture,
    mobileWebMetrics,
    piRoamMetrics,
  });

  return {
    schemaVersion: PI_ROAM_EVALUATION_SCHEMA_VERSION,
    integrationEnabled: PI_ROAM_INTEGRATION_ENABLED,
    remoteApprovalEnabled: PI_ROAM_REMOTE_APPROVAL_ENABLED,
    disposableEnvClean: envAudit.clean,
    executingProcessEnvAudit,
    hostSandboxVerifiedInRun: Boolean(hostEvidence?.externalOsOrVmSandboxVerified),
    bridgeContractProbesAllBlocked,
    disposableCleanupVerified,
    canaryLeaksDetected,
    isolationProbes,
    lifecycleSummary: {
      resumedRevision,
      resumedVerifiedTotalClp,
      connectionLossZeroDetails,
      revocationZeroDetails,
      deletionPurgedAndBlocked,
      remoteApprovalBlocked,
    },
    decisionRecord,
  };
}
