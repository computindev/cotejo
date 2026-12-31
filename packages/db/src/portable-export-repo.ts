import type pg from 'pg';
import {
  PORTABLE_EXPORT_EXCLUDED_CATEGORIES,
  PORTABLE_EXPORT_FORMAT_MAJOR,
  PORTABLE_EXPORT_FORMAT_MINOR,
  PORTABLE_EXPORT_SCHEMA_ID,
  RcvReadingSchema,
  RuleDefinitionSchema,
  TemplateRuleSpecSchema,
  anonymizeHistoricalActorRef,
  canonicalizePortableJson,
  computeExportReceiptDigest,
  deriveRestoredUuid,
  sealPortableExportPayload,
  sha256HexPure,
  validatePortableExportPackageRaw,
  type InstallationBankPaymentDismissalSummary,
  type InstallationBankPaymentReviewSummary,
  type InstallationBatchSummary,
  type InstallationDomainSnapshot,
  type InstallationObligationSummary,
  type InstallationReconciliationAllocationSummary,
  type InstallationReconciliationMovementSummary,
  type InstallationReconciliationRunSummary,
  type InstallationRoutineTemplateSummary,
  type InstallationRuleSummary,
  type InstallationSourceCutSummary,
  type PortableEntityExportBundle,
  type PortableEntityExportPayload,
  type PortableRejectionCode,
  type PortableSectionCounts,
} from '@cotejo/core';
import { evaluateBoundDecisionsStatusInTx } from './approval-binding-repo.js';
import { withTenantTx, type TenantScope } from './client.js';

export interface ExportPortableEntityOptions {
  readonly appVersion?: string;
  readonly exportedAt?: Date;
}

export interface RestorePortableEntityOptions {
  /**
   * Fail-closed default (`false`): refuses restoring into an entity that already
   * holds obligations, rules, snapshots, decisions, or payment batches so pre-existing
   * state is never overwritten or mixed.
   */
  readonly allowNonEmptyTarget?: boolean;
  /**
   * Test-only hook executed inside the PostgreSQL transaction AFTER inserting
   * rules/snapshots/obligations and BEFORE committing, to verify true atomic rollback.
   */
  readonly onBeforeCommitForTest?: () => void;
}

export type RestorePortableEntityResult =
  | {
      readonly ok: true;
      readonly targetTenantId: string;
      readonly targetLegalEntityId: string;
      readonly sourceTenantId: string;
      readonly sourceLegalEntityId: string;
      readonly bundleSha256: string;
      readonly restoredCounts: PortableSectionCounts;
      readonly remappedRecordIdsCount: number;
      readonly excludedCategories: readonly string[];
      readonly reauthorizationRequired: true;
    }
  | {
      readonly ok: false;
      readonly code: PortableRejectionCode;
      readonly message: string;
      readonly rolledBackAtomically: true;
    };

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toIsoNullable(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  return toIso(val);
}

/**
 * Exports a single legal entity's portable data and rules (`cotejo.portable_export.v1`)
 * using least-privilege `app_runtime` (`FORCE RLS`, `SELECT` only).
 *
 * Strictly excludes credentials, vault secrets, Better-Auth users/sessions/accounts,
 * MCP API keys, scoped permissions, approval step-up challenges, pending/expired draft
 * tokens, and open_sync device keys/bindings.
 */
export async function exportPortableEntityBundle(
  pool: pg.Pool,
  scope: TenantScope,
  options: ExportPortableEntityOptions = {},
): Promise<PortableEntityExportBundle> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
    const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
    const exportedAt = (options.exportedAt ?? nowRes.rows[0]!.ts).toISOString();

    const entityRes = await client.query<{
      id: string;
      legal_name: string;
      country_code: string;
    }>(
      `SELECT id, legal_name, country_code
       FROM legal_entities
       WHERE tenant_id = $1 AND id = $2`,
      [scope.tenantId, scope.legalEntityId],
    );
    const entity = entityRes.rows[0];
    if (!entity) {
      throw new Error(`LEGAL_ENTITY_NOT_FOUND:${scope.legalEntityId}`);
    }

    const taxRes = await client.query<{
      id: string;
      scheme: string;
      value: string;
      recorded_at: Date;
    }>(
      `SELECT id, scheme, value, recorded_at
       FROM tax_identifiers
       ORDER BY recorded_at ASC, id ASC`,
    );

    const ruleVerRes = await client.query<{
      id: string;
      rule_key: string;
      version: number;
      mode: 'shadow' | 'propose' | 'enforce';
      definition: Record<string, unknown>;
      recorded_at: Date;
    }>(
      `SELECT id, rule_key, version, mode, definition, recorded_at
       FROM rule_versions
       ORDER BY rule_key ASC, version ASC, id ASC`,
    );

    const ruleEvtRes = await client.query<{
      id: string;
      rule_version_id: string;
      event_type: 'created' | 'promoted' | 'demoted' | 'archived';
      actor_id: string;
      recorded_at: Date;
    }>(
      `SELECT id, rule_version_id, event_type, actor_id, recorded_at
       FROM rule_events
       ORDER BY recorded_at ASC, id ASC`,
    );

    const snapRes = await client.query<{
      id: string;
      source: 'sii_rpetc' | 'sii_rcv' | 'bank_feed' | 'erp_po';
      status: 'complete' | 'partial' | 'failed';
      currency: string;
      effective_at: Date;
      recorded_at: Date;
      valid_until: Date;
      payload_sha256: string;
      window_start: Date | null;
      window_end: Date | null;
      account_key: string | null;
      recorded_by: string | null;
      rcv_reading: unknown;
    }>(
      `SELECT id, source, status, currency, effective_at, recorded_at, valid_until, payload_sha256,
              window_start, window_end, account_key, recorded_by, rcv_reading
       FROM source_snapshots
       ORDER BY recorded_at ASC, id ASC`,
    );

    const oblRes = await client.query<{
      id: string;
      issuer_rut: string;
      folio: string;
      document_type: 'dte_33' | 'dte_34' | 'dte_61' | 'dte_56' | 'dte_39' | 'other';
      amount_clp: string;
      issued_at: Date;
      effective_at: Date;
      recorded_at: Date;
      sii_received_at: Date | null;
    }>(
      `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at,
              recorded_at, sii_received_at
       FROM obligations
       ORDER BY recorded_at ASC, id ASC`,
    );

    const ingRes = await client.query<{
      id: string;
      obligation_id: string;
      source: string;
      raw_hash: string;
      is_duplicate: boolean;
      amount_clp: string | null;
      issuer_name: string | null;
      recorded_at: Date;
    }>(
      `SELECT id, obligation_id, source, raw_hash, is_duplicate, amount_clp, issuer_name, recorded_at
       FROM obligation_ingestions
       ORDER BY recorded_at ASC, id ASC`,
    );

    const linkRes = await client.query<{
      id: string;
      from_obligation_id: string;
      to_obligation_id: string;
      link_type: 'credit_note' | 'debit_note' | 'duplicate_of' | 'payment_batch';
      recorded_at: Date;
    }>(
      `SELECT id, from_obligation_id, to_obligation_id, link_type, recorded_at
       FROM obligation_links
       ORDER BY recorded_at ASC, id ASC`,
    );

    const evRes = await client.query<{
      id: string;
      obligation_id: string;
      source_snapshot_id: string;
      kind: 'sii_rpetc_cession' | 'sii_dte_xml' | 'bank_tx' | 'erp_po' | 'email_attachment';
      payload: Record<string, unknown>;
      effective_at: Date;
      recorded_at: Date;
    }>(
      `SELECT id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at
       FROM evidence
       ORDER BY recorded_at ASC, id ASC`,
    );

    const unmatchedCesRes = await client.query<{
      id: string;
      source_snapshot_id: string;
      issuer_rut: string;
      document_type: 'dte_33' | 'dte_34' | 'dte_61' | 'dte_56' | 'dte_39' | 'other';
      folio: string;
      cessionaire_rut: string;
      cessionaire_name: string;
      effective_at: Date;
      recorded_at: Date;
    }>(
      `SELECT id, source_snapshot_id, issuer_rut, document_type, folio,
              cessionaire_rut, cessionaire_name, effective_at, recorded_at
       FROM unmatched_cessions
       ORDER BY recorded_at ASC, id ASC`,
    );

    const unmatchedBankRes = await client.query<{
      id: string;
      source_snapshot_id: string;
      fit_id: string;
      raw_hash: string | null;
      occurrence_index: number | null;
      amount_clp: string;
      posted_at: Date;
      counterparty_rut: string | null;
      counterparty_name: string;
      description: string;
      reference_folio: string | null;
      recorded_at: Date;
    }>(
      `SELECT id, source_snapshot_id, fit_id, raw_hash, occurrence_index, amount_clp,
              posted_at, counterparty_rut, counterparty_name, description, reference_folio, recorded_at
       FROM unmatched_bank_outflows
       ORDER BY recorded_at ASC, id ASC`,
    );

    const asmRes = await client.query<{
      id: string;
      obligation_id: string;
      control_key: string;
      result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable';
      reason_code: string;
      summary: string;
      clean_valid_until: Date | null;
      effective_at: Date;
      recorded_at: Date;
    }>(
      `SELECT id, obligation_id, control_key, result, reason_code, summary,
              clean_valid_until, effective_at, recorded_at
       FROM assessments
       ORDER BY recorded_at ASC, id ASC`,
    );

    const asmEvRes = await client.query<{
      assessment_id: string;
      source_snapshot_id: string | null;
      evidence_id: string | null;
    }>(
      `SELECT assessment_id, source_snapshot_id, evidence_id
       FROM assessment_evidence
       ORDER BY assessment_id ASC, COALESCE(source_snapshot_id::text, '') ASC, COALESCE(evidence_id::text, '') ASC`,
    );

    const decRes = await client.query<{
      id: string;
      obligation_id: string;
      assessment_id: string;
      actor_id: string;
      action:
        | 'approve_for_payment'
        | 'hold_payment'
        | 'redirect_to_cessionaire'
        | 'mark_duplicate'
        | 'escalate';
      idempotency_key: string;
      rationale: string;
      recorded_at: Date;
    }>(
      `SELECT id, obligation_id, assessment_id, actor_id, action, idempotency_key, rationale, recorded_at
       FROM decisions
       ORDER BY recorded_at ASC, id ASC`,
    );

    const decEvtRes = await client.query<{
      id: string;
      decision_id: string;
      status: 'active' | 'superseded_by_recheck' | 'revoked';
      caused_by_assessment_id: string | null;
      reason: string;
      recorded_at: Date;
    }>(
      `SELECT id, decision_id, status, caused_by_assessment_id, reason, recorded_at
       FROM decision_events
       ORDER BY recorded_at ASC, id ASC`,
    );

    // Evaluate live bound-approval status at export time so approvals whose binding,
    // permission, or account verification already expired/drifted on the source installation
    // are materialized as non-active in the exported decision_events (v1.2 excludes
    // `approval_bindings`, so leaving them `active` would revive them on restore).
    const exportedAtDate = new Date(exportedAt);
    const boundStatusesAtExport = await evaluateBoundDecisionsStatusInTx(
      client,
      scope,
      decRes.rows.filter((d) => d.action === 'approve_for_payment').map((d) => d.id),
      exportedAtDate,
    );
    const latestEvtByDecision = new Map<
      string,
      { status: 'active' | 'superseded_by_recheck' | 'revoked'; recordedAtMs: number }
    >();
    for (const ev of decEvtRes.rows) {
      latestEvtByDecision.set(ev.decision_id, {
        status: ev.status,
        recordedAtMs: ev.recorded_at.getTime(),
      });
    }
    const materializedBoundInvalidations: Array<{
      id: string;
      decision_id: string;
      status: 'superseded_by_recheck' | 'revoked';
      caused_by_assessment_id: null;
      reason: string;
      recorded_at: Date;
    }> = [];
    for (const dec of decRes.rows) {
      if (dec.action !== 'approve_for_payment') continue;
      const boundStatus = boundStatusesAtExport.get(dec.id);
      if (!boundStatus || boundStatus.valid) continue;
      const latest = latestEvtByDecision.get(dec.id);
      if (!latest || latest.status !== 'active') continue;
      const effectiveMs = Math.max(exportedAtDate.getTime(), latest.recordedAtMs + 1);
      materializedBoundInvalidations.push({
        id: deriveRestoredUuid(
          scope.tenantId,
          scope.legalEntityId,
          `portable-export-bound-invalidation:${dec.id}`,
        ),
        decision_id: dec.id,
        status: boundStatus.effectiveStatus === 'revoked' ? 'revoked' : 'superseded_by_recheck',
        caused_by_assessment_id: null,
        reason: `PORTABLE_EXPORT_BOUND_APPROVAL_INVALIDATED:${boundStatus.reasons.join(',') || 'EXPIRED'}`,
        recorded_at: new Date(effectiveMs),
      });
    }
    const exportedDecisionEvents = [...decEvtRes.rows, ...materializedBoundInvalidations];

    const payeeRes = await client.query<{
      id: string;
      issuer_rut: string;
      legal_name: string;
      provenance_source:
        | 'erp_master'
        | 'sii_registry'
        | 'supplier_onboarding'
        | 'bank_confirmation'
        | 'manual_entry';
      provenance_ref: string;
      created_by_actor_id: string;
      recorded_at: Date;
    }>(
      `SELECT id, issuer_rut, legal_name, provenance_source, provenance_ref,
              created_by_actor_id, recorded_at
       FROM payees
       ORDER BY recorded_at ASC, id ASC`,
    );

    const payeeAccRes = await client.query<{
      id: string;
      payee_id: string;
      supersedes_account_id: string | null;
      bank_code: string;
      account_type: 'checking' | 'sight' | 'savings';
      account_last4: string;
      account_fingerprint_sha256: string;
      currency: 'CLP';
      provenance_source:
        | 'erp_master'
        | 'sii_registry'
        | 'supplier_onboarding'
        | 'bank_confirmation'
        | 'manual_entry';
      provenance_ref: string;
      proposed_by_actor_id: string;
      recorded_at: Date;
    }>(
      `SELECT id, payee_id, supersedes_account_id, bank_code, account_type, account_last4,
              account_fingerprint_sha256, currency, provenance_source, provenance_ref,
              proposed_by_actor_id, recorded_at
       FROM payee_accounts
       ORDER BY account_seq ASC, id ASC`,
    );

    const payeeAccEvtRes = await client.query<{
      id: string;
      payee_id: string;
      account_id: string;
      event_type: 'proposed' | 'verified' | 'revoked' | 'superseded';
      actor_id: string;
      actor_is_human: boolean;
      verification_channel:
        | 'known_callback'
        | 'verified_email_domain'
        | 'signed_bank_certificate'
        | 'in_person_validation'
        | 'micro_deposit'
        | null;
      verification_ref: string | null;
      valid_until: Date | null;
      reason_code: string;
      recorded_at: Date;
    }>(
      `SELECT id, payee_id, account_id, event_type, actor_id, actor_is_human,
              verification_channel, verification_ref, valid_until, reason_code, recorded_at
       FROM payee_account_events
       ORDER BY event_seq ASC, id ASC`,
    );

    const batchRes = await client.query<{
      id: string;
      idempotency_key: string | null;
      bank_format: string;
      row_count: number;
      total_amount_clp: string;
      csv_sha256: string;
      exported_by_user_id: string;
      recorded_at: Date;
    }>(
      `SELECT id, idempotency_key, bank_format, row_count, total_amount_clp,
              csv_sha256, exported_by_user_id, recorded_at
       FROM payment_batches
       ORDER BY recorded_at ASC, id ASC`,
    );

    const batchItemRes = await client.query<{
      id: string;
      batch_id: string;
      obligation_id: string;
      decision_id: string;
      assessment_id: string;
      gross_amount_clp: string;
      credit_note_deduction_clp: string;
      net_amount_clp: string;
      recorded_at: Date;
    }>(
      `SELECT id, batch_id, obligation_id, decision_id, assessment_id,
              gross_amount_clp, credit_note_deduction_clp, net_amount_clp, recorded_at
       FROM payment_batch_items
       ORDER BY recorded_at ASC, id ASC`,
    );

    const batchReceiptRes = await client.query<{
      id: string;
      batch_id: string;
      batch_revision_id: string;
      entity_rut: string | null;
      policy_version: number;
      bank_format: string;
      row_count: number;
      total_amount_clp: string;
      csv_sha256: string;
      exported_by_actor_ref: string;
      receipt_kind: 'export_file_generated';
      is_bank_confirmation: false;
      bank_confirmation_status: 'not_confirmed_by_bank';
      disclaimer_es: string;
      receipt_sha256: string;
      recorded_at: Date;
    }>(
      `SELECT id, batch_id, batch_revision_id, entity_rut, policy_version, bank_format,
              row_count, total_amount_clp, csv_sha256, exported_by_actor_ref,
              receipt_kind, is_bank_confirmation, bank_confirmation_status,
              disclaimer_es, receipt_sha256, recorded_at
       FROM payment_batch_receipts
       ORDER BY recorded_at ASC, id ASC`,
    );

    const batchLifeRes = await client.query<{
      id: string;
      batch_id: string;
      event_type: 'exported' | 'superseded_post_export' | 'reconciliation_confirmed';
      reason_code: string;
      affected_obligation_ids: string[];
      caused_by_assessment_id: string | null;
      reconciliation_required: boolean;
      reconciliation_outcome:
        | 'not_submitted_to_bank'
        | 'recalled_at_bank'
        | 'settled_at_bank_confirmed'
        | null;
      cannot_recall_from_bank: boolean;
      actor_id: string;
      recorded_at: Date;
    }>(
      `SELECT id, batch_id, event_type, reason_code, affected_obligation_ids,
              caused_by_assessment_id, reconciliation_required, reconciliation_outcome,
              cannot_recall_from_bank, actor_id, recorded_at
       FROM payment_batch_lifecycle_events
       ORDER BY event_seq ASC, id ASC`,
    );

    const bankMovRes = await client.query<{
      id: string;
      source_snapshot_id: string;
      account_key: string;
      currency: string;
      fit_id: string;
      dedup_key: string;
      raw_hash: string | null;
      occurrence_index: number | null;
      direction: 'outflow' | 'inflow';
      movement_kind:
        | 'payment_outflow'
        | 'grouped_payment_outflow'
        | 'refund_or_return_inflow'
        | 'credit_inflow'
        | 'bank_rejection_notice';
      amount_clp: string;
      posted_at: Date;
      counterparty_rut: string | null;
      counterparty_name: string;
      description: string;
      reference_folio: string | null;
      ruts: Array<{ rut: string; source: string }> | null;
      folios: string[] | null;
      invoice_folios: string[] | null;
      reversed: boolean;
      recorded_at: Date;
    }>(
      `SELECT id, source_snapshot_id, account_key, currency, fit_id, dedup_key, raw_hash,
              occurrence_index, direction, movement_kind, amount_clp, posted_at,
              counterparty_rut, counterparty_name, description, reference_folio,
              ruts, folios, invoice_folios, reversed, recorded_at
       FROM bank_statement_movements
       ORDER BY recorded_at ASC, id ASC`,
    );

    const recAllocRes = await client.query<{
      id: string;
      movement_id: string | null;
      obligation_id: string | null;
      batch_id: string | null;
      allocation_kind:
        | 'payment_match'
        | 'grouped_payment_split'
        | 'refund_return'
        | 'confirmed_rejection'
        | 'ambiguous_hold'
        | 'human_resolution';
      match_rule: string;
      allocated_amount_clp: string;
      candidate_obligation_ids: string[];
      ambiguity_reason: string | null;
      resolution_type:
        | 'assign_obligations'
        | 'assign_refund'
        | 'confirm_rejection'
        | 'mark_non_payable_expense'
        | 'assign_supplier_unidentified'
        | 'assign_advance'
        | null;
      review_seq: string | null;
      cause_code: string;
      rationale: string | null;
      actor_id: string;
      supersedes_allocation_id: string | null;
      recorded_at: Date;
    }>(
      `SELECT id, movement_id, obligation_id, batch_id, allocation_kind, match_rule,
              allocated_amount_clp, candidate_obligation_ids, ambiguity_reason,
              resolution_type, review_seq, cause_code, rationale, actor_id,
              supersedes_allocation_id, recorded_at
       FROM reconciliation_allocations
       ORDER BY recorded_at ASC, id ASC`,
    );

    const bankRevRes = await client.query<{
      movement_id: string;
      seq: string;
      idempotency_key: string;
      actor_id: string;
      reason: string;
      supplier_rut: string | null;
      remainder_reason: string | null;
      is_advance: boolean;
      unlisted_advance: boolean;
      confirmed_different_rut: boolean;
      recorded_at: Date;
    }>(
      `SELECT movement_id, seq, idempotency_key, actor_id, reason, supplier_rut,
              remainder_reason, is_advance, unlisted_advance, confirmed_different_rut, recorded_at
       FROM bank_payment_reviews
       ORDER BY seq ASC, movement_id ASC`,
    );

    const bankDismRes = await client.query<{
      obligation_id: string;
      movement_id: string;
      review_seq: string;
      actor_id: string;
      reason: string;
      recorded_at: Date;
    }>(
      `SELECT obligation_id, movement_id, review_seq, actor_id, reason, recorded_at
       FROM bank_payment_dismissals
       ORDER BY recorded_at ASC, obligation_id ASC, movement_id ASC, review_seq ASC`,
    );

    const recRunRes = await client.query<{
      id: string;
      source_snapshot_id: string | null;
      account_key: string;
      currency: string;
      trigger_kind: 'statement_import' | 'human_resolution';
      inserted_movements: number;
      deduplicated_movements: number;
      auto_allocations_count: number;
      ambiguous_holds_count: number;
      control_totals: unknown;
      payment_instructions_emitted: number;
      actor_id: string;
      recorded_at: Date;
    }>(
      `SELECT id, source_snapshot_id, account_key, currency, trigger_kind,
              inserted_movements, deduplicated_movements, auto_allocations_count,
              ambiguous_holds_count, control_totals, payment_instructions_emitted,
              actor_id, recorded_at
       FROM reconciliation_runs
       ORDER BY recorded_at ASC, id ASC`,
    );

    const routineTplRes = await client.query<{
      id: string;
      template_key: string;
      version: number;
      name: string;
      description: string;
      schedule_cadence: 'daily' | 'weekly' | 'monthly' | 'manual';
      required_sources: ('sii_rcv' | 'sii_rpetc' | 'bank_feed')[];
      rule_specs: unknown;
      replicated_from_template_key: string | null;
      created_by_actor_id: string;
      recorded_at: Date;
    }>(
      `SELECT id, template_key, version, name, description, schedule_cadence,
              required_sources, rule_specs, replicated_from_template_key,
              created_by_actor_id, recorded_at
       FROM routine_templates
       ORDER BY template_key ASC, version ASC, id ASC`,
    );

    const tag = {
      sourceTenantId: scope.tenantId,
      sourceLegalEntityId: scope.legalEntityId,
    };

    const primaryTax =
      taxRes.rows.find((r) => r.scheme === 'CL_RUT') ?? taxRes.rows[0] ?? null;

    const sections: PortableEntityExportPayload['sections'] = {
      taxIdentifiers: taxRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        scheme: r.scheme,
        value: r.value,
        recordedAt: toIso(r.recorded_at),
      })),
      ruleVersions: ruleVerRes.rows.map((r) => {
        const rawDef = r.definition ?? {};
        const definition = RuleDefinitionSchema.parse(rawDef);
        const shadowMatches =
          typeof rawDef.shadowMatches === 'number' &&
          Number.isInteger(rawDef.shadowMatches) &&
          rawDef.shadowMatches >= 0
            ? rawDef.shadowMatches
            : 0;
        const shadowConflicts =
          typeof rawDef.shadowConflicts === 'number' &&
          Number.isInteger(rawDef.shadowConflicts) &&
          rawDef.shadowConflicts >= 0
            ? rawDef.shadowConflicts
            : 0;
        return {
          ...tag,
          id: r.id,
          ruleKey: r.rule_key,
          version: r.version,
          mode: r.mode,
          definition,
          shadowMatches,
          shadowConflicts,
          recordedAt: toIso(r.recorded_at),
        };
      }),
      ruleEvents: ruleEvtRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        ruleVersionId: r.rule_version_id,
        eventType: r.event_type,
        actorRef: anonymizeHistoricalActorRef(r.actor_id),
        recordedAt: toIso(r.recorded_at),
      })),
      sourceSnapshots: snapRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        source: r.source,
        status: r.status,
        currency: r.currency,
        effectiveAt: toIso(r.effective_at),
        recordedAt: toIso(r.recorded_at),
        validUntil: toIso(r.valid_until),
        payloadSha256: r.payload_sha256,
        windowStart: toIsoNullable(r.window_start),
        windowEnd: toIsoNullable(r.window_end),
        accountKey: r.account_key,
        recordedByRef: r.recorded_by ? anonymizeHistoricalActorRef(r.recorded_by) : null,
        rcvReading: r.rcv_reading === null ? null : RcvReadingSchema.parse(r.rcv_reading),
      })),
      obligations: oblRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        issuerRut: r.issuer_rut,
        folio: r.folio,
        documentType: r.document_type,
        amountClp: Number(r.amount_clp),
        issuedAt: toIso(r.issued_at),
        effectiveAt: toIso(r.effective_at),
        recordedAt: toIso(r.recorded_at),
        siiReceivedAt: toIsoNullable(r.sii_received_at),
      })),
      obligationIngestions: ingRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        obligationId: r.obligation_id,
        source: r.source,
        rawHash: r.raw_hash,
        isDuplicate: r.is_duplicate,
        amountClp: r.amount_clp !== null ? Number(r.amount_clp) : null,
        issuerName: r.issuer_name,
        recordedAt: toIso(r.recorded_at),
      })),
      obligationLinks: linkRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        fromObligationId: r.from_obligation_id,
        toObligationId: r.to_obligation_id,
        linkType: r.link_type,
        recordedAt: toIso(r.recorded_at),
      })),
      evidence: evRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        obligationId: r.obligation_id,
        sourceSnapshotId: r.source_snapshot_id,
        kind: r.kind,
        payload: r.payload ?? {},
        effectiveAt: toIso(r.effective_at),
        recordedAt: toIso(r.recorded_at),
      })),
      unmatchedCessions: unmatchedCesRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        sourceSnapshotId: r.source_snapshot_id,
        issuerRut: r.issuer_rut,
        documentType: r.document_type,
        folio: r.folio,
        cessionaireRut: r.cessionaire_rut,
        cessionaireName: r.cessionaire_name,
        effectiveAt: toIso(r.effective_at),
        recordedAt: toIso(r.recorded_at),
      })),
      unmatchedBankOutflows: unmatchedBankRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        sourceSnapshotId: r.source_snapshot_id,
        fitId: r.fit_id,
        rawHash: r.raw_hash,
        occurrenceIndex: r.occurrence_index,
        amountClp: Number(r.amount_clp),
        postedAt: toIso(r.posted_at),
        counterpartyRut: r.counterparty_rut,
        counterpartyName: r.counterparty_name,
        description: r.description,
        referenceFolio: r.reference_folio,
        recordedAt: toIso(r.recorded_at),
      })),
      assessments: asmRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        obligationId: r.obligation_id,
        controlKey: r.control_key,
        result: r.result,
        reasonCode: r.reason_code,
        summary: r.summary,
        cleanValidUntil: toIsoNullable(r.clean_valid_until),
        effectiveAt: toIso(r.effective_at),
        recordedAt: toIso(r.recorded_at),
      })),
      assessmentEvidence: asmEvRes.rows.map((r) => ({
        ...tag,
        assessmentId: r.assessment_id,
        sourceSnapshotId: r.source_snapshot_id,
        evidenceId: r.evidence_id,
      })),
      decisions: decRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        obligationId: r.obligation_id,
        assessmentId: r.assessment_id,
        actorRef: anonymizeHistoricalActorRef(r.actor_id),
        action: r.action,
        idempotencyKey: r.idempotency_key,
        rationale: r.rationale,
        recordedAt: toIso(r.recorded_at),
      })),
      decisionEvents: exportedDecisionEvents.map((r) => ({
        ...tag,
        id: r.id,
        decisionId: r.decision_id,
        status: r.status,
        causedByAssessmentId: r.caused_by_assessment_id,
        reason: r.reason,
        recordedAt: toIso(r.recorded_at),
      })),
      payees: payeeRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        issuerRut: r.issuer_rut,
        legalName: r.legal_name,
        provenanceSource: r.provenance_source,
        provenanceRef: r.provenance_ref,
        createdByActorRef: anonymizeHistoricalActorRef(r.created_by_actor_id),
        recordedAt: toIso(r.recorded_at),
      })),
      payeeAccounts: payeeAccRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        payeeId: r.payee_id,
        supersedesAccountId: r.supersedes_account_id,
        bankCode: r.bank_code,
        accountType: r.account_type,
        accountLast4: r.account_last4,
        accountFingerprintSha256: r.account_fingerprint_sha256,
        currency: r.currency,
        provenanceSource: r.provenance_source,
        provenanceRef: r.provenance_ref,
        proposedByActorRef: anonymizeHistoricalActorRef(r.proposed_by_actor_id),
        recordedAt: toIso(r.recorded_at),
      })),
      payeeAccountEvents: payeeAccEvtRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        payeeId: r.payee_id,
        accountId: r.account_id,
        eventType: r.event_type,
        actorRef: anonymizeHistoricalActorRef(r.actor_id),
        actorIsHuman: r.actor_is_human,
        verificationChannel: r.verification_channel,
        verificationRef: r.verification_ref,
        validUntil: toIsoNullable(r.valid_until),
        reasonCode: r.reason_code,
        recordedAt: toIso(r.recorded_at),
      })),
      paymentBatches: batchRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        idempotencyKey: r.idempotency_key,
        bankFormat: r.bank_format,
        rowCount: r.row_count,
        totalAmountClp: Number(r.total_amount_clp),
        csvSha256: r.csv_sha256,
        exportedByActorRef: anonymizeHistoricalActorRef(r.exported_by_user_id),
        recordedAt: toIso(r.recorded_at),
      })),
      paymentBatchItems: batchItemRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        batchId: r.batch_id,
        obligationId: r.obligation_id,
        decisionId: r.decision_id,
        assessmentId: r.assessment_id,
        grossAmountClp: Number(r.gross_amount_clp),
        creditNoteDeductionClp: Number(r.credit_note_deduction_clp),
        netAmountClp: Number(r.net_amount_clp),
        recordedAt: toIso(r.recorded_at),
      })),
      paymentBatchReceipts: batchReceiptRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        batchId: r.batch_id,
        batchRevisionId: r.batch_revision_id,
        entityRut: r.entity_rut,
        policyVersion: r.policy_version,
        bankFormat: r.bank_format,
        rowCount: r.row_count,
        totalAmountClp: Number(r.total_amount_clp),
        csvSha256: r.csv_sha256,
        exportedByActorRef: anonymizeHistoricalActorRef(r.exported_by_actor_ref),
        receiptKind: r.receipt_kind,
        isBankConfirmation: r.is_bank_confirmation,
        bankConfirmationStatus: r.bank_confirmation_status,
        disclaimerEs: r.disclaimer_es,
        receiptSha256: r.receipt_sha256,
        recordedAt: toIso(r.recorded_at),
      })),
      paymentBatchLifecycleEvents: batchLifeRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        batchId: r.batch_id,
        eventType: r.event_type,
        reasonCode: r.reason_code,
        affectedObligationIds: r.affected_obligation_ids ?? [],
        causedByAssessmentId: r.caused_by_assessment_id,
        reconciliationRequired: r.reconciliation_required,
        reconciliationOutcome: r.reconciliation_outcome,
        cannotRecallFromBank: r.cannot_recall_from_bank,
        actorRef: anonymizeHistoricalActorRef(r.actor_id),
        recordedAt: toIso(r.recorded_at),
      })),
      bankStatementMovements: bankMovRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        sourceSnapshotId: r.source_snapshot_id,
        accountKey: r.account_key,
        currency: r.currency,
        fitId: r.fit_id,
        dedupKey: r.dedup_key,
        rawHash: r.raw_hash,
        occurrenceIndex: r.occurrence_index,
        direction: r.direction,
        movementKind: r.movement_kind,
        amountClp: Number(r.amount_clp),
        postedAt: toIso(r.posted_at),
        counterpartyRut: r.counterparty_rut,
        counterpartyName: r.counterparty_name,
        description: r.description,
        referenceFolio: r.reference_folio,
        ruts: Array.isArray(r.ruts) ? r.ruts : null,
        folios: r.folios ?? [],
        invoiceFolios: r.invoice_folios ?? [],
        reversed: Boolean(r.reversed),
        recordedAt: toIso(r.recorded_at),
      })),
      reconciliationAllocations: recAllocRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        movementId: r.movement_id,
        obligationId: r.obligation_id,
        batchId: r.batch_id,
        allocationKind: r.allocation_kind,
        matchRule: r.match_rule,
        allocatedAmountClp: Number(r.allocated_amount_clp),
        candidateObligationIds: r.candidate_obligation_ids ?? [],
        ambiguityReason: r.ambiguity_reason,
        resolutionType: r.resolution_type,
        reviewSeq: r.review_seq !== null ? Number(r.review_seq) : null,
        causeCode: r.cause_code,
        rationale: r.rationale,
        actorRef: anonymizeHistoricalActorRef(r.actor_id),
        supersedesAllocationId: r.supersedes_allocation_id,
        recordedAt: toIso(r.recorded_at),
      })),
      reconciliationRuns: recRunRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        sourceSnapshotId: r.source_snapshot_id,
        accountKey: r.account_key,
        currency: r.currency,
        triggerKind: r.trigger_kind,
        insertedMovements: r.inserted_movements,
        deduplicatedMovements: r.deduplicated_movements,
        autoAllocationsCount: r.auto_allocations_count,
        ambiguousHoldsCount: r.ambiguous_holds_count,
        controlTotals:
          Array.isArray(r.control_totals) ||
          (r.control_totals !== null && typeof r.control_totals === 'object')
            ? (r.control_totals as unknown[] | Record<string, unknown>)
            : [],
        paymentInstructionsEmitted: r.payment_instructions_emitted as 0,
        actorRef: anonymizeHistoricalActorRef(r.actor_id),
        recordedAt: toIso(r.recorded_at),
      })),
      routineTemplates: routineTplRes.rows.map((r) => ({
        ...tag,
        id: r.id,
        templateKey: r.template_key,
        version: r.version,
        name: r.name,
        description: r.description,
        scheduleCadence: r.schedule_cadence,
        requiredSources: r.required_sources,
        ruleSpecs: TemplateRuleSpecSchema.array().parse(
          Array.isArray(r.rule_specs) ? r.rule_specs : [],
        ),
        replicatedFromTemplateKey: r.replicated_from_template_key,
        createdByActorRef: anonymizeHistoricalActorRef(r.created_by_actor_id),
        recordedAt: toIso(r.recorded_at),
      })),
      bankPaymentReviews: bankRevRes.rows.map((r) => ({
        ...tag,
        movementId: r.movement_id,
        seq: Number(r.seq),
        idempotencyKey: r.idempotency_key,
        actorRef: anonymizeHistoricalActorRef(r.actor_id),
        reason: r.reason,
        supplierRut: r.supplier_rut,
        remainderReason: r.remainder_reason,
        isAdvance: r.is_advance,
        unlistedAdvance: r.unlisted_advance,
        confirmedDifferentRut: r.confirmed_different_rut,
        recordedAt: toIso(r.recorded_at),
      })),
      bankPaymentDismissals: bankDismRes.rows.map((r) => ({
        ...tag,
        obligationId: r.obligation_id,
        movementId: r.movement_id,
        reviewSeq: Number(r.review_seq),
        actorRef: anonymizeHistoricalActorRef(r.actor_id),
        reason: r.reason,
        recordedAt: toIso(r.recorded_at),
      })),
    };

    const counts: PortableSectionCounts = {
      taxIdentifiers: sections.taxIdentifiers.length,
      ruleVersions: sections.ruleVersions.length,
      ruleEvents: sections.ruleEvents.length,
      sourceSnapshots: sections.sourceSnapshots.length,
      obligations: sections.obligations.length,
      obligationIngestions: sections.obligationIngestions.length,
      obligationLinks: sections.obligationLinks.length,
      evidence: sections.evidence.length,
      unmatchedCessions: sections.unmatchedCessions.length,
      unmatchedBankOutflows: sections.unmatchedBankOutflows.length,
      assessments: sections.assessments.length,
      assessmentEvidence: sections.assessmentEvidence.length,
      decisions: sections.decisions.length,
      decisionEvents: sections.decisionEvents.length,
      payees: sections.payees.length,
      payeeAccounts: sections.payeeAccounts.length,
      payeeAccountEvents: sections.payeeAccountEvents.length,
      paymentBatches: sections.paymentBatches.length,
      paymentBatchItems: sections.paymentBatchItems.length,
      paymentBatchReceipts: sections.paymentBatchReceipts.length,
      paymentBatchLifecycleEvents: sections.paymentBatchLifecycleEvents.length,
      bankStatementMovements: sections.bankStatementMovements.length,
      reconciliationAllocations: sections.reconciliationAllocations.length,
      reconciliationRuns: sections.reconciliationRuns.length,
      routineTemplates: sections.routineTemplates.length,
      bankPaymentReviews: sections.bankPaymentReviews.length,
      bankPaymentDismissals: sections.bankPaymentDismissals.length,
    };

    const payload: PortableEntityExportPayload = {
      schemaId: PORTABLE_EXPORT_SCHEMA_ID,
      formatVersion: {
        major: PORTABLE_EXPORT_FORMAT_MAJOR,
        minor: PORTABLE_EXPORT_FORMAT_MINOR,
      },
      appVersion: options.appVersion ?? '0.0.1',
      exportedAt,
      sourceScope: {
        tenantId: scope.tenantId,
        legalEntityId: scope.legalEntityId,
        legalName: entity.legal_name,
        countryCode: entity.country_code,
        primaryTaxIdentifier: primaryTax
          ? { scheme: primaryTax.scheme, value: primaryTax.value }
          : null,
      },
      portabilityBoundary: {
        credentialsIncluded: false,
        sessionsIncluded: false,
        permissionsIncluded: false,
        deviceKeysIncluded: false,
        reauthorizationRequiredAtDestination: true,
        excludedCategories: [...PORTABLE_EXPORT_EXCLUDED_CATEGORIES],
      },
      manifest: { counts },
      sections,
    };

    const bundle = sealPortableExportPayload(payload);
    // Self-verify exported bundle through the exact fail-closed validator before returning
    const selfCheck = validatePortableExportPackageRaw(JSON.stringify(bundle));
    if (!selfCheck.ok) {
      throw new Error(`EXPORT_SELF_CHECK_FAILED:${selfCheck.code}:${selfCheck.message}`);
    }
    return bundle;
    },
    { isolationLevel: 'REPEATABLE READ', readOnly: true },
  );
}

function topologicallySortPayeeAccounts(
  rows: PortableEntityExportPayload['sections']['payeeAccounts'],
): PortableEntityExportPayload['sections']['payeeAccounts'] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const visited = new Set<string>();
  const ordered: PortableEntityExportPayload['sections']['payeeAccounts'] = [];

  const visit = (row: (typeof rows)[number]) => {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    if (row.supersedesAccountId) {
      const parent = byId.get(row.supersedesAccountId);
      if (parent) visit(parent);
    }
    ordered.push(row);
  };

  for (const row of rows) visit(row);
  return ordered;
}

function topologicallySortReconciliationAllocations(
  rows: PortableEntityExportPayload['sections']['reconciliationAllocations'],
): PortableEntityExportPayload['sections']['reconciliationAllocations'] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const visited = new Set<string>();
  const ordered: PortableEntityExportPayload['sections']['reconciliationAllocations'] = [];

  const visit = (row: (typeof rows)[number]) => {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    if (row.supersedesAllocationId) {
      const parent = byId.get(row.supersedesAllocationId);
      if (parent) visit(parent);
    }
    ordered.push(row);
  };

  for (const row of rows) visit(row);
  return ordered;
}

class AtomicRestoreAbortError extends Error {
  constructor(
    public readonly code: PortableRejectionCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Atomically validates and restores a `cotejo.portable_export.v1` package into a target
 * installation's `(targetTenantId, targetLegalEntityId)` via `app_runtime` (`FORCE RLS`,
 * `SELECT`/`INSERT` only).
 *
 * Guarantees:
 * - Any validation error, entity mix, format incompatibility, non-empty target conflict,
 *   or mid-transaction failure rolls back 100% of writes leaving prior state intact.
 * - Remaps all record UUIDs deterministically for the destination `(tenantId, legalEntityId)`.
 * - Preserves exact historical timestamps (`valid_until`, `clean_valid_until`, `recorded_at`)
 *   so expired snapshots/assessments and superseded/revoked decisions NEVER revive.
 * - Imports ZERO credentials, sessions, MCP API keys, scoped permissions, or draft tokens.
 */
export async function restorePortableEntityBundle(
  pool: pg.Pool,
  targetScope: TenantScope,
  rawJson: string,
  options: RestorePortableEntityOptions = {},
): Promise<RestorePortableEntityResult> {
  const validation = validatePortableExportPackageRaw(rawJson);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code,
      message: validation.message,
      rolledBackAtomically: true,
    };
  }

  const { bundle, payloadSha256 } = validation;
  const { payload } = bundle;
  const { sections, sourceScope } = payload;

  const mapId = (sourceId: string): string =>
    deriveRestoredUuid(targetScope.tenantId, targetScope.legalEntityId, sourceId);
  const mapOptId = (sourceId: string | null): string | null =>
    sourceId ? mapId(sourceId) : null;

  try {
    const result = await withTenantTx(
      pool,
      targetScope,
      async (client) => {
        // Confirm destination legal entity exists under RLS and matches sourceScope identity metadata
        const entityRes = await client.query<{
          id: string;
          legal_name: string;
          country_code: string;
        }>(
          `SELECT id, legal_name, country_code
           FROM legal_entities
           WHERE tenant_id = $1 AND id = $2`,
          [targetScope.tenantId, targetScope.legalEntityId],
        );
        const targetEntity = entityRes.rows[0];
        if (!targetEntity) {
          throw new AtomicRestoreAbortError(
            'INVALID_SCHEMA',
            `Target legal entity ${targetScope.legalEntityId} does not exist in target tenant.`,
          );
        }
        if (
          targetEntity.legal_name !== sourceScope.legalName ||
          targetEntity.country_code !== sourceScope.countryCode
        ) {
          throw new AtomicRestoreAbortError(
            'MIXED_ENTITY_BUNDLE',
            'Target legal entity legalName or countryCode does not match bundle sourceScope.',
          );
        }

        // Fail-closed: refuse restoring over an entity that already holds domain state
        if (!options.allowNonEmptyTarget) {
          const existingRes = await client.query<{ total: string }>(
            `SELECT (
              (SELECT count(*) FROM obligations) +
              (SELECT count(*) FROM source_snapshots) +
              (SELECT count(*) FROM rule_versions) +
              (SELECT count(*) FROM decisions) +
              (SELECT count(*) FROM payees) +
              (SELECT count(*) FROM payment_batches) +
              (SELECT count(*) FROM bank_statement_movements) +
              (SELECT count(*) FROM bank_payment_reviews) +
              (SELECT count(*) FROM bank_payment_dismissals) +
              (SELECT count(*) FROM reconciliation_allocations) +
              (SELECT count(*) FROM reconciliation_runs) +
              (SELECT count(*) FROM routine_templates)
            )::text AS total`,
          );
          if (Number(existingRes.rows[0]?.total ?? '0') > 0) {
            throw new AtomicRestoreAbortError(
              'TARGET_ENTITY_NOT_EMPTY',
              'Target legal entity already contains domain records; restore refused to preserve prior state.',
            );
          }
        }

        // Verify tax identifiers against any pre-provisioned destination tax identifier
        const existingTaxRes = await client.query<{ scheme: string; value: string }>(
          `SELECT scheme, value FROM tax_identifiers`,
        );
        const existingTaxByScheme = new Map(existingTaxRes.rows.map((r) => [r.scheme, r.value]));
        if (sourceScope.primaryTaxIdentifier) {
          const existingPrimary = existingTaxByScheme.get(sourceScope.primaryTaxIdentifier.scheme);
          if (existingPrimary && existingPrimary !== sourceScope.primaryTaxIdentifier.value) {
            throw new AtomicRestoreAbortError(
              'MIXED_ENTITY_BUNDLE',
              `Target legal entity is already bound to a different ${sourceScope.primaryTaxIdentifier.scheme} identifier.`,
            );
          }
        }
        for (const ti of sections.taxIdentifiers) {
          const existingVal = existingTaxByScheme.get(ti.scheme);
          if (existingVal && existingVal !== ti.value) {
            throw new AtomicRestoreAbortError(
              'MIXED_ENTITY_BUNDLE',
              `Target legal entity is already bound to a different ${ti.scheme} identifier.`,
            );
          }
        }

        let remappedCount = 0;
        const countRemap = (id: string) => {
          remappedCount += 1;
          return mapId(id);
        };

        // 1. tax_identifiers (skip if destination entity already has identical scheme+value)
        for (const r of sections.taxIdentifiers) {
          if (existingTaxByScheme.get(r.scheme) === r.value) continue;
          await client.query(
            `INSERT INTO tax_identifiers
              (tenant_id, legal_entity_id, id, scheme, value, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              r.scheme,
              r.value,
              r.recordedAt,
            ],
          );
        }

        // 2. rule_versions & rule_events
        for (const r of sections.ruleVersions) {
          const storedDef = {
            ...r.definition,
            shadowMatches: r.shadowMatches,
            shadowConflicts: r.shadowConflicts,
          };
          await client.query(
            `INSERT INTO rule_versions
              (tenant_id, legal_entity_id, id, rule_key, version, mode, definition, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              r.ruleKey,
              r.version,
              r.mode,
              JSON.stringify(storedDef),
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.ruleEvents) {
          await client.query(
            `INSERT INTO rule_events
              (tenant_id, legal_entity_id, id, rule_version_id, event_type, actor_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.ruleVersionId),
              r.eventType,
              r.actorRef,
              r.recordedAt,
            ],
          );
        }

        // 3. source_snapshots (preserve exact valid_until, effective_at, recorded_at, currency, rcv_reading)
        for (const r of sections.sourceSnapshots) {
          await client.query(
            `INSERT INTO source_snapshots
              (tenant_id, legal_entity_id, id, source, status, currency, effective_at, recorded_at,
               valid_until, payload_sha256, window_start, window_end, account_key, recorded_by, rcv_reading)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              r.source,
              r.status,
              r.currency,
              r.effectiveAt,
              r.recordedAt,
              r.validUntil,
              r.payloadSha256,
              r.windowStart,
              r.windowEnd,
              r.accountKey,
              r.recordedByRef,
              r.rcvReading ? JSON.stringify(r.rcvReading) : null,
            ],
          );
        }

        // 4. obligations, ingestions, links
        for (const r of sections.obligations) {
          await client.query(
            `INSERT INTO obligations
              (tenant_id, legal_entity_id, id, issuer_rut, folio, document_type,
               amount_clp, issued_at, effective_at, recorded_at, sii_received_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              r.issuerRut,
              r.folio,
              r.documentType,
              r.amountClp,
              r.issuedAt,
              r.effectiveAt,
              r.recordedAt,
              r.siiReceivedAt,
            ],
          );
        }
        for (const r of sections.obligationIngestions) {
          await client.query(
            `INSERT INTO obligation_ingestions
              (tenant_id, legal_entity_id, id, obligation_id, source, raw_hash,
               is_duplicate, amount_clp, issuer_name, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.obligationId),
              r.source,
              r.rawHash,
              r.isDuplicate,
              r.amountClp,
              r.issuerName,
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.obligationLinks) {
          await client.query(
            `INSERT INTO obligation_links
              (tenant_id, legal_entity_id, id, from_obligation_id, to_obligation_id, link_type, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.fromObligationId),
              mapId(r.toObligationId),
              r.linkType,
              r.recordedAt,
            ],
          );
        }

        // Test hook to prove mid-transaction atomic rollback leaves zero partial rows
        if (options.onBeforeCommitForTest) {
          options.onBeforeCommitForTest();
        }

        // 5. evidence, unmatched_cessions, unmatched_bank_outflows
        for (const r of sections.evidence) {
          await client.query(
            `INSERT INTO evidence
              (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id,
               kind, payload, effective_at, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.obligationId),
              mapId(r.sourceSnapshotId),
              r.kind,
              JSON.stringify(r.payload),
              r.effectiveAt,
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.unmatchedCessions) {
          await client.query(
            `INSERT INTO unmatched_cessions
              (tenant_id, legal_entity_id, id, source_snapshot_id, issuer_rut, document_type,
               folio, cessionaire_rut, cessionaire_name, effective_at, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.sourceSnapshotId),
              r.issuerRut,
              r.documentType,
              r.folio,
              r.cessionaireRut,
              r.cessionaireName,
              r.effectiveAt,
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.unmatchedBankOutflows) {
          await client.query(
            `INSERT INTO unmatched_bank_outflows
              (tenant_id, legal_entity_id, id, source_snapshot_id, fit_id, raw_hash,
               occurrence_index, amount_clp, posted_at, counterparty_rut, counterparty_name,
               description, reference_folio, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.sourceSnapshotId),
              r.fitId,
              r.rawHash,
              r.occurrenceIndex,
              r.amountClp,
              r.postedAt,
              r.counterpartyRut,
              r.counterpartyName,
              r.description,
              r.referenceFolio,
              r.recordedAt,
            ],
          );
        }

        // 6. assessments & assessment_evidence (preserve exact clean_valid_until)
        for (const r of sections.assessments) {
          await client.query(
            `INSERT INTO assessments
              (tenant_id, legal_entity_id, id, obligation_id, control_key, result,
               reason_code, summary, clean_valid_until, effective_at, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.obligationId),
              r.controlKey,
              r.result,
              r.reasonCode,
              r.summary,
              r.cleanValidUntil,
              r.effectiveAt,
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.assessmentEvidence) {
          await client.query(
            `INSERT INTO assessment_evidence
              (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
             VALUES ($1, $2, $3, $4, $5)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              mapId(r.assessmentId),
              mapOptId(r.sourceSnapshotId),
              mapOptId(r.evidenceId),
            ],
          );
        }

        // 7. decisions & decision_events (preserve superseded/revoked events without reactivation)
        for (const r of sections.decisions) {
          await client.query(
            `INSERT INTO decisions
              (tenant_id, legal_entity_id, id, obligation_id, assessment_id, actor_id,
               action, idempotency_key, rationale, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.obligationId),
              mapId(r.assessmentId),
              r.actorRef,
              r.action,
              r.idempotencyKey,
              r.rationale,
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.decisionEvents) {
          await client.query(
            `INSERT INTO decision_events
              (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.decisionId),
              r.status,
              mapOptId(r.causedByAssessmentId),
              r.reason,
              r.recordedAt,
            ],
          );
        }

        // 8. payees, payee_accounts (topologically sorted), payee_account_events
        for (const r of sections.payees) {
          await client.query(
            `INSERT INTO payees
              (id, tenant_id, legal_entity_id, issuer_rut, legal_name,
               provenance_source, provenance_ref, created_by_actor_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              countRemap(r.id),
              targetScope.tenantId,
              targetScope.legalEntityId,
              r.issuerRut,
              r.legalName,
              r.provenanceSource,
              r.provenanceRef,
              r.createdByActorRef,
              r.recordedAt,
            ],
          );
        }
        const sortedAccounts = topologicallySortPayeeAccounts(sections.payeeAccounts);
        for (const r of sortedAccounts) {
          await client.query(
            `INSERT INTO payee_accounts
              (id, tenant_id, legal_entity_id, payee_id, supersedes_account_id, bank_code,
               account_type, account_last4, account_fingerprint_sha256, currency,
               provenance_source, provenance_ref, proposed_by_actor_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
            [
              countRemap(r.id),
              targetScope.tenantId,
              targetScope.legalEntityId,
              mapId(r.payeeId),
              mapOptId(r.supersedesAccountId),
              r.bankCode,
              r.accountType,
              r.accountLast4,
              r.accountFingerprintSha256,
              r.currency,
              r.provenanceSource,
              r.provenanceRef,
              r.proposedByActorRef,
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.payeeAccountEvents) {
          await client.query(
            `INSERT INTO payee_account_events
              (id, tenant_id, legal_entity_id, payee_id, account_id, event_type, actor_id,
               actor_is_human, verification_channel, verification_ref, valid_until, reason_code, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [
              countRemap(r.id),
              targetScope.tenantId,
              targetScope.legalEntityId,
              mapId(r.payeeId),
              mapId(r.accountId),
              r.eventType,
              r.actorRef,
              r.actorIsHuman,
              r.verificationChannel,
              r.verificationRef,
              r.validUntil,
              r.reasonCode,
              r.recordedAt,
            ],
          );
        }

        // 9. payment_batches, items, receipts, lifecycle_events
        for (const r of sections.paymentBatches) {
          await client.query(
            `INSERT INTO payment_batches
              (id, tenant_id, legal_entity_id, idempotency_key, bank_format, row_count,
               total_amount_clp, csv_sha256, exported_by_user_id, exported_by_email, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              countRemap(r.id),
              targetScope.tenantId,
              targetScope.legalEntityId,
              r.idempotencyKey,
              r.bankFormat,
              r.rowCount,
              r.totalAmountClp,
              r.csvSha256,
              r.exportedByActorRef,
              r.exportedByActorRef,
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.paymentBatchItems) {
          await client.query(
            `INSERT INTO payment_batch_items
              (id, tenant_id, legal_entity_id, batch_id, obligation_id, decision_id,
               assessment_id, gross_amount_clp, credit_note_deduction_clp, net_amount_clp, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              countRemap(r.id),
              targetScope.tenantId,
              targetScope.legalEntityId,
              mapId(r.batchId),
              mapId(r.obligationId),
              mapId(r.decisionId),
              mapId(r.assessmentId),
              r.grossAmountClp,
              r.creditNoteDeductionClp,
              r.netAmountClp,
              r.recordedAt,
            ],
          );
        }

        // Fail-closed: portable export v1.2 intentionally omits `approval_bindings`,
        // scoped permissions, and step-up sessions. Any restored `approve_for_payment`
        // decision that is still `active` and NOT already part of an exported payment batch
        // MUST be superseded on restore so fresh human re-approval is required at the
        // destination (preventing expired bound approvals from ever reviving on restore).
        const activeUnbatchedApprovals = await client.query<{
          id: string;
          max_recorded_at: Date;
        }>(
          `SELECT latest.id, latest.recorded_at AS max_recorded_at
             FROM (
               SELECT DISTINCT ON (d.id)
                      d.id,
                      d.obligation_id,
                      de.status,
                      de.recorded_at
                 FROM decisions d
                 JOIN decision_events de
                   ON de.tenant_id = d.tenant_id
                  AND de.legal_entity_id = d.legal_entity_id
                  AND de.decision_id = d.id
                WHERE d.tenant_id = $1
                  AND d.legal_entity_id = $2
                  AND d.action = 'approve_for_payment'
                ORDER BY d.id, de.recorded_at DESC, de.id DESC
             ) latest
            WHERE latest.status = 'active'
              AND NOT EXISTS (
                SELECT 1
                  FROM payment_batch_items pbi
                 WHERE pbi.tenant_id = $1
                   AND pbi.legal_entity_id = $2
                   AND pbi.obligation_id = latest.obligation_id
              )`,
          [targetScope.tenantId, targetScope.legalEntityId],
        );
        for (const pending of activeUnbatchedApprovals.rows) {
          const eventId = deriveRestoredUuid(
            targetScope.tenantId,
            targetScope.legalEntityId,
            `portable-restore-reapproval-required:${pending.id}`,
          );
          await client.query(
            `INSERT INTO decision_events
              (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
             VALUES (
               $1, $2, $3, $4, 'superseded_by_recheck', NULL,
               'PORTABLE_RESTORE_REQUIRES_FRESH_REAPPROVAL',
               GREATEST(clock_timestamp(), $5::timestamptz + interval '1 millisecond')
             )`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              eventId,
              pending.id,
              pending.max_recorded_at,
            ],
          );
        }
        for (const r of sections.paymentBatchReceipts) {
          const restoredBatchId = mapId(r.batchId);
          const restoredReceiptSha256 = computeExportReceiptDigest({
            batchId: restoredBatchId,
            batchRevisionId: r.batchRevisionId,
            entityRut: r.entityRut,
            policyVersion: r.policyVersion,
            bankFormat: r.bankFormat,
            rowCount: r.rowCount,
            totalAmountClp: r.totalAmountClp,
            csvSha256: r.csvSha256,
            exportedAtIso: r.recordedAt,
            exportedByActorRef: r.exportedByActorRef,
          });
          await client.query(
            `INSERT INTO payment_batch_receipts
              (id, tenant_id, legal_entity_id, batch_id, batch_revision_id, entity_rut,
               policy_version, bank_format, row_count, total_amount_clp, csv_sha256,
               exported_by_actor_ref, receipt_kind, is_bank_confirmation,
               bank_confirmation_status, disclaimer_es, receipt_sha256, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
            [
              countRemap(r.id),
              targetScope.tenantId,
              targetScope.legalEntityId,
              restoredBatchId,
              r.batchRevisionId,
              r.entityRut,
              r.policyVersion,
              r.bankFormat,
              r.rowCount,
              r.totalAmountClp,
              r.csvSha256,
              r.exportedByActorRef,
              r.receiptKind,
              r.isBankConfirmation,
              r.bankConfirmationStatus,
              r.disclaimerEs,
              restoredReceiptSha256,
              r.recordedAt,
            ],
          );
        }
        for (const r of sections.paymentBatchLifecycleEvents) {
          await client.query(
            `INSERT INTO payment_batch_lifecycle_events
              (id, tenant_id, legal_entity_id, batch_id, event_type, reason_code,
               affected_obligation_ids, caused_by_assessment_id, reconciliation_required,
               reconciliation_outcome, cannot_recall_from_bank, actor_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[], $8, $9, $10, $11, $12, $13)`,
            [
              countRemap(r.id),
              targetScope.tenantId,
              targetScope.legalEntityId,
              mapId(r.batchId),
              r.eventType,
              r.reasonCode,
              r.affectedObligationIds.map(mapId),
              mapOptId(r.causedByAssessmentId),
              r.reconciliationRequired,
              r.reconciliationOutcome,
              r.cannotRecallFromBank,
              r.actorRef,
              r.recordedAt,
            ],
          );
        }

        // 10. 019 + unified bank statement reconciliation ledger
        //     (movements -> bank_payment_reviews RETURNING seq -> allocations -> dismissals -> runs)
        for (const r of sections.bankStatementMovements) {
          await client.query(
            `INSERT INTO bank_statement_movements
              (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency,
               fit_id, dedup_key, raw_hash, occurrence_index, direction, movement_kind,
               amount_clp, posted_at, counterparty_rut, counterparty_name, description,
               reference_folio, ruts, folios, invoice_folios, reversed, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20::text[], $21::text[], $22, $23)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapId(r.sourceSnapshotId),
              r.accountKey,
              r.currency,
              r.fitId,
              r.dedupKey,
              r.rawHash,
              r.occurrenceIndex,
              r.direction,
              r.movementKind,
              r.amountClp,
              r.postedAt,
              r.counterpartyRut,
              r.counterpartyName,
              r.description,
              r.referenceFolio,
              r.ruts ? JSON.stringify(r.ruts) : null,
              r.folios,
              r.invoiceFolios,
              r.reversed,
              r.recordedAt,
            ],
          );
        }

        // Sequence-safe restore: preserve relative seq order via GENERATED ALWAYS AS IDENTITY
        // and remap source `(movementId, seq)` -> restored `seq` for allocations & dismissals.
        const sortedBankReviews = [...sections.bankPaymentReviews].sort((a, b) =>
          a.seq !== b.seq ? a.seq - b.seq : a.movementId.localeCompare(b.movementId),
        );
        const restoredReviewSeqMap = new Map<string, number>();
        for (const r of sortedBankReviews) {
          const inserted = await client.query<{ seq: string }>(
            `INSERT INTO bank_payment_reviews
              (tenant_id, legal_entity_id, movement_id, idempotency_key, actor_id, reason,
               supplier_rut, remainder_reason, is_advance, unlisted_advance,
               confirmed_different_rut, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING seq`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              mapId(r.movementId),
              r.idempotencyKey,
              r.actorRef,
              r.reason,
              r.supplierRut,
              r.remainderReason,
              r.isAdvance,
              r.unlistedAdvance,
              r.confirmedDifferentRut,
              r.recordedAt,
            ],
          );
          restoredReviewSeqMap.set(`${r.movementId}:${r.seq}`, Number(inserted.rows[0]!.seq));
        }

        const sortedAllocations = topologicallySortReconciliationAllocations(
          sections.reconciliationAllocations,
        );
        for (const r of sortedAllocations) {
          const mappedReviewSeq =
            r.reviewSeq !== null && r.movementId
              ? (restoredReviewSeqMap.get(`${r.movementId}:${r.reviewSeq}`) ?? null)
              : null;
          await client.query(
            `INSERT INTO reconciliation_allocations
              (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
               allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
               ambiguity_reason, resolution_type, review_seq, cause_code, rationale, actor_id,
               supersedes_allocation_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid[], $11, $12, $13, $14, $15, $16, $17, $18)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapOptId(r.movementId),
              mapOptId(r.obligationId),
              mapOptId(r.batchId),
              r.allocationKind,
              r.matchRule,
              r.allocatedAmountClp,
              r.candidateObligationIds.map(mapId),
              r.ambiguityReason,
              r.resolutionType,
              mappedReviewSeq,
              r.causeCode,
              r.rationale,
              r.actorRef,
              mapOptId(r.supersedesAllocationId),
              r.recordedAt,
            ],
          );
        }

        for (const r of sections.bankPaymentDismissals) {
          const mappedReviewSeq =
            r.reviewSeq === 0
              ? 0
              : restoredReviewSeqMap.get(`${r.movementId}:${r.reviewSeq}`);
          if (mappedReviewSeq === undefined) {
            throw new AtomicRestoreAbortError(
              'DANGLING_REFERENCE',
              `Could not remap bank_payment_dismissals review_seq ${r.reviewSeq} for movement ${r.movementId}.`,
            );
          }
          await client.query(
            `INSERT INTO bank_payment_dismissals
              (tenant_id, legal_entity_id, obligation_id, movement_id, review_seq,
               actor_id, reason, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              mapId(r.obligationId),
              mapId(r.movementId),
              mappedReviewSeq,
              r.actorRef,
              r.reason,
              r.recordedAt,
            ],
          );
        }

        for (const r of sections.reconciliationRuns) {
          await client.query(
            `INSERT INTO reconciliation_runs
              (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency,
               trigger_kind, inserted_movements, deduplicated_movements, auto_allocations_count,
               ambiguous_holds_count, control_totals, payment_instructions_emitted, actor_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15)`,
            [
              targetScope.tenantId,
              targetScope.legalEntityId,
              countRemap(r.id),
              mapOptId(r.sourceSnapshotId),
              r.accountKey,
              r.currency,
              r.triggerKind,
              r.insertedMovements,
              r.deduplicatedMovements,
              r.autoAllocationsCount,
              r.ambiguousHoldsCount,
              JSON.stringify(r.controlTotals),
              r.paymentInstructionsEmitted,
              r.actorRef,
              r.recordedAt,
            ],
          );
        }

        // 11. 020 portable declarative routine templates (zero entity data)
        for (const r of sections.routineTemplates) {
          await client.query(
            `INSERT INTO routine_templates
              (id, tenant_id, legal_entity_id, template_key, version, name, description,
               schedule_cadence, required_sources, rule_specs, replicated_from_template_key,
               created_by_actor_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10::jsonb, $11, $12, $13)`,
            [
              countRemap(r.id),
              targetScope.tenantId,
              targetScope.legalEntityId,
              r.templateKey,
              r.version,
              r.name,
              r.description,
              r.scheduleCadence,
              r.requiredSources,
              JSON.stringify(r.ruleSpecs),
              r.replicatedFromTemplateKey,
              r.createdByActorRef,
              r.recordedAt,
            ],
          );
        }

        return {
          ok: true as const,
          targetTenantId: targetScope.tenantId,
          targetLegalEntityId: targetScope.legalEntityId,
          sourceTenantId: sourceScope.tenantId,
          sourceLegalEntityId: sourceScope.legalEntityId,
          bundleSha256: payloadSha256,
          restoredCounts: payload.manifest.counts,
          remappedRecordIdsCount: remappedCount,
          excludedCategories: [...PORTABLE_EXPORT_EXCLUDED_CATEGORIES],
          reauthorizationRequired: true as const,
        };
      },
      { serializeEntityWrites: true },
    );

    return result;
  } catch (err) {
    if (err instanceof AtomicRestoreAbortError) {
      return {
        ok: false,
        code: err.code,
        message: err.message,
        rolledBackAtomically: true,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: 'INVALID_SCHEMA',
      message: `Atomic restore aborted and rolled back: ${msg}`,
      rolledBackAtomically: true,
    };
  }
}

/**
 * Captures a canonical, ID-independent `InstallationDomainSnapshot` of an entity via
 * `app_runtime` (`FORCE RLS`), suitable for verifying exact parity between two isolated
 * installations after portable restore.
 */
export async function snapshotInstallationDomainState(
  pool: pg.Pool,
  scope: TenantScope,
  options: { readonly activeMcpKeysCount?: number } = {},
): Promise<InstallationDomainSnapshot> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
    const entityRes = await client.query<{ legal_name: string; country_code: string }>(
      `SELECT legal_name, country_code
       FROM legal_entities
       WHERE tenant_id = $1 AND id = $2`,
      [scope.tenantId, scope.legalEntityId],
    );
    const entity = entityRes.rows[0];
    if (!entity) {
      throw new Error(`LEGAL_ENTITY_NOT_FOUND:${scope.legalEntityId}`);
    }

    const taxRes = await client.query<{ scheme: string; value: string }>(
      `SELECT scheme, value FROM tax_identifiers ORDER BY scheme ASC, value ASC`,
    );

    const ruleVerRes = await client.query<{
      id: string;
      rule_key: string;
      version: number;
      mode: 'shadow' | 'propose' | 'enforce';
      definition: Record<string, unknown>;
      recorded_at: Date;
    }>(
      `SELECT id, rule_key, version, mode, definition, recorded_at
       FROM rule_versions
       ORDER BY rule_key ASC, version ASC`,
    );
    const ruleEvtRes = await client.query<{
      rule_version_id: string;
      event_type: 'created' | 'promoted' | 'demoted' | 'archived';
    }>(
      `SELECT rule_version_id, event_type
       FROM rule_events
       ORDER BY recorded_at ASC, id ASC`,
    );
    const ruleEvtsByVer = new Map<string, string[]>();
    for (const ev of ruleEvtRes.rows) {
      const list = ruleEvtsByVer.get(ev.rule_version_id) ?? [];
      list.push(ev.event_type);
      ruleEvtsByVer.set(ev.rule_version_id, list);
    }

    const rules: InstallationRuleSummary[] = ruleVerRes.rows.map((r) => {
      const rawDef = r.definition ?? {};
      const definition = RuleDefinitionSchema.parse(rawDef);
      const events = ruleEvtsByVer.get(r.id) ?? [];
      const derivedMode =
        events[events.length - 1] === 'archived' ? ('archived' as const) : r.mode;
      return {
        ruleKey: r.rule_key,
        version: r.version,
        mode: derivedMode,
        shadowMatches:
          typeof rawDef.shadowMatches === 'number' ? rawDef.shadowMatches : 0,
        shadowConflicts:
          typeof rawDef.shadowConflicts === 'number' ? rawDef.shadowConflicts : 0,
        definitionDigestSha256: sha256HexPure(canonicalizePortableJson(definition)),
        eventTypes: events,
        recordedAt: toIso(r.recorded_at),
      };
    });

    const snapRes = await client.query<{
      source: string;
      status: string;
      currency: string;
      payload_sha256: string;
      effective_at: Date;
      valid_until: Date;
      window_start: Date | null;
      window_end: Date | null;
      account_key: string | null;
      rcv_reading: unknown;
    }>(
      `SELECT source, status, currency, payload_sha256, effective_at, valid_until,
              window_start, window_end, account_key, rcv_reading
       FROM source_snapshots
       ORDER BY recorded_at ASC, id ASC`,
    );
    const sourcesAndCuts: InstallationSourceCutSummary[] = snapRes.rows.map((r) => ({
      source: r.source,
      status: r.status,
      currency: r.currency,
      payloadSha256: r.payload_sha256,
      effectiveAt: toIso(r.effective_at),
      validUntil: toIso(r.valid_until),
      windowStart: toIsoNullable(r.window_start),
      windowEnd: toIsoNullable(r.window_end),
      accountKey: r.account_key,
      rcvReadingDigestSha256:
        r.rcv_reading === null
          ? null
          : sha256HexPure(canonicalizePortableJson(r.rcv_reading)),
    }));

    const oblRes = await client.query<{
      id: string;
      issuer_rut: string;
      document_type: string;
      folio: string;
      amount_clp: string;
      issued_at: Date;
      effective_at: Date;
      sii_received_at: Date | null;
    }>(
      `SELECT id, issuer_rut, document_type, folio, amount_clp, issued_at, effective_at, sii_received_at
       FROM obligations
       ORDER BY issuer_rut ASC, document_type ASC, folio ASC`,
    );

    const asmRes = await client.query<{
      obligation_id: string;
      control_key: string;
      result: string;
      reason_code: string;
      clean_valid_until: Date | null;
      recorded_at: Date;
    }>(
      `SELECT obligation_id, control_key, result, reason_code, clean_valid_until, recorded_at
       FROM assessments
       ORDER BY recorded_at ASC, id ASC`,
    );
    const latestAsmByObl = new Map<
      string,
      Record<string, { result: string; reasonCode: string; cleanValidUntil: string | null }>
    >();
    for (const a of asmRes.rows) {
      const byCtrl = latestAsmByObl.get(a.obligation_id) ?? {};
      byCtrl[a.control_key] = {
        result: a.result,
        reasonCode: a.reason_code,
        cleanValidUntil: toIsoNullable(a.clean_valid_until),
      };
      latestAsmByObl.set(a.obligation_id, byCtrl);
    }

    const decRes = await client.query<{
      id: string;
      obligation_id: string;
      idempotency_key: string;
      action: string;
      rationale: string;
      recorded_at: Date;
    }>(
      `SELECT id, obligation_id, idempotency_key, action, rationale, recorded_at
       FROM decisions
       ORDER BY recorded_at ASC, id ASC`,
    );
    const decEvtRes = await client.query<{
      decision_id: string;
      status: string;
    }>(
      `SELECT decision_id, status
       FROM decision_events
       ORDER BY recorded_at ASC, id ASC`,
    );
    const statusesByDec = new Map<string, string[]>();
    for (const ev of decEvtRes.rows) {
      const list = statusesByDec.get(ev.decision_id) ?? [];
      list.push(ev.status);
      statusesByDec.set(ev.decision_id, list);
    }
    const decsByObl = new Map<string, InstallationObligationSummary['decisions'][number][]>();
    for (const d of decRes.rows) {
      const list = decsByObl.get(d.obligation_id) ?? [];
      list.push({
        idempotencyKey: d.idempotency_key,
        action: d.action,
        rationale: d.rationale,
        recordedAt: toIso(d.recorded_at),
        statuses: statusesByDec.get(d.id) ?? [],
      });
      decsByObl.set(d.obligation_id, list);
    }

    const ingAmtRes = await client.query<{
      obligation_id: string;
      amount_clp: string | null;
    }>(
      `SELECT obligation_id, amount_clp
       FROM obligation_ingestions
       ORDER BY recorded_at ASC, id ASC`,
    );
    const ingAmountsByObl = new Map<string, (number | null)[]>();
    for (const ing of ingAmtRes.rows) {
      const list = ingAmountsByObl.get(ing.obligation_id) ?? [];
      list.push(ing.amount_clp !== null ? Number(ing.amount_clp) : null);
      ingAmountsByObl.set(ing.obligation_id, list);
    }

    const obligations: InstallationObligationSummary[] = oblRes.rows.map((o) => ({
      businessKey: `${o.issuer_rut}|${o.document_type}|${o.folio}`,
      amountClp: Number(o.amount_clp),
      issuedAt: toIso(o.issued_at),
      effectiveAt: toIso(o.effective_at),
      siiReceivedAt: toIsoNullable(o.sii_received_at),
      ingestionAmountsClp: ingAmountsByObl.get(o.id) ?? [],
      latestAssessmentsByControl: latestAsmByObl.get(o.id) ?? {},
      decisions: decsByObl.get(o.id) ?? [],
    }));

    const batchRes = await client.query<{
      id: string;
      bank_format: string;
      row_count: number;
      total_amount_clp: string;
      csv_sha256: string;
    }>(
      `SELECT id, bank_format, row_count, total_amount_clp, csv_sha256
       FROM payment_batches
       ORDER BY recorded_at ASC, id ASC`,
    );
    const receiptRes = await client.query<{
      batch_id: string;
      is_bank_confirmation: boolean;
    }>(`SELECT batch_id, is_bank_confirmation FROM payment_batch_receipts`);
    const receiptByBatch = new Map(receiptRes.rows.map((r) => [r.batch_id, r.is_bank_confirmation]));

    const lifeRes = await client.query<{
      batch_id: string;
      event_type: string;
    }>(
      `SELECT batch_id, event_type
       FROM payment_batch_lifecycle_events
       ORDER BY event_seq ASC, id ASC`,
    );
    const lifeByBatch = new Map<string, string[]>();
    for (const l of lifeRes.rows) {
      const list = lifeByBatch.get(l.batch_id) ?? [];
      list.push(l.event_type);
      lifeByBatch.set(l.batch_id, list);
    }

    const paymentBatches: InstallationBatchSummary[] = batchRes.rows.map((b) => ({
      bankFormat: b.bank_format,
      rowCount: b.row_count,
      totalAmountClp: Number(b.total_amount_clp),
      csvSha256: b.csv_sha256,
      receiptIsBankConfirmation: receiptByBatch.has(b.id) ? receiptByBatch.get(b.id)! : null,
      lifecycleEvents: lifeByBatch.get(b.id) ?? [],
    }));

    const oblBusinessKeyById = new Map(
      oblRes.rows.map((o) => [o.id, `${o.issuer_rut}|${o.document_type}|${o.folio}`]),
    );

    const movRes = await client.query<{
      id: string;
      account_key: string;
      currency: string;
      dedup_key: string;
      direction: string;
      movement_kind: string;
      amount_clp: string;
      posted_at: Date;
      reversed: boolean;
    }>(
      `SELECT id, account_key, currency, dedup_key, direction, movement_kind, amount_clp, posted_at, reversed
       FROM bank_statement_movements
       ORDER BY account_key ASC, currency ASC, dedup_key ASC`,
    );
    const movDedupById = new Map(
      movRes.rows.map((m) => [m.id, `${m.account_key}|${m.currency}|${m.dedup_key}`]),
    );
    const reconciliationMovements: InstallationReconciliationMovementSummary[] = movRes.rows.map(
      (m) => ({
        accountKey: m.account_key,
        currency: m.currency,
        dedupKey: m.dedup_key,
        direction: m.direction,
        movementKind: m.movement_kind,
        amountClp: Number(m.amount_clp),
        postedAt: toIso(m.posted_at),
        reversed: Boolean(m.reversed),
      }),
    );

    const allocRes = await client.query<{
      movement_id: string | null;
      obligation_id: string | null;
      allocation_kind: string;
      match_rule: string;
      allocated_amount_clp: string;
      resolution_type: string | null;
      review_seq: string | null;
      cause_code: string;
      supersedes_allocation_id: string | null;
    }>(
      `SELECT movement_id, obligation_id, allocation_kind, match_rule, allocated_amount_clp,
              resolution_type, review_seq, cause_code, supersedes_allocation_id
       FROM reconciliation_allocations
       ORDER BY recorded_at ASC, id ASC`,
    );
    const reconciliationAllocations: InstallationReconciliationAllocationSummary[] =
      allocRes.rows.map((a) => ({
        allocationKind: a.allocation_kind,
        matchRule: a.match_rule,
        allocatedAmountClp: Number(a.allocated_amount_clp),
        resolutionType: a.resolution_type,
        causeCode: a.cause_code,
        obligationBusinessKey: a.obligation_id
          ? (oblBusinessKeyById.get(a.obligation_id) ?? null)
          : null,
        movementDedupKey: a.movement_id ? (movDedupById.get(a.movement_id) ?? null) : null,
        hasSupersedes: a.supersedes_allocation_id !== null,
        hasReviewSeq: a.review_seq !== null,
      }));

    const revRes = await client.query<{
      movement_id: string;
      idempotency_key: string;
      reason: string;
      supplier_rut: string | null;
      remainder_reason: string | null;
      is_advance: boolean;
      unlisted_advance: boolean;
      confirmed_different_rut: boolean;
      recorded_at: Date;
    }>(
      `SELECT movement_id, idempotency_key, reason, supplier_rut, remainder_reason,
              is_advance, unlisted_advance, confirmed_different_rut, recorded_at
       FROM bank_payment_reviews
       ORDER BY seq ASC, movement_id ASC`,
    );
    const bankPaymentReviews: InstallationBankPaymentReviewSummary[] = revRes.rows.map((r) => ({
      movementDedupKey: movDedupById.get(r.movement_id) ?? r.movement_id,
      idempotencyKey: r.idempotency_key,
      reason: r.reason,
      supplierRut: r.supplier_rut,
      remainderReason: r.remainder_reason,
      isAdvance: r.is_advance,
      unlistedAdvance: r.unlisted_advance,
      confirmedDifferentRut: r.confirmed_different_rut,
      recordedAt: toIso(r.recorded_at),
    }));

    const dismRes = await client.query<{
      obligation_id: string;
      movement_id: string;
      review_seq: string;
      reason: string;
      recorded_at: Date;
    }>(
      `SELECT obligation_id, movement_id, review_seq, reason, recorded_at
       FROM bank_payment_dismissals
       ORDER BY recorded_at ASC, obligation_id ASC, movement_id ASC, review_seq ASC`,
    );
    const bankPaymentDismissals: InstallationBankPaymentDismissalSummary[] = dismRes.rows.map(
      (d) => ({
        obligationBusinessKey: oblBusinessKeyById.get(d.obligation_id) ?? d.obligation_id,
        movementDedupKey: movDedupById.get(d.movement_id) ?? d.movement_id,
        hasReviewSeq: Number(d.review_seq) > 0,
        reason: d.reason,
        recordedAt: toIso(d.recorded_at),
      }),
    );

    const runRes = await client.query<{
      account_key: string;
      currency: string;
      trigger_kind: string;
      inserted_movements: number;
      deduplicated_movements: number;
      auto_allocations_count: number;
      ambiguous_holds_count: number;
      payment_instructions_emitted: number;
    }>(
      `SELECT account_key, currency, trigger_kind, inserted_movements, deduplicated_movements,
              auto_allocations_count, ambiguous_holds_count, payment_instructions_emitted
       FROM reconciliation_runs
       ORDER BY recorded_at ASC, id ASC`,
    );
    const reconciliationRuns: InstallationReconciliationRunSummary[] = runRes.rows.map((r) => ({
      accountKey: r.account_key,
      currency: r.currency,
      triggerKind: r.trigger_kind,
      insertedMovements: r.inserted_movements,
      deduplicatedMovements: r.deduplicated_movements,
      autoAllocationsCount: r.auto_allocations_count,
      ambiguousHoldsCount: r.ambiguous_holds_count,
      paymentInstructionsEmitted: r.payment_instructions_emitted,
    }));

    const tplRes = await client.query<{
      template_key: string;
      version: number;
      name: string;
      schedule_cadence: string;
      required_sources: string[];
      rule_specs: unknown;
      replicated_from_template_key: string | null;
    }>(
      `SELECT template_key, version, name, schedule_cadence, required_sources,
              rule_specs, replicated_from_template_key
       FROM routine_templates
       ORDER BY template_key ASC, version ASC`,
    );
    const routineTemplates: InstallationRoutineTemplateSummary[] = tplRes.rows.map((t) => ({
      templateKey: t.template_key,
      version: t.version,
      name: t.name,
      scheduleCadence: t.schedule_cadence,
      requiredSources: t.required_sources,
      ruleSpecsDigestSha256: sha256HexPure(
        canonicalizePortableJson(Array.isArray(t.rule_specs) ? t.rule_specs : []),
      ),
      replicatedFromTemplateKey: t.replicated_from_template_key,
    }));

    const permCountRes = await client.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM scoped_permissions`,
    );

    return {
      legalName: entity.legal_name,
      countryCode: entity.country_code,
      taxIdentifiers: taxRes.rows.map((r) => `${r.scheme}:${r.value}`),
      rules,
      sourcesAndCuts,
      obligations,
      paymentBatches,
      reconciliationMovements,
      reconciliationAllocations,
      reconciliationRuns,
      routineTemplates,
      bankPaymentReviews,
      bankPaymentDismissals,
      activePermissionsCount: Number(permCountRes.rows[0]?.cnt ?? '0'),
      activeMcpKeysCount: options.activeMcpKeysCount ?? 0,
    };
    },
    { isolationLevel: 'REPEATABLE READ', readOnly: true },
  );
}
