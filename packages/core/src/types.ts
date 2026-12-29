import { z } from 'zod';

export const ControlResultSchema = z.enum([
  'clean',
  'exception',
  'missing_evidence',
  'not_applicable',
]);
export type ControlResult = z.infer<typeof ControlResultSchema>;

export const SourceCoverageStatusSchema = z.enum(['complete', 'partial', 'failed']);
export type SourceCoverageStatus = z.infer<typeof SourceCoverageStatusSchema>;

export const DocumentTypeSchema = z.enum([
  'dte_33', // Factura electrónica afecta (cedible Ley 19.983)
  'dte_34', // Factura electrónica exenta (cedible Ley 19.983)
  'dte_61', // Nota de crédito electrónica (no cedible)
  'dte_56', // Nota de débito electrónica (no cedible)
  'dte_39', // Boleta electrónica (no cedible)
  'other',
]);
export type DocumentType = z.infer<typeof DocumentTypeSchema>;

export const SourceSnapshotSchema = z.object({
  id: z.string().min(1),
  source: z.enum(['sii_rpetc', 'sii_rcv', 'bank_feed', 'erp_po']),
  status: SourceCoverageStatusSchema,
  effectiveAt: z.date(),
  recordedAt: z.date(),
  validUntil: z.date(),
  /** Days the file covers, half-open [start, end), as UTC midnights. Null = unknown. */
  windowStart: z.date().nullable().optional(),
  windowEnd: z.date().nullable().optional(),
  /** `bank_feed` only: hashed account numbers joined by `,`; an empty one is an account the file does not state. */
  accountKey: z.string().nullable().optional(),
});
export type SourceSnapshot = z.infer<typeof SourceSnapshotSchema>;

export const CessionEvidenceSchema = z.object({
  id: z.string().min(1),
  obligationId: z.string().min(1),
  sourceSnapshotId: z.string().min(1),
  cessionaireRut: z.string().min(1),
  cessionaireName: z.string().min(1),
  effectiveAt: z.date(),
  recordedAt: z.date(),
});
export type CessionEvidence = z.infer<typeof CessionEvidenceSchema>;

export const ObligationSchema = z.object({
  id: z.string().min(1),
  issuerRut: z.string().min(1),
  folio: z.string().min(1),
  documentType: DocumentTypeSchema,
  amountClp: z.number().int().nonnegative(),
  issuedAt: z.date(),
  effectiveAt: z.date(),
  recordedAt: z.date(),
});
export type Obligation = z.infer<typeof ObligationSchema>;

export const PriorDecisionSchema = z.object({
  id: z.string().min(1),
  assessmentId: z.string().min(1),
  assessmentResult: ControlResultSchema,
  action: z.enum([
    'approve_for_payment',
    'hold_payment',
    'redirect_to_cessionaire',
    'mark_duplicate',
    'escalate',
  ]),
  status: z.enum(['active', 'superseded_by_recheck', 'revoked']),
  recordedAt: z.date(),
});
export type PriorDecision = z.infer<typeof PriorDecisionSchema>;

export const CessionReasonCodeSchema = z.enum([
  'DOCUMENT_TYPE_NOT_CEDIBLE',
  'CESSION_DETECTED',
  'LATE_CESSION_DETECTED',
  'RPETC_SNAPSHOT_MISSING',
  'RPETC_SNAPSHOT_INCOMPLETE',
  'RPETC_SNAPSHOT_STALE',
  'RPETC_PERIOD_NOT_COVERED',
  'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
]);
export type CessionReasonCode = z.infer<typeof CessionReasonCodeSchema>;

export const CessionAssessmentSchema = z.object({
  controlKey: z.literal('cl.sii.rpetc_cession'),
  result: ControlResultSchema,
  reasonCode: CessionReasonCodeSchema,
  summary: z.string().min(1),
  cleanValidUntil: z.date().nullable(),
  snapshotIds: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  invalidatesPriorDecisionIds: z.array(z.string()),
  evaluatedAt: z.date(),
});
export type CessionAssessment = z.infer<typeof CessionAssessmentSchema>;
