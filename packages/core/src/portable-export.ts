import { z } from 'zod';
import { sha256HexPure } from './approval-binding.js';
import {
  TemplateCadenceSchema,
  TemplateRequiredSourceSchema,
  TemplateRuleSpecSchema,
} from './multicompany-isolation.js';
import { RuleDefinitionSchema, RuleModeSchema } from './policy-engine.js';
import { RcvReadingSchema } from './purchases-hold.js';
import { DEFAULT_MAX_SNAPSHOT_AGE_MS, resolveRpetcCoverage } from './rpetc-coverage.js';
import { ControlResultSchema, DocumentTypeSchema, type SourceSnapshot } from './types.js';

export const PORTABLE_EXPORT_SCHEMA_ID = 'cotejo.portable_export.v1' as const;
export const PORTABLE_EXPORT_FORMAT_MAJOR = 1 as const;
export const PORTABLE_EXPORT_FORMAT_MINOR = 2 as const;
export const PORTABLE_EXPORT_SUPPORTED_MINORS = [0, 1, 2] as const;
export const PORTABLE_EXPORT_MAX_BYTES = 8 * 1024 * 1024;

export const PORTABLE_EXPORT_EXCLUDED_CATEGORIES = [
  'vault_credentials_and_secrets',
  'auth_identities_and_sessions',
  'mcp_api_keys',
  'scoped_permissions_and_deliveries',
  'step_up_and_pending_review_drafts',
  'open_sync_device_keys_and_bindings',
] as const;

export type PortableExportExcludedCategory =
  (typeof PORTABLE_EXPORT_EXCLUDED_CATEGORIES)[number];

export const PORTABLE_EXPORT_V1_0_SECTION_KEYS = [
  'taxIdentifiers',
  'ruleVersions',
  'ruleEvents',
  'sourceSnapshots',
  'obligations',
  'obligationIngestions',
  'obligationLinks',
  'evidence',
  'unmatchedCessions',
  'unmatchedBankOutflows',
  'assessments',
  'assessmentEvidence',
  'decisions',
  'decisionEvents',
  'payees',
  'payeeAccounts',
  'payeeAccountEvents',
  'paymentBatches',
  'paymentBatchItems',
  'paymentBatchReceipts',
  'paymentBatchLifecycleEvents',
] as const;

export const PORTABLE_EXPORT_V1_1_ADDED_SECTION_KEYS = [
  'bankStatementMovements',
  'reconciliationAllocations',
  'reconciliationRuns',
  'routineTemplates',
] as const;

export const PORTABLE_EXPORT_V1_1_SECTION_KEYS = [
  ...PORTABLE_EXPORT_V1_0_SECTION_KEYS,
  ...PORTABLE_EXPORT_V1_1_ADDED_SECTION_KEYS,
] as const;

export const PORTABLE_EXPORT_V1_2_ADDED_SECTION_KEYS = [
  'bankPaymentReviews',
  'bankPaymentDismissals',
] as const;

export const PORTABLE_EXPORT_SECTION_KEYS = [
  ...PORTABLE_EXPORT_V1_1_SECTION_KEYS,
  ...PORTABLE_EXPORT_V1_2_ADDED_SECTION_KEYS,
] as const;

export type PortableExportSectionKey = (typeof PORTABLE_EXPORT_SECTION_KEYS)[number];

export interface PortableScopeManifestEntry {
  readonly category: string;
  readonly includedInPortableExport: boolean;
  readonly tablesOrArtifacts: readonly string[];
  readonly excludedTablesInCurrentMinor?: readonly string[];
  readonly destinationBehaviorEs: string;
}

export const PORTABLE_EXPORT_SCOPE_MANIFEST: readonly PortableScopeManifestEntry[] = [
  {
    category: 'entity_identity_and_tax_profile',
    includedInPortableExport: true,
    tablesOrArtifacts: ['legal_entities', 'tax_identifiers'],
    destinationBehaviorEs:
      'Se restaura la razon social, pais y RUT tributario de una sola empresa reasignando nuevos tenant_id y legal_entity_id en la instalacion destino.',
  },
  {
    category: 'rules_and_policy_history',
    includedInPortableExport: true,
    tablesOrArtifacts: ['rule_versions', 'rule_events', 'routine_templates'],
    destinationBehaviorEs:
      'Se restauran todas las versiones, modos (shadow/propose/enforce/archived), contadores, historial de promocion/degradacion y plantillas declarativas de rutina (sin datos de empresa) con actores historicos anonimizados.',
  },
  {
    category: 'sources_cuts_and_obligations',
    includedInPortableExport: true,
    tablesOrArtifacts: [
      'source_snapshots',
      'obligations',
      'obligation_ingestions',
      'obligation_links',
      'evidence',
      'unmatched_cessions',
      'unmatched_bank_outflows',
    ],
    destinationBehaviorEs:
      'Se preservan fechas exactas (effective_at, recorded_at, valid_until, window_start/end) y moneda (currency) sin refrescar ni revivir cortes caducados.',
  },
  {
    category: 'assessments_and_decisions_history',
    includedInPortableExport: true,
    tablesOrArtifacts: [
      'assessments',
      'assessment_evidence',
      'decisions',
      'decision_events',
    ],
    destinationBehaviorEs:
      'Se restauran evaluaciones (con clean_valid_until original) y decisiones con sus eventos (active, superseded_by_recheck, revoked) sin reactivar decisiones superadas ni revocadas.',
  },
  {
    category: 'payees_and_exported_batch_receipts',
    includedInPortableExport: true,
    tablesOrArtifacts: [
      'payees',
      'payee_accounts',
      'payee_account_events',
      'payment_batches',
      'payment_batch_items',
      'payment_batch_receipts',
      'payment_batch_lifecycle_events',
    ],
    destinationBehaviorEs:
      'Se restauran beneficiarios (sin numeros de cuenta en claro, solo ultimos 4 digitos y SHA-256) y comprobantes historicos de exportacion (is_bank_confirmation=false).',
  },
  {
    category: 'bank_statement_reconciliation_ledger',
    includedInPortableExport: true,
    tablesOrArtifacts: [
      'bank_statement_movements',
      'bank_payment_reviews',
      'bank_payment_dismissals',
      'reconciliation_allocations',
      'reconciliation_runs',
    ],
    excludedTablesInCurrentMinor: ['bank_movement_account_claims'],
    destinationBehaviorEs:
      'Se restauran movimientos por cuenta/moneda (con RUTs, folios y reversiones), revisiones y descartes humanos de pagos bancarios, asignaciones inmutables, bloqueos por ambiguedad, devoluciones/rechazos y corridas de conciliacion (payment_instructions_emitted=0) en orden topologico. Exclusion conocida v1.2 (planificada para v1.3): `bank_movement_account_claims` (reclamos 1-a-1 `default` -> cuenta nombrada) no se serializa en el formato v1.2 para preservar compatibilidad de esquema; los reclamos se reconstruyen automaticamente al re-importar cartolas nombradas en destino.',
  },
  {
    category: 'vault_credentials_and_secrets',
    includedInPortableExport: false,
    tablesOrArtifacts: [
      'vault.credentials',
      'vault.credential_secrets',
      'vault.credential_lock_events',
      'vault.credential_access_log',
    ],
    destinationBehaviorEs:
      'Excluido y prohibido en exportacion portable; las credenciales de fuentes externas deben reautorizarse o mantenerse apagadas en destino.',
  },
  {
    category: 'auth_identities_and_sessions',
    includedInPortableExport: false,
    tablesOrArtifacts: [
      'user',
      'session',
      'account',
      'verification',
      'tenant_memberships',
      'BETTER_AUTH_SECRET',
    ],
    destinationBehaviorEs:
      'Excluido; la instalacion destino crea usuarios, sesiones y secretos propios sin aceptar cookies ni sesiones del origen.',
  },
  {
    category: 'mcp_api_keys',
    includedInPortableExport: false,
    tablesOrArtifacts: ['mcp_api_keys'],
    destinationBehaviorEs:
      'Excluido; las llaves MCP de solo lectura se emiten nuevamente en destino bajo las nuevas identidades.',
  },
  {
    category: 'scoped_permissions_and_deliveries',
    includedInPortableExport: false,
    tablesOrArtifacts: [
      'scoped_permissions',
      'scoped_permission_events',
      'permission_deliveries',
      'permission_delivery_events',
      'entity_invitations',
      'entity_invitation_events',
      'external_notice_dispatches',
    ],
    destinationBehaviorEs:
      'Excluido; los permisos acotados, invitaciones de estudios/terceros y avisos externos no se transfieren y deben autorizarse nuevamente por el titular en destino.',
  },
  {
    category: 'step_up_and_pending_review_drafts',
    includedInPortableExport: false,
    tablesOrArtifacts: [
      'approval_step_up_challenges',
      'approval_bindings',
      'approval_binding_events',
      'payment_batch_proposals',
      'payment_batch_proposal_events',
      'payment_batch_alerts',
      'signed #draft=... URLs',
      'DRAFT_SIGNING_SECRET',
    ],
    destinationBehaviorEs:
      'Excluido; ninguna revision pendiente o vencida ni desafio step-up del origen se reactiva en destino.',
  },
  {
    category: 'open_sync_device_keys_and_bindings',
    includedInPortableExport: false,
    tablesOrArtifacts: [
      'Ed25519 device private keys',
      'open_sync device bindings',
      'entity_sync_heartbeats',
      'sync_runs',
      'temporary support grants',
    ],
    destinationBehaviorEs:
      'Excluido; los dispositivos retirados o vinculados y sus latidos de sincronizacion en origen no se transfieren y la operacion local funciona con sincronizacion desactivada.',
  },
] as const;

export type PortableRejectionCode =
  | 'INVALID_JSON_OR_TRUNCATED'
  | 'DUPLICATE_JSON_KEY'
  | 'UNSUPPORTED_SCHEMA_ID'
  | 'INCOMPATIBLE_FORMAT_VERSION'
  | 'FORBIDDEN_NON_PORTABLE_DATA'
  | 'INCOMPLETE_BUNDLE'
  | 'INVALID_SCHEMA'
  | 'INTEGRITY_HASH_MISMATCH'
  | 'MIXED_ENTITY_BUNDLE'
  | 'DANGLING_REFERENCE'
  | 'TARGET_ENTITY_NOT_EMPTY';

export interface PortableCompatibilityMatrixRow {
  readonly caseId: string;
  readonly schemaId: string;
  readonly formatVersion: string;
  readonly expectedStatus: 'supported' | 'rejected';
  readonly expectedCode: 'OK' | PortableRejectionCode;
  readonly priorStatePreserved: true;
  readonly notesEs: string;
}

export const PORTABLE_EXPORT_COMPATIBILITY_MATRIX: readonly PortableCompatibilityMatrixRow[] = [
  {
    caseId: 'v1_2_valid_single_entity',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.2',
    expectedStatus: 'supported',
    expectedCode: 'OK',
    priorStatePreserved: true,
    notesEs:
      'Formato vigente v1.2 de una sola empresa (incluye lectura mensual RCV, revisiones y descartes humanos de pagos bancarios, conciliacion inmutable y plantillas declarativas) con integridad SHA-256 valida, referencias completas y cero credenciales/permisos.',
  },
  {
    caseId: 'v1_1_backward_compatible_single_entity',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.1',
    expectedStatus: 'supported',
    expectedCode: 'OK',
    priorStatePreserved: true,
    notesEs:
      'Formato legado v1.1 (25 secciones) aceptado con compatibilidad hacia atras y verificacion estricta del SHA-256 original.',
  },
  {
    caseId: 'v1_0_backward_compatible_single_entity',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'supported',
    expectedCode: 'OK',
    priorStatePreserved: true,
    notesEs:
      'Formato legado v1.0 (21 secciones, moneda por defecto CLP) aceptado con compatibilidad hacia atras y verificacion estricta del SHA-256 original.',
  },
  {
    caseId: 'v1_minor_unsupported',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.3',
    expectedStatus: 'rejected',
    expectedCode: 'INCOMPATIBLE_FORMAT_VERSION',
    priorStatePreserved: true,
    notesEs:
      'Version menor superior no soportada por este motor falla cerrada para evitar perdida silenciosa de campos nuevos.',
  },
  {
    caseId: 'v2_major_incompatible',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '2.0',
    expectedStatus: 'rejected',
    expectedCode: 'INCOMPATIBLE_FORMAT_VERSION',
    priorStatePreserved: true,
    notesEs: 'Version mayor incompatible rechazada antes de escribir en base de datos.',
  },
  {
    caseId: 'legacy_or_unknown_schema',
    schemaId: 'cotejo.audit_bundle.v1',
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'UNSUPPORTED_SCHEMA_ID',
    priorStatePreserved: true,
    notesEs:
      'Esquemas de otro artefacto (p. ej. audit_bundle o formato legado v0) son rechazados explicitamente.',
  },
  {
    caseId: 'truncated_or_corrupt_json',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'INVALID_JSON_OR_TRUNCATED',
    priorStatePreserved: true,
    notesEs: 'Archivos truncados, vacios, con BOM/NUL o JSON invalido detienen la restauracion.',
  },
  {
    caseId: 'duplicate_json_key',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'DUPLICATE_JSON_KEY',
    priorStatePreserved: true,
    notesEs: 'Claves JSON duplicadas rechazadas antes de parsear para impedir ambiguedad.',
  },
  {
    caseId: 'incomplete_missing_section_or_count_mismatch',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'INCOMPLETE_BUNDLE',
    priorStatePreserved: true,
    notesEs:
      'Falta una seccion obligatoria o los conteos del manifiesto no coinciden con las filas presentes.',
  },
  {
    caseId: 'tampered_payload_hash',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'INTEGRITY_HASH_MISMATCH',
    priorStatePreserved: true,
    notesEs: 'Cualquier alteracion posterior a la exportacion invalida integrity.payloadSha256.',
  },
  {
    caseId: 'mixed_entities_or_tenants',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'MIXED_ENTITY_BUNDLE',
    priorStatePreserved: true,
    notesEs:
      'Mezclar registros de dos empresas, dos tenants o dos RUTs tributarios detiene la restauracion.',
  },
  {
    caseId: 'forbidden_credentials_sessions_or_permissions',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'FORBIDDEN_NON_PORTABLE_DATA',
    priorStatePreserved: true,
    notesEs:
      'Contiene credenciales, secretos, cookies, sesiones, llaves MCP, permisos acotados o claves de dispositivo.',
  },
  {
    caseId: 'dangling_internal_reference',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'DANGLING_REFERENCE',
    priorStatePreserved: true,
    notesEs:
      'Referencias internas rotas (p. ej. decision hacia evaluacion ausente o evidencia hacia corte ausente).',
  },
  {
    caseId: 'non_empty_target_entity',
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: '1.0',
    expectedStatus: 'rejected',
    expectedCode: 'TARGET_ENTITY_NOT_EMPTY',
    priorStatePreserved: true,
    notesEs:
      'Por seguridad la restauracion exige una empresa destino vacia y preserva integramente cualquier estado previo.',
  },
] as const;

const UuidSchema = z.string().uuid();
const IsoTimestampSchema = z
  .string()
  .min(10)
  .refine((v) => Number.isFinite(Date.parse(v)), 'Invalid ISO timestamp');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const NonEmptyTextSchema = z.string().min(1).max(500);
const HistoricalActorRefSchema = z.string().min(1).max(160);

const EntityScopedMetaSchema = z.object({
  sourceTenantId: UuidSchema,
  sourceLegalEntityId: UuidSchema,
});

export const PortableTaxIdentifierRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  scheme: z.string().min(1).max(64),
  value: z.string().min(1).max(128),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableRuleVersionRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  ruleKey: z.string().min(1).max(160),
  version: z.number().int().min(1),
  mode: z.enum(['shadow', 'propose', 'enforce']),
  definition: RuleDefinitionSchema,
  shadowMatches: z.number().int().nonnegative(),
  shadowConflicts: z.number().int().nonnegative(),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableRuleEventRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  ruleVersionId: UuidSchema,
  eventType: z.enum(['created', 'promoted', 'demoted', 'archived']),
  actorRef: HistoricalActorRefSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

const CurrencyCodeSchema = z.string().regex(/^[A-Z]{2,5}$/);

export const PortableSourceSnapshotRowV10Schema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  source: z.enum(['sii_rpetc', 'sii_rcv', 'bank_feed', 'erp_po']),
  status: z.enum(['complete', 'partial', 'failed']),
  effectiveAt: IsoTimestampSchema,
  recordedAt: IsoTimestampSchema,
  validUntil: IsoTimestampSchema,
  payloadSha256: z.string().min(1).max(128),
  windowStart: IsoTimestampSchema.nullable(),
  windowEnd: IsoTimestampSchema.nullable(),
  accountKey: z.string().max(160).nullable(),
  recordedByRef: z.string().max(160).nullable(),
}).strict();

export const PortableSourceSnapshotRowV11Schema = PortableSourceSnapshotRowV10Schema.extend({
  currency: CurrencyCodeSchema,
}).strict();

export const PortableSourceSnapshotRowSchema = PortableSourceSnapshotRowV11Schema.extend({
  rcvReading: RcvReadingSchema.nullable(),
})
  .strict()
  .refine((row) => row.rcvReading === null || row.source === 'sii_rcv', {
    message: 'rcvReading is only allowed on sii_rcv source snapshots',
  });

export const PortableObligationRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  issuerRut: z.string().min(1).max(64),
  folio: z.string().min(1).max(64),
  documentType: DocumentTypeSchema,
  amountClp: z.number().int().nonnegative(),
  issuedAt: IsoTimestampSchema,
  effectiveAt: IsoTimestampSchema,
  recordedAt: IsoTimestampSchema,
  siiReceivedAt: IsoTimestampSchema.nullable(),
}).strict();

export const PortableObligationIngestionRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  obligationId: UuidSchema,
  source: z.string().min(1).max(64),
  rawHash: z.string().min(1).max(128),
  isDuplicate: z.boolean(),
  amountClp: z.number().int().nonnegative().nullable(),
  issuerName: z.string().max(300).nullable(),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableObligationLinkRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  fromObligationId: UuidSchema,
  toObligationId: UuidSchema,
  linkType: z.enum(['credit_note', 'debit_note', 'duplicate_of', 'payment_batch']),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableEvidenceRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  obligationId: UuidSchema,
  sourceSnapshotId: UuidSchema,
  kind: z.enum(['sii_rpetc_cession', 'sii_dte_xml', 'bank_tx', 'erp_po', 'email_attachment']),
  payload: z.record(z.unknown()),
  effectiveAt: IsoTimestampSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableUnmatchedCessionRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  sourceSnapshotId: UuidSchema,
  issuerRut: z.string().min(1).max(64),
  documentType: DocumentTypeSchema,
  folio: z.string().min(1).max(64),
  cessionaireRut: z.string().min(1).max(64),
  cessionaireName: z.string().max(300),
  effectiveAt: IsoTimestampSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableUnmatchedBankOutflowRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  sourceSnapshotId: UuidSchema,
  fitId: z.string().min(1).max(200),
  rawHash: z.string().max(128).nullable(),
  occurrenceIndex: z.number().int().nonnegative().nullable(),
  amountClp: z.number().int().nonnegative(),
  postedAt: IsoTimestampSchema,
  counterpartyRut: z.string().max(64).nullable(),
  counterpartyName: z.string(),
  description: z.string(),
  referenceFolio: z.string().max(128).nullable(),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableAssessmentRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  obligationId: UuidSchema,
  controlKey: z.string().min(1).max(120),
  result: ControlResultSchema,
  reasonCode: z.string().min(1).max(160),
  summary: z.string().max(1000),
  cleanValidUntil: IsoTimestampSchema.nullable(),
  effectiveAt: IsoTimestampSchema,
  recordedAt: IsoTimestampSchema,
})
  .strict()
  .refine((row) => row.result !== 'clean' || row.cleanValidUntil !== null, {
    message: 'HARD_INVARIANT_NO_FALSE_CLEAN: clean assessment must have non-null cleanValidUntil',
  });

export const PortableAssessmentEvidenceRowSchema = EntityScopedMetaSchema.extend({
  assessmentId: UuidSchema,
  sourceSnapshotId: UuidSchema.nullable(),
  evidenceId: UuidSchema.nullable(),
})
  .strict()
  .refine((row) => row.sourceSnapshotId !== null || row.evidenceId !== null, {
    message: 'assessmentEvidence row requires sourceSnapshotId or evidenceId',
  });

export const PortableDecisionRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  obligationId: UuidSchema,
  assessmentId: UuidSchema,
  actorRef: HistoricalActorRefSchema,
  action: z.enum([
    'approve_for_payment',
    'hold_payment',
    'redirect_to_cessionaire',
    'mark_duplicate',
    'escalate',
  ]),
  idempotencyKey: z.string().min(1).max(200),
  rationale: z.string().max(1000),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableDecisionEventRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  decisionId: UuidSchema,
  status: z.enum(['active', 'superseded_by_recheck', 'revoked']),
  causedByAssessmentId: UuidSchema.nullable(),
  reason: z.string().max(1000),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortablePayeeRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  issuerRut: z.string().min(1).max(64),
  legalName: z.string().min(1).max(300),
  provenanceSource: z.enum([
    'erp_master',
    'sii_registry',
    'supplier_onboarding',
    'bank_confirmation',
    'manual_entry',
  ]),
  provenanceRef: z.string().min(1).max(200),
  createdByActorRef: HistoricalActorRefSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortablePayeeAccountRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  payeeId: UuidSchema,
  supersedesAccountId: UuidSchema.nullable(),
  bankCode: z.string().min(1).max(64),
  accountType: z.enum(['checking', 'sight', 'savings']),
  accountLast4: z.string().regex(/^[0-9]{4}$/),
  accountFingerprintSha256: Sha256HexSchema,
  currency: z.literal('CLP'),
  provenanceSource: z.enum([
    'erp_master',
    'sii_registry',
    'supplier_onboarding',
    'bank_confirmation',
    'manual_entry',
  ]),
  provenanceRef: z.string().min(1).max(200),
  proposedByActorRef: HistoricalActorRefSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortablePayeeAccountEventRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  payeeId: UuidSchema,
  accountId: UuidSchema,
  eventType: z.enum(['proposed', 'verified', 'revoked', 'superseded']),
  actorRef: HistoricalActorRefSchema,
  actorIsHuman: z.boolean(),
  verificationChannel: z
    .enum([
      'known_callback',
      'verified_email_domain',
      'signed_bank_certificate',
      'in_person_validation',
      'micro_deposit',
    ])
    .nullable(),
  verificationRef: z.string().max(200).nullable(),
  validUntil: IsoTimestampSchema.nullable(),
  reasonCode: z.string().min(1).max(160),
  recordedAt: IsoTimestampSchema,
})
  .strict()
  .refine(
    (row) =>
      row.eventType !== 'verified' ||
      (row.actorIsHuman &&
        row.verificationChannel !== null &&
        row.verificationRef !== null &&
        row.validUntil !== null),
    {
      message: 'Verified payee account event requires human verification metadata and validUntil',
    },
  );

export const PortablePaymentBatchRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  idempotencyKey: z.string().max(200).nullable(),
  bankFormat: z.string().min(1).max(64),
  rowCount: z.number().int().positive(),
  totalAmountClp: z.number().int().positive(),
  csvSha256: Sha256HexSchema,
  exportedByActorRef: HistoricalActorRefSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortablePaymentBatchItemRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  batchId: UuidSchema,
  obligationId: UuidSchema,
  decisionId: UuidSchema,
  assessmentId: UuidSchema,
  grossAmountClp: z.number().int().positive(),
  creditNoteDeductionClp: z.number().int().nonnegative(),
  netAmountClp: z.number().int().positive(),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortablePaymentBatchReceiptRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  batchId: UuidSchema,
  batchRevisionId: z.string().regex(/^batch_[0-9a-f]{64}$/),
  entityRut: z.string().max(64).nullable(),
  policyVersion: z.number().int().min(1),
  bankFormat: z.string().min(1).max(64),
  rowCount: z.number().int().positive(),
  totalAmountClp: z.number().int().positive(),
  csvSha256: Sha256HexSchema,
  exportedByActorRef: HistoricalActorRefSchema,
  receiptKind: z.literal('export_file_generated'),
  isBankConfirmation: z.literal(false),
  bankConfirmationStatus: z.literal('not_confirmed_by_bank'),
  disclaimerEs: z.string().min(10).max(500),
  receiptSha256: Sha256HexSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortablePaymentBatchLifecycleEventRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  batchId: UuidSchema,
  eventType: z.enum(['exported', 'superseded_post_export', 'reconciliation_confirmed']),
  reasonCode: z.string().min(1).max(160),
  affectedObligationIds: z.array(UuidSchema),
  causedByAssessmentId: UuidSchema.nullable(),
  reconciliationRequired: z.boolean(),
  reconciliationOutcome: z
    .enum(['not_submitted_to_bank', 'recalled_at_bank', 'settled_at_bank_confirmed'])
    .nullable(),
  cannotRecallFromBank: z.boolean(),
  actorRef: HistoricalActorRefSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableBankStatementMovementRowV11Schema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  sourceSnapshotId: UuidSchema,
  accountKey: z.string().min(1).max(160),
  currency: CurrencyCodeSchema,
  fitId: z.string().min(1).max(200),
  dedupKey: z.string().min(1).max(300),
  rawHash: z.string().max(128).nullable(),
  occurrenceIndex: z.number().int().nonnegative().nullable(),
  direction: z.enum(['outflow', 'inflow']),
  movementKind: z.enum([
    'payment_outflow',
    'grouped_payment_outflow',
    'refund_or_return_inflow',
    'credit_inflow',
    'bank_rejection_notice',
  ]),
  amountClp: z.number().int().nonnegative(),
  postedAt: IsoTimestampSchema,
  counterpartyRut: z.string().max(64).nullable(),
  counterpartyName: z.string(),
  description: z.string(),
  referenceFolio: z.string().max(128).nullable(),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableBankStatementMovementRowSchema =
  PortableBankStatementMovementRowV11Schema.extend({
    ruts: z
      .array(
        z
          .object({
            rut: z.string().max(64),
            source: z.string().max(64),
          })
          .strict(),
      )
      .nullable(),
    folios: z.array(z.string().max(128)),
    invoiceFolios: z.array(z.string().max(128)),
    reversed: z.boolean(),
  }).strict();

export const PortableReconciliationAllocationRowV11Schema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  movementId: UuidSchema.nullable(),
  obligationId: UuidSchema.nullable(),
  batchId: UuidSchema.nullable(),
  allocationKind: z.enum([
    'payment_match',
    'grouped_payment_split',
    'refund_return',
    'confirmed_rejection',
    'ambiguous_hold',
    'human_resolution',
  ]),
  matchRule: z.string().min(1).max(160),
  allocatedAmountClp: z.number().int().nonnegative(),
  candidateObligationIds: z.array(UuidSchema),
  ambiguityReason: z.string().max(500).nullable(),
  resolutionType: z
    .enum([
      'assign_obligations',
      'assign_refund',
      'confirm_rejection',
      'mark_non_payable_expense',
    ])
    .nullable(),
  causeCode: z.string().min(1).max(160),
  rationale: z.string().max(1000).nullable(),
  actorRef: HistoricalActorRefSchema,
  supersedesAllocationId: UuidSchema.nullable(),
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableReconciliationAllocationRowSchema =
  PortableReconciliationAllocationRowV11Schema.extend({
    resolutionType: z
      .enum([
        'assign_obligations',
        'assign_refund',
        'confirm_rejection',
        'mark_non_payable_expense',
        'assign_supplier_unidentified',
        'assign_advance',
      ])
      .nullable(),
    reviewSeq: z.number().int().positive().nullable(),
  })
    .strict()
    .refine((row) => row.reviewSeq === null || row.movementId !== null, {
      message: 'reconciliationAllocations.reviewSeq requires non-null movementId',
    });

const BankPaymentReasonSchema = z
  .string()
  .refine((v) => {
    const t = v.trim();
    return t.length >= 3 && t.length <= 500;
  }, 'Reason must have 3 to 500 non-whitespace characters');

export const PortableBankPaymentReviewRowSchema = EntityScopedMetaSchema.extend({
  movementId: UuidSchema,
  seq: z.number().int().positive(),
  idempotencyKey: UuidSchema,
  actorRef: HistoricalActorRefSchema,
  reason: BankPaymentReasonSchema,
  supplierRut: z.string().max(64).nullable(),
  remainderReason: BankPaymentReasonSchema.nullable(),
  isAdvance: z.boolean(),
  unlistedAdvance: z.boolean(),
  confirmedDifferentRut: z.boolean(),
  recordedAt: IsoTimestampSchema,
})
  .strict()
  .refine(
    (row) =>
      !row.isAdvance ||
      (row.supplierRut !== null &&
        /^[1-9][0-9]{0,8}-[0-9K]$/.test(row.supplierRut) &&
        row.remainderReason === null),
    {
      message: 'Advance bank payment review requires canonical supplierRut and null remainderReason',
    },
  )
  .refine((row) => !row.unlistedAdvance || row.isAdvance, {
    message: 'unlistedAdvance requires isAdvance = true',
  })
  .refine((row) => !row.confirmedDifferentRut || row.isAdvance, {
    message: 'confirmedDifferentRut requires isAdvance = true',
  });

export const PortableBankPaymentDismissalRowSchema = EntityScopedMetaSchema.extend({
  obligationId: UuidSchema,
  movementId: UuidSchema,
  reviewSeq: z.number().int().nonnegative(),
  actorRef: HistoricalActorRefSchema,
  reason: BankPaymentReasonSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableReconciliationRunRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  sourceSnapshotId: UuidSchema.nullable(),
  accountKey: z.string().min(1).max(160),
  currency: CurrencyCodeSchema,
  triggerKind: z.enum(['statement_import', 'human_resolution']),
  insertedMovements: z.number().int().nonnegative(),
  deduplicatedMovements: z.number().int().nonnegative(),
  autoAllocationsCount: z.number().int().nonnegative(),
  ambiguousHoldsCount: z.number().int().nonnegative(),
  controlTotals: z.union([z.array(z.unknown()), z.record(z.unknown())]),
  paymentInstructionsEmitted: z.literal(0),
  actorRef: HistoricalActorRefSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

export const PortableRoutineTemplateRowSchema = EntityScopedMetaSchema.extend({
  id: UuidSchema,
  templateKey: z.string().min(1).max(160),
  version: z.number().int().min(1),
  name: z.string().min(1).max(300),
  description: z.string().max(1000),
  scheduleCadence: TemplateCadenceSchema,
  requiredSources: z.array(TemplateRequiredSourceSchema).min(1),
  ruleSpecs: z.array(TemplateRuleSpecSchema).max(50),
  replicatedFromTemplateKey: z.string().max(160).nullable(),
  createdByActorRef: HistoricalActorRefSchema,
  recordedAt: IsoTimestampSchema,
}).strict();

const SectionCountsV10Schema = z
  .object({
    taxIdentifiers: z.number().int().nonnegative(),
    ruleVersions: z.number().int().nonnegative(),
    ruleEvents: z.number().int().nonnegative(),
    sourceSnapshots: z.number().int().nonnegative(),
    obligations: z.number().int().nonnegative(),
    obligationIngestions: z.number().int().nonnegative(),
    obligationLinks: z.number().int().nonnegative(),
    evidence: z.number().int().nonnegative(),
    unmatchedCessions: z.number().int().nonnegative(),
    unmatchedBankOutflows: z.number().int().nonnegative(),
    assessments: z.number().int().nonnegative(),
    assessmentEvidence: z.number().int().nonnegative(),
    decisions: z.number().int().nonnegative(),
    decisionEvents: z.number().int().nonnegative(),
    payees: z.number().int().nonnegative(),
    payeeAccounts: z.number().int().nonnegative(),
    payeeAccountEvents: z.number().int().nonnegative(),
    paymentBatches: z.number().int().nonnegative(),
    paymentBatchItems: z.number().int().nonnegative(),
    paymentBatchReceipts: z.number().int().nonnegative(),
    paymentBatchLifecycleEvents: z.number().int().nonnegative(),
  })
  .strict();

const SectionCountsV11Schema = SectionCountsV10Schema.extend({
  bankStatementMovements: z.number().int().nonnegative(),
  reconciliationAllocations: z.number().int().nonnegative(),
  reconciliationRuns: z.number().int().nonnegative(),
  routineTemplates: z.number().int().nonnegative(),
}).strict();

const SectionCountsSchema = SectionCountsV11Schema.extend({
  bankPaymentReviews: z.number().int().nonnegative(),
  bankPaymentDismissals: z.number().int().nonnegative(),
}).strict();

const SourceScopeSchema = z
  .object({
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    legalName: NonEmptyTextSchema,
    countryCode: z.string().min(2).max(8),
    primaryTaxIdentifier: z
      .object({
        scheme: z.string().min(1).max(64),
        value: z.string().min(1).max(128),
      })
      .strict()
      .nullable(),
  })
  .strict();

const PortabilityBoundarySchema = z
  .object({
    credentialsIncluded: z.literal(false),
    sessionsIncluded: z.literal(false),
    permissionsIncluded: z.literal(false),
    deviceKeysIncluded: z.literal(false),
    reauthorizationRequiredAtDestination: z.literal(true),
    excludedCategories: z
      .array(z.enum(PORTABLE_EXPORT_EXCLUDED_CATEGORIES))
      .refine(
        (arr) => {
          const set = new Set(arr);
          return (
            arr.length === PORTABLE_EXPORT_EXCLUDED_CATEGORIES.length &&
            PORTABLE_EXPORT_EXCLUDED_CATEGORIES.every((c) => set.has(c))
          );
        },
        { message: 'excludedCategories must declare all required non-portable categories' },
      ),
  })
  .strict();

const SectionsV10Schema = z
  .object({
    taxIdentifiers: z.array(PortableTaxIdentifierRowSchema),
    ruleVersions: z.array(PortableRuleVersionRowSchema),
    ruleEvents: z.array(PortableRuleEventRowSchema),
    sourceSnapshots: z.array(PortableSourceSnapshotRowV10Schema),
    obligations: z.array(PortableObligationRowSchema),
    obligationIngestions: z.array(PortableObligationIngestionRowSchema),
    obligationLinks: z.array(PortableObligationLinkRowSchema),
    evidence: z.array(PortableEvidenceRowSchema),
    unmatchedCessions: z.array(PortableUnmatchedCessionRowSchema),
    unmatchedBankOutflows: z.array(PortableUnmatchedBankOutflowRowSchema),
    assessments: z.array(PortableAssessmentRowSchema),
    assessmentEvidence: z.array(PortableAssessmentEvidenceRowSchema),
    decisions: z.array(PortableDecisionRowSchema),
    decisionEvents: z.array(PortableDecisionEventRowSchema),
    payees: z.array(PortablePayeeRowSchema),
    payeeAccounts: z.array(PortablePayeeAccountRowSchema),
    payeeAccountEvents: z.array(PortablePayeeAccountEventRowSchema),
    paymentBatches: z.array(PortablePaymentBatchRowSchema),
    paymentBatchItems: z.array(PortablePaymentBatchItemRowSchema),
    paymentBatchReceipts: z.array(PortablePaymentBatchReceiptRowSchema),
    paymentBatchLifecycleEvents: z.array(PortablePaymentBatchLifecycleEventRowSchema),
  })
  .strict();

export const PortableEntityExportPayloadV10Schema = z
  .object({
    schemaId: z.literal(PORTABLE_EXPORT_SCHEMA_ID),
    formatVersion: z
      .object({
        major: z.literal(PORTABLE_EXPORT_FORMAT_MAJOR),
        minor: z.literal(0),
      })
      .strict(),
    appVersion: z.string().min(1).max(64),
    exportedAt: IsoTimestampSchema,
    sourceScope: SourceScopeSchema,
    portabilityBoundary: PortabilityBoundarySchema,
    manifest: z
      .object({
        counts: SectionCountsV10Schema,
      })
      .strict(),
    sections: SectionsV10Schema,
  })
  .strict();

export const PortableEntityExportBundleV10Schema = z
  .object({
    schemaId: z.literal(PORTABLE_EXPORT_SCHEMA_ID),
    formatVersion: z
      .object({
        major: z.literal(PORTABLE_EXPORT_FORMAT_MAJOR),
        minor: z.literal(0),
      })
      .strict(),
    payload: PortableEntityExportPayloadV10Schema,
    integrity: z
      .object({
        algorithm: z.literal('SHA-256'),
        payloadSha256: Sha256HexSchema,
      })
      .strict(),
  })
  .strict();

const SectionsV11Schema = SectionsV10Schema.extend({
  sourceSnapshots: z.array(PortableSourceSnapshotRowV11Schema),
  bankStatementMovements: z.array(PortableBankStatementMovementRowV11Schema),
  reconciliationAllocations: z.array(PortableReconciliationAllocationRowV11Schema),
  reconciliationRuns: z.array(PortableReconciliationRunRowSchema),
  routineTemplates: z.array(PortableRoutineTemplateRowSchema),
}).strict();

export const PortableEntityExportPayloadV11Schema = z
  .object({
    schemaId: z.literal(PORTABLE_EXPORT_SCHEMA_ID),
    formatVersion: z
      .object({
        major: z.literal(PORTABLE_EXPORT_FORMAT_MAJOR),
        minor: z.literal(1),
      })
      .strict(),
    appVersion: z.string().min(1).max(64),
    exportedAt: IsoTimestampSchema,
    sourceScope: SourceScopeSchema,
    portabilityBoundary: PortabilityBoundarySchema,
    manifest: z
      .object({
        counts: SectionCountsV11Schema,
      })
      .strict(),
    sections: SectionsV11Schema,
  })
  .strict();

export const PortableEntityExportBundleV11Schema = z
  .object({
    schemaId: z.literal(PORTABLE_EXPORT_SCHEMA_ID),
    formatVersion: z
      .object({
        major: z.literal(PORTABLE_EXPORT_FORMAT_MAJOR),
        minor: z.literal(1),
      })
      .strict(),
    payload: PortableEntityExportPayloadV11Schema,
    integrity: z
      .object({
        algorithm: z.literal('SHA-256'),
        payloadSha256: Sha256HexSchema,
      })
      .strict(),
  })
  .strict();

export const PortableEntityExportPayloadSchema = z
  .object({
    schemaId: z.literal(PORTABLE_EXPORT_SCHEMA_ID),
    formatVersion: z
      .object({
        major: z.literal(PORTABLE_EXPORT_FORMAT_MAJOR),
        minor: z.literal(PORTABLE_EXPORT_FORMAT_MINOR),
      })
      .strict(),
    appVersion: z.string().min(1).max(64),
    exportedAt: IsoTimestampSchema,
    sourceScope: SourceScopeSchema,
    portabilityBoundary: PortabilityBoundarySchema,
    manifest: z
      .object({
        counts: SectionCountsSchema,
      })
      .strict(),
    sections: SectionsV11Schema.extend({
      sourceSnapshots: z.array(PortableSourceSnapshotRowSchema),
      bankStatementMovements: z.array(PortableBankStatementMovementRowSchema),
      reconciliationAllocations: z.array(PortableReconciliationAllocationRowSchema),
      bankPaymentReviews: z.array(PortableBankPaymentReviewRowSchema),
      bankPaymentDismissals: z.array(PortableBankPaymentDismissalRowSchema),
    }).strict(),
  })
  .strict();

export const PortableEntityExportBundleSchema = z
  .object({
    schemaId: z.literal(PORTABLE_EXPORT_SCHEMA_ID),
    formatVersion: z
      .object({
        major: z.literal(PORTABLE_EXPORT_FORMAT_MAJOR),
        minor: z.literal(PORTABLE_EXPORT_FORMAT_MINOR),
      })
      .strict(),
    payload: PortableEntityExportPayloadSchema,
    integrity: z
      .object({
        algorithm: z.literal('SHA-256'),
        payloadSha256: Sha256HexSchema,
      })
      .strict(),
  })
  .strict();

export type PortableEntityExportPayloadV10 = z.infer<typeof PortableEntityExportPayloadV10Schema>;
export type PortableEntityExportBundleV10 = z.infer<typeof PortableEntityExportBundleV10Schema>;
export type PortableEntityExportPayloadV11 = z.infer<typeof PortableEntityExportPayloadV11Schema>;
export type PortableEntityExportBundleV11 = z.infer<typeof PortableEntityExportBundleV11Schema>;
export type PortableEntityExportPayload = z.infer<typeof PortableEntityExportPayloadSchema>;
export type PortableEntityExportBundle = z.infer<typeof PortableEntityExportBundleSchema>;
export type PortableSectionCounts = z.infer<typeof SectionCountsSchema>;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic canonical JSON serialization with recursive lexicographical
 * object key sorting and zero insignificant whitespace.
 */
export function canonicalizePortableJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (t === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  if (t === 'undefined' || t === 'function' || t === 'symbol') return 'null';
  if (t === 'bigint') return JSON.stringify((value as bigint).toString());
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizePortableJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort(compareCodeUnits);
  const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalizePortableJson(obj[k])}`);
  return `{${parts.join(',')}}`;
}

export function computePortablePayloadSha256(payload: PortableEntityExportPayload): string {
  return sha256HexPure(canonicalizePortableJson(payload));
}

export function sealPortableExportPayload(
  payload: PortableEntityExportPayload,
): PortableEntityExportBundle {
  const validatedPayload = PortableEntityExportPayloadSchema.parse(payload);
  const payloadSha256 = computePortablePayloadSha256(validatedPayload);
  return PortableEntityExportBundleSchema.parse({
    schemaId: validatedPayload.schemaId,
    formatVersion: validatedPayload.formatVersion,
    payload: validatedPayload,
    integrity: {
      algorithm: 'SHA-256',
      payloadSha256,
    },
  });
}

/**
 * Deterministically maps a source UUID to a target installation UUID bound to
 * `(targetTenantId, targetLegalEntityId, sourceId)` so restored records never
 * collide with source primary keys across installations.
 */
export function deriveRestoredUuid(
  targetTenantId: string,
  targetLegalEntityId: string,
  sourceId: string,
): string {
  const hex = sha256HexPure(
    `cotejo:portable-restore-uuid:v1:${targetTenantId}:${targetLegalEntityId}:${sourceId}`,
  );
  // Set RFC 4122 version 5 and variant 10xx bits for strict UUID validity
  const versionByte = `5${hex.slice(13, 16)}`;
  const variantNibble = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const variantSegment = `${variantNibble}${hex.slice(17, 20)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${versionByte}-${variantSegment}-${hex.slice(20, 32)}`;
}

/**
 * Deterministic anonymized historical actor reference so real emails or auth user IDs
 * from a source installation never leak or become active identities at destination.
 */
export function anonymizeHistoricalActorRef(rawActor: string | null | undefined): string {
  const normalized = (rawActor ?? '').trim();
  if (!normalized) return 'historical-actor:unknown';
  if (normalized.startsWith('historical-actor:')) return normalized;
  const digest = sha256HexPure(`cotejo:historical-actor:v1:${normalized}`).slice(0, 16);
  return `historical-actor:${digest}`;
}

/**
 * Linear-time recursive-descent JSON duplicate-key scanner.
 * Rejects duplicate keys at any nesting depth before `JSON.parse` collapses them.
 */
export function hasDuplicateJsonKeysInPortableBundle(raw: string): boolean {
  let i = 0;
  const n = raw.length;

  const skipWs = () => {
    while (i < n) {
      const ch = raw.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i += 1;
      else break;
    }
  };

  const readString = (): string | null => {
    if (raw[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < n) {
      const ch = raw[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        try {
          return JSON.parse(raw.slice(start, i)) as string;
        } catch {
          return null;
        }
      }
      i += 1;
    }
    return null;
  };

  const scanValue = (): boolean => {
    skipWs();
    if (i >= n) return false;
    const ch = raw[i]!;
    if (ch === '{') {
      i += 1;
      skipWs();
      const seen = new Set<string>();
      if (raw[i] === '}') {
        i += 1;
        return false;
      }
      while (i < n) {
        skipWs();
        const key = readString();
        if (key === null) return false;
        if (seen.has(key)) return true;
        seen.add(key);
        skipWs();
        if (raw[i] !== ':') return false;
        i += 1;
        if (scanValue()) return true;
        skipWs();
        if (raw[i] === ',') {
          i += 1;
          continue;
        }
        if (raw[i] === '}') {
          i += 1;
          return false;
        }
        return false;
      }
      return false;
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (raw[i] === ']') {
        i += 1;
        return false;
      }
      while (i < n) {
        if (scanValue()) return true;
        skipWs();
        if (raw[i] === ',') {
          i += 1;
          continue;
        }
        if (raw[i] === ']') {
          i += 1;
          return false;
        }
        return false;
      }
      return false;
    }
    if (ch === '"') {
      readString();
      return false;
    }
    while (i < n) {
      const c = raw[i]!;
      if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\n' || c === '\r' || c === '\t') {
        break;
      }
      i += 1;
    }
    return false;
  };

  return scanValue();
}

const FORBIDDEN_NON_PORTABLE_KEY_NAMES = new Set([
  'credentials',
  'credential_secrets',
  'credentialsecrets',
  'wrapped_dek',
  'wrappeddek',
  'ciphertext',
  'private_key',
  'privatekey',
  'private_key_pem',
  'privatekeypem',
  'password',
  'password_hash',
  'passwordhash',
  'session',
  'sessions',
  'session_token',
  'sessiontoken',
  'cookie',
  'cookies',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'mcp_api_keys',
  'mcpapikeys',
  'api_key',
  'apikey',
  'key_hash',
  'keyhash',
  'scoped_permissions',
  'scopedpermissions',
  'permission_deliveries',
  'permissiondeliveries',
  'approval_step_up_challenges',
  'step_up_challenges',
  'draft_token',
  'drafttoken',
  'draft_token_sha256',
  'better_auth_secret',
  'draft_signing_secret',
  'device_private_key',
  'open_sync_bindings',
  'vault',
  'vault_credentials',
  'entity_invitations',
  'entityinvitations',
  'entity_invitation_events',
  'entityinvitationevents',
  'entity_sync_heartbeats',
  'entitysyncheartbeats',
  'external_notice_dispatches',
  'externalnoticedispatches',
  'invitee_email',
  'inviteeemail',
  'authenticated_entry_url',
  'authenticatedentryurl',
]);

const FORBIDDEN_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\bctk_[A-Za-z0-9_-]{12,}\b/,
  /\bbetter-auth\.session_token=/i,
  /\bcotejo_active_entity=/i,
  /^Bearer\s+[A-Za-z0-9._~+/-]{16,}=*$/i,
];

function containsForbiddenNonPortableMaterial(value: unknown, pathPrefix = '$'): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    for (const pat of FORBIDDEN_SECRET_VALUE_PATTERNS) {
      if (pat.test(value)) {
        return `forbidden secret material pattern at ${pathPrefix}`;
      }
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let idx = 0; idx < value.length; idx += 1) {
      const hit = containsForbiddenNonPortableMaterial(value[idx], `${pathPrefix}[${idx}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = k.trim().toLowerCase();
      if (FORBIDDEN_NON_PORTABLE_KEY_NAMES.has(normalizedKey)) {
        return `forbidden non-portable key "${k}" at ${pathPrefix}`;
      }
      const hit = containsForbiddenNonPortableMaterial(v, `${pathPrefix}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

export type PortableBundleValidationResult =
  | {
      readonly ok: true;
      readonly bundle: PortableEntityExportBundle;
      readonly payloadSha256: string;
      readonly sourceFormatVersion: { readonly major: 1; readonly minor: 0 | 1 | 2 };
    }
  | {
      readonly ok: false;
      readonly code: PortableRejectionCode;
      readonly message: string;
    };

function failValidation(
  code: PortableRejectionCode,
  message: string,
): PortableBundleValidationResult {
  return { ok: false, code, message };
}

function collectUniqueIds<T extends { readonly id: string }>(
  rows: readonly T[],
  sectionName: string,
): { readonly ok: true; readonly ids: Set<string> } | { readonly ok: false; readonly message: string } {
  const ids = new Set<string>();
  for (const row of rows) {
    if (ids.has(row.id)) {
      return { ok: false, message: `Duplicate record id in ${sectionName}` };
    }
    ids.add(row.id);
  }
  return { ok: true, ids };
}

/**
 * Validates a raw JSON string representing a `cotejo.portable_export.v1` bundle.
 * Fail-closed order:
 * 1. Non-empty, size bound, zero BOM/NUL, zero duplicate JSON keys, valid JSON.
 * 2. Schema ID & format version compatibility check.
 * 3. Forbidden non-portable credential/session/permission/secret scan (zero secret echo).
 * 4. Completeness check (all required sections + exact manifest counts) & strict Zod schema.
 * 5. Single-entity / single-tenant purity check (rejects mixed entities or conflicting RUTs).
 * 6. Internal referential integrity check (zero dangling FKs, acyclic payee account superseding).
 * 7. Canonical SHA-256 payload integrity verification.
 */
export function validatePortableExportPackageRaw(
  rawJson: string,
): PortableBundleValidationResult {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    return failValidation('INVALID_JSON_OR_TRUNCATED', 'Portable export payload is empty.');
  }
  if (new TextEncoder().encode(rawJson).length > PORTABLE_EXPORT_MAX_BYTES) {
    return failValidation(
      'INVALID_JSON_OR_TRUNCATED',
      `Portable export exceeds maximum size of ${PORTABLE_EXPORT_MAX_BYTES} bytes.`,
    );
  }
  if (rawJson.charCodeAt(0) === 0xfeff || rawJson.includes('\u0000')) {
    return failValidation(
      'INVALID_JSON_OR_TRUNCATED',
      'Portable export must be clean UTF-8 JSON without BOM or NUL bytes.',
    );
  }
  if (hasDuplicateJsonKeysInPortableBundle(rawJson)) {
    return failValidation(
      'DUPLICATE_JSON_KEY',
      'Portable export contains duplicate JSON object keys.',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return failValidation(
      'INVALID_JSON_OR_TRUNCATED',
      'Portable export is truncated or not valid JSON.',
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failValidation(
      'INVALID_JSON_OR_TRUNCATED',
      'Portable export root must be a JSON object.',
    );
  }

  const root = parsed as Record<string, unknown>;

  // 1. Check schemaId & formatVersion first for clear compatibility diagnostics
  if (root.schemaId !== PORTABLE_EXPORT_SCHEMA_ID) {
    return failValidation(
      'UNSUPPORTED_SCHEMA_ID',
      `Unsupported portable export schemaId: expected ${PORTABLE_EXPORT_SCHEMA_ID}.`,
    );
  }

  const fv = root.formatVersion as Record<string, unknown> | undefined;
  if (
    !fv ||
    typeof fv !== 'object' ||
    Array.isArray(fv) ||
    typeof fv.major !== 'number' ||
    typeof fv.minor !== 'number'
  ) {
    return failValidation(
      'INCOMPATIBLE_FORMAT_VERSION',
      'Missing or malformed formatVersion object.',
    );
  }
  if (
    fv.major !== PORTABLE_EXPORT_FORMAT_MAJOR ||
    (fv.minor !== 0 && fv.minor !== 1 && fv.minor !== PORTABLE_EXPORT_FORMAT_MINOR)
  ) {
    return failValidation(
      'INCOMPATIBLE_FORMAT_VERSION',
      `Incompatible portable export formatVersion ${fv.major}.${fv.minor} (supported: ${PORTABLE_EXPORT_FORMAT_MAJOR}.0, ${PORTABLE_EXPORT_FORMAT_MAJOR}.1, ${PORTABLE_EXPORT_FORMAT_MAJOR}.${PORTABLE_EXPORT_FORMAT_MINOR}).`,
    );
  }
  const sourceFormatMinor: 0 | 1 | 2 = fv.minor === 0 ? 0 : fv.minor === 1 ? 1 : 2;

  // 2. Scan for forbidden non-portable credentials, sessions, permissions, keys, secrets
  const forbiddenHit = containsForbiddenNonPortableMaterial(root);
  if (forbiddenHit) {
    return failValidation(
      'FORBIDDEN_NON_PORTABLE_DATA',
      `Portable export rejected because it includes non-portable credentials, sessions, permissions, or secret material (${forbiddenHit}).`,
    );
  }

  // 3. Check structural completeness (payload, integrity, manifest, all required section arrays)
  const rawPayload = root.payload as Record<string, unknown> | undefined;
  const rawIntegrity = root.integrity as Record<string, unknown> | undefined;
  if (
    !rawPayload ||
    typeof rawPayload !== 'object' ||
    Array.isArray(rawPayload) ||
    !rawIntegrity ||
    typeof rawIntegrity !== 'object' ||
    Array.isArray(rawIntegrity)
  ) {
    return failValidation(
      'INCOMPLETE_BUNDLE',
      'Portable export is missing required payload or integrity block.',
    );
  }

  const rawSections = rawPayload.sections as Record<string, unknown> | undefined;
  const rawManifest = rawPayload.manifest as Record<string, unknown> | undefined;
  const rawCounts = rawManifest?.counts as Record<string, unknown> | undefined;
  if (
    !rawSections ||
    typeof rawSections !== 'object' ||
    Array.isArray(rawSections) ||
    !rawCounts ||
    typeof rawCounts !== 'object' ||
    Array.isArray(rawCounts)
  ) {
    return failValidation(
      'INCOMPLETE_BUNDLE',
      'Portable export is missing required sections or manifest.counts.',
    );
  }

  const requiredSectionKeys =
    sourceFormatMinor === 0
      ? PORTABLE_EXPORT_V1_0_SECTION_KEYS
      : sourceFormatMinor === 1
        ? PORTABLE_EXPORT_V1_1_SECTION_KEYS
        : PORTABLE_EXPORT_SECTION_KEYS;
  for (const key of requiredSectionKeys) {
    if (!Array.isArray(rawSections[key])) {
      return failValidation(
        'INCOMPLETE_BUNDLE',
        `Portable export is missing required section "${key}".`,
      );
    }
    if (typeof rawCounts[key] !== 'number' || rawCounts[key] !== (rawSections[key] as unknown[]).length) {
      return failValidation(
        'INCOMPLETE_BUNDLE',
        `Portable export manifest count mismatch in section "${key}".`,
      );
    }
  }

  // 4. Strict Zod validation (preserving exact raw v1.0/v1.1 payload for SHA-256 verification before upgrading to internal v1.2 representation)
  let bundle: PortableEntityExportBundle;
  let payloadForIntegrityHash: unknown;
  if (sourceFormatMinor === 0) {
    const zodResV10 = PortableEntityExportBundleV10Schema.safeParse(root);
    if (!zodResV10.success) {
      const firstIssue = zodResV10.error.issues[0];
      return failValidation(
        'INVALID_SCHEMA',
        `Portable export v1.0 failed strict schema validation at ${firstIssue?.path.join('.') || 'root'}: ${firstIssue?.message ?? 'invalid schema'}`,
      );
    }
    const v10 = zodResV10.data;
    payloadForIntegrityHash = v10.payload;
    bundle = {
      schemaId: v10.schemaId,
      formatVersion: {
        major: PORTABLE_EXPORT_FORMAT_MAJOR,
        minor: PORTABLE_EXPORT_FORMAT_MINOR,
      },
      payload: {
        ...v10.payload,
        formatVersion: {
          major: PORTABLE_EXPORT_FORMAT_MAJOR,
          minor: PORTABLE_EXPORT_FORMAT_MINOR,
        },
        manifest: {
          counts: {
            ...v10.payload.manifest.counts,
            bankStatementMovements: 0,
            reconciliationAllocations: 0,
            reconciliationRuns: 0,
            routineTemplates: 0,
            bankPaymentReviews: 0,
            bankPaymentDismissals: 0,
          },
        },
        sections: {
          ...v10.payload.sections,
          sourceSnapshots: v10.payload.sections.sourceSnapshots.map((snap) => ({
            ...snap,
            currency: 'CLP',
            rcvReading: null,
          })),
          bankStatementMovements: [],
          reconciliationAllocations: [],
          reconciliationRuns: [],
          routineTemplates: [],
          bankPaymentReviews: [],
          bankPaymentDismissals: [],
        },
      },
      integrity: v10.integrity,
    };
  } else if (sourceFormatMinor === 1) {
    const zodResV11 = PortableEntityExportBundleV11Schema.safeParse(root);
    if (!zodResV11.success) {
      const firstIssue = zodResV11.error.issues[0];
      return failValidation(
        'INVALID_SCHEMA',
        `Portable export v1.1 failed strict schema validation at ${firstIssue?.path.join('.') || 'root'}: ${firstIssue?.message ?? 'invalid schema'}`,
      );
    }
    const v11 = zodResV11.data;
    payloadForIntegrityHash = v11.payload;
    bundle = {
      schemaId: v11.schemaId,
      formatVersion: {
        major: PORTABLE_EXPORT_FORMAT_MAJOR,
        minor: PORTABLE_EXPORT_FORMAT_MINOR,
      },
      payload: {
        ...v11.payload,
        formatVersion: {
          major: PORTABLE_EXPORT_FORMAT_MAJOR,
          minor: PORTABLE_EXPORT_FORMAT_MINOR,
        },
        manifest: {
          counts: {
            ...v11.payload.manifest.counts,
            bankPaymentReviews: 0,
            bankPaymentDismissals: 0,
          },
        },
        sections: {
          ...v11.payload.sections,
          sourceSnapshots: v11.payload.sections.sourceSnapshots.map((snap) => ({
            ...snap,
            rcvReading: null,
          })),
          bankStatementMovements: v11.payload.sections.bankStatementMovements.map((mov) => ({
            ...mov,
            ruts: null,
            folios: [],
            invoiceFolios: [],
            reversed: false,
          })),
          reconciliationAllocations: v11.payload.sections.reconciliationAllocations.map((alloc) => ({
            ...alloc,
            reviewSeq: null,
          })),
          bankPaymentReviews: [],
          bankPaymentDismissals: [],
        },
      },
      integrity: v11.integrity,
    };
  } else {
    const zodRes = PortableEntityExportBundleSchema.safeParse(root);
    if (!zodRes.success) {
      const firstIssue = zodRes.error.issues[0];
      return failValidation(
        'INVALID_SCHEMA',
        `Portable export failed strict schema validation at ${firstIssue?.path.join('.') || 'root'}: ${firstIssue?.message ?? 'invalid schema'}`,
      );
    }
    bundle = zodRes.data;
    payloadForIntegrityHash = bundle.payload;
  }

  const { payload, integrity } = bundle;
  const { sourceScope, sections } = payload;

  // 5. Single-entity & single-tenant purity check (no mixed companies!)
  for (const sectionKey of PORTABLE_EXPORT_SECTION_KEYS) {
    const rows = sections[sectionKey] as readonly {
      readonly sourceTenantId: string;
      readonly sourceLegalEntityId: string;
    }[];
    for (const row of rows) {
      if (
        row.sourceTenantId !== sourceScope.tenantId ||
        row.sourceLegalEntityId !== sourceScope.legalEntityId
      ) {
        return failValidation(
          'MIXED_ENTITY_BUNDLE',
          `Section "${sectionKey}" contains records belonging to a different tenant or legal entity.`,
        );
      }
    }
  }

  // Ensure zero conflicting tax identifiers for the same scheme within one entity
  const seenTaxByScheme = new Map<string, string>();
  for (const ti of sections.taxIdentifiers) {
    const prev = seenTaxByScheme.get(ti.scheme);
    if (prev && prev !== ti.value) {
      return failValidation(
        'MIXED_ENTITY_BUNDLE',
        `Conflicting tax identifiers for scheme "${ti.scheme}" inside a single-entity export.`,
      );
    }
    seenTaxByScheme.set(ti.scheme, ti.value);
  }
  if (sourceScope.primaryTaxIdentifier) {
    const expected = sourceScope.primaryTaxIdentifier;
    const listed = seenTaxByScheme.get(expected.scheme);
    if (!listed || listed !== expected.value) {
      return failValidation(
        'MIXED_ENTITY_BUNDLE',
        `sourceScope.primaryTaxIdentifier does not match taxIdentifiers section for scheme "${expected.scheme}".`,
      );
    }
  }

  // 6. Internal referential integrity + duplicate-id checks across all id-bearing sections
  const idBearingSections: readonly (readonly [string, readonly { readonly id: string }[]])[] = [
    ['taxIdentifiers', sections.taxIdentifiers],
    ['ruleEvents', sections.ruleEvents],
    ['obligationIngestions', sections.obligationIngestions],
    ['obligationLinks', sections.obligationLinks],
    ['unmatchedCessions', sections.unmatchedCessions],
    ['unmatchedBankOutflows', sections.unmatchedBankOutflows],
    ['decisionEvents', sections.decisionEvents],
    ['payeeAccountEvents', sections.payeeAccountEvents],
    ['paymentBatchItems', sections.paymentBatchItems],
    ['paymentBatchReceipts', sections.paymentBatchReceipts],
    ['paymentBatchLifecycleEvents', sections.paymentBatchLifecycleEvents],
    ['reconciliationRuns', sections.reconciliationRuns],
    ['routineTemplates', sections.routineTemplates],
  ];
  for (const [secName, rows] of idBearingSections) {
    const uniq = collectUniqueIds(rows, secName);
    if (!uniq.ok) return failValidation('INVALID_SCHEMA', uniq.message);
  }
  const ruleVersionIdsRes = collectUniqueIds(sections.ruleVersions, 'ruleVersions');
  if (!ruleVersionIdsRes.ok) return failValidation('INVALID_SCHEMA', ruleVersionIdsRes.message);
  const snapshotIdsRes = collectUniqueIds(sections.sourceSnapshots, 'sourceSnapshots');
  if (!snapshotIdsRes.ok) return failValidation('INVALID_SCHEMA', snapshotIdsRes.message);
  const obligationIdsRes = collectUniqueIds(sections.obligations, 'obligations');
  if (!obligationIdsRes.ok) return failValidation('INVALID_SCHEMA', obligationIdsRes.message);
  const evidenceIdsRes = collectUniqueIds(sections.evidence, 'evidence');
  if (!evidenceIdsRes.ok) return failValidation('INVALID_SCHEMA', evidenceIdsRes.message);
  const assessmentIdsRes = collectUniqueIds(sections.assessments, 'assessments');
  if (!assessmentIdsRes.ok) return failValidation('INVALID_SCHEMA', assessmentIdsRes.message);
  const decisionIdsRes = collectUniqueIds(sections.decisions, 'decisions');
  if (!decisionIdsRes.ok) return failValidation('INVALID_SCHEMA', decisionIdsRes.message);
  const payeeIdsRes = collectUniqueIds(sections.payees, 'payees');
  if (!payeeIdsRes.ok) return failValidation('INVALID_SCHEMA', payeeIdsRes.message);
  const payeeAccountIdsRes = collectUniqueIds(sections.payeeAccounts, 'payeeAccounts');
  if (!payeeAccountIdsRes.ok) return failValidation('INVALID_SCHEMA', payeeAccountIdsRes.message);
  const batchIdsRes = collectUniqueIds(sections.paymentBatches, 'paymentBatches');
  if (!batchIdsRes.ok) return failValidation('INVALID_SCHEMA', batchIdsRes.message);
  const movementIdsRes = collectUniqueIds(sections.bankStatementMovements, 'bankStatementMovements');
  if (!movementIdsRes.ok) return failValidation('INVALID_SCHEMA', movementIdsRes.message);
  const allocationIdsRes = collectUniqueIds(
    sections.reconciliationAllocations,
    'reconciliationAllocations',
  );
  if (!allocationIdsRes.ok) return failValidation('INVALID_SCHEMA', allocationIdsRes.message);

  const ruleVersionIds = ruleVersionIdsRes.ids;
  const snapshotIds = snapshotIdsRes.ids;
  const obligationIds = obligationIdsRes.ids;
  const evidenceIds = evidenceIdsRes.ids;
  const assessmentIds = assessmentIdsRes.ids;
  const decisionIds = decisionIdsRes.ids;
  const payeeIds = payeeIdsRes.ids;
  const payeeAccountIds = payeeAccountIdsRes.ids;
  const batchIds = batchIdsRes.ids;
  const movementIds = movementIdsRes.ids;
  const allocationIds = allocationIdsRes.ids;

  for (const row of sections.ruleEvents) {
    if (!ruleVersionIds.has(row.ruleVersionId)) {
      return failValidation('DANGLING_REFERENCE', 'ruleEvents references missing ruleVersionId.');
    }
  }
  for (const row of sections.obligationIngestions) {
    if (!obligationIds.has(row.obligationId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'obligationIngestions references missing obligationId.',
      );
    }
  }
  for (const row of sections.obligationLinks) {
    if (!obligationIds.has(row.fromObligationId) || !obligationIds.has(row.toObligationId)) {
      return failValidation('DANGLING_REFERENCE', 'obligationLinks references missing obligationId.');
    }
  }
  for (const row of sections.evidence) {
    if (!obligationIds.has(row.obligationId) || !snapshotIds.has(row.sourceSnapshotId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'evidence references missing obligationId or sourceSnapshotId.',
      );
    }
  }
  for (const row of sections.unmatchedCessions) {
    if (!snapshotIds.has(row.sourceSnapshotId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'unmatchedCessions references missing sourceSnapshotId.',
      );
    }
  }
  for (const row of sections.unmatchedBankOutflows) {
    if (!snapshotIds.has(row.sourceSnapshotId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'unmatchedBankOutflows references missing sourceSnapshotId.',
      );
    }
  }
  const obligationById = new Map(sections.obligations.map((o) => [o.id, o]));
  const snapshotById = new Map(sections.sourceSnapshots.map((s) => [s.id, s]));
  const toCoreSnapshot = (
    snap: PortableEntityExportPayload['sections']['sourceSnapshots'][number],
  ): SourceSnapshot => ({
    id: snap.id,
    source: snap.source,
    status: snap.status,
    effectiveAt: new Date(snap.effectiveAt),
    recordedAt: new Date(snap.recordedAt),
    validUntil: new Date(snap.validUntil),
    ...(snap.windowStart ? { windowStart: new Date(snap.windowStart) } : {}),
    ...(snap.windowEnd ? { windowEnd: new Date(snap.windowEnd) } : {}),
  });
  const allCoreSnapshots: SourceSnapshot[] = sections.sourceSnapshots.map(toCoreSnapshot);
  const evidenceById = new Map(sections.evidence.map((e) => [e.id, e]));
  const cessionEvidenceByOblId = new Map<string, number[]>();
  for (const ev of sections.evidence) {
    if (ev.kind === 'sii_rpetc_cession') {
      const list = cessionEvidenceByOblId.get(ev.obligationId);
      const recMs = Date.parse(ev.recordedAt);
      if (list) list.push(recMs);
      else cessionEvidenceByOblId.set(ev.obligationId, [recMs]);
    }
  }
  const assessmentEvidenceByAsmId = new Map<
    string,
    PortableEntityExportPayload['sections']['assessmentEvidence'][number][]
  >();
  for (const row of sections.assessmentEvidence) {
    if (!assessmentIds.has(row.assessmentId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'assessmentEvidence references missing assessmentId.',
      );
    }
    if (row.sourceSnapshotId && !snapshotIds.has(row.sourceSnapshotId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'assessmentEvidence references missing sourceSnapshotId.',
      );
    }
    if (row.evidenceId && !evidenceIds.has(row.evidenceId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'assessmentEvidence references missing evidenceId.',
      );
    }
    const list = assessmentEvidenceByAsmId.get(row.assessmentId);
    if (list) list.push(row);
    else assessmentEvidenceByAsmId.set(row.assessmentId, [row]);
  }

  for (const row of sections.assessments) {
    const obligation = obligationById.get(row.obligationId);
    if (!obligation) {
      return failValidation('DANGLING_REFERENCE', 'assessments references missing obligationId.');
    }
    // Hard Invariant #1 (No False `clean`): every clean cession assessment MUST be backed by
    // linked complete, non-expired-at-evaluation `sii_rpetc` snapshots that satisfy
    // `resolveRpetcCoverage` from the obligation's issue date through the historical assessment
    // timestamp (respecting windowStart/windowEnd and freshness limits), with
    // `cleanValidUntil <= coverage.validUntil` and zero visible cession evidence.
    if (
      row.result === 'clean' &&
      (row.controlKey === 'cl.sii.rpetc_cession' || row.controlKey === 'cession_control')
    ) {
      if (!row.cleanValidUntil) {
        return failValidation(
          'INVALID_SCHEMA',
          'Clean cession assessment must carry a non-null cleanValidUntil.',
        );
      }
      const asmRecordedAt = new Date(row.recordedAt);
      const asmRecordedMs = asmRecordedAt.getTime();
      const asmCleanValidUntilMs = Date.parse(row.cleanValidUntil);
      const links = assessmentEvidenceByAsmId.get(row.id) ?? [];

      const visibleCessions = (cessionEvidenceByOblId.get(row.obligationId) ?? []).filter(
        (recMs) => recMs <= asmRecordedMs,
      );
      if (visibleCessions.length > 0) {
        return failValidation(
          'INVALID_SCHEMA',
          'Clean cession assessment contradicts visible sii_rpetc_cession evidence.',
        );
      }

      const linkedSnapshots: SourceSnapshot[] = [];
      for (const link of links) {
        if (link.evidenceId) {
          const ev = evidenceById.get(link.evidenceId);
          if (ev?.kind === 'sii_rpetc_cession') {
            return failValidation(
              'INVALID_SCHEMA',
              'Clean cession assessment cannot reference sii_rpetc_cession evidence.',
            );
          }
        }
        if (link.sourceSnapshotId) {
          const snap = snapshotById.get(link.sourceSnapshotId);
          if (snap) {
            linkedSnapshots.push(toCoreSnapshot(snap));
          }
        }
      }

      const linkedCoverage = resolveRpetcCoverage({
        from: new Date(obligation.issuedAt),
        snapshots: linkedSnapshots,
        asOfRecordedAt: asmRecordedAt,
        evaluatedAt: asmRecordedAt,
        maxSnapshotAgeMs: DEFAULT_MAX_SNAPSHOT_AGE_MS,
      });
      if (!linkedCoverage.covered || asmCleanValidUntilMs > linkedCoverage.validUntil.getTime()) {
        return failValidation(
          'INVALID_SCHEMA',
          `Clean cession assessment lacks valid linked RPETC period coverage at assessment time (${linkedCoverage.covered ? 'CLEAN_VALID_UNTIL_EXCEEDS_SNAPSHOT' : linkedCoverage.gap}).`,
        );
      }

      // Also evaluate against ALL snapshots visible at the historical assessment time so a newer
      // overlapping partial/failed cut cannot be hidden by omitting it from assessmentEvidence.
      const allVisibleCoverage = resolveRpetcCoverage({
        from: new Date(obligation.issuedAt),
        snapshots: allCoreSnapshots,
        asOfRecordedAt: asmRecordedAt,
        evaluatedAt: asmRecordedAt,
        maxSnapshotAgeMs: DEFAULT_MAX_SNAPSHOT_AGE_MS,
      });
      if (
        !allVisibleCoverage.covered ||
        asmCleanValidUntilMs > allVisibleCoverage.validUntil.getTime()
      ) {
        return failValidation(
          'INVALID_SCHEMA',
          `Clean cession assessment is invalidated by historically visible RPETC snapshots (${allVisibleCoverage.covered ? 'CLEAN_VALID_UNTIL_EXCEEDS_SNAPSHOT' : allVisibleCoverage.gap}).`,
        );
      }
    }
  }
  for (const row of sections.decisions) {
    if (!obligationIds.has(row.obligationId) || !assessmentIds.has(row.assessmentId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'decisions references missing obligationId or assessmentId.',
      );
    }
  }
  for (const row of sections.decisionEvents) {
    if (!decisionIds.has(row.decisionId)) {
      return failValidation('DANGLING_REFERENCE', 'decisionEvents references missing decisionId.');
    }
    if (row.causedByAssessmentId && !assessmentIds.has(row.causedByAssessmentId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'decisionEvents references missing causedByAssessmentId.',
      );
    }
  }
  const supersedesMap = new Map<string, string>();
  for (const row of sections.payeeAccounts) {
    if (!payeeIds.has(row.payeeId)) {
      return failValidation('DANGLING_REFERENCE', 'payeeAccounts references missing payeeId.');
    }
    if (row.supersedesAccountId) {
      if (!payeeAccountIds.has(row.supersedesAccountId) || row.supersedesAccountId === row.id) {
        return failValidation(
          'DANGLING_REFERENCE',
          'payeeAccounts references missing or self-referential supersedesAccountId.',
        );
      }
      supersedesMap.set(row.id, row.supersedesAccountId);
    }
  }
  // Cycle detection on payeeAccounts.supersedesAccountId
  for (const startId of supersedesMap.keys()) {
    const visited = new Set<string>();
    let cur: string | undefined = startId;
    while (cur) {
      if (visited.has(cur)) {
        return failValidation(
          'DANGLING_REFERENCE',
          'Cycle detected in payeeAccounts.supersedesAccountId chain.',
        );
      }
      visited.add(cur);
      cur = supersedesMap.get(cur);
    }
  }
  for (const row of sections.payeeAccountEvents) {
    if (!payeeIds.has(row.payeeId) || !payeeAccountIds.has(row.accountId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'payeeAccountEvents references missing payeeId or accountId.',
      );
    }
  }
  for (const row of sections.paymentBatchItems) {
    if (
      !batchIds.has(row.batchId) ||
      !obligationIds.has(row.obligationId) ||
      !decisionIds.has(row.decisionId) ||
      !assessmentIds.has(row.assessmentId)
    ) {
      return failValidation(
        'DANGLING_REFERENCE',
        'paymentBatchItems references missing batchId, obligationId, decisionId, or assessmentId.',
      );
    }
  }
  for (const row of sections.paymentBatchReceipts) {
    if (!batchIds.has(row.batchId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'paymentBatchReceipts references missing batchId.',
      );
    }
  }
  for (const row of sections.paymentBatchLifecycleEvents) {
    if (!batchIds.has(row.batchId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'paymentBatchLifecycleEvents references missing batchId.',
      );
    }
    if (row.causedByAssessmentId && !assessmentIds.has(row.causedByAssessmentId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'paymentBatchLifecycleEvents references missing causedByAssessmentId.',
      );
    }
    for (const oblId of row.affectedObligationIds) {
      if (!obligationIds.has(oblId)) {
        return failValidation(
          'DANGLING_REFERENCE',
          'paymentBatchLifecycleEvents references missing affectedObligationId.',
        );
      }
    }
  }

  // 019 reconciliation ledger checks: unique movement dedupKey per (accountKey, currency), FKs, acyclic supersedes
  const seenMovementDedupKeys = new Set<string>();
  for (const row of sections.bankStatementMovements) {
    if (!snapshotIds.has(row.sourceSnapshotId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'bankStatementMovements references missing sourceSnapshotId.',
      );
    }
    const compositeKey = `${row.accountKey}\u0000${row.currency}\u0000${row.dedupKey}`;
    if (seenMovementDedupKeys.has(compositeKey)) {
      return failValidation(
        'INVALID_SCHEMA',
        'Duplicate (accountKey, currency, dedupKey) in bankStatementMovements.',
      );
    }
    seenMovementDedupKeys.add(compositeKey);
  }

  // v1.2 bank payment reviews & dismissals referential integrity checks
  const nonCreditNoteSuppliers = new Set(
    sections.obligations.filter((o) => o.documentType !== 'dte_61').map((o) => o.issuerRut),
  );
  const reviewMovementSeqKeys = new Set<string>();
  const reviewIdemKeys = new Set<string>();
  for (const row of sections.bankPaymentReviews) {
    if (!movementIds.has(row.movementId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'bankPaymentReviews references missing movementId.',
      );
    }
    const seqKey = `${row.movementId}\u0000${row.seq}`;
    if (reviewMovementSeqKeys.has(seqKey)) {
      return failValidation(
        'INVALID_SCHEMA',
        'Duplicate (movementId, seq) in bankPaymentReviews.',
      );
    }
    reviewMovementSeqKeys.add(seqKey);

    const idemKey = `${row.idempotencyKey}\u0000${row.movementId}`;
    if (reviewIdemKeys.has(idemKey)) {
      return failValidation(
        'INVALID_SCHEMA',
        'Duplicate (idempotencyKey, movementId) in bankPaymentReviews.',
      );
    }
    reviewIdemKeys.add(idemKey);

    if (row.supplierRut !== null && !row.isAdvance && !nonCreditNoteSuppliers.has(row.supplierRut)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'bankPaymentReviews supplierRut does not match any non-credit-note obligation in bundle.',
      );
    }
  }

  const seenDismissalKeys = new Set<string>();
  for (const row of sections.bankPaymentDismissals) {
    if (!obligationIds.has(row.obligationId) || !movementIds.has(row.movementId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'bankPaymentDismissals references missing obligationId or movementId.',
      );
    }
    if (row.reviewSeq > 0 && !reviewMovementSeqKeys.has(`${row.movementId}\u0000${row.reviewSeq}`)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'bankPaymentDismissals references missing (movementId, reviewSeq) in bankPaymentReviews.',
      );
    }
    const dismissalKey = `${row.obligationId}\u0000${row.movementId}\u0000${row.reviewSeq}`;
    if (seenDismissalKeys.has(dismissalKey)) {
      return failValidation(
        'INVALID_SCHEMA',
        'Duplicate (obligationId, movementId, reviewSeq) in bankPaymentDismissals.',
      );
    }
    seenDismissalKeys.add(dismissalKey);
  }

  const allocationSupersedesMap = new Map<string, string>();
  for (const row of sections.reconciliationAllocations) {
    if (row.movementId && !movementIds.has(row.movementId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'reconciliationAllocations references missing movementId.',
      );
    }
    if (
      row.reviewSeq !== null &&
      (!row.movementId || !reviewMovementSeqKeys.has(`${row.movementId}\u0000${row.reviewSeq}`))
    ) {
      return failValidation(
        'DANGLING_REFERENCE',
        'reconciliationAllocations references missing (movementId, reviewSeq) in bankPaymentReviews.',
      );
    }
    if (row.obligationId && !obligationIds.has(row.obligationId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'reconciliationAllocations references missing obligationId.',
      );
    }
    if (row.batchId && !batchIds.has(row.batchId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'reconciliationAllocations references missing batchId.',
      );
    }
    for (const candId of row.candidateObligationIds) {
      if (!obligationIds.has(candId)) {
        return failValidation(
          'DANGLING_REFERENCE',
          'reconciliationAllocations references missing candidateObligationId.',
        );
      }
    }
    if (row.supersedesAllocationId) {
      if (
        !allocationIds.has(row.supersedesAllocationId) ||
        row.supersedesAllocationId === row.id
      ) {
        return failValidation(
          'DANGLING_REFERENCE',
          'reconciliationAllocations references missing or self-referential supersedesAllocationId.',
        );
      }
      allocationSupersedesMap.set(row.id, row.supersedesAllocationId);
    }
  }
  for (const startId of allocationSupersedesMap.keys()) {
    const visited = new Set<string>();
    let cur: string | undefined = startId;
    while (cur) {
      if (visited.has(cur)) {
        return failValidation(
          'DANGLING_REFERENCE',
          'Cycle detected in reconciliationAllocations.supersedesAllocationId chain.',
        );
      }
      visited.add(cur);
      cur = allocationSupersedesMap.get(cur);
    }
  }

  for (const row of sections.reconciliationRuns) {
    if (row.sourceSnapshotId && !snapshotIds.has(row.sourceSnapshotId)) {
      return failValidation(
        'DANGLING_REFERENCE',
        'reconciliationRuns references missing sourceSnapshotId.',
      );
    }
  }

  const seenRoutineTemplateVersions = new Set<string>();
  for (const row of sections.routineTemplates) {
    const key = `${row.templateKey}\u0000${row.version}`;
    if (seenRoutineTemplateVersions.has(key)) {
      return failValidation(
        'INVALID_SCHEMA',
        'Duplicate (templateKey, version) in routineTemplates.',
      );
    }
    seenRoutineTemplateVersions.add(key);
  }

  // 7. Integrity hash verification (last, after full schema & reference checks)
  const computedSha256 = sha256HexPure(canonicalizePortableJson(payloadForIntegrityHash));
  if (computedSha256 !== integrity.payloadSha256) {
    return failValidation(
      'INTEGRITY_HASH_MISMATCH',
      'Portable export integrity.payloadSha256 does not match canonical payload digest.',
    );
  }

  return {
    ok: true,
    bundle,
    payloadSha256: computedSha256,
    sourceFormatVersion: {
      major: PORTABLE_EXPORT_FORMAT_MAJOR,
      minor: sourceFormatMinor,
    },
  };
}

// ---------------------------------------------------------------------------
// Cross-Installation Parity Snapshot & Comparator (ID-independent)
// ---------------------------------------------------------------------------

export interface InstallationRuleSummary {
  readonly ruleKey: string;
  readonly version: number;
  readonly mode: z.infer<typeof RuleModeSchema>;
  readonly shadowMatches: number;
  readonly shadowConflicts: number;
  readonly definitionDigestSha256: string;
  readonly eventTypes: readonly string[];
  readonly recordedAt: string;
}

export interface InstallationSourceCutSummary {
  readonly source: string;
  readonly status: string;
  readonly currency?: string;
  readonly payloadSha256: string;
  readonly effectiveAt: string;
  readonly validUntil: string;
  readonly windowStart: string | null;
  readonly windowEnd: string | null;
  readonly accountKey: string | null;
  readonly rcvReadingDigestSha256?: string | null;
}

export interface InstallationReconciliationMovementSummary {
  readonly accountKey: string;
  readonly currency: string;
  readonly dedupKey: string;
  readonly direction: string;
  readonly movementKind: string;
  readonly amountClp: number;
  readonly postedAt: string;
  readonly reversed?: boolean;
}

export interface InstallationReconciliationAllocationSummary {
  readonly allocationKind: string;
  readonly matchRule: string;
  readonly allocatedAmountClp: number;
  readonly resolutionType: string | null;
  readonly causeCode: string;
  readonly obligationBusinessKey: string | null;
  readonly movementDedupKey: string | null;
  readonly hasSupersedes: boolean;
  readonly hasReviewSeq?: boolean;
}

export interface InstallationBankPaymentReviewSummary {
  readonly movementDedupKey: string;
  readonly idempotencyKey: string;
  readonly reason: string;
  readonly supplierRut: string | null;
  readonly remainderReason: string | null;
  readonly isAdvance: boolean;
  readonly unlistedAdvance: boolean;
  readonly confirmedDifferentRut: boolean;
  readonly recordedAt: string;
}

export interface InstallationBankPaymentDismissalSummary {
  readonly obligationBusinessKey: string;
  readonly movementDedupKey: string;
  readonly hasReviewSeq: boolean;
  readonly reason: string;
  readonly recordedAt: string;
}

export interface InstallationReconciliationRunSummary {
  readonly accountKey: string;
  readonly currency: string;
  readonly triggerKind: string;
  readonly insertedMovements: number;
  readonly deduplicatedMovements: number;
  readonly autoAllocationsCount: number;
  readonly ambiguousHoldsCount: number;
  readonly paymentInstructionsEmitted: number;
}

export interface InstallationRoutineTemplateSummary {
  readonly templateKey: string;
  readonly version: number;
  readonly name: string;
  readonly scheduleCadence: string;
  readonly requiredSources: readonly string[];
  readonly ruleSpecsDigestSha256: string;
  readonly replicatedFromTemplateKey: string | null;
}

export interface InstallationObligationSummary {
  readonly businessKey: string; // issuerRut|documentType|folio
  readonly amountClp: number;
  readonly issuedAt: string;
  readonly effectiveAt: string;
  readonly siiReceivedAt: string | null;
  readonly ingestionAmountsClp?: readonly (number | null)[];
  readonly latestAssessmentsByControl: Readonly<
    Record<
      string,
      {
        readonly result: string;
        readonly reasonCode: string;
        readonly cleanValidUntil: string | null;
      }
    >
  >;
  readonly decisions: readonly {
    readonly idempotencyKey: string;
    readonly action: string;
    readonly rationale: string;
    readonly recordedAt: string;
    readonly statuses: readonly string[];
  }[];
}

export interface InstallationBatchSummary {
  readonly bankFormat: string;
  readonly rowCount: number;
  readonly totalAmountClp: number;
  readonly csvSha256: string;
  readonly receiptIsBankConfirmation: boolean | null;
  readonly lifecycleEvents: readonly string[];
}

export interface InstallationDomainSnapshot {
  readonly legalName: string;
  readonly countryCode: string;
  readonly taxIdentifiers: readonly string[]; // sorted "scheme:value"
  readonly rules: readonly InstallationRuleSummary[];
  readonly sourcesAndCuts: readonly InstallationSourceCutSummary[];
  readonly obligations: readonly InstallationObligationSummary[];
  readonly paymentBatches: readonly InstallationBatchSummary[];
  readonly reconciliationMovements?: readonly InstallationReconciliationMovementSummary[];
  readonly reconciliationAllocations?: readonly InstallationReconciliationAllocationSummary[];
  readonly reconciliationRuns?: readonly InstallationReconciliationRunSummary[];
  readonly routineTemplates?: readonly InstallationRoutineTemplateSummary[];
  readonly bankPaymentReviews?: readonly InstallationBankPaymentReviewSummary[];
  readonly bankPaymentDismissals?: readonly InstallationBankPaymentDismissalSummary[];
  readonly activePermissionsCount: number;
  readonly activeMcpKeysCount: number;
}

export interface CrossInstallationParityResult {
  readonly parityPassed: boolean;
  readonly differences: readonly string[];
  readonly comparedCounts: {
    readonly rules: number;
    readonly sourcesAndCuts: number;
    readonly obligations: number;
    readonly paymentBatches: number;
    readonly reconciliationMovements: number;
    readonly reconciliationAllocations: number;
    readonly reconciliationRuns: number;
    readonly routineTemplates: number;
    readonly bankPaymentReviews: number;
    readonly bankPaymentDismissals: number;
  };
}

/**
 * Compares two isolated installations purely by domain content (rules, sources/cuts,
 * obligations, assessments, decisions/events, and batch receipts), ignoring
 * installation-local UUIDs, tenant/entity IDs, and local auth identities.
 */
export function compareInstallationSnapshots(
  source: InstallationDomainSnapshot,
  restored: InstallationDomainSnapshot,
): CrossInstallationParityResult {
  const differences: string[] = [];

  if (source.legalName !== restored.legalName) {
    differences.push(`legalName mismatch: "${source.legalName}" vs "${restored.legalName}"`);
  }
  if (source.countryCode !== restored.countryCode) {
    differences.push(`countryCode mismatch: "${source.countryCode}" vs "${restored.countryCode}"`);
  }
  if (canonicalizePortableJson([...source.taxIdentifiers].sort()) !== canonicalizePortableJson([...restored.taxIdentifiers].sort())) {
    differences.push('taxIdentifiers mismatch between source and restored installation');
  }

  const sortRules = (rules: readonly InstallationRuleSummary[]) =>
    [...rules].sort((a, b) =>
      a.ruleKey === b.ruleKey ? a.version - b.version : compareCodeUnits(a.ruleKey, b.ruleKey),
    );
  const sRules = sortRules(source.rules);
  const rRules = sortRules(restored.rules);
  if (canonicalizePortableJson(sRules) !== canonicalizePortableJson(rRules)) {
    differences.push(
      `rules mismatch (source=${sRules.length}, restored=${rRules.length})`,
    );
  }

  const sortCuts = (cuts: readonly InstallationSourceCutSummary[]) =>
    [...cuts]
      .map((c) => ({
        ...c,
        currency: c.currency ?? 'CLP',
        rcvReadingDigestSha256: c.rcvReadingDigestSha256 ?? null,
      }))
      .sort((a, b) =>
        compareCodeUnits(
          `${a.source}|${a.currency}|${a.effectiveAt}|${a.payloadSha256}|${a.validUntil}|${a.rcvReadingDigestSha256 ?? ''}`,
          `${b.source}|${b.currency}|${b.effectiveAt}|${b.payloadSha256}|${b.validUntil}|${b.rcvReadingDigestSha256 ?? ''}`,
        ),
      );
  const sCuts = sortCuts(source.sourcesAndCuts);
  const rCuts = sortCuts(restored.sourcesAndCuts);
  if (canonicalizePortableJson(sCuts) !== canonicalizePortableJson(rCuts)) {
    differences.push(
      `sourcesAndCuts mismatch (source=${sCuts.length}, restored=${rCuts.length})`,
    );
  }

  const sortObls = (obls: readonly InstallationObligationSummary[]) =>
    [...obls]
      .map((o) => ({
        ...o,
        decisions: [...o.decisions].sort((a, b) =>
          compareCodeUnits(a.idempotencyKey, b.idempotencyKey),
        ),
      }))
      .sort((a, b) => compareCodeUnits(a.businessKey, b.businessKey));
  const sObls = sortObls(source.obligations);
  const rObls = sortObls(restored.obligations);
  if (sObls.length !== rObls.length) {
    differences.push(`obligations count mismatch (source=${sObls.length}, restored=${rObls.length})`);
  } else {
    for (let i = 0; i < sObls.length; i += 1) {
      if (canonicalizePortableJson(sObls[i]) !== canonicalizePortableJson(rObls[i])) {
        differences.push(
          `obligation divergence at ${sObls[i]!.businessKey} vs ${rObls[i]!.businessKey}`,
        );
      }
    }
  }

  const sortBatches = (batches: readonly InstallationBatchSummary[]) =>
    [...batches].sort((a, b) =>
      compareCodeUnits(
        `${a.bankFormat}|${a.csvSha256}|${a.rowCount}`,
        `${b.bankFormat}|${b.csvSha256}|${b.rowCount}`,
      ),
    );
  const sBatches = sortBatches(source.paymentBatches);
  const rBatches = sortBatches(restored.paymentBatches);
  if (canonicalizePortableJson(sBatches) !== canonicalizePortableJson(rBatches)) {
    differences.push(
      `paymentBatches mismatch (source=${sBatches.length}, restored=${rBatches.length})`,
    );
  }

  const sortMovements = (rows: readonly InstallationReconciliationMovementSummary[] = []) =>
    [...rows]
      .map((m) => ({ ...m, reversed: m.reversed ?? false }))
      .sort((a, b) =>
        compareCodeUnits(
          `${a.accountKey}|${a.currency}|${a.dedupKey}`,
          `${b.accountKey}|${b.currency}|${b.dedupKey}`,
        ),
      );
  const sMovements = sortMovements(source.reconciliationMovements);
  const rMovements = sortMovements(restored.reconciliationMovements);
  if (canonicalizePortableJson(sMovements) !== canonicalizePortableJson(rMovements)) {
    differences.push(
      `reconciliationMovements mismatch (source=${sMovements.length}, restored=${rMovements.length})`,
    );
  }

  const sortAllocations = (rows: readonly InstallationReconciliationAllocationSummary[] = []) =>
    [...rows]
      .map((a) => ({ ...a, hasReviewSeq: a.hasReviewSeq ?? false }))
      .sort((a, b) =>
        compareCodeUnits(
          `${a.movementDedupKey ?? ''}|${a.obligationBusinessKey ?? ''}|${a.allocationKind}|${a.matchRule}|${a.allocatedAmountClp}|${a.resolutionType ?? ''}|${a.causeCode}|${a.hasSupersedes}|${a.hasReviewSeq}`,
          `${b.movementDedupKey ?? ''}|${b.obligationBusinessKey ?? ''}|${b.allocationKind}|${b.matchRule}|${b.allocatedAmountClp}|${b.resolutionType ?? ''}|${b.causeCode}|${b.hasSupersedes}|${b.hasReviewSeq}`,
        ),
      );
  const sAllocations = sortAllocations(source.reconciliationAllocations);
  const rAllocations = sortAllocations(restored.reconciliationAllocations);
  if (canonicalizePortableJson(sAllocations) !== canonicalizePortableJson(rAllocations)) {
    differences.push(
      `reconciliationAllocations mismatch (source=${sAllocations.length}, restored=${rAllocations.length})`,
    );
  }

  const sortRuns = (rows: readonly InstallationReconciliationRunSummary[] = []) =>
    [...rows].sort((a, b) =>
      compareCodeUnits(
        `${a.accountKey}|${a.currency}|${a.triggerKind}|${a.insertedMovements}|${a.deduplicatedMovements}|${a.autoAllocationsCount}|${a.ambiguousHoldsCount}`,
        `${b.accountKey}|${b.currency}|${b.triggerKind}|${b.insertedMovements}|${b.deduplicatedMovements}|${b.autoAllocationsCount}|${b.ambiguousHoldsCount}`,
      ),
    );
  const sRuns = sortRuns(source.reconciliationRuns);
  const rRuns = sortRuns(restored.reconciliationRuns);
  if (canonicalizePortableJson(sRuns) !== canonicalizePortableJson(rRuns)) {
    differences.push(
      `reconciliationRuns mismatch (source=${sRuns.length}, restored=${rRuns.length})`,
    );
  }

  const sortTemplates = (rows: readonly InstallationRoutineTemplateSummary[] = []) =>
    [...rows]
      .map((t) => ({ ...t, requiredSources: [...t.requiredSources].sort(compareCodeUnits) }))
      .sort((a, b) =>
        a.templateKey === b.templateKey
          ? a.version - b.version
          : compareCodeUnits(a.templateKey, b.templateKey),
      );
  const sTemplates = sortTemplates(source.routineTemplates);
  const rTemplates = sortTemplates(restored.routineTemplates);
  if (canonicalizePortableJson(sTemplates) !== canonicalizePortableJson(rTemplates)) {
    differences.push(
      `routineTemplates mismatch (source=${sTemplates.length}, restored=${rTemplates.length})`,
    );
  }

  const sortReviews = (rows: readonly InstallationBankPaymentReviewSummary[] = []) =>
    [...rows].sort((a, b) =>
      compareCodeUnits(
        `${a.movementDedupKey}|${a.recordedAt}|${a.idempotencyKey}`,
        `${b.movementDedupKey}|${b.recordedAt}|${b.idempotencyKey}`,
      ),
    );
  const sReviews = sortReviews(source.bankPaymentReviews);
  const rReviews = sortReviews(restored.bankPaymentReviews);
  if (canonicalizePortableJson(sReviews) !== canonicalizePortableJson(rReviews)) {
    differences.push(
      `bankPaymentReviews mismatch (source=${sReviews.length}, restored=${rReviews.length})`,
    );
  }

  const sortDismissals = (rows: readonly InstallationBankPaymentDismissalSummary[] = []) =>
    [...rows].sort((a, b) =>
      compareCodeUnits(
        `${a.obligationBusinessKey}|${a.movementDedupKey}|${a.hasReviewSeq}|${a.recordedAt}`,
        `${b.obligationBusinessKey}|${b.movementDedupKey}|${b.hasReviewSeq}|${b.recordedAt}`,
      ),
    );
  const sDismissals = sortDismissals(source.bankPaymentDismissals);
  const rDismissals = sortDismissals(restored.bankPaymentDismissals);
  if (canonicalizePortableJson(sDismissals) !== canonicalizePortableJson(rDismissals)) {
    differences.push(
      `bankPaymentDismissals mismatch (source=${sDismissals.length}, restored=${rDismissals.length})`,
    );
  }

  return {
    parityPassed: differences.length === 0,
    differences,
    comparedCounts: {
      rules: sRules.length,
      sourcesAndCuts: sCuts.length,
      obligations: sObls.length,
      paymentBatches: sBatches.length,
      reconciliationMovements: sMovements.length,
      reconciliationAllocations: sAllocations.length,
      reconciliationRuns: sRuns.length,
      routineTemplates: sTemplates.length,
      bankPaymentReviews: sReviews.length,
      bankPaymentDismissals: sDismissals.length,
    },
  };
}
