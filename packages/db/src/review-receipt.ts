import crypto from 'node:crypto';
import type pg from 'pg';
import {
  REVIEW_RECEIPT_PURPOSE,
  REVIEW_RECEIPT_SCHEMA_VERSION,
  REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
  ReceiptCurrencyResponseSchema,
  ReviewReceiptPayloadSchema,
  buildCanonicalOrganizationId,
  type ControlResult,
  type DocumentType,
  type ReceiptAudience,
  type ReceiptCurrencyResponse,
  type ReceiptEvidencePointer,
  type ReviewReceiptPayload,
} from '@cotejo/core';
import { buildSignedAuditBundle } from './audit-bundle.js';
import { withTenantTx, type TenantScope } from './client.js';

export interface BuildReviewReceiptOptions {
  asOf?: Date | undefined;
  controlKey?: string | undefined;
  audience?: ReceiptAudience | undefined;
  issuerLabel?: string | undefined;
  statusEndpoint?: string | null | undefined;
  ruleVersion?: string | null | undefined;
  previousReceiptId?: string | null | undefined;
  /**
   * Optional internal HMAC signing secret. When provided, attaches a cryptographic
   * `auditBundleRef` (`cotejo.audit_bundle.v1` SHA-256 + key fingerprint) so internal
   * HMAC audit packs and external Ed25519 receipts stay cross-linked without exposing
   * the HMAC secret or full raw payload.
   */
  hmacSigningSecret?: string | undefined;
}

function normalizeRutForDocRef(raw: string): string {
  const cleaned = raw.trim().replace(/\./g, '').toUpperCase();
  return cleaned;
}

function canonicalizeFolioForDocRef(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return trimmed.replace(/^0+(?=\d)/, '');
  }
  return trimmed;
}

function computeDbDocumentRefHash(input: {
  issuerRut: string;
  documentType: DocumentType;
  folio: string;
  amountClp: number;
  issuedAt: Date;
}): string {
  const rut = normalizeRutForDocRef(input.issuerRut);
  const folio = canonicalizeFolioForDocRef(input.folio);
  const issuedIsoDay = input.issuedAt.toISOString().slice(0, 10);
  return crypto
    .createHash('sha256')
    .update(`cotejo:doc-ref:v1|${rut}|${input.documentType}|${folio}|${input.amountClp}|${issuedIsoDay}`, 'utf8')
    .digest('hex');
}

function mapEvidenceSource(
  rawSource: string | null,
): 'sii_rcv' | 'sii_rpetc' | 'bank_feed' | 'derived' {
  if (rawSource === 'sii_rcv' || rawSource === 'sii_rpetc' || rawSource === 'bank_feed') {
    return rawSource;
  }
  return 'derived';
}

/**
 * Builds the minimal, audience-bounded `cotejo.review_receipt.v1` payload for a single
 * obligation and control inside ONE `REPEATABLE READ` transaction under `app_runtime`
 * + PostgreSQL 17 `FORCE ROW LEVEL SECURITY`.
 *
 * Never includes raw bank statements, raw SII files, or full financial dumps.
 * Returns `null` if the obligation or assessment does not exist in scope at `asOf`.
 */
export async function buildReviewReceiptPayload(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
  options: BuildReviewReceiptOptions = {},
): Promise<ReviewReceiptPayload | null> {
  const controlKey = options.controlKey ?? 'cl.sii.rpetc_cession';
  const audience: ReceiptAudience = options.audience ?? 'external_counterparty';

  const snapshot = await withTenantTx(
    pool,
    scope,
    async (client) => {
      const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
      const issuedAt = nowRes.rows[0]!.ts;
      const cutoff = options.asOf ?? issuedAt;

      const oblRes = await client.query<{
        id: string;
        issuer_rut: string;
        folio: string;
        document_type: DocumentType;
        amount_clp: string;
        issued_at: Date;
      }>(
        `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at
           FROM obligations
          WHERE id = $1 AND recorded_at <= $2`,
        [obligationId, cutoff],
      );
      const obl = oblRes.rows[0];
      if (!obl) return null;

      const entRes = await client.query<{ legal_name: string }>(
        `SELECT legal_name FROM legal_entities WHERE id = $1 LIMIT 1`,
        [scope.legalEntityId],
      );
      const legalName = entRes.rows[0]?.legal_name ?? 'cotejo';

      const assRes = await client.query<{
        id: string;
        control_key: string;
        result: ControlResult;
        reason_code: string;
        clean_valid_until: Date | null;
        recorded_at: Date;
      }>(
        `SELECT id, control_key, result, reason_code, clean_valid_until, recorded_at
           FROM assessments
          WHERE obligation_id = $1
            AND control_key = $2
            AND recorded_at <= $3
          ORDER BY recorded_at DESC, id DESC
          LIMIT 2`,
        [obligationId, controlKey, cutoff],
      );
      const latestAss = assRes.rows[0];
      if (!latestAss) return null;
      const prevAss = assRes.rows[1] ?? null;

      // Minimal evidence pointers only — never read or project raw `evidence.payload` blobs.
      const evRes = await client.query<{
        id: string;
        kind: string;
        source_snapshot_id: string;
        effective_at: Date;
        recorded_at: Date;
        snap_source: string | null;
        snap_payload_sha256: string | null;
        snap_valid_until: Date | null;
      }>(
        `SELECT
            e.id,
            e.kind,
            e.source_snapshot_id,
            e.effective_at,
            e.recorded_at,
            s.source AS snap_source,
            s.payload_sha256 AS snap_payload_sha256,
            s.valid_until AS snap_valid_until
           FROM evidence e
           LEFT JOIN source_snapshots s
             ON s.tenant_id = e.tenant_id
            AND s.legal_entity_id = e.legal_entity_id
            AND s.id = e.source_snapshot_id
          WHERE e.obligation_id = $1
            AND e.recorded_at <= $2
          ORDER BY e.recorded_at ASC, e.id ASC`,
        [obligationId, cutoff],
      );

      const decRes = await client.query<{
        id: string;
        assessment_id: string;
        actor_id: string;
        action:
          | 'approve_for_payment'
          | 'hold_payment'
          | 'redirect_to_cessionaire'
          | 'mark_duplicate'
          | 'escalate';
        recorded_at: Date;
        latest_status: 'active' | 'superseded_by_recheck' | 'revoked' | 'overridden' | null;
      }>(
        `SELECT
            d.id,
            d.assessment_id,
            d.actor_id,
            d.action,
            d.recorded_at,
            (
              SELECT de.status
                FROM decision_events de
               WHERE de.tenant_id = d.tenant_id
                 AND de.legal_entity_id = d.legal_entity_id
                 AND de.decision_id = d.id
                 AND de.recorded_at <= $2
               ORDER BY de.recorded_at DESC, de.id DESC
               LIMIT 1
            ) AS latest_status
           FROM decisions d
          WHERE d.obligation_id = $1
            AND d.recorded_at <= $2
          ORDER BY d.recorded_at DESC, d.id DESC
          LIMIT 2`,
        [obligationId, cutoff],
      );

      const latestDec = decRes.rows[0] ?? null;
      const prevDec = decRes.rows[1] ?? null;

      return {
        issuedAt,
        cutoff,
        legalName,
        obligation: obl,
        latestAssessment: latestAss,
        previousAssessment: prevAss,
        evidence: evRes.rows,
        latestDecision: latestDec,
        previousDecision: prevDec,
      };
    },
    { isolationLevel: 'REPEATABLE READ', readOnly: true },
  );

  if (!snapshot) return null;

  let auditBundleRef: ReviewReceiptPayload['review']['auditBundleRef'];
  if (options.hmacSigningSecret) {
    const hmacBundle = await buildSignedAuditBundle(pool, scope, obligationId, {
      asOf: snapshot.cutoff,
      signingSecret: options.hmacSigningSecret,
      issuerLabel: options.issuerLabel ?? snapshot.legalName,
    });
    if (hmacBundle) {
      auditBundleRef = {
        schemaVersion: hmacBundle.payload.schemaVersion,
        payloadSha256: hmacBundle.integrity.payloadSha256,
        keyFingerprint: hmacBundle.integrity.keyFingerprint,
      };
    }
  }

  const amountClp = Number(snapshot.obligation.amount_clp);
  const documentRefHash = computeDbDocumentRefHash({
    issuerRut: snapshot.obligation.issuer_rut,
    documentType: snapshot.obligation.document_type,
    folio: snapshot.obligation.folio,
    amountClp,
    issuedAt: snapshot.obligation.issued_at,
  });

  const isExternal = audience === 'external_counterparty';
  const subject: ReviewReceiptPayload['subject'] = {
    obligationId: snapshot.obligation.id,
    documentRefHash,
    documentType: snapshot.obligation.document_type,
    ...(!isExternal
      ? {
          folio: snapshot.obligation.folio,
          issuerRut: snapshot.obligation.issuer_rut,
          amountClp,
          issuedAt: snapshot.obligation.issued_at.toISOString(),
        }
      : {}),
  };

  const evidence: ReceiptEvidencePointer[] = snapshot.evidence.map((e) => ({
    evidenceId: e.id,
    kind: e.kind,
    source: mapEvidenceSource(e.snap_source),
    sourceSnapshotId: e.source_snapshot_id,
    payloadSha256:
      e.snap_payload_sha256 && /^[0-9a-f]{64}$/.test(e.snap_payload_sha256)
        ? e.snap_payload_sha256
        : null,
    effectiveAt: e.effective_at.toISOString(),
    recordedAt: e.recorded_at.toISOString(),
    validUntil: e.snap_valid_until ? e.snap_valid_until.toISOString() : null,
  }));

  const decision = snapshot.latestDecision
    ? {
        decisionId: snapshot.latestDecision.id,
        action: snapshot.latestDecision.action,
        status: snapshot.latestDecision.latest_status ?? 'active',
        recordedAt: snapshot.latestDecision.recorded_at.toISOString(),
        ...(!isExternal ? { actorId: snapshot.latestDecision.actor_id } : {}),
      }
    : null;

  const hasSupersedes =
    Boolean(snapshot.previousAssessment) ||
    Boolean(snapshot.previousDecision) ||
    Boolean(options.previousReceiptId);

  const supersedes = hasSupersedes
    ? {
        previousAssessmentId: snapshot.previousAssessment?.id ?? null,
        previousDecisionId: snapshot.previousDecision?.id ?? null,
        previousReceiptId: options.previousReceiptId ?? null,
        reason: snapshot.previousAssessment
          ? 'Re-evaluated bitemporal control assessment'
          : 'Updated decision state',
      }
    : null;

  // Enforce Hard Invariant #1: clean MUST have non-null validUntil; non-clean MUST have null.
  const validUntil =
    snapshot.latestAssessment.result === 'clean' && snapshot.latestAssessment.clean_valid_until
      ? snapshot.latestAssessment.clean_valid_until.toISOString()
      : null;

  return ReviewReceiptPayloadSchema.parse({
    schemaVersion: REVIEW_RECEIPT_SCHEMA_VERSION,
    receiptId: crypto.randomUUID(),
    issuedAt: snapshot.issuedAt.toISOString(),
    audience,
    purpose: REVIEW_RECEIPT_PURPOSE,
    issuer: {
      organizationId: buildCanonicalOrganizationId(scope.tenantId, scope.legalEntityId),
      tenantId: scope.tenantId,
      legalEntityId: scope.legalEntityId,
      issuerLabel: options.issuerLabel ?? snapshot.legalName,
      ...(options.statusEndpoint !== undefined ? { statusEndpoint: options.statusEndpoint } : {}),
    },
    subject,
    review: {
      assessmentId: snapshot.latestAssessment.id,
      controlKey: snapshot.latestAssessment.control_key,
      ruleVersion: options.ruleVersion ?? `${snapshot.latestAssessment.control_key}@v1`,
      result: snapshot.latestAssessment.result,
      reasonCode: snapshot.latestAssessment.reason_code,
      asOfRecordedAt: snapshot.cutoff.toISOString(),
      validUntil,
      evidence,
      decision,
      supersedes,
      ...(auditBundleRef ? { auditBundleRef } : {}),
    },
  });
}

export interface CheckReviewReceiptCurrencyInput {
  obligationId: string;
  assessmentId: string;
  controlKey: string;
  decisionId?: string | null | undefined;
  keyStatus: 'active' | 'rotated_grace' | 'revoked' | 'unknown';
}

/**
 * Authenticated live currency & supersession lookup for a previously issued review receipt.
 * Runs inside ONE `REPEATABLE READ` read-only tx under `app_runtime` + FORCE RLS.
 *
 * Never exposes raw source files, bank statements, or payment authorization.
 */
export async function checkReviewReceiptCurrency(
  pool: pg.Pool,
  scope: TenantScope,
  input: CheckReviewReceiptCurrencyInput,
): Promise<ReceiptCurrencyResponse> {
  const organizationId = buildCanonicalOrganizationId(scope.tenantId, scope.legalEntityId);

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
      const checkedAt = nowRes.rows[0]!.ts;

      if (input.keyStatus === 'revoked') {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'revoked',
          reasonCode: 'SIGNING_KEY_REVOKED',
          keyStatus: 'revoked',
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus: null,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      if (input.keyStatus === 'unknown') {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'unknown',
          reasonCode: 'SIGNING_KEY_UNKNOWN',
          keyStatus: 'unknown',
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus: null,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      const refAssRes = await client.query<{
        id: string;
        result: ControlResult;
        reason_code: string;
        clean_valid_until: Date | null;
        recorded_at: Date;
      }>(
        `SELECT id, result, reason_code, clean_valid_until, recorded_at
           FROM assessments
          WHERE id = $1
            AND obligation_id = $2
            AND control_key = $3
          LIMIT 1`,
        [input.assessmentId, input.obligationId, input.controlKey],
      );
      const refAss = refAssRes.rows[0];
      if (!refAss) {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'not_found',
          reasonCode: 'RECEIPT_ASSESSMENT_NOT_FOUND',
          keyStatus: input.keyStatus,
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus: null,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      // Check latest assessment for the same (obligationId, controlKey).
      const latestAssRes = await client.query<{
        id: string;
        recorded_at: Date;
      }>(
        `SELECT id, recorded_at
           FROM assessments
          WHERE obligation_id = $1
            AND control_key = $2
          ORDER BY recorded_at DESC, id DESC
          LIMIT 1`,
        [input.obligationId, input.controlKey],
      );
      const latestAss = latestAssRes.rows[0]!;

      // Check latest decision status (for explicit decisionId if given, else latest decision on this obligation).
      const decStatusRes = await client.query<{
        status: 'active' | 'superseded_by_recheck' | 'revoked' | 'overridden';
      }>(
        input.decisionId
          ? `SELECT de.status
               FROM decision_events de
               JOIN decisions d
                 ON d.tenant_id = de.tenant_id
                AND d.legal_entity_id = de.legal_entity_id
                AND d.id = de.decision_id
              WHERE d.id = $1 AND d.obligation_id = $2
              ORDER BY de.recorded_at DESC, de.id DESC
              LIMIT 1`
          : `SELECT de.status
               FROM decision_events de
               JOIN decisions d
                 ON d.tenant_id = de.tenant_id
                AND d.legal_entity_id = de.legal_entity_id
                AND d.id = de.decision_id
              WHERE d.assessment_id = $1 AND d.obligation_id = $2
              ORDER BY de.recorded_at DESC, de.id DESC
              LIMIT 1`,
        [input.decisionId ?? input.assessmentId, input.obligationId],
      );
      const decisionStatus = decStatusRes.rows[0]?.status ?? null;

      if (latestAss.id !== refAss.id) {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'superseded',
          reasonCode: 'ASSESSMENT_SUPERSEDED',
          keyStatus: input.keyStatus,
          currentValidUntil: null,
          supersededByAssessmentId: latestAss.id,
          supersededAt: latestAss.recorded_at.toISOString(),
          decisionStatus,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      if (input.decisionId && decisionStatus === null) {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'not_found',
          reasonCode: 'RECEIPT_DECISION_NOT_FOUND',
          keyStatus: input.keyStatus,
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus: null,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      if (decisionStatus === 'revoked') {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'revoked',
          reasonCode: 'DECISION_REVOKED',
          keyStatus: input.keyStatus,
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      if (decisionStatus === 'superseded_by_recheck' || decisionStatus === 'overridden') {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'superseded',
          reasonCode: 'DECISION_SUPERSEDED',
          keyStatus: input.keyStatus,
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      if (refAss.result !== 'clean' || !refAss.clean_valid_until) {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'expired',
          reasonCode: `ASSESSMENT_NOT_CLEAN:${refAss.reason_code}`,
          keyStatus: input.keyStatus,
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      if (refAss.clean_valid_until.getTime() <= checkedAt.getTime()) {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'expired',
          reasonCode: 'ASSESSMENT_EXPIRED',
          keyStatus: input.keyStatus,
          currentValidUntil: refAss.clean_valid_until.toISOString(),
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus,
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      return ReceiptCurrencyResponseSchema.parse({
        schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
        checkedAt: checkedAt.toISOString(),
        organizationId,
        obligationId: input.obligationId,
        assessmentId: input.assessmentId,
        controlKey: input.controlKey,
        status: 'current',
        reasonCode: 'RECEIPT_CURRENT',
        keyStatus: input.keyStatus,
        currentValidUntil: refAss.clean_valid_until.toISOString(),
        supersededByAssessmentId: null,
        supersededAt: null,
        decisionStatus,
        mayAuthorizePayment: false,
        grantsSourceFileAccess: false,
      });
    },
    { isolationLevel: 'REPEATABLE READ', readOnly: true },
  );
}
