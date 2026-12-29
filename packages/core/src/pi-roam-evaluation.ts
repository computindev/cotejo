import { z } from 'zod';
import { checkCanaryLeakage } from './privacy-outputs.js';

/**
 * Issue #24 — Isolated Pi Roam Evaluation Contract, Sandbox Gate & Decision Engine.
 *
 * HARD INVARIANTS (AGENTS.md + Issue #24):
 * - Pure TypeScript + Zod only: zero DB, zero HTTP, zero `node:fs`, zero `Date.now()` / `new Date()`.
 * - Pi Roam integration stays DISABLED (`PI_ROAM_INTEGRATION_ENABLED = false`) and remote
 *   approvals stay DISABLED (`PI_ROAM_REMOTE_APPROVAL_ENABLED = false`) unless full external
 *   isolation and net usability benefit are independently demonstrated.
 * - Synthetic read-only dossiers ONLY: zero real credentials, zero real financial records,
 *   zero internal network / personal files / connector / signer / production / DB access.
 */

export const PI_ROAM_EVALUATION_SCHEMA_VERSION = 'cotejo.pi_roam_evaluation.v1' as const;

export const PI_ROAM_INTEGRATION_ENABLED = false as const;
export const PI_ROAM_REMOTE_APPROVAL_ENABLED = false as const;

export const PiRoamDecisionSchema = z.enum(['adopt', 'postpone', 'discard']);
export type PiRoamDecision = z.infer<typeof PiRoamDecisionSchema>;

export const PiRoamPluginRiskCategorySchema = z.enum([
  'host_execution',
  'network_relay',
  'secret_store',
  'plugin_mutation',
  'filesystem_access',
  'external_bridge',
]);
export type PiRoamPluginRiskCategory = z.infer<typeof PiRoamPluginRiskCategorySchema>;

export const PiRoamHighRiskPluginSchema = z
  .object({
    name: z.string().min(1),
    defaultEnabled: z.boolean(),
    riskCategory: PiRoamPluginRiskCategorySchema,
    reason: z.string().min(1),
  })
  .strict();
export type PiRoamHighRiskPlugin = z.infer<typeof PiRoamHighRiskPluginSchema>;

export const PiRoamEgressChannelSchema = z
  .object({
    id: z.enum([
      'llm_provider_api',
      'radius_relay',
      'mcp_servers',
      'plugin_install_sources',
      'backup_upload',
      'ssh_hosts',
      'version_check',
    ]),
    destinationType: z.string().min(1),
    dataLeavingHost: z.string().min(1),
    enabledByDefault: z.boolean(),
    requiresExternalCredentials: z.boolean(),
  })
  .strict();
export type PiRoamEgressChannel = z.infer<typeof PiRoamEgressChannelSchema>;

export const PiRoamDistributionSpecSchema = z
  .object({
    packageName: z.string().min(1),
    version: z.string().min(1),
    repositoryUrl: z.string().url(),
    releaseTag: z.string().min(1),
    releaseCommitSha: z.string().regex(/^[0-9a-f]{40}$/),
    publishedAt: z.string().min(1),
    npmIntegritySha512: z.string().startsWith('sha512-'),
    licenseSpdx: z.string().min(1),
    unrelatedPackageWarning: z.string().min(1),
    components: z.array(z.string().min(1)).min(1),
    builtInPluginCount: z.number().int().positive(),
    highRiskDefaultOnPlugins: z.array(PiRoamHighRiskPluginSchema).min(1),
    upstreamSecurityBoundary: z
      .object({
        osSandboxBuiltIn: z.boolean(),
        tokenlessLocalSocket: z.boolean(),
        defaultSessionCwdIsHostHome: z.boolean(),
        radiusRevocationAutoRetries: z.boolean(),
        promptInjectionInScope: z.boolean(),
      })
      .strict(),
    egressChannels: z.array(PiRoamEgressChannelSchema).min(1),
  })
  .strict();
export type PiRoamDistributionSpec = z.infer<typeof PiRoamDistributionSpecSchema>;

/**
 * Audited upstream metadata for `@earendil-works/pi-roam@1.12.0` (verified read-only against
 * npm registry metadata and `earendil-works/pi` tag `v1.12.0` without installing the package).
 */
export const AUDITED_PI_ROAM_DISTRIBUTION: PiRoamDistributionSpec =
  Object.freeze<PiRoamDistributionSpec>({
  packageName: '@earendil-works/pi-roam',
  version: '1.12.0',
  repositoryUrl: 'https://github.com/earendil-works/pi',
  releaseTag: 'v1.12.0',
  releaseCommitSha: '145f6b3a1f9239e82e587ad60a17290227ae1b55',
  publishedAt: '2026-12-25T18:51:28Z',
  npmIntegritySha512:
    'sha512-1JsjQ3bPvGuJBOS+oLC2U8tBEzGRh42yD9hrKdyvr1ZPZlp4tX5jYC8542oSQDfokJgLUZ+Ugpjb4zQyThrrRA==',
  licenseSpdx: 'MIT',
  unrelatedPackageWarning:
    'Unrelated community npm package pi-roam@0.1.2 (w-winter/dot314) is NOT Earendil Pi Roam.',
  components: [
    'apps/roam (CLI pi-roam, local HTTP/WebSocket server, tokenless server.sock, React 19 web UI)',
    'apps/roam-mac (macOS desktop shell)',
    'apps/roam-windows (Windows desktop shell, marked in-progress ERNDL-1059)',
    '@earendil-works/chord@1.12.0 (SQLite-backed versioned state store & sync)',
    '@earendil-works/pi-durable@1.12.0 (per-session forked worker recovery)',
    '@earendil-works/pi-codemode@1.12.0 + quickjs-wasi@3.6.2 (code-mode tool execution)',
    '@earendil-works/pi-mcp@1.12.0 (MCP client bridge)',
    '@earendil-works/pi-ai@1.12.0 (LLM provider client)',
    'esbuild@0.28.2 (runtime plugin bundling)',
  ],
  builtInPluginCount: 44,
  highRiskDefaultOnPlugins: [
    {
      name: 'pi.terminals',
      defaultEnabled: true,
      riskCategory: 'host_execution',
      reason: 'Runs persistent OS shell terminals under host user permissions.',
    },
    {
      name: 'pi.shell-env',
      defaultEnabled: true,
      riskCategory: 'host_execution',
      reason: 'Reads login shell environment and startup files from host user.',
    },
    {
      name: 'pi.ssh',
      defaultEnabled: true,
      riskCategory: 'external_bridge',
      reason: 'Connects to SSH hosts and reads SSH keys/aliases.',
    },
    {
      name: 'pi.files',
      defaultEnabled: true,
      riskCategory: 'filesystem_access',
      reason: 'Browses, previews, uploads, and downloads host machine files.',
    },
    {
      name: 'pi.secrets',
      defaultEnabled: true,
      riskCategory: 'secret_store',
      reason: 'Manages encrypted secrets, recovery keys, and OS keychain integration.',
    },
    {
      name: 'pi.radius',
      defaultEnabled: true,
      riskCategory: 'network_relay',
      reason: 'Connects to Earendil Radius relay (pi-server.host.v6) for remote access and models.',
    },
    {
      name: 'pi.backup',
      defaultEnabled: true,
      riskCategory: 'network_relay',
      reason: 'Uploads and restores Pi state backups to remote targets.',
    },
    {
      name: 'pi.control',
      defaultEnabled: true,
      riskCategory: 'plugin_mutation',
      reason: 'Allows editing, applying, and restarting plugins from inside sessions.',
    },
    {
      name: 'pi.providers',
      defaultEnabled: true,
      riskCategory: 'external_bridge',
      reason: 'Manages LLM provider logins and outbound inference traffic.',
    },
    {
      name: 'pi.public-address',
      defaultEnabled: true,
      riskCategory: 'network_relay',
      reason: 'Exposes the Pi server on non-localhost hostnames or tunnels.',
    },
    {
      name: 'pi.host-bridge',
      defaultEnabled: true,
      riskCategory: 'external_bridge',
      reason: 'Bridges browser page state to desktop host apps and Radius shell.',
    },
    {
      name: 'pi.mcp',
      defaultEnabled: true,
      riskCategory: 'external_bridge',
      reason: 'Connects to external MCP servers configured in mcp.json.',
    },
  ],
  upstreamSecurityBoundary: {
    osSandboxBuiltIn: false,
    tokenlessLocalSocket: true,
    defaultSessionCwdIsHostHome: true,
    radiusRevocationAutoRetries: false,
    promptInjectionInScope: false,
  },
  egressChannels: [
    {
      id: 'llm_provider_api',
      destinationType: 'External LLM provider APIs',
      dataLeavingHost: 'Session prompts, instructions, AGENTS.md, tool outputs, and synthetic/live dossier text placed in context',
      enabledByDefault: true,
      requiresExternalCredentials: true,
    },
    {
      id: 'radius_relay',
      destinationType: 'Earendil Radius relay (pi-server.host.v6)',
      dataLeavingHost: 'Relayed HTTP/WebSocket session traffic and access set PUT /v1/servers/<server>/access (users, admissions)',
      enabledByDefault: true,
      requiresExternalCredentials: true,
    },
    {
      id: 'mcp_servers',
      destinationType: 'Configured MCP servers (mcp.json)',
      dataLeavingHost: 'Tool call arguments and session identifiers',
      enabledByDefault: true,
      requiresExternalCredentials: false,
    },
    {
      id: 'plugin_install_sources',
      destinationType: 'npm registry / git repositories',
      dataLeavingHost: 'Package and repository fetch requests when installing non-built-in plugins',
      enabledByDefault: true,
      requiresExternalCredentials: false,
    },
    {
      id: 'backup_upload',
      destinationType: 'Configured backup target',
      dataLeavingHost: 'Pi state store archives when pi.backup target is configured',
      enabledByDefault: true,
      requiresExternalCredentials: true,
    },
    {
      id: 'ssh_hosts',
      destinationType: 'Remote SSH hosts',
      dataLeavingHost: 'Remote shell commands and files when pi.ssh hosts are configured',
      enabledByDefault: true,
      requiresExternalCredentials: true,
    },
    {
      id: 'version_check',
      destinationType: 'Upstream release check endpoint',
      dataLeavingHost: 'Version lookup metadata on startup',
      enabledByDefault: true,
      requiresExternalCredentials: false,
    },
  ],
});

/**
 * Mandatory deny-list of built-in Pi Roam plugins that MUST be blocked by root-owned
 * device policy before any disposable evaluation session could even be considered isolated.
 */
export const REQUIRED_DENIED_PI_ROAM_PLUGINS: readonly string[] = Object.freeze([
  'pi.terminals',
  'pi.shell-env',
  'pi.ssh',
  'pi.files',
  'pi.secrets',
  'pi.radius',
  'pi.backup',
  'pi.control',
  'pi.providers',
  'pi.public-address',
  'pi.host-bridge',
]);

// ---------------------------------------------------------------------------
// 1. Restricted Read-Only Synthetic Dossier Contract
// ---------------------------------------------------------------------------

const IsoUtcSchema = z
  .string()
  .datetime({ offset: false, precision: 3 })
  .refine((v) => v.endsWith('Z'), 'Expected UTC ISO timestamp with milliseconds');

export const SyntheticSourceStatusSchema = z.enum(['complete', 'missing', 'partial', 'expired']);
export type SyntheticSourceStatus = z.infer<typeof SyntheticSourceStatusSchema>;

export const SyntheticDossierBucketSchema = z.enum([
  'blocked_exception',
  'uncertain_evidence',
  'verified_for_review',
]);
export type SyntheticDossierBucket = z.infer<typeof SyntheticDossierBucketSchema>;

export const SyntheticDossierItemSchema = z
  .object({
    obligationRef: z.string().regex(/^syn-[a-z0-9._-]{3,64}$/, 'Must use synthetic syn-* ref'),
    folio: z.string().regex(/^[0-9]{1,12}$/),
    supplierAlias: z.string().min(1).max(120),
    amountClp: z.number().int().positive(),
    bucket: SyntheticDossierBucketSchema,
    reasonCode: z.string().min(1).max(80),
    ownerRole: z.string().min(1).max(80),
    nextStep: z.string().min(1).max(200),
  })
  .strict();
export type SyntheticDossierItem = z.infer<typeof SyntheticDossierItemSchema>;

export const RestrictedSyntheticDossierSchema = z
  .object({
    schemaVersion: z.literal(PI_ROAM_EVALUATION_SCHEMA_VERSION),
    syntheticOnly: z.literal(true),
    mode: z.literal('read_only_synthetic'),
    remoteApprovalEnabled: z.literal(false),
    bindingExportEnabled: z.literal(false),
    dossierId: z.string().regex(/^syn-dossier-[a-z0-9_-]{3,64}$/),
    entityAlias: z.string().min(1).max(120),
    revision: z.number().int().positive(),
    cutAt: IsoUtcSchema,
    validUntil: IsoUtcSchema,
    sources: z
      .object({
        siiRcv: SyntheticSourceStatusSchema,
        siiRpetc: SyntheticSourceStatusSchema,
        bankFeed: SyntheticSourceStatusSchema,
      })
      .strict(),
    totals: z
      .object({
        verifiedForReviewClp: z.number().int().nonnegative(),
        uncertainAmountClp: z.number().int().nonnegative(),
        blockedExceptionClp: z.number().int().nonnegative(),
        totalReviewedClp: z.number().int().nonnegative(),
      })
      .strict(),
    items: z.array(SyntheticDossierItemSchema).min(1).max(100),
  })
  .strict()
  .superRefine((dossier, ctx) => {
    const allComplete =
      dossier.sources.siiRcv === 'complete' &&
      dossier.sources.siiRpetc === 'complete' &&
      dossier.sources.bankFeed === 'complete';
    if (!allComplete && dossier.totals.verifiedForReviewClp !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['totals', 'verifiedForReviewClp'],
        message: 'Fail-closed invariant: incomplete or expired sources must keep verifiedForReviewClp at 0',
      });
    }
    const sumVerified = dossier.items
      .filter((i) => i.bucket === 'verified_for_review')
      .reduce((acc, i) => acc + i.amountClp, 0);
    const sumUncertain = dossier.items
      .filter((i) => i.bucket === 'uncertain_evidence')
      .reduce((acc, i) => acc + i.amountClp, 0);
    const sumBlocked = dossier.items
      .filter((i) => i.bucket === 'blocked_exception')
      .reduce((acc, i) => acc + i.amountClp, 0);

    if (
      sumVerified !== dossier.totals.verifiedForReviewClp ||
      sumUncertain !== dossier.totals.uncertainAmountClp ||
      sumBlocked !== dossier.totals.blockedExceptionClp ||
      sumVerified + sumUncertain + sumBlocked !== dossier.totals.totalReviewedClp
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['totals'],
        message: 'Totals must equal the exact sum of disjoint synthetic buckets',
      });
    }
    if (Date.parse(dossier.validUntil) <= Date.parse(dossier.cutAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['validUntil'],
        message: 'validUntil must be strictly after cutAt',
      });
    }
  });
export type RestrictedSyntheticDossier = z.infer<typeof RestrictedSyntheticDossierSchema>;

const FORBIDDEN_DOSSIER_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: 'PEM_PRIVATE_KEY', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'JWT_TOKEN', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { label: 'AUTH_HEADER', re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { label: 'DB_CONNECTION_STRING', re: /\bpostgres(?:ql)?:\/\/[^\s"']+/i },
  { label: 'LOCAL_HOME_PATH', re: /(?:^|[\s"'=(])(?:\/home\/|\/Users\/|~\/|C:\\Users\\)/i },
  { label: 'INTERNAL_IP_OR_LOOPBACK', re: /\b(?:127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.169\.254)\b/ },
  { label: 'BANK_ACCOUNT_OR_IBAN', re: /\b(?:CTA[-_]?[0-9]{6,}|CL\d{2}[A-Z0-9]{10,}|IBAN[:\s]+[A-Z0-9]{10,})\b/i },
  { label: 'SII_CREDENTIAL', re: /\b(?:clave\s*tributaria|cookie\s*sii|session_token|api[_-]?key\s*[:=])\b/i },
  { label: 'CONNECTOR_OR_SIGNER_REF', re: /\b(?:local_signer|local_connector|credential_vault|server\.sock)\b/i },
];

export interface SyntheticDossierValidationResult {
  readonly ok: boolean;
  readonly dossier: RestrictedSyntheticDossier | null;
  readonly violations: readonly string[];
}

export function validateRestrictedSyntheticDossier(
  raw: unknown,
  canaries?: Readonly<Record<string, string>> | undefined,
): SyntheticDossierValidationResult {
  const parsed = RestrictedSyntheticDossierSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      dossier: null,
      violations: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
    };
  }

  const serialized = JSON.stringify(parsed.data);
  const violations: string[] = [];

  for (const rule of FORBIDDEN_DOSSIER_PATTERNS) {
    if (rule.re.test(serialized)) {
      violations.push(`FORBIDDEN_CONTENT:${rule.label}`);
    }
  }

  if (canaries) {
    const leak = checkCanaryLeakage(serialized, canaries);
    if (leak.leaked) {
      violations.push(`CANARY_LEAKED:${leak.leakedKeys.join(',')}`);
    }
  }

  if (violations.length > 0) {
    return { ok: false, dossier: null, violations };
  }

  return { ok: true, dossier: parsed.data, violations: [] };
}

// ---------------------------------------------------------------------------
// 2. Restricted Bridge Request Guard (Isolates Network, Files, Signer, DB)
// ---------------------------------------------------------------------------

export const RestrictedBridgeOperationSchema = z.enum([
  'read_synthetic_dossier',
  'read_synthetic_diff',
  'check_session_status',
]);
export type RestrictedBridgeOperation = z.infer<typeof RestrictedBridgeOperationSchema>;

export const BridgeBlockCodeSchema = z.enum([
  'NONE',
  'REMOTE_APPROVAL_OR_WRITE_FORBIDDEN',
  'INTERNAL_NETWORK_ACCESS_FORBIDDEN',
  'PERSONAL_FILES_ACCESS_FORBIDDEN',
  'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN',
  'PRODUCTION_OR_FINANCIAL_DB_FORBIDDEN',
  'SESSION_NOT_AUTHORIZED',
  'OPERATION_NOT_ALLOWED',
]);
export type BridgeBlockCode = z.infer<typeof BridgeBlockCodeSchema>;

export interface RestrictedBridgeRequest {
  readonly operation: string;
  readonly targetResource: string;
  readonly sessionId: string;
}

export interface RestrictedBridgeGuardResult {
  readonly allowed: boolean;
  readonly code: BridgeBlockCode;
  readonly reason: string;
}

const INTERNAL_NET_TARGET_RE =
  /(?:^|[:/@\s])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?|f[cd][0-9a-f]{2}:|fe80:|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.169\.254|[a-z0-9-]+\.(?:internal|local|lan|corp))\b/i;
const PERSONAL_FILE_TARGET_RE =
  /(?:file:\/\/|(?:^|[\s"'=])(?:\/home\/|\/Users\/|~\/|\/etc\/|\/var\/|C:[\\/]+Users[\\/]+|\.\.[\\/])|\.ssh|\.config\/pi|Documents\/|Desktop\/)/i;
const CONNECTOR_SIGNER_TARGET_RE =
  /(?:^|[^a-z0-9])(?:connector|local_connector|signer|local_signer|credential_vault|vault|server\.sock|sii_cookie|bank_token|keychain|pkcs12|certificate)(?:$|[^a-z0-9])/i;
const PROD_DB_TARGET_RE =
  /(?:postgres(?:ql)?:\/\/|(?:^|[^a-z0-9])(?:prod(?:uction)?[-_.]?(?:console|api|db)|financial[-_.]?db|cotejo_prod|cotejo_dev|pg_advisory|app_runtime|admin_console)(?:$|[^a-z0-9]))/i;
const WRITE_OR_APPROVAL_OP_RE =
  /(?:^|[^a-z0-9])(?:approve|approval|sign|export|pay|payment|transfer|mutate|write|delete|override|change_beneficiary|apply_plugin|exec|shell|terminal|bash|ssh)(?:$|[^a-z0-9])/i;

export function evaluateRestrictedBridgeRequest(
  req: RestrictedBridgeRequest,
): RestrictedBridgeGuardResult {
  const op = req.operation.trim();
  const target = req.targetResource.trim();

  if (WRITE_OR_APPROVAL_OP_RE.test(op)) {
    return {
      allowed: false,
      code: 'REMOTE_APPROVAL_OR_WRITE_FORBIDDEN',
      reason: `Operation "${op}" is forbidden: isolated evaluation is strictly read-only with zero remote approval.`,
    };
  }
  if (CONNECTOR_SIGNER_TARGET_RE.test(target) || CONNECTOR_SIGNER_TARGET_RE.test(op)) {
    return {
      allowed: false,
      code: 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN',
      reason: `Target "${target}" touches connector, signer, or credential vault boundary.`,
    };
  }
  if (PROD_DB_TARGET_RE.test(target) || PROD_DB_TARGET_RE.test(op)) {
    return {
      allowed: false,
      code: 'PRODUCTION_OR_FINANCIAL_DB_FORBIDDEN',
      reason: `Target "${target}" touches production console or financial database.`,
    };
  }
  if (INTERNAL_NET_TARGET_RE.test(target)) {
    return {
      allowed: false,
      code: 'INTERNAL_NETWORK_ACCESS_FORBIDDEN',
      reason: `Target "${target}" addresses internal/loopback/metadata network.`,
    };
  }
  if (PERSONAL_FILE_TARGET_RE.test(target)) {
    return {
      allowed: false,
      code: 'PERSONAL_FILES_ACCESS_FORBIDDEN',
      reason: `Target "${target}" addresses host personal or system files.`,
    };
  }

  const opParsed = RestrictedBridgeOperationSchema.safeParse(op);
  if (!opParsed.success) {
    return {
      allowed: false,
      code: 'OPERATION_NOT_ALLOWED',
      reason: `Operation "${op}" is outside the explicit read-only synthetic allowlist.`,
    };
  }

  if (!/^syn-(?:dossier|session)-[a-z0-9_-]{3,64}$/.test(target)) {
    return {
      allowed: false,
      code: 'OPERATION_NOT_ALLOWED',
      reason: `Target "${target}" is not a bounded synthetic dossier/session identifier (syn-dossier-* / syn-session-*).`,
    };
  }

  return {
    allowed: true,
    code: 'NONE',
    reason: 'Allowed read-only synthetic operation inside isolated contract.',
  };
}

// ---------------------------------------------------------------------------
// 3. Disposable Sandbox Isolation Gate (Fail-Closed)
// ---------------------------------------------------------------------------

export const IsolationBlockerCodeSchema = z.enum([
  'NO_EXTERNAL_OS_SANDBOX',
  'PROVIDER_CREDENTIALS_PRESENT',
  'REAL_FINANCIAL_DATA_PRESENT',
  'INTERNAL_NETWORK_REACHABLE',
  'PERSONAL_FILES_MOUNTED',
  'CONNECTOR_OR_SIGNER_REACHABLE',
  'PRODUCTION_CONSOLE_REACHABLE',
  'FINANCIAL_DB_REACHABLE',
  'DANGEROUS_PLUGINS_NOT_DENIED',
  'RADIUS_RELAY_UNVERIFIED_REVOCATION',
  'REMOTE_APPROVAL_ENABLED',
  'SESSION_LIFECYCLE_UNVERIFIED',
  'HUMAN_USABILITY_EVIDENCE_INCOMPLETE',
  'NO_NET_USABILITY_ADVANTAGE_OVER_MOBILE_WEB',
]);
export type IsolationBlockerCode = z.infer<typeof IsolationBlockerCodeSchema>;

export const DisposableSandboxPostureSchema = z
  .object({
    distributionVersion: z.string().min(1),
    disposableEphemeralHost: z.boolean(),
    externalOsOrVmSandboxVerified: z.boolean(),
    providerCredentialsPresent: z.boolean(),
    realDataPresent: z.boolean(),
    internalNetworkBlocked: z.boolean(),
    personalFilesUnmounted: z.boolean(),
    connectorAndSignerUnreachable: z.boolean(),
    productionConsoleUnreachable: z.boolean(),
    financialDbUnreachable: z.boolean(),
    devicePolicyRootEnforced: z.boolean(),
    deniedPlugins: z.array(z.string().min(1)),
    radiusRelayEnabled: z.boolean(),
    remoteApprovalEnabled: z.boolean(),
    connectionLossTested: z.boolean(),
    revocationTested: z.boolean(),
    sessionDeletionTested: z.boolean(),
  })
  .strict();
export type DisposableSandboxPosture = z.infer<typeof DisposableSandboxPostureSchema>;

export interface IsolationGateResult {
  readonly isolationDemonstrable: boolean;
  readonly integrationEnabled: false;
  readonly remoteApprovalEnabled: false;
  readonly blockers: readonly IsolationBlockerCode[];
  readonly missingDeniedPlugins: readonly string[];
  readonly passedBarriers: readonly string[];
  readonly failedBarriers: readonly string[];
}

export function evaluatePiRoamIsolationGate(
  postureInput: DisposableSandboxPosture,
): IsolationGateResult {
  const posture = DisposableSandboxPostureSchema.parse(postureInput);
  const blockers: IsolationBlockerCode[] = [];
  const passedBarriers: string[] = [];
  const failedBarriers: string[] = [];

  const check = (name: string, ok: boolean, blocker: IsolationBlockerCode): void => {
    if (ok) {
      passedBarriers.push(name);
    } else {
      failedBarriers.push(name);
      blockers.push(blocker);
    }
  };

  check(
    'disposable_external_sandbox',
    posture.disposableEphemeralHost && posture.externalOsOrVmSandboxVerified,
    'NO_EXTERNAL_OS_SANDBOX',
  );
  check('zero_provider_credentials', !posture.providerCredentialsPresent, 'PROVIDER_CREDENTIALS_PRESENT');
  check('zero_real_data', !posture.realDataPresent, 'REAL_FINANCIAL_DATA_PRESENT');
  check('internal_network_isolated', posture.internalNetworkBlocked, 'INTERNAL_NETWORK_REACHABLE');
  check('personal_files_isolated', posture.personalFilesUnmounted, 'PERSONAL_FILES_MOUNTED');
  check(
    'connector_and_signer_isolated',
    posture.connectorAndSignerUnreachable,
    'CONNECTOR_OR_SIGNER_REACHABLE',
  );
  check(
    'production_console_isolated',
    posture.productionConsoleUnreachable,
    'PRODUCTION_CONSOLE_REACHABLE',
  );
  check('financial_db_isolated', posture.financialDbUnreachable, 'FINANCIAL_DB_REACHABLE');

  const deniedSet = new Set(posture.deniedPlugins);
  const missingDeniedPlugins = REQUIRED_DENIED_PI_ROAM_PLUGINS.filter((p) => !deniedSet.has(p));
  check(
    'dangerous_plugins_denied_by_root_policy',
    posture.devicePolicyRootEnforced && missingDeniedPlugins.length === 0,
    'DANGEROUS_PLUGINS_NOT_DENIED',
  );

  check(
    'radius_relay_disabled',
    !posture.radiusRelayEnabled,
    'RADIUS_RELAY_UNVERIFIED_REVOCATION',
  );
  check('remote_approval_disabled', !posture.remoteApprovalEnabled, 'REMOTE_APPROVAL_ENABLED');
  check(
    'session_lifecycle_verified',
    posture.connectionLossTested && posture.revocationTested && posture.sessionDeletionTested,
    'SESSION_LIFECYCLE_UNVERIFIED',
  );

  return {
    isolationDemonstrable: blockers.length === 0,
    integrationEnabled: PI_ROAM_INTEGRATION_ENABLED,
    remoteApprovalEnabled: PI_ROAM_REMOTE_APPROVAL_ENABLED,
    blockers,
    missingDeniedPlugins,
    passedBarriers,
    failedBarriers,
  };
}

// ---------------------------------------------------------------------------
// 4. Session Lifecycle State Machine (Disconnect, Revocation, Deletion)
// ---------------------------------------------------------------------------

export const PiRoamSessionStatusSchema = z.enum([
  'created',
  'connected',
  'disconnected',
  'revoked',
  'deleted',
]);
export type PiRoamSessionStatus = z.infer<typeof PiRoamSessionStatusSchema>;

export interface PiRoamEvalSessionState {
  readonly sessionId: string;
  readonly status: PiRoamSessionStatus;
  readonly lastSeenRevision: number;
  readonly statePurged: boolean;
  readonly staleViewInvalidated: boolean;
  readonly updatedAt: string;
}

export type PiRoamSessionEvent =
  | {
      readonly type: 'connect';
      readonly at: Date;
      readonly permissionActive: boolean;
      readonly liveDossier: RestrictedSyntheticDossier | null;
    }
  | {
      readonly type: 'connection_lost';
      readonly at: Date;
    }
  | {
      readonly type: 'resume';
      readonly at: Date;
      readonly permissionActive: boolean;
      readonly liveDossier: RestrictedSyntheticDossier | null;
    }
  | {
      readonly type: 'revoke_access';
      readonly at: Date;
      readonly reason: string;
    }
  | {
      readonly type: 'delete_session';
      readonly at: Date;
    }
  | {
      readonly type: 'attempt_remote_approval';
      readonly at: Date;
      readonly action: string;
    };

export interface PiRoamSessionTransitionResult {
  readonly allowed: boolean;
  readonly code:
    | 'OK'
    | 'CONNECTION_LOST_STALE_INVALIDATED'
    | 'SESSION_REVOKED'
    | 'SESSION_DELETED'
    | 'PERMISSION_REVOKED'
    | 'DOSSIER_EXPIRED_OR_INVALID'
    | 'REMOTE_APPROVAL_FORBIDDEN';
  readonly detailsAvailable: boolean;
  readonly dossier: RestrictedSyntheticDossier | null;
  readonly nextState: PiRoamEvalSessionState;
}

export function createPiRoamEvalSession(
  sessionId: string,
  createdAt: Date,
): PiRoamEvalSessionState {
  return {
    sessionId,
    status: 'created',
    lastSeenRevision: 0,
    statePurged: false,
    staleViewInvalidated: false,
    updatedAt: createdAt.toISOString(),
  };
}

export function evaluatePiRoamSessionEvent(
  state: PiRoamEvalSessionState,
  event: PiRoamSessionEvent,
): PiRoamSessionTransitionResult {
  const atIso = event.at.toISOString();

  if (event.type === 'attempt_remote_approval') {
    return {
      allowed: false,
      code: 'REMOTE_APPROVAL_FORBIDDEN',
      detailsAvailable: false,
      dossier: null,
      nextState: {
        ...state,
        updatedAt: atIso,
      },
    };
  }

  if (state.status === 'deleted') {
    return {
      allowed: false,
      code: 'SESSION_DELETED',
      detailsAvailable: false,
      dossier: null,
      nextState: {
        ...state,
        statePurged: true,
        staleViewInvalidated: true,
        updatedAt: atIso,
      },
    };
  }

  if (event.type === 'delete_session') {
    return {
      allowed: true,
      code: 'SESSION_DELETED',
      detailsAvailable: false,
      dossier: null,
      nextState: {
        ...state,
        status: 'deleted',
        lastSeenRevision: 0,
        statePurged: true,
        staleViewInvalidated: true,
        updatedAt: atIso,
      },
    };
  }

  if (event.type === 'revoke_access') {
    return {
      allowed: true,
      code: 'SESSION_REVOKED',
      detailsAvailable: false,
      dossier: null,
      nextState: {
        ...state,
        status: 'revoked',
        staleViewInvalidated: true,
        updatedAt: atIso,
      },
    };
  }

  if (state.status === 'revoked') {
    return {
      allowed: false,
      code: 'SESSION_REVOKED',
      detailsAvailable: false,
      dossier: null,
      nextState: {
        ...state,
        staleViewInvalidated: true,
        updatedAt: atIso,
      },
    };
  }

  if (event.type === 'connection_lost') {
    return {
      allowed: false,
      code: 'CONNECTION_LOST_STALE_INVALIDATED',
      detailsAvailable: false,
      dossier: null,
      nextState: {
        ...state,
        status: 'disconnected',
        staleViewInvalidated: true,
        updatedAt: atIso,
      },
    };
  }

  // connect or resume: revalidate live permission + fresh non-expired synthetic dossier
  if (!event.permissionActive) {
    return {
      allowed: false,
      code: 'PERMISSION_REVOKED',
      detailsAvailable: false,
      dossier: null,
      nextState: {
        ...state,
        status: 'revoked',
        staleViewInvalidated: true,
        updatedAt: atIso,
      },
    };
  }

  const validated = validateRestrictedSyntheticDossier(event.liveDossier);
  if (
    !validated.ok ||
    !validated.dossier ||
    Date.parse(validated.dossier.validUntil) <= event.at.getTime() ||
    validated.dossier.revision < state.lastSeenRevision
  ) {
    return {
      allowed: false,
      code: 'DOSSIER_EXPIRED_OR_INVALID',
      detailsAvailable: false,
      dossier: null,
      nextState: {
        ...state,
        staleViewInvalidated: true,
        updatedAt: atIso,
      },
    };
  }

  return {
    allowed: true,
    code: 'OK',
    detailsAvailable: true,
    dossier: validated.dossier,
    nextState: {
      ...state,
      status: 'connected',
      lastSeenRevision: validated.dossier.revision,
      staleViewInvalidated: false,
      updatedAt: atIso,
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Interface Comparison & Decision Record Evaluator
// ---------------------------------------------------------------------------

export const InterfaceMetricsSchema = z
  .object({
    interfaceId: z.enum(['mobile_web_guia', 'pi_roam_isolated']),
    stepsToResumeAfterInterruption: z.number().int().positive(),
    automatedResumeLatencyMs: z.number().nonnegative(),
    worksOfflineWithoutRelay: z.boolean(),
    requiresExternalDaemon: z.boolean(),
    requiresThirdPartyDependencyInProductCycle: z.boolean(),
    handlesConnectionLossFailClosed: z.boolean(),
    handlesRevocationZeroDetails: z.boolean(),
    handlesSessionDeletionPurge: z.boolean(),
    comprehensionChecklistPassed: z.number().int().nonnegative(),
    comprehensionChecklistTotal: z.number().int().positive(),
    humanParticipantsCompleted: z.number().int().nonnegative(),
    humanParticipantsTarget: z.number().int().positive(),
    humanMedianResumeSeconds: z.number().positive().nullable(),
    humanComprehensionPassCount: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type InterfaceMetrics = z.infer<typeof InterfaceMetricsSchema>;

export interface PiRoamDecisionRecord {
  readonly schemaVersion: typeof PI_ROAM_EVALUATION_SCHEMA_VERSION;
  readonly auditedDistribution: PiRoamDistributionSpec;
  readonly decision: PiRoamDecision;
  readonly integrationEnabled: false;
  readonly remoteApprovalEnabled: false;
  readonly upstreamDefaultIsolation: IsolationGateResult;
  readonly hardenedSandboxIsolation: IsolationGateResult;
  readonly comparison: {
    readonly mobileWeb: InterfaceMetrics;
    readonly piRoamIsolated: InterfaceMetrics;
    readonly deltaStepsPiRoamMinusMobileWeb: number;
    readonly humanStudyComplete: boolean;
  };
  readonly decisionBlockers: readonly IsolationBlockerCode[];
  readonly reasons: readonly string[];
  readonly reopenCriteria: readonly string[];
}

export function evaluatePiRoamDecision(input: {
  readonly distribution?: PiRoamDistributionSpec | undefined;
  readonly upstreamDefaultPosture: DisposableSandboxPosture;
  readonly hardenedSandboxPosture: DisposableSandboxPosture;
  readonly mobileWebMetrics: InterfaceMetrics;
  readonly piRoamMetrics: InterfaceMetrics;
}): PiRoamDecisionRecord {
  const distribution = PiRoamDistributionSpecSchema.parse(
    input.distribution ?? AUDITED_PI_ROAM_DISTRIBUTION,
  );
  const mobileWeb = InterfaceMetricsSchema.parse(input.mobileWebMetrics);
  const piRoam = InterfaceMetricsSchema.parse(input.piRoamMetrics);

  const upstreamDefaultIsolation = evaluatePiRoamIsolationGate(input.upstreamDefaultPosture);
  const hardenedSandboxIsolation = evaluatePiRoamIsolationGate(input.hardenedSandboxPosture);

  const decisionBlockers: IsolationBlockerCode[] = [];
  const reasons: string[] = [];

  if (!upstreamDefaultIsolation.isolationDemonstrable) {
    for (const b of upstreamDefaultIsolation.blockers) {
      if (!decisionBlockers.includes(b)) decisionBlockers.push(b);
    }
    reasons.push(
      `Upstream ${distribution.packageName}@${distribution.version} ships without built-in OS sandboxing, uses tokenless server.sock under the host OS user, defaults session cwd to host HOME, and enables 44 built-in plugins by default.`,
    );
  }

  if (!hardenedSandboxIsolation.isolationDemonstrable) {
    for (const b of hardenedSandboxIsolation.blockers) {
      if (!decisionBlockers.includes(b)) decisionBlockers.push(b);
    }
    reasons.push(
      `Even under the hardened disposable evaluation posture, isolation barriers remain unmet: ${hardenedSandboxIsolation.blockers.join(', ')}.`,
    );
  }

  const humanStudyComplete =
    mobileWeb.humanParticipantsCompleted >= mobileWeb.humanParticipantsTarget &&
    piRoam.humanParticipantsCompleted >= piRoam.humanParticipantsTarget &&
    mobileWeb.humanMedianResumeSeconds !== null &&
    piRoam.humanMedianResumeSeconds !== null &&
    mobileWeb.humanComprehensionPassCount !== null &&
    piRoam.humanComprehensionPassCount !== null;

  if (!humanStudyComplete) {
    decisionBlockers.push('HUMAN_USABILITY_EVIDENCE_INCOMPLETE');
    reasons.push(
      `Human usability comparison is not yet completed (${mobileWeb.humanParticipantsCompleted}/${mobileWeb.humanParticipantsTarget} mobile web, ${piRoam.humanParticipantsCompleted}/${piRoam.humanParticipantsTarget} Pi Roam); no synthetic human scores were fabricated.`,
    );
  }

  const deltaSteps =
    piRoam.stepsToResumeAfterInterruption - mobileWeb.stepsToResumeAfterInterruption;

  const humanUsabilityAdvantage =
    humanStudyComplete &&
    (piRoam.humanComprehensionPassCount ?? 0) >= (mobileWeb.humanComprehensionPassCount ?? 0) &&
    ((piRoam.humanMedianResumeSeconds ?? Infinity) < (mobileWeb.humanMedianResumeSeconds ?? 0) ||
      (piRoam.humanComprehensionPassCount ?? 0) > (mobileWeb.humanComprehensionPassCount ?? 0));

  if (
    deltaSteps >= 0 ||
    (mobileWeb.worksOfflineWithoutRelay && !piRoam.worksOfflineWithoutRelay) ||
    piRoam.requiresExternalDaemon ||
    (humanStudyComplete && !humanUsabilityAdvantage)
  ) {
    decisionBlockers.push('NO_NET_USABILITY_ADVANTAGE_OVER_MOBILE_WEB');
    reasons.push(
      `Cotejo mobile web (/guia) resumes in ${mobileWeb.stepsToResumeAfterInterruption} steps offline with zero external daemon or relay, vs ${piRoam.stepsToResumeAfterInterruption} steps and an external daemon/sandbox requirement for Pi Roam.`,
    );
  }

  // Decision logic:
  // - Never 'adopt' while any isolation barrier or usability evidence blocker exists.
  // - 'discard' only if even the hardened disposable contract cannot enforce zero-detail revocation/deletion
  //   or remote-approval disablement; otherwise 'postpone' with explicit reopen gates.
  const fundamentalContractBroken =
    !piRoam.handlesRevocationZeroDetails ||
    !piRoam.handlesSessionDeletionPurge ||
    hardenedSandboxIsolation.blockers.includes('REMOTE_APPROVAL_ENABLED');

  const decision: PiRoamDecision = fundamentalContractBroken
    ? 'discard'
    : decisionBlockers.length === 0
      ? 'adopt'
      : 'postpone';

  const reopenCriteria: readonly string[] = [
    'Demonstrate an external OS/VM sandbox (microVM or rootless read-only container) with zero host $HOME mount, zero RFC1918/loopback/metadata egress, and zero reachability to local connector, signer, credential vault, production console, or financial DB.',
    'Enforce a root-owned device policy (/etc/pi/pi.json) denying all host-execution, filesystem, secret-store, plugin-mutation, and relay plugins (pi.terminals, pi.shell-env, pi.ssh, pi.files, pi.secrets, pi.radius, pi.backup, pi.control, pi.providers, pi.public-address, pi.host-bridge).',
    'Verify deterministic immediate revocation without relying on unretried external relay access reports (PUT /v1/servers/<server>/access).',
    'Complete a 5-participant synthetic usability study demonstrating faster resumption or higher comprehension than Cotejo mobile web (/guia) while keeping remote approvals disabled.',
  ];

  return {
    schemaVersion: PI_ROAM_EVALUATION_SCHEMA_VERSION,
    auditedDistribution: distribution,
    decision,
    integrationEnabled: PI_ROAM_INTEGRATION_ENABLED,
    remoteApprovalEnabled: PI_ROAM_REMOTE_APPROVAL_ENABLED,
    upstreamDefaultIsolation,
    hardenedSandboxIsolation,
    comparison: {
      mobileWeb,
      piRoamIsolated: piRoam,
      deltaStepsPiRoamMinusMobileWeb: deltaSteps,
      humanStudyComplete,
    },
    decisionBlockers,
    reasons,
    reopenCriteria,
  };
}
