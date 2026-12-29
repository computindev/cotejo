import crypto from 'node:crypto';
import type pg from 'pg';
import {
  REVIEW_RECEIPT_PURPOSE,
  REVIEW_RECEIPT_SCHEMA_VERSION,
  REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
  ReceiptCurrencyResponseSchema,
  ReviewReceiptPayloadSchema,
  buildCanonicalOrganizationId,
  buildDocumentRefCanonicalInput,
  type ControlResult,
  type DocumentType,
  type ReceiptAudience,
  type ReceiptCurrencyResponse,
  type ReceiptEvidencePointer,
  type ReviewReceiptPayload,
} from '@cotejo/core';
import {
  buildSignedAuditBundle,
  computeAuditBundleContentSha256,
} from './audit-bundle.js';
import { evaluateBoundDecisionsStatusInTx } from './approval-binding-repo.js';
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

function computeDbDocumentRefHash(input: {
  issuerRut: string;
  documentType: DocumentType;
  folio: string;
  amountClp: number;
  issuedAt: Date;
}): string {
  return crypto
    .createHash('sha256')
    .update(buildDocumentRefCanonicalInput(input), 'utf8')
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

      // Project ONLY the selected assessment's supporting `assessment_evidence` links,
      // including snapshot-only links (`evidence_id IS NULL`) that justify clean verdicts.
      // Never read or project raw `evidence.payload` blobs.
      const evRes = await client.query<{
        evidence_id: string | null;
        ev_kind: string | null;
        source_snapshot_id: string;
        ev_effective_at: Date | null;
        ev_recorded_at: Date | null;
        snap_source: string | null;
        snap_payload_sha256: string | null;
        snap_effective_at: Date | null;
        snap_recorded_at: Date | null;
        snap_valid_until: Date | null;
      }>(
        `SELECT
            ae.evidence_id,
            e.kind AS ev_kind,
            COALESCE(ae.source_snapshot_id, e.source_snapshot_id) AS source_snapshot_id,
            e.effective_at AS ev_effective_at,
            e.recorded_at AS ev_recorded_at,
            s.source AS snap_source,
            s.payload_sha256 AS snap_payload_sha256,
            s.effective_at AS snap_effective_at,
            s.recorded_at AS snap_recorded_at,
            s.valid_until AS snap_valid_until
           FROM assessment_evidence ae
           LEFT JOIN evidence e
             ON e.tenant_id = ae.tenant_id
            AND e.legal_entity_id = ae.legal_entity_id
            AND e.id = ae.evidence_id
           LEFT JOIN source_snapshots s
             ON s.tenant_id = ae.tenant_id
            AND s.legal_entity_id = ae.legal_entity_id
            AND s.id = COALESCE(ae.source_snapshot_id, e.source_snapshot_id)
          WHERE ae.assessment_id = $1
            AND COALESCE(ae.source_snapshot_id, e.source_snapshot_id) IS NOT NULL
          ORDER BY
            COALESCE(e.recorded_at, s.recorded_at) ASC,
            COALESCE(ae.source_snapshot_id, e.source_snapshot_id) ASC,
            ae.evidence_id ASC NULLS FIRST`,
        [latestAss.id],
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
        asOfRecordedAt: hmacBundle.payload.asOfRecordedAt,
        contentSha256: computeAuditBundleContentSha256(hmacBundle.payload),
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

  const evidence: ReceiptEvidencePointer[] = snapshot.evidence.map((e) => {
    const source = mapEvidenceSource(e.snap_source);
    const kind = e.ev_kind ?? (e.snap_source ? `${e.snap_source}_snapshot` : 'source_snapshot');
    const effectiveAt = e.ev_effective_at ?? e.snap_effective_at ?? snapshot.cutoff;
    const recordedAt = e.ev_recorded_at ?? e.snap_recorded_at ?? snapshot.cutoff;
    return {
      evidenceId: e.evidence_id,
      kind,
      source,
      sourceSnapshotId: e.source_snapshot_id,
      payloadSha256:
        e.snap_payload_sha256 && /^[0-9a-f]{64}$/.test(e.snap_payload_sha256)
          ? e.snap_payload_sha256
          : null,
      effectiveAt: effectiveAt.toISOString(),
      recordedAt: recordedAt.toISOString(),
      validUntil: e.snap_valid_until ? e.snap_valid_until.toISOString() : null,
    };
  });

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

      // Check the latest human decision recorded for this obligation (append-only `recordDecision`
      // adds a newer row without mutating the prior decision's `decision_events`).
      const latestOblDecRes = await client.query<{
        id: string;
        action: string;
        recorded_at: Date;
      }>(
        `SELECT id, action, recorded_at
           FROM decisions
          WHERE obligation_id = $1
          ORDER BY recorded_at DESC, id DESC
          LIMIT 1`,
        [input.obligationId],
      );
      const latestOblDec = latestOblDecRes.rows[0] ?? null;

      // Check latest decision status (for explicit decisionId if given, else latest decision on this assessment).
      const decStatusRes = await client.query<{
        decision_id: string;
        status: 'active' | 'superseded_by_recheck' | 'revoked' | 'overridden';
      }>(
        input.decisionId
          ? `SELECT d.id AS decision_id, de.status
               FROM decision_events de
               JOIN decisions d
                 ON d.tenant_id = de.tenant_id
                AND d.legal_entity_id = de.legal_entity_id
                AND d.id = de.decision_id
              WHERE d.id = $1 AND d.obligation_id = $2
              ORDER BY de.recorded_at DESC, de.id DESC
              LIMIT 1`
          : `SELECT d.id AS decision_id, de.status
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
      const decRow = decStatusRes.rows[0] ?? null;
      let decisionStatus = decRow?.status ?? null;
      let boundValidUntil: Date | null = null;
      let boundExpiryFailure: {
        status: 'revoked' | 'expired' | 'superseded';
        reasonCode: string;
        validUntil: Date;
      } | null = null;

      if (decRow && decisionStatus === 'active') {
        const boundMap = await evaluateBoundDecisionsStatusInTx(
          client,
          scope,
          [decRow.decision_id],
          checkedAt,
        );
        const boundEval = boundMap.get(decRow.decision_id);
        if (boundEval) {
          boundValidUntil = boundEval.validUntil;
          if (!boundEval.valid) {
            decisionStatus = boundEval.effectiveStatus;
            const expiryOnly =
              boundEval.reasons.length > 0 &&
              boundEval.reasons.every(
                (r) =>
                  r === 'APPROVAL_EXPIRED' ||
                  r === 'PAYEE_EXPIRED' ||
                  r === 'PERMISSION_EXPIRED',
              );
            boundExpiryFailure = {
              status:
                boundEval.effectiveStatus === 'revoked'
                  ? 'revoked'
                  : expiryOnly
                    ? 'expired'
                    : 'superseded',
              reasonCode:
                boundEval.effectiveStatus === 'revoked'
                  ? 'BOUND_DECISION_REVOKED'
                  : expiryOnly
                    ? `BOUND_DECISION_EXPIRED:${boundEval.reasons[0]}`
                    : `BOUND_DECISION_INVALIDATED:${boundEval.reasons[0] ?? 'EVIDENCE_CHANGED'}`,
              validUntil: boundEval.validUntil,
            };
          }
        }
      }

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

      if (input.decisionId && latestOblDec && latestOblDec.id !== input.decisionId) {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'superseded',
          reasonCode: 'DECISION_SUPERSEDED_BY_NEWER_DECISION',
          keyStatus: input.keyStatus,
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: latestOblDec.recorded_at.toISOString(),
          decisionStatus: 'overridden',
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      if (
        !input.decisionId &&
        latestOblDec &&
        latestOblDec.action !== 'approve_for_payment'
      ) {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: 'superseded',
          reasonCode: `OBLIGATION_DECISION_BLOCKED:${latestOblDec.action}`,
          keyStatus: input.keyStatus,
          currentValidUntil: null,
          supersededByAssessmentId: null,
          supersededAt: latestOblDec.recorded_at.toISOString(),
          decisionStatus: 'overridden',
          mayAuthorizePayment: false,
          grantsSourceFileAccess: false,
        });
      }

      if (boundExpiryFailure) {
        return ReceiptCurrencyResponseSchema.parse({
          schemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
          checkedAt: checkedAt.toISOString(),
          organizationId,
          obligationId: input.obligationId,
          assessmentId: input.assessmentId,
          controlKey: input.controlKey,
          status: boundExpiryFailure.status,
          reasonCode: boundExpiryFailure.reasonCode,
          keyStatus: input.keyStatus,
          currentValidUntil:
            boundExpiryFailure.status === 'expired'
              ? boundExpiryFailure.validUntil.toISOString()
              : null,
          supersededByAssessmentId: null,
          supersededAt: null,
          decisionStatus,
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

      const effectiveValidUntil =
        boundValidUntil && boundValidUntil.getTime() < refAss.clean_valid_until.getTime()
          ? boundValidUntil
          : refAss.clean_valid_until;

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
        currentValidUntil: effectiveValidUntil.toISOString(),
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
