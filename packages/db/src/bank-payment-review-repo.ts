import crypto from 'node:crypto';
import type pg from 'pg';
import {
  evaluateReconciliationControl,
  findBankPaymentHolds,
  normalizeAdvanceRut,
  type BankAllocation,
  type BankPaymentReview,
  type BankTransactionInput,
  type CessionEvidence,
  type CreditNoteAdjustment,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type ReconciliationResolutionType,
  type ReviewablePayment,
  type SourceSnapshot,
} from '@cotejo/core';
import { invalidateActiveApprovalBindingsInTx } from './approval-binding-repo.js';
import {
  buildContentMovementIdentityKey,
  buildMovementIdentityKey,
  normalizeAccountKey,
} from './bank-evidence-projection.js';
import { withTenantTx, type TenantScope } from './client.js';
import { evaluateLoadedReadiness, loadReadinessFactsInTx } from './readiness-repo.js';

interface ReviewMovementRow {
  id: string;
  source_snapshot_id: string;
  account_key: string;
  fit_id: string;
  amount_clp: string;
  posted_at: Date;
  recorded_at: Date;
  counterparty_rut: string | null;
  counterparty_name: string;
  description: string;
  reference_folio: string | null;
  ruts: Array<{ rut: string; source: string }> | null;
  folios: string[];
  invoice_folios: string[];
  reversed: boolean;
}

interface LegacyEvidenceRow {
  id: string;
  obligation_id: string;
  source_snapshot_id: string;
  payload: {
    txId?: string;
    fitId?: string;
    accountKey?: string;
    direction?: 'outflow' | 'inflow';
    amountClp?: number;
    postedAt?: string;
    counterpartyRut?: string | null;
    counterpartyName?: string;
    description?: string;
    referenceFolio?: string | null;
    ruts?: Array<{ rut: string; source: string }>;
    folios?: string[];
    invoiceFolios?: string[];
    matchStrategy?: string;
    reversed?: boolean;
  };
  effective_at: Date;
  recorded_at: Date;
}

async function loadMatchTargetsInTx(client: pg.PoolClient, now: Date) {
  const companyRes = await client.query<{ value: string }>(
    `SELECT value FROM tax_identifiers
      WHERE scheme = 'CL_RUT' AND recorded_at <= $1
      ORDER BY recorded_at DESC, id DESC LIMIT 1`,
    [now],
  );
  const oblRes = await client.query<{
    id: string;
    issuer_rut: string;
    folio: string;
    document_type: DocumentType;
    amount_clp: string;
    issued_at: Date;
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
       FROM obligations
      WHERE recorded_at <= $1
      ORDER BY id ASC`,
    [now],
  );
  const cnRes = await client.query<{
    link_id: string;
    from_obligation_id: string;
    to_obligation_id: string;
    link_recorded_at: Date;
    cn_folio: string;
    cn_issuer_rut: string;
    cn_amount_clp: string;
    cn_issued_at: Date;
    cn_effective_at: Date;
    cn_recorded_at: Date;
  }>(
    `SELECT ol.id AS link_id, ol.from_obligation_id, ol.to_obligation_id,
            ol.recorded_at AS link_recorded_at, cn.folio AS cn_folio,
            cn.issuer_rut AS cn_issuer_rut, cn.amount_clp AS cn_amount_clp,
            cn.issued_at AS cn_issued_at, cn.effective_at AS cn_effective_at,
            cn.recorded_at AS cn_recorded_at
       FROM obligation_links ol
       JOIN obligations cn
         ON cn.tenant_id = ol.tenant_id
        AND cn.legal_entity_id = ol.legal_entity_id
        AND cn.id = ol.from_obligation_id
      WHERE ol.link_type = 'credit_note'
        AND ol.recorded_at <= $1
        AND cn.recorded_at <= $1
      ORDER BY ol.recorded_at ASC, ol.id ASC`,
    [now],
  );

  const obligations: Obligation[] = oblRes.rows.map((r) => ({
    id: r.id,
    issuerRut: r.issuer_rut,
    folio: r.folio,
    documentType: r.document_type,
    amountClp: Number(r.amount_clp),
    issuedAt: r.issued_at,
    effectiveAt: r.effective_at,
    recordedAt: r.recorded_at,
  }));

  const creditNotes: CreditNoteAdjustment[] = cnRes.rows.map((r) => ({
    id: r.from_obligation_id,
    obligationId: r.to_obligation_id,
    creditNoteObligationId: r.from_obligation_id,
    issuerRut: r.cn_issuer_rut,
    folio: r.cn_folio,
    amountClp: Number(r.cn_amount_clp),
    issuedAt: r.cn_issued_at,
    effectiveAt: r.cn_effective_at,
    recordedAt: r.link_recorded_at > r.cn_recorded_at ? r.link_recorded_at : r.cn_recorded_at,
  }));

  return {
    companyRut: companyRes.rows[0]?.value ?? null,
    obligations,
    creditNotes,
  };
}

/**
 * Loads latest human payment review per movement from `bank_payment_reviews` joined with
 * `019`'s `reconciliation_allocations` (linked by `review_seq`) and `bank_payment_dismissals`.
 */
export async function loadBankPaymentReviewsInTx(
  client: pg.PoolClient,
  now: Date,
): Promise<Map<string, BankPaymentReview>> {
  const { rows } = await client.query<{
    movement_id: string;
    supplier_rut: string | null;
    recorded_at: Date;
    remainder_reason: string | null;
    is_advance: boolean;
    unlisted_advance: boolean;
    dismissed: string[];
    allocations: BankAllocation[];
    previous_targets: string[] | null;
  }>(
    `WITH latest AS (
       SELECT DISTINCT ON (movement_id) *
         FROM bank_payment_reviews
        WHERE recorded_at <= $1
        ORDER BY movement_id, seq DESC
     )
     SELECT
       r.movement_id,
       r.supplier_rut,
       r.recorded_at,
       r.remainder_reason,
       r.is_advance,
       r.unlisted_advance,
       ARRAY(
         SELECT d.obligation_id
           FROM bank_payment_dismissals d
          WHERE d.movement_id = r.movement_id
            AND d.review_seq = r.seq
            AND d.recorded_at <= $1
       ) AS dismissed,
       COALESCE(
         jsonb_agg(
           jsonb_build_object('obligationId', a.obligation_id, 'amountClp', a.allocated_amount_clp)
           ORDER BY a.obligation_id
         ) FILTER (
           WHERE a.review_seq = r.seq
             AND a.obligation_id IS NOT NULL
             AND a.allocated_amount_clp > 0
         ),
         '[]'::jsonb
       ) AS allocations,
       ARRAY_AGG(DISTINCT a.obligation_id) FILTER (
         WHERE a.review_seq IS NOT NULL
           AND a.review_seq < r.seq
           AND a.obligation_id IS NOT NULL
       ) AS previous_targets
     FROM latest r
     LEFT JOIN reconciliation_allocations a
       ON a.tenant_id = r.tenant_id
      AND a.legal_entity_id = r.legal_entity_id
      AND a.movement_id = r.movement_id
      AND a.recorded_at <= $1
     GROUP BY r.movement_id, r.supplier_rut, r.recorded_at, r.remainder_reason,
              r.seq, r.is_advance, r.unlisted_advance`,
    [now],
  );

  return new Map<string, BankPaymentReview>(
    rows.map((r) => [
      r.movement_id,
      {
        supplierRut: r.is_advance ? null : r.supplier_rut,
        recordedAt: r.recorded_at,
        allocations: Array.isArray(r.allocations) ? r.allocations : [],
        advanceRut: r.is_advance ? r.supplier_rut : null,
        unlistedAdvance: r.unlisted_advance,
        dismissedObligationIds: r.dismissed ?? [],
        previousTargets: r.previous_targets ?? [],
        remainderReason: r.remainder_reason,
      },
    ]),
  );
}

/**
 * Computes whole-entity bank payment holds, automatic matches, and human review items
 * across unified `019` `bank_statement_movements`, `bank_payment_reviews`, `reconciliation_allocations`,
 * `bank_payment_dismissals`, and backward-compatible legacy `evidence(kind='bank_tx')` rows.
 */
export async function ambiguousBankPaymentsInTx(client: pg.PoolClient, now: Date) {
  const movRes = await client.query<ReviewMovementRow>(
    `SELECT id, source_snapshot_id, account_key, fit_id, amount_clp, posted_at, recorded_at,
            counterparty_rut, counterparty_name, description, reference_folio,
            ruts, folios, invoice_folios, reversed
       FROM bank_statement_movements
      WHERE direction = 'outflow'
        AND currency = 'CLP'
        AND NOT reversed
        AND recorded_at <= $1
      ORDER BY posted_at ASC, recorded_at ASC, id ASC`,
    [now],
  );
  const evRes = await client.query<LegacyEvidenceRow>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'bank_tx'
        AND recorded_at <= $1
      ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
    [now],
  );
  const autoAllocRes = await client.query<{
    movement_id: string;
    obligation_id: string;
    allocated_amount_clp: string;
    allocation_kind: string;
    is_active_unreviewed: boolean;
  }>(
    `SELECT a.movement_id, a.obligation_id, a.allocated_amount_clp, a.allocation_kind,
            (
              a.review_seq IS NULL
              AND NOT EXISTS (
                SELECT 1
                  FROM reconciliation_allocations s
                 WHERE s.tenant_id = a.tenant_id
                   AND s.legal_entity_id = a.legal_entity_id
                   AND s.supersedes_allocation_id = a.id
                   AND s.recorded_at <= $1
              )
            ) AS is_active_unreviewed
       FROM reconciliation_allocations a
      WHERE a.movement_id IS NOT NULL
        AND a.obligation_id IS NOT NULL
        AND a.allocation_kind IN ('payment_match', 'grouped_payment_split', 'human_resolution')
        AND a.allocated_amount_clp > 0
        AND a.recorded_at <= $1
      ORDER BY a.movement_id, a.recorded_at ASC, a.id ASC`,
    [now],
  );
  const reviews = await loadBankPaymentReviewsInTx(client, now);
  const dismissRes = await client.query<{ obligation_id: string; movement_id: string }>(
    `SELECT obligation_id, movement_id
       FROM bank_payment_dismissals
      WHERE review_seq = 0
        AND recorded_at <= $1`,
    [now],
  );
  const targets = await loadMatchTargetsInTx(client, now);

  const evidenceOblById = new Map<string, string>();
  const evidenceOblByIdentity = new Map<string, string>();
  const evidenceOblByDefaultContent = new Map<string, string>();
  const explicitEvidenceIds = new Set<string>();
  const explicitEvidenceIdentities = new Set<string>();
  const explicitEvidenceDefaultContent = new Set<string>();
  for (const ev of evRes.rows) {
    if (ev.payload.direction === 'inflow' || ev.payload.reversed) continue;
    evidenceOblById.set(ev.id, ev.obligation_id);
    const fitId = (ev.payload.fitId ?? ev.payload.txId ?? '').trim();
    const evAcct = normalizeAccountKey(ev.payload.accountKey);
    const evAmount = Number(ev.payload.amountClp ?? 0);
    const evPostedAt = ev.payload.postedAt ? new Date(ev.payload.postedAt) : ev.effective_at;
    const evIdentityKey = fitId
      ? buildMovementIdentityKey({
          accountKey: evAcct,
          fitId,
          amountClp: evAmount,
          postedAt: evPostedAt,
          direction: 'outflow',
        })
      : '';
    const evContentKey = fitId
      ? buildContentMovementIdentityKey({
          fitId,
          amountClp: evAmount,
          postedAt: evPostedAt,
          direction: 'outflow',
        })
      : '';
    if (evIdentityKey) {
      evidenceOblByIdentity.set(evIdentityKey, ev.obligation_id);
      if (evAcct === 'default') evidenceOblByDefaultContent.set(evContentKey, ev.obligation_id);
    }
    if (ev.payload.matchStrategy === 'explicit_link') {
      explicitEvidenceIds.add(ev.id);
      if (evIdentityKey) {
        explicitEvidenceIdentities.add(evIdentityKey);
        if (evAcct === 'default') explicitEvidenceDefaultContent.add(evContentKey);
      }
    }
  }
  const autoAllocsByMovId = new Map<
    string,
    Array<{ obligationId: string; amountClp: number; confirmed: boolean }>
  >();
  const allAllocsByMovId = new Map<
    string,
    Array<{ obligationId: string; amountClp: number }>
  >();
  for (const r of autoAllocRes.rows) {
    const allList = allAllocsByMovId.get(r.movement_id) ?? [];
    allList.push({
      obligationId: r.obligation_id,
      amountClp: Number(r.allocated_amount_clp),
    });
    allAllocsByMovId.set(r.movement_id, allList);
    if (!r.is_active_unreviewed) continue;
    const list = autoAllocsByMovId.get(r.movement_id) ?? [];
    list.push({
      obligationId: r.obligation_id,
      amountClp: Number(r.allocated_amount_clp),
      confirmed: r.allocation_kind === 'human_resolution',
    });
    autoAllocsByMovId.set(r.movement_id, list);
  }

  const bankTransactions: BankTransactionInput[] = [];
  const seenMovementIds = new Set<string>();
  const seenIdentityKeys = new Set<string>();
  const seenDefaultContentKeys = new Set<string>();
  const seenAllContentKeys = new Set<string>();
  const seenAllocatedEvidenceKeys = new Set<string>();
  const groupedMovementFullAmount = new Map<string, number>();

  for (const m of movRes.rows) {
    seenMovementIds.add(m.id);
    const fitId = m.fit_id.trim();
    const mAcct = normalizeAccountKey(m.account_key);
    const mAmount = Number(m.amount_clp);
    const mIdentityKey = fitId
      ? buildMovementIdentityKey({
          accountKey: mAcct,
          fitId,
          amountClp: mAmount,
          postedAt: m.posted_at,
          direction: 'outflow',
        })
      : '';
    const mContentKey = fitId
      ? buildContentMovementIdentityKey({
          fitId,
          amountClp: mAmount,
          postedAt: m.posted_at,
          direction: 'outflow',
        })
      : '';
    if (mIdentityKey) {
      seenIdentityKeys.add(mIdentityKey);
      seenAllContentKeys.add(mContentKey);
      if (mAcct === 'default') seenDefaultContentKeys.add(mContentKey);
      for (const alloc of allAllocsByMovId.get(m.id) ?? []) {
        const splitKey = buildMovementIdentityKey({
          accountKey: mAcct,
          fitId,
          amountClp: alloc.amountClp,
          postedAt: m.posted_at,
          direction: 'outflow',
        });
        seenAllocatedEvidenceKeys.add(`${alloc.obligationId}|${splitKey}`);
      }
    }
    const baseTx = {
      id: m.id,
      sourceSnapshotId: m.source_snapshot_id,
      fitId,
      direction: 'outflow' as const,
      amountClp: mAmount,
      postedAt: m.posted_at,
      recordedAt: m.recorded_at,
      counterpartyRut: m.counterparty_rut,
      counterpartyName: m.counterparty_name,
      description: m.description,
      referenceFolio: m.reference_folio,
      ...(Array.isArray(m.ruts) && m.ruts.length > 0 ? { ruts: m.ruts } : {}),
      ...(Array.isArray(m.folios) && m.folios.length > 0 ? { folios: m.folios } : {}),
      ...(Array.isArray(m.invoice_folios) && m.invoice_folios.length > 0
        ? { invoiceFolios: m.invoice_folios }
        : {}),
      reversed: m.reversed,
    };

    const activeAllocs = autoAllocsByMovId.get(m.id);
    if (!reviews.has(m.id) && activeAllocs && activeAllocs.length > 1) {
      groupedMovementFullAmount.set(m.id, mAmount);
      for (const alloc of activeAllocs) {
        bankTransactions.push({
          ...baseTx,
          amountClp: alloc.amountClp,
          matchedObligationId: alloc.obligationId,
          ...(alloc.confirmed ? { confirmedAllocation: true } : {}),
        });
      }
      continue;
    }

    const singleAlloc = activeAllocs?.[0];
    const matchedObligationId =
      evidenceOblById.get(m.id) ??
      singleAlloc?.obligationId ??
      (mIdentityKey
        ? (evidenceOblByIdentity.get(mIdentityKey) ??
          evidenceOblByDefaultContent.get(mContentKey) ??
          null)
        : null);
    const confirmedAllocation =
      Boolean(singleAlloc?.confirmed) ||
      explicitEvidenceIds.has(m.id) ||
      (mIdentityKey.length > 0 &&
        (explicitEvidenceIdentities.has(mIdentityKey) ||
          explicitEvidenceDefaultContent.has(mContentKey)));

    bankTransactions.push({
      ...baseTx,
      matchedObligationId,
      ...(confirmedAllocation ? { confirmedAllocation: true } : {}),
    });
  }

  // Include legacy `evidence(kind='bank_tx')` rows created prior to unified `bank_statement_movements`.
  // Skip ONLY when exact `movementId` OR full `(account, fitId, amount, date, direction)` identity
  // was already represented by a `bank_statement_movements` row — never on bare `fitId` alone.
  for (const ev of evRes.rows) {
    if (ev.payload.direction === 'inflow' || ev.payload.reversed) continue;
    const fitId = (ev.payload.fitId ?? ev.payload.txId ?? ev.id).trim();
    const evAcct = normalizeAccountKey(ev.payload.accountKey);
    const evAmount = Number(ev.payload.amountClp ?? 0);
    const evPostedAt = ev.payload.postedAt ? new Date(ev.payload.postedAt) : ev.effective_at;
    const evIdentityKey = buildMovementIdentityKey({
      accountKey: evAcct,
      fitId,
      amountClp: evAmount,
      postedAt: evPostedAt,
      direction: 'outflow',
    });
    const evContentKey = buildContentMovementIdentityKey({
      fitId,
      amountClp: evAmount,
      postedAt: evPostedAt,
      direction: 'outflow',
    });
    if (
      seenMovementIds.has(ev.id) ||
      seenIdentityKeys.has(evIdentityKey) ||
      seenAllocatedEvidenceKeys.has(`${ev.obligation_id}|${evIdentityKey}`) ||
      seenDefaultContentKeys.has(evContentKey) ||
      (evAcct === 'default' && seenAllContentKeys.has(evContentKey))
    ) {
      continue;
    }
    bankTransactions.push({
      id: ev.id,
      sourceSnapshotId: ev.source_snapshot_id,
      fitId,
      direction: 'outflow',
      amountClp: Number(ev.payload.amountClp ?? 0),
      postedAt: ev.payload.postedAt ? new Date(ev.payload.postedAt) : ev.effective_at,
      recordedAt: ev.recorded_at,
      counterpartyRut: ev.payload.counterpartyRut ?? null,
      counterpartyName: ev.payload.counterpartyName ?? '',
      description: ev.payload.description ?? '',
      referenceFolio: ev.payload.referenceFolio ?? null,
      ...(Array.isArray(ev.payload.ruts) && ev.payload.ruts.length > 0
        ? { ruts: ev.payload.ruts }
        : {}),
      ...(Array.isArray(ev.payload.folios) && ev.payload.folios.length > 0
        ? { folios: ev.payload.folios }
        : {}),
      ...(Array.isArray(ev.payload.invoiceFolios) && ev.payload.invoiceFolios.length > 0
        ? { invoiceFolios: ev.payload.invoiceFolios }
        : {}),
      matchedObligationId: ev.obligation_id,
      ...(ev.payload.matchStrategy === 'explicit_link' ? { confirmedAllocation: true } : {}),
      reversed: Boolean(ev.payload.reversed),
    });
  }

  const dismissedMovements = new Map<string, Set<string>>();
  for (const { obligation_id, movement_id } of dismissRes.rows) {
    const set = dismissedMovements.get(obligation_id) ?? new Set<string>();
    set.add(movement_id);
    dismissedMovements.set(obligation_id, set);
  }

  const result = findBankPaymentHolds({
    ...targets,
    reviews,
    dismissedMovements,
    bankTransactions,
    asOfRecordedAt: now,
  });

  if (groupedMovementFullAmount.size === 0) {
    return result;
  }

  // Coalesce unreviewed grouped multi-allocation movements into a single ReviewablePayment
  // carrying the original full movement amount and all split allocations so human correction
  // (`reviewBankPayments`) matches `payments.length === ids.size`.
  const mergedGrouped = new Map<string, ReviewablePayment>();
  const paymentReviews: ReviewablePayment[] = [];
  const automaticPayments: ReviewablePayment[] = [];
  const collectGrouped = (entry: ReviewablePayment): boolean => {
    const fullAmount = groupedMovementFullAmount.get(entry.id);
    if (fullAmount === undefined) return false;
    const existing = mergedGrouped.get(entry.id);
    if (!existing) {
      const merged: ReviewablePayment = {
        ...entry,
        amountClp: fullAmount,
        allocatedFolio: null,
        proposedObligationId: null,
        allocations: [...entry.allocations],
      };
      mergedGrouped.set(entry.id, merged);
      paymentReviews.push(merged);
    } else {
      existing.allocations = [...existing.allocations, ...entry.allocations];
      existing.reopened = existing.reopened || entry.reopened;
    }
    return true;
  };
  for (const entry of result.paymentReviews) {
    if (!collectGrouped(entry)) paymentReviews.push(entry);
  }
  for (const entry of result.automaticPayments) {
    if (!collectGrouped(entry)) automaticPayments.push(entry);
  }

  return {
    ...result,
    paymentReviews,
    automaticPayments,
  };
}

async function supersedeApprovalsAndBindingsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
  recordedAt: Date,
  actorId: string,
  reason: string,
): Promise<void> {
  if (obligationIds.length === 0) return;
  await client.query(
    `INSERT INTO decision_events
       (tenant_id, legal_entity_id, id, decision_id, status, reason, recorded_at)
     SELECT $1, $2, gen_random_uuid(), d.id, 'superseded_by_recheck', $5, $4
       FROM decisions d
      WHERE d.obligation_id = ANY($3::uuid[])
        AND d.action = 'approve_for_payment'
        AND (
          SELECT e.status
            FROM decision_events e
           WHERE e.decision_id = d.id
           ORDER BY e.recorded_at DESC, e.id DESC
           LIMIT 1
        ) = 'active'`,
    [scope.tenantId, scope.legalEntityId, obligationIds, recordedAt, reason],
  );
  for (const obligationId of obligationIds) {
    await invalidateActiveApprovalBindingsInTx(client, scope, {
      obligationId,
      reasonCode: 'BANK_PAYMENT_REVIEW_CHANGED',
      changeCodes: ['EVIDENCE_CHANGED', 'ASSESSMENT_CHANGED'],
      actorId,
      now: recordedAt,
    });
  }
}

/**
 * Re-evaluates Control #2 (`cl.bank.reconciliation`) for obligations touched by a human
 * bank-payment review or correction without re-running automatic matching.
 */
export async function recheckReviewedPaymentsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  recheckIds: ReadonlySet<string>,
): Promise<void> {
  if (recheckIds.size === 0) return;
  const holds = await ambiguousBankPaymentsInTx(client, now);
  const snapRes = await client.query<{
    id: string;
    status: SourceSnapshot['status'];
    effective_at: Date;
    recorded_at: Date;
    valid_until: Date;
  }>(
    `SELECT id, status, effective_at, recorded_at, valid_until
       FROM source_snapshots
      WHERE source = 'bank_feed' AND currency = 'CLP' AND recorded_at <= $1
      ORDER BY recorded_at DESC, id DESC`,
    [now],
  );
  const cesRes = await client.query<{
    id: string;
    obligation_id: string;
    source_snapshot_id: string;
    payload: { cessionaireRut: string; cessionaireName: string };
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'sii_rpetc_cession' AND recorded_at <= $1`,
    [now],
  );
  const decRes = await client.query<{
    id: string;
    obligation_id: string;
    assessment_id: string;
    assessment_result: PriorDecision['assessmentResult'];
    action: PriorDecision['action'];
    status: PriorDecision['status'];
    recorded_at: Date;
  }>(
    `SELECT DISTINCT ON (d.id)
       d.id, d.obligation_id, d.assessment_id, a.result AS assessment_result,
       d.action, de.status, d.recorded_at
       FROM decisions d
       JOIN assessments a
         ON a.tenant_id = d.tenant_id AND a.legal_entity_id = d.legal_entity_id AND a.id = d.assessment_id
       JOIN decision_events de
         ON de.tenant_id = d.tenant_id AND de.legal_entity_id = d.legal_entity_id AND de.decision_id = d.id
      WHERE d.recorded_at <= $1 AND de.recorded_at <= $1
      ORDER BY d.id, de.recorded_at DESC`,
    [now],
  );

  const targets = await loadMatchTargetsInTx(client, now);
  const snapshots: SourceSnapshot[] = snapRes.rows.map((s) => ({
    id: s.id,
    source: 'bank_feed',
    status: s.status,
    effectiveAt: s.effective_at,
    recordedAt: s.recorded_at,
    validUntil: s.valid_until,
  }));
  const cessions: CessionEvidence[] = cesRes.rows.map((c) => ({
    id: c.id,
    obligationId: c.obligation_id,
    sourceSnapshotId: c.source_snapshot_id,
    cessionaireRut: c.payload.cessionaireRut,
    cessionaireName: c.payload.cessionaireName,
    effectiveAt: c.effective_at,
    recordedAt: c.recorded_at,
  }));
  const priorDecisionsByObl = new Map<string, PriorDecision[]>();
  for (const row of decRes.rows) {
    const list = priorDecisionsByObl.get(row.obligation_id) ?? [];
    list.push({
      id: row.id,
      assessmentId: row.assessment_id,
      assessmentResult: row.assessment_result,
      action: row.action,
      status: row.status,
      recordedAt: row.recorded_at,
    });
    priorDecisionsByObl.set(row.obligation_id, list);
  }

  for (const obligation of targets.obligations) {
    if (!recheckIds.has(obligation.id)) continue;
    const assessment = evaluateReconciliationControl({
      companyRut: targets.companyRut,
      obligation,
      asOfRecordedAt: now,
      evaluatedAt: now,
      snapshots,
      bankTransactions: holds.transactions,
      creditNotes: targets.creditNotes,
      cessions,
      priorDecisions: priorDecisionsByObl.get(obligation.id) ?? [],
    });
    const assessmentId = crypto.randomUUID();
    await client.query(
      `INSERT INTO assessments
        (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        scope.tenantId,
        scope.legalEntityId,
        assessmentId,
        obligation.id,
        assessment.controlKey,
        assessment.result,
        assessment.reasonCode,
        assessment.summary,
        assessment.cleanValidUntil,
        now,
        now,
      ],
    );
  }
}

export interface ReviewBankPaymentsInput {
  movementIds: string[];
  supplierRut: string | null;
  actorId: string;
  reason: string;
  idempotencyKey: string;
  allocations?: Array<BankAllocation & { movementId: string }> | undefined;
  remainderReason?: string | undefined;
  advanceRut?: string | undefined;
  confirmDifferentRut?: boolean | undefined;
}

/**
 * Records a human bank-payment review (expense, single/bulk match confirmation, multi-invoice split,
 * supplier-only hold, supplier advance, or correction of an earlier review/automatic match) inside
 * ONE entity-serialized transaction on unified `bank_payment_reviews` + `019` `reconciliation_allocations`.
 */
export async function reviewBankPayments(
  pool: pg.Pool,
  scope: TenantScope,
  input: ReviewBankPaymentsInput,
): Promise<{ recordedAt: Date } | null> {
  const {
    movementIds,
    supplierRut,
    actorId,
    reason,
    idempotencyKey,
    allocations = [],
    remainderReason = null,
  } = input;
  const ids = new Set(movementIds);
  const bulk = ids.size > 1;
  if (!ids.size || ids.size !== movementIds.length || (supplierRut !== null && bulk)) return null;

  const advance = input.advanceRut === undefined ? null : normalizeAdvanceRut(input.advanceRut);
  const confirmed = input.confirmDifferentRut ?? false;
  if (input.advanceRut !== undefined && (!advance || bulk || remainderReason || supplierRut)) {
    return null;
  }
  if (confirmed && !advance) return null;
  if (
    allocations.some(
      (a) => !ids.has(a.movementId) || !Number.isSafeInteger(a.amountClp) || a.amountClp <= 0,
    )
  ) {
    return null;
  }
  const pairs = new Map(allocations.map((a) => [`${a.movementId}:${a.obligationId}`, a.amountClp]));
  if (pairs.size !== allocations.length) return null;

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      // Idempotency replay check against `bank_payment_reviews` + `reconciliation_allocations`
      const { rows: priorRows } = await client.query<{
        movement_id: string;
        supplier_rut: string | null;
        actor_id: string;
        reason: string;
        recorded_at: Date;
        remainder_reason: string | null;
        obligation_id: string | null;
        allocated_amount_clp: string | null;
        is_advance: boolean;
        confirmed_different_rut: boolean;
      }>(
        `SELECT r.movement_id, r.supplier_rut, r.actor_id, r.reason, r.recorded_at,
                r.remainder_reason, a.obligation_id, a.allocated_amount_clp,
                r.is_advance, r.confirmed_different_rut
           FROM bank_payment_reviews r
           LEFT JOIN reconciliation_allocations a
             ON a.tenant_id = r.tenant_id
            AND a.legal_entity_id = r.legal_entity_id
            AND a.movement_id = r.movement_id
            AND a.review_seq = r.seq
            AND a.obligation_id IS NOT NULL
          WHERE r.idempotency_key = $1`,
        [idempotencyKey],
      );
      if (priorRows.length > 0) {
        const same =
          new Set(priorRows.map((r) => r.movement_id)).size === ids.size &&
          priorRows.length === (pairs.size || ids.size) &&
          priorRows.every(
            (r) =>
              ids.has(r.movement_id) &&
              r.actor_id === actorId &&
              r.reason === reason &&
              r.remainder_reason === remainderReason &&
              r.is_advance === Boolean(advance) &&
              r.confirmed_different_rut === confirmed &&
              ((pairs.size > 0 && !advance) || r.supplier_rut === (advance ?? supplierRut)) &&
              (r.obligation_id
                ? pairs.get(`${r.movement_id}:${r.obligation_id}`) ===
                  Number(r.allocated_amount_clp)
                : pairs.size === 0),
          );
        return same ? { recordedAt: priorRows[0]!.recorded_at } : null;
      }

      const loaded = await loadReadinessFactsInTx(client, scope);
      const payments = [...loaded.paymentReviews, ...loaded.automaticPayments].filter((p) =>
        ids.has(p.id),
      );
      if (payments.length !== ids.size) return null;

      // Ensure every movementId exists in `bank_statement_movements` (required by FK)
      const movCheck = await client.query<{ id: string; account_key: string; currency: string; source_snapshot_id: string }>(
        `SELECT id, account_key, currency, source_snapshot_id
           FROM bank_statement_movements
          WHERE id = ANY($1::uuid[])`,
        [movementIds],
      );
      if (movCheck.rows.length !== ids.size) return null;
      const movMetaById = new Map(movCheck.rows.map((m) => [m.id, m]));

      const targets = new Map(
        loaded.items.filter((i) => i.documentType !== 'dte_61').map((i) => [i.obligationId, i.issuerRut]),
      );
      const knownRuts = new Set(targets.values());
      if (supplierRut !== null && !knownRuts.has(supplierRut)) return null;
      if (advance && loaded.companyRut && advance === loaded.companyRut) return null;
      if (allocations.some((a) => !targets.has(a.obligationId))) return null;

      const byMovement = new Map<string, Array<BankAllocation & { movementId: string }>>();
      for (const a of allocations) {
        const list = byMovement.get(a.movementId) ?? [];
        list.push(a);
        byMovement.set(a.movementId, list);
      }

      const recheck = new Set<string>();
      const reviewSupplierByMovement = new Map<string, string | null>();
      for (const p of payments) {
        const allocs = byMovement.get(p.id) ?? [];
        const allocatedSum = allocs.reduce((s, a) => s + a.amountClp, 0);
        if (allocatedSum > p.amountClp) return null;
        if (bulk) {
          if (allocs.length === 0) {
            if (p.allocations.length > 0) return null;
          } else {
            if (
              allocs.length !== 1 ||
              allocs[0]!.obligationId !== p.proposedObligationId ||
              allocs[0]!.amountClp !== p.amountClp
            ) {
              return null;
            }
          }
        }
        if (advance) {
          if (allocatedSum >= p.amountClp) return null;
          const hasDifferentRut =
            p.bankRuts.length > 0 && p.bankRuts.some((rut) => rut !== advance);
          if (hasDifferentRut && !confirmed) return null;
          reviewSupplierByMovement.set(p.id, advance);
        } else if (allocs.length > 0) {
          if (supplierRut !== null) return null;
          if (allocatedSum < p.amountClp && !remainderReason) return null;
          if (allocatedSum === p.amountClp && remainderReason) return null;
          const ruts = new Set(allocs.map((a) => targets.get(a.obligationId)!));
          reviewSupplierByMovement.set(p.id, ruts.size === 1 ? [...ruts][0]! : null);
        } else {
          if (remainderReason) return null;
          reviewSupplierByMovement.set(p.id, supplierRut);
        }
        for (const a of p.allocations) recheck.add(a.obligationId);
        for (const a of allocs) recheck.add(a.obligationId);
      }

      const recordedAt = loaded.evaluatedAt;
      const unlistedAdvance = Boolean(advance && !knownRuts.has(advance));

      // Load any prior active allocations per movement so corrections link via `supersedes_allocation_id`
      const priorActiveAllocs = await client.query<{ id: string; movement_id: string }>(
        `SELECT DISTINCT ON (movement_id) id, movement_id
           FROM reconciliation_allocations
          WHERE movement_id = ANY($1::uuid[])
          ORDER BY movement_id, recorded_at DESC, id DESC`,
        [movementIds],
      );
      const priorAllocByMovement = new Map(
        priorActiveAllocs.rows.map((r) => [r.movement_id, r.id]),
      );

      let insertedAllocations = 0;
      for (const movementId of movementIds) {
        const revRes = await client.query<{ seq: string }>(
          `INSERT INTO bank_payment_reviews
            (tenant_id, legal_entity_id, movement_id, idempotency_key, actor_id, reason,
             supplier_rut, remainder_reason, is_advance, unlisted_advance, confirmed_different_rut, recorded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING seq`,
          [
            scope.tenantId,
            scope.legalEntityId,
            movementId,
            idempotencyKey,
            actorId,
            reason,
            reviewSupplierByMovement.get(movementId) ?? null,
            remainderReason,
            Boolean(advance),
            unlistedAdvance,
            confirmed,
            recordedAt,
          ],
        );
        const seq = Number(revRes.rows[0]!.seq);
        const allocs = byMovement.get(movementId) ?? [];
        const supersedesId = priorAllocByMovement.get(movementId) ?? null;

        if (allocs.length > 0) {
          for (const alloc of allocs) {
            await client.query(
              `INSERT INTO reconciliation_allocations
                (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
                 allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
                 ambiguity_reason, resolution_type, cause_code, rationale, actor_id,
                 supersedes_allocation_id, review_seq, recorded_at)
               VALUES ($1, $2, $3, $4, $5, NULL, 'human_resolution', 'human_bank_payment_review',
                       $6, ARRAY[]::uuid[], NULL, $7, $8, $9, $10, $11, $12, $13)`,
              [
                scope.tenantId,
                scope.legalEntityId,
                crypto.randomUUID(),
                movementId,
                alloc.obligationId,
                alloc.amountClp,
                (advance ? 'assign_advance' : 'assign_obligations') satisfies ReconciliationResolutionType,
                advance ? 'BANK_REVIEW_ADVANCE_WITH_ALLOCATION' : 'BANK_REVIEW_ASSIGNED',
                reason,
                actorId,
                supersedesId,
                seq,
                recordedAt,
              ],
            );
            insertedAllocations += 1;
          }
        } else {
          const resolutionType: ReconciliationResolutionType = advance
            ? 'assign_advance'
            : supplierRut !== null
              ? 'assign_supplier_unidentified'
              : 'mark_non_payable_expense';
          const causeCode = advance
            ? 'BANK_REVIEW_ADVANCE'
            : supplierRut !== null
              ? 'BANK_REVIEW_SUPPLIER_HOLD'
              : 'BANK_REVIEW_NON_INVOICE_EXPENSE';
          await client.query(
            `INSERT INTO reconciliation_allocations
              (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
               allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
               ambiguity_reason, resolution_type, cause_code, rationale, actor_id,
               supersedes_allocation_id, review_seq, recorded_at)
             VALUES ($1, $2, $3, $4, NULL, NULL, 'human_resolution', 'human_bank_payment_review',
                     0, ARRAY[]::uuid[], NULL, $5, $6, $7, $8, $9, $10, $11)`,
            [
              scope.tenantId,
              scope.legalEntityId,
              crypto.randomUUID(),
              movementId,
              resolutionType,
              causeCode,
              reason,
              actorId,
              supersedesId,
              seq,
              recordedAt,
            ],
          );
          insertedAllocations += 1;
        }
      }

      const firstMeta = movMetaById.get(movementIds[0]!)!;
      await client.query(
        `INSERT INTO reconciliation_runs
          (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency,
           trigger_kind, inserted_movements, deduplicated_movements, auto_allocations_count,
           ambiguous_holds_count, control_totals, payment_instructions_emitted, actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'human_resolution', 0, 0, $7, 0, '[]'::jsonb, 0, $8, $9)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          crypto.randomUUID(),
          firstMeta.source_snapshot_id,
          firstMeta.account_key,
          firstMeta.currency,
          insertedAllocations,
          actorId,
          recordedAt,
        ],
      );

      const after = await ambiguousBankPaymentsInTx(client, recordedAt);
      const affected = loaded.items
        .filter(
          ({ obligationId, facts }) =>
            recheck.has(obligationId) ||
            (facts.ambiguousBankPayments ?? []).some((p) => ids.has(p.id)) ||
            (after.held.get(obligationId) ?? []).some((p) => ids.has(p.id)),
        )
        .map((item) => item.obligationId);

      await supersedeApprovalsAndBindingsInTx(
        client,
        scope,
        affected,
        recordedAt,
        actorId,
        'Bank payment review requires fresh approval',
      );

      for (const item of loaded.items) {
        if (item.facts.reconciliation?.reasonCode === 'DUPLICATE_PAYMENT_DETECTED') {
          recheck.add(item.obligationId);
        }
      }
      await recheckReviewedPaymentsInTx(client, scope, recordedAt, recheck);
      return { recordedAt };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Dismisses a single false-match bank payment hold for an obligation, bound to the movement's
 * current `review_seq` (`0` = raw bank reading; any subsequent review resets the dismissal set).
 */
export async function dismissBankPayment(
  pool: pg.Pool,
  scope: TenantScope,
  input: { obligationId: string; movementId: string; actorId: string; reason: string },
): Promise<{ recordedAt: Date } | null> {
  const { obligationId, movementId, actorId, reason } = input;
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const latest = await client.query<{ seq: string | null }>(
        `SELECT max(seq)::text AS seq FROM bank_payment_reviews WHERE movement_id = $1`,
        [movementId],
      );
      const reviewSeq = latest.rows[0]?.seq ? Number(latest.rows[0].seq) : 0;

      const prior = await client.query<{ actor_id: string; reason: string; recorded_at: Date }>(
        `SELECT actor_id, reason, recorded_at
           FROM bank_payment_dismissals
          WHERE obligation_id = $1 AND movement_id = $2 AND review_seq = $3`,
        [obligationId, movementId, reviewSeq],
      );
      const saved = prior.rows[0];
      if (saved) {
        return saved.actor_id === actorId && saved.reason === reason
          ? { recordedAt: saved.recorded_at }
          : null;
      }

      const loaded = await loadReadinessFactsInTx(client, scope, {
        obligationIds: [obligationId],
        enforceCoverageGates: true,
      });
      const [item] = evaluateLoadedReadiness(loaded);
      if (
        !item?.readiness.blockers.includes('AMBIGUOUS_BANK_PAYMENT') ||
        !item.readiness.ambiguousBankPayments.some((payment) => payment.id === movementId)
      ) {
        return null;
      }

      const recordedAt = loaded.evaluatedAt;
      await client.query(
        `INSERT INTO bank_payment_dismissals
          (tenant_id, legal_entity_id, obligation_id, movement_id, review_seq, actor_id, reason, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          obligationId,
          movementId,
          reviewSeq,
          actorId,
          reason,
          recordedAt,
        ],
      );

      await supersedeApprovalsAndBindingsInTx(
        client,
        scope,
        [obligationId],
        recordedAt,
        actorId,
        'Bank payment dismissal requires fresh approval',
      );
      return { recordedAt };
    },
    { serializeEntityWrites: true },
  );
}
