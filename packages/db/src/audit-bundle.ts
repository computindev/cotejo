import crypto from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { DocumentTypeSchema, type DocumentType } from '@cotejo/core';
import { getObligationAuditPack } from './bitemporal-repo.js';
import { withTenantTx, type TenantScope } from './client.js';

export const AUDIT_BUNDLE_SCHEMA_VERSION = 'cotejo.audit_bundle.v1' as const;
export const AUDIT_BUNDLE_ALGORITHM = 'HMAC-SHA256' as const;

export interface AuditBundleIngestionItem {
  id: string;
  source: string;
  rawHash: string;
  isDuplicate: boolean;
  recordedAt: string;
}

export interface AuditBundleLinkedCreditNoteItem {
  linkId: string;
  creditNoteObligationId: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  amountClp: number;
  issuedAt: string;
  linkedAt: string;
}

export interface AuditBundleAssessmentItem {
  id: string;
  controlKey: string;
  result: string;
  reasonCode: string;
  summary: string;
  cleanValidUntil: string | null;
  recordedAt: string;
}

export interface AuditBundleEvidenceItem {
  id: string;
  kind: string;
  sourceSnapshotId: string;
  payload: unknown;
  effectiveAt: string;
  recordedAt: string;
}

export interface AuditBundleDecisionEventItem {
  id: string;
  status: string;
  causedByAssessmentId: string | null;
  reason: string;
  recordedAt: string;
}

export interface AuditBundleDecisionItem {
  id: string;
  assessmentId: string;
  actorId: string;
  action: string;
  rationale: string;
  recordedAt: string;
  events: AuditBundleDecisionEventItem[];
}

export interface SignedAuditBundlePayload {
  schemaVersion: typeof AUDIT_BUNDLE_SCHEMA_VERSION;
  exportedAt: string;
  asOfRecordedAt: string;
  tenantId: string;
  legalEntityId: string;
  issuerLabel: string;
  obligation: {
    id: string;
    issuerRut: string;
    folio: string;
    documentType: DocumentType;
    amountClp: number;
    issuedAt: string;
    recordedAt: string;
  };
  ingestions: AuditBundleIngestionItem[];
  linkedCreditNotes: AuditBundleLinkedCreditNoteItem[];
  assessments: AuditBundleAssessmentItem[];
  evidence: AuditBundleEvidenceItem[];
  decisions: AuditBundleDecisionItem[];
}

export interface SignedAuditBundleIntegrity {
  algorithm: typeof AUDIT_BUNDLE_ALGORITHM;
  payloadSha256: string;
  signature: string;
  keyFingerprint: string;
}

export interface SignedAuditBundle {
  payload: SignedAuditBundlePayload;
  integrity: SignedAuditBundleIntegrity;
}

export interface BuildSignedAuditBundleOptions {
  asOf?: Date | undefined;
  signingSecret: string;
  issuerLabel?: string | undefined;
}

export type AuditBundleVerificationReason =
  | 'OK'
  | 'INVALID_SCHEMA'
  | 'PAYLOAD_HASH_MISMATCH'
  | 'SIGNATURE_MISMATCH';

export interface AuditBundleVerificationResult {
  valid: boolean;
  reason: AuditBundleVerificationReason;
  computedSha256?: string | undefined;
}

const HexSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const HexFingerprintSchema = z.string().regex(/^[0-9a-f]{16}$/);

export const SignedAuditBundlePayloadSchema = z
  .object({
    schemaVersion: z.literal(AUDIT_BUNDLE_SCHEMA_VERSION),
    exportedAt: z.string().min(1),
    asOfRecordedAt: z.string().min(1),
    tenantId: z.string().uuid(),
    legalEntityId: z.string().uuid(),
    issuerLabel: z.string().min(1),
    obligation: z.object({
      id: z.string().uuid(),
      issuerRut: z.string().min(1),
      folio: z.string().min(1),
      documentType: DocumentTypeSchema,
      amountClp: z.number().int().nonnegative(),
      issuedAt: z.string().min(1),
      recordedAt: z.string().min(1),
    }),
    ingestions: z.array(
      z.object({
        id: z.string().uuid(),
        source: z.string(),
        rawHash: z.string(),
        isDuplicate: z.boolean(),
        recordedAt: z.string().min(1),
      }),
    ),
    linkedCreditNotes: z.array(
      z.object({
        linkId: z.string().uuid(),
        creditNoteObligationId: z.string().uuid(),
        issuerRut: z.string().min(1),
        folio: z.string().min(1),
        documentType: DocumentTypeSchema,
        amountClp: z.number().int().nonnegative(),
        issuedAt: z.string().min(1),
        linkedAt: z.string().min(1),
      }),
    ),
    assessments: z.array(
      z.object({
        id: z.string().uuid(),
        controlKey: z.string().min(1),
        result: z.string().min(1),
        reasonCode: z.string().min(1),
        summary: z.string(),
        cleanValidUntil: z.string().nullable(),
        recordedAt: z.string().min(1),
      }),
    ),
    evidence: z.array(
      z.object({
        id: z.string().uuid(),
        kind: z.string().min(1),
        sourceSnapshotId: z.string().uuid(),
        payload: z.unknown(),
        effectiveAt: z.string().min(1),
        recordedAt: z.string().min(1),
      }),
    ),
    decisions: z.array(
      z.object({
        id: z.string().uuid(),
        assessmentId: z.string().uuid(),
        actorId: z.string().min(1),
        action: z.string().min(1),
        rationale: z.string(),
        recordedAt: z.string().min(1),
        events: z.array(
          z.object({
            id: z.string().uuid(),
            status: z.string().min(1),
            causedByAssessmentId: z.string().uuid().nullable(),
            reason: z.string(),
            recordedAt: z.string().min(1),
          }),
        ),
      }),
    ),
  })
  .strict();

export const SignedAuditBundleSchema = z
  .object({
    payload: SignedAuditBundlePayloadSchema,
    integrity: z
      .object({
        algorithm: z.literal(AUDIT_BUNDLE_ALGORITHM),
        payloadSha256: HexSha256Schema,
        signature: HexSha256Schema,
        keyFingerprint: HexFingerprintSchema,
      })
      .strict(),
  })
  .strict();

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic canonical JSON serialization with recursive lexicographical
 * (UTF-16 code-unit) object key sorting and zero insignificant whitespace.
 * Produces byte-identical output across JS runtimes and locales.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }

  const valueType = typeof value;
  if (valueType === 'boolean' || valueType === 'string') {
    return JSON.stringify(value);
  }
  if (valueType === 'number') {
    return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  }
  if (valueType === 'undefined' || valueType === 'function' || valueType === 'symbol') {
    return 'null';
  }
  if (valueType === 'bigint') {
    return JSON.stringify((value as bigint).toString());
  }

  if (
    typeof value === 'object' &&
    value !== null &&
    'toJSON' in value &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    return canonicalizeJson((value as { toJSON: () => unknown }).toJSON());
  }

  if (Array.isArray(value)) {
    const items = value.map((item) => {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        return 'null';
      }
      return canonicalizeJson(item);
    });
    return `[${items.join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort(compareCodeUnits);
  const parts: string[] = [];
  for (const key of keys) {
    const entryValue = record[key];
    if (
      entryValue === undefined ||
      typeof entryValue === 'function' ||
      typeof entryValue === 'symbol'
    ) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonicalizeJson(entryValue)}`);
  }
  return `{${parts.join(',')}}`;
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function hmacSha256Hex(secret: string, message: string): string {
  return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length % 2 !== 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function buildSignatureMessage(
  payloadSha256: string,
  tenantId: string,
  legalEntityId: string,
  asOfRecordedAt: string,
): string {
  return `${payloadSha256}:${tenantId}:${legalEntityId}:${asOfRecordedAt}`;
}

function sortByRecordedAtAndId<T extends { recordedAt: string; id: string }>(
  items: readonly T[],
): T[] {
  return [...items].sort((a, b) => {
    const tDiff = compareCodeUnits(a.recordedAt, b.recordedAt);
    return tDiff !== 0 ? tDiff : compareCodeUnits(a.id, b.id);
  });
}

/**
 * Builds a tamper-evident, HMAC-SHA256 signed bitemporal audit pack bundle
 * for a single obligation visible `AS OF` `options.asOf` (defaults to DB
 * `clock_timestamp()`), using strictly read-only `SELECT` queries under
 * `app_runtime` + FORCE RLS inside `withTenantTx`.
 *
 * Returns `null` if the obligation does not exist in `(tenantId, legalEntityId)`
 * scope or was recorded after `asOf`.
 */
export async function buildSignedAuditBundle(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
  options: BuildSignedAuditBundleOptions,
): Promise<SignedAuditBundle | null> {
  if (!options.signingSecret || options.signingSecret.length === 0) {
    throw new Error('INVALID_SIGNING_SECRET: signingSecret must be non-empty');
  }

  const pack = await getObligationAuditPack(pool, scope, obligationId, options.asOf);
  if (!pack) {
    return null;
  }

  const cutoff = pack.asOfRecordedAt;

  const extra = await withTenantTx(pool, scope, async (client) => {
    const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
    const exportedAt = nowRes.rows[0]!.ts;

    const ingRes = await client.query<{
      id: string;
      source: string;
      raw_hash: string;
      is_duplicate: boolean;
      recorded_at: Date;
    }>(
      `SELECT id, source, raw_hash, is_duplicate, recorded_at
         FROM obligation_ingestions
        WHERE obligation_id = $1
          AND recorded_at <= $2
        ORDER BY recorded_at ASC, id ASC`,
      [obligationId, cutoff],
    );

    const cnRes = await client.query<{
      link_id: string;
      credit_note_obligation_id: string;
      cn_issuer_rut: string;
      cn_folio: string;
      cn_document_type: DocumentType;
      cn_amount_clp: string;
      cn_issued_at: Date;
      linked_at: Date;
    }>(
      `SELECT
          ol.id AS link_id,
          ol.from_obligation_id AS credit_note_obligation_id,
          cn.issuer_rut AS cn_issuer_rut,
          cn.folio AS cn_folio,
          cn.document_type AS cn_document_type,
          cn.amount_clp AS cn_amount_clp,
          cn.issued_at AS cn_issued_at,
          ol.recorded_at AS linked_at
         FROM obligation_links ol
         JOIN obligations cn
           ON cn.tenant_id = ol.tenant_id
          AND cn.legal_entity_id = ol.legal_entity_id
          AND cn.id = ol.from_obligation_id
        WHERE ol.to_obligation_id = $1
          AND ol.link_type = 'credit_note'
          AND ol.recorded_at <= $2
          AND cn.recorded_at <= $2
        ORDER BY ol.recorded_at ASC, ol.id ASC`,
      [obligationId, cutoff],
    );

    return {
      exportedAt,
      ingestions: ingRes.rows.map((r) => ({
        id: r.id,
        source: r.source,
        rawHash: r.raw_hash,
        isDuplicate: r.is_duplicate,
        recordedAt: r.recorded_at.toISOString(),
      })),
      linkedCreditNotes: cnRes.rows.map((r) => ({
        linkId: r.link_id,
        creditNoteObligationId: r.credit_note_obligation_id,
        issuerRut: r.cn_issuer_rut,
        folio: r.cn_folio,
        documentType: r.cn_document_type,
        amountClp: Number(r.cn_amount_clp),
        issuedAt: r.cn_issued_at.toISOString(),
        linkedAt: r.linked_at.toISOString(),
      })),
    };
  });

  const asOfRecordedAtIso = pack.asOfRecordedAt.toISOString();

  const payload: SignedAuditBundlePayload = {
    schemaVersion: AUDIT_BUNDLE_SCHEMA_VERSION,
    exportedAt: extra.exportedAt.toISOString(),
    asOfRecordedAt: asOfRecordedAtIso,
    tenantId: scope.tenantId,
    legalEntityId: scope.legalEntityId,
    issuerLabel: options.issuerLabel ?? 'cotejo',
    obligation: {
      id: pack.obligation.id,
      issuerRut: pack.obligation.issuerRut,
      folio: pack.obligation.folio,
      documentType: pack.obligation.documentType,
      amountClp: pack.obligation.amountClp,
      issuedAt: pack.obligation.issuedAt.toISOString(),
      recordedAt: pack.obligation.recordedAt.toISOString(),
    },
    ingestions: extra.ingestions,
    linkedCreditNotes: extra.linkedCreditNotes,
    assessments: sortByRecordedAtAndId(
      pack.assessments.map((a) => ({
        id: a.id,
        controlKey: a.controlKey,
        result: a.result,
        reasonCode: a.reasonCode,
        summary: a.summary,
        cleanValidUntil: a.cleanValidUntil ? a.cleanValidUntil.toISOString() : null,
        recordedAt: a.recordedAt.toISOString(),
      })),
    ),
    evidence: sortByRecordedAtAndId(
      pack.evidence.map((e) => ({
        id: e.id,
        kind: e.kind,
        sourceSnapshotId: e.sourceSnapshotId,
        payload: e.payload,
        effectiveAt: e.effectiveAt.toISOString(),
        recordedAt: e.recordedAt.toISOString(),
      })),
    ),
    decisions: sortByRecordedAtAndId(
      pack.decisions.map((d) => ({
        id: d.id,
        assessmentId: d.assessmentId,
        actorId: d.actorId,
        action: d.action,
        rationale: d.rationale,
        recordedAt: d.recordedAt.toISOString(),
        events: sortByRecordedAtAndId(
          d.events.map((ev) => ({
            id: ev.id,
            status: ev.status,
            causedByAssessmentId: ev.causedByAssessmentId,
            reason: ev.reason,
            recordedAt: ev.recordedAt.toISOString(),
          })),
        ),
      })),
    ),
  };

  const canonical = canonicalizeJson(payload);
  const payloadSha256 = sha256Hex(canonical);
  const signature = hmacSha256Hex(
    options.signingSecret,
    buildSignatureMessage(
      payloadSha256,
      scope.tenantId,
      scope.legalEntityId,
      asOfRecordedAtIso,
    ),
  );
  const keyFingerprint = sha256Hex(options.signingSecret).slice(0, 16);

  return {
    payload,
    integrity: {
      algorithm: AUDIT_BUNDLE_ALGORITHM,
      payloadSha256,
      signature,
      keyFingerprint,
    },
  };
}

/**
 * Pure verifier for tamper-evident signed audit bundles.
 * Uses constant-time comparison (`crypto.timingSafeEqual`) on both SHA-256
 * payload digests and HMAC-SHA256 signatures.
 */
export function verifySignedAuditBundle(
  bundle: unknown,
  signingSecret: string,
): AuditBundleVerificationResult {
  const parsed = SignedAuditBundleSchema.safeParse(bundle);
  if (!parsed.success) {
    return {
      valid: false,
      reason: 'INVALID_SCHEMA',
    };
  }

  const rawPayload = (bundle as { payload: unknown }).payload;
  const computedSha256 = sha256Hex(canonicalizeJson(rawPayload));

  if (!timingSafeEqualHex(computedSha256, parsed.data.integrity.payloadSha256)) {
    return {
      valid: false,
      reason: 'PAYLOAD_HASH_MISMATCH',
      computedSha256,
    };
  }

  if (!signingSecret || signingSecret.length === 0) {
    return {
      valid: false,
      reason: 'SIGNATURE_MISMATCH',
      computedSha256,
    };
  }

  const expectedSignature = hmacSha256Hex(
    signingSecret,
    buildSignatureMessage(
      computedSha256,
      parsed.data.payload.tenantId,
      parsed.data.payload.legalEntityId,
      parsed.data.payload.asOfRecordedAt,
    ),
  );
  const expectedFingerprint = sha256Hex(signingSecret).slice(0, 16);

  if (
    !timingSafeEqualHex(expectedSignature, parsed.data.integrity.signature) ||
    !timingSafeEqualHex(expectedFingerprint, parsed.data.integrity.keyFingerprint)
  ) {
    return {
      valid: false,
      reason: 'SIGNATURE_MISMATCH',
      computedSha256,
    };
  }

  return {
    valid: true,
    reason: 'OK',
    computedSha256,
  };
}
