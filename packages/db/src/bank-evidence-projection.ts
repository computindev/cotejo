import crypto from 'node:crypto';
import type pg from 'pg';
import {
  computeEffectiveAllocationTotals,
  evaluateReconciliationControl,
  selectEffectiveAllocations,
  type BankMovementKind,
  type BankTransactionInput,
  type BankTransactionMatchStrategy,
  type CessionEvidence,
  type CreditNoteAdjustment,
  type DocumentType,
  type Obligation,
  type PersistedAllocationRecord,
  type PriorDecision,
  type ReconciliationAllocationKind,
  type ReconciliationAssessment,
  type ReconciliationResolutionType,
  type SourceCoverageStatus,
  type SourceSnapshot,
  type StatementMovementRecord,
} from '@cotejo/core';
import { invalidateActiveApprovalBindingsInTx } from './approval-binding-repo.js';
import type { TenantScope } from './client.js';

export const BANK_RECONCILIATION_CONTROL_KEY = 'cl.bank.reconciliation' as const;

/**
 * Control #2 exceptions representing an active payment conflict that MUST
 * supersede prior `approve_for_payment` decisions (`superseded_by_recheck`) and
 * invalidate active approval bindings.
 * Note: `PAYMENT_NOT_FOUND_IN_STATEMENT` is intentionally excluded because an
 * approved-but-not-yet-paid invoice has not hit the bank statement yet.
 */
export const SUPERSEDING_RECONCILIATION_REASON_CODES: ReadonlySet<string> = new Set([
  'DUPLICATE_PAYMENT_DETECTED',
  'OVERPAYMENT_IGNORING_CREDIT_NOTE',
  'OVERPAYMENT_DETECTED',
  'CREDIT_NOTE_INOPONIBLE_POST_CESSION',
  'CREDIT_NOTE_EXCEEDS_OBLIGATION',
]);

export interface BankTxEvidencePayload {
  txId: string;
  fitId: string;
  /** Canonical `bank_statement_movements.id` when bound to a persisted statement movement. */
  movementId?: string | null;
  rawHash?: string;
  direction: 'outflow' | 'inflow';
  amountClp: number;
  postedAt: string;
  counterpartyRut: string | null;
  counterpartyName: string;
  description: string;
  referenceFolio: string | null;
  matchStrategy: BankTransactionMatchStrategy;
  reversed?: boolean;
  /**
   * M10: 0-based occurrence of `rawHash` within its source statement. Together with
   * `rawHash` it forms the cross-statement dedup key for synthetic (row-index) FITIDs.
   */
  occurrenceIndex?: number;
  /** Optional bank account scope when mirrored from multi-account batch reconciliation. */
  accountKey?: string;
  ruts?: Array<{ rut: string; source: string }>;
  folios?: string[];
  invoiceFolios?: string[];
}

export interface IngestBankTransactionRecord
  extends Omit<BankTransactionInput, 'sourceSnapshotId' | 'recordedAt'> {
  sourceSnapshotId?: string | undefined;
  recordedAt?: Date | undefined;
  rawHash?: string | undefined;
  accountKey?: string | null | undefined;
}

export interface BankTxEvidenceRow {
  id: string;
  obligation_id: string;
  source_snapshot_id: string;
  payload: BankTxEvidencePayload;
  effective_at: Date;
  recorded_at: Date;
}

export interface PersistedReconciliationAssessment {
  id: string;
  obligationId: string;
  folio: string;
  assessment: ReconciliationAssessment;
  recordedAt: Date;
}

export interface LatestBankSnapshotSummary {
  id: string;
  status: SourceCoverageStatus;
  effectiveAt: Date;
  validUntil: Date;
  recordedAt: Date;
}

export interface ClpBankSnapshotRow {
  id: string;
  source?: SourceSnapshot['source'];
  status: SourceCoverageStatus;
  account_key: string | null;
  effective_at: Date;
  recorded_at: Date;
  valid_until: Date;
}

export interface AggregatedClpBankSnapshots {
  latestSummary: LatestBankSnapshotSummary | null;
  /**
   * Ordered newest-first, with `snapshotsForControl2[0]` carrying the worst status
   * (`failed` > `partial` > `complete`) and earliest `valid_until` across all CLP
   * bank accounts so a `complete` statement for account B never clears an incomplete
   * or expired statement for account A.
   */
  snapshotsForControl2: SourceSnapshot[];
}

export interface EffectiveRefundAttribution {
  /** Total effective confirmed refund/rejection offset per obligation. */
  refundedByObligation: Map<string, number>;
  /** Movement-specific reversed CLP attributed to each `evidence.id` (`kind = 'bank_tx'`). */
  reversedAmountByEvidenceId: Map<string, number>;
}

export interface MovementIdentity {
  /** Canonical `bank_statement_movements.id` when known. */
  id?: string | null | undefined;
  fitId: string | null | undefined;
  accountKey: string | null | undefined;
  currency: string | null | undefined;
  rawHash: string | null | undefined;
  occurrenceIndex: number | null | undefined;
  postedAt?: Date | string | null | undefined;
  direction?: 'outflow' | 'inflow' | null | undefined;
  /** Full movement amount in CLP (used when matching without an allocation-specific expectedAmountClp). */
  amountClp?: number | null | undefined;
  /** Optional set of prior split allocation amounts belonging to this movement (for retiring split evidence). */
  allowedSplitAmountsClp?: ReadonlySet<number> | undefined;
  /** Optional exact CLP amount constraint when reconciling an allocation/movement to legacy evidence. */
  expectedAmountClp?: number | undefined;
  counterpartyRut?: string | null | undefined;
  description?: string | null | undefined;
  referenceFolio?: string | null | undefined;
}

export interface LegacyUnrepresentedEvidence {
  evidenceId: string;
  syntheticAllocId: string;
  obligationId: string;
  movementId: string | null;
  amountClp: number;
  postedAt: Date;
  accountKey: string | null;
  fitId: string;
  rawHash: string | null;
  occurrenceIndex: number | null;
  counterpartyRut: string | null;
  description: string;
  referenceFolio: string | null;
}

export interface CombinedLegacyEvidenceProjection {
  representedEvidenceIds: Set<string>;
  evidenceIdByAllocId: Map<string, string>;
  legacyOpeningAllocations: PersistedAllocationRecord[];
  legacyPostedAtById: Map<string, Date>;
  legacyUnrepresentedEvidence: LegacyUnrepresentedEvidence[];
}

export function normalizeCurrencyCode(raw: string | null | undefined): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.toUpperCase() : 'CLP';
}

export function isClpCurrency(raw: string | null | undefined): boolean {
  return normalizeCurrencyCode(raw) === 'CLP';
}

export function normalizeAccountKey(raw: string | null | undefined): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'default';
}

export function normalizeRutComparable(raw: string): string {
  const cleaned = raw.replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleaned.length < 2) return raw.trim().toUpperCase();
  const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
  const dv = cleaned.slice(-1);
  return `${body}-${dv}`;
}

export interface MovementContentComparable {
  rawHash?: string | null | undefined;
  occurrenceIndex?: number | null | undefined;
  counterpartyRut?: string | null | undefined;
  description?: string | null | undefined;
  referenceFolio?: string | null | undefined;
}

function normalizeDescriptionComparable(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const MIN_CONTAINED_DESCRIPTION_TOKENS = 2;
const MIN_CONTAINED_DESCRIPTION_LENGTH = 6;

/**
 * Compares two normalized descriptions (lowercase ASCII `[a-z0-9]+` tokens separated by single
 * spaces) using whole-word boundaries on strict containment, and enforces a minimum specificity
 * floor (`>= 2` tokens and `>= 6` chars) when neither `counterpartyRut` nor `referenceFolio`
 * corroborates the match, so:
 * - `"Proveedor A"` vs `"Proveedor AB"` and `"factura 80"` vs `"factura 801"` NEVER match
 *   (even when RUT matches),
 * - bare 1-word generic prefixes like `"TEF"` vs `"TEF Proveedor B"` do NOT match when RUT and
 *   folio are absent, while
 * - legitimate 1-word CSV memos with matching RUT (e.g. `"Arriendo"` vs
 *   `"INMOBILIARIA SPA - Arriendo 76123456-0"`) and multi-word CSV -> OFX pairs
 *   (`"Transferencia Proveedor A"` vs `"PROVEEDOR A SPA - Transferencia Proveedor A"`) STILL merge.
 */
function isWordBoundaryDescriptionCompatible(
  aDesc: string,
  bDesc: string,
  requireSpecificityFloor: boolean,
): boolean {
  if (!aDesc || !bDesc || aDesc === bDesc) return true;
  const [shorter, longer] = aDesc.length <= bDesc.length ? [aDesc, bDesc] : [bDesc, aDesc];
  if (
    requireSpecificityFloor &&
    (shorter.length < MIN_CONTAINED_DESCRIPTION_LENGTH ||
      shorter.split(' ').length < MIN_CONTAINED_DESCRIPTION_TOKENS)
  ) {
    return false;
  }
  return ` ${longer} `.includes(` ${shorter} `);
}

/**
 * Returns true when two movements that already share `(accountKey, fitId, direction, postedDay, amountClp)`
 * demonstrably represent DIFFERENT real-world transfers (e.g. two same-day same-amount transfers
 * sharing a bank operation number to different suppliers/descriptions).
 *
 * Cross-format re-imports (e.g. CSV description vs OFX `NAME - MEMO`) are treated as the SAME
 * movement when both `(counterpartyRut, referenceFolio)` agree OR when one normalized description
 * contains the other on whole-word boundaries with sufficient specificity (without conflicting
 * RUT/folio).
 */
export function movementContentDisagrees(
  a: MovementContentComparable,
  b: MovementContentComparable,
): boolean {
  const aRut = a.counterpartyRut?.trim() ? normalizeRutComparable(a.counterpartyRut) : null;
  const bRut = b.counterpartyRut?.trim() ? normalizeRutComparable(b.counterpartyRut) : null;
  if (aRut && bRut && aRut !== bRut) return true;

  const aFolio = a.referenceFolio?.trim().replace(/^0+/, '') || '';
  const bFolio = b.referenceFolio?.trim().replace(/^0+/, '') || '';
  if (aFolio && bFolio && aFolio !== bFolio) return true;

  const aHash = a.rawHash?.trim() || null;
  const bHash = b.rawHash?.trim() || null;
  if (aHash && bHash && aHash === bHash) {
    if (
      a.occurrenceIndex !== null &&
      a.occurrenceIndex !== undefined &&
      b.occurrenceIndex !== null &&
      b.occurrenceIndex !== undefined &&
      a.occurrenceIndex !== b.occurrenceIndex
    ) {
      return true;
    }
    return false;
  }

  const rutAgrees = Boolean(aRut && bRut && aRut === bRut);
  const folioAgrees = Boolean(aFolio && bFolio && aFolio === bFolio);

  // When both counterparty RUT and reference folio explicitly agree (on an already-matching
  // `(fitId, direction, postedDay, amountClp)`), wording differences between CSV and OFX
  // (`NAME - MEMO`) MUST NOT split one real payment into two.
  if (rutAgrees && folioAgrees) {
    return false;
  }

  const aDesc = normalizeDescriptionComparable(a.description);
  const bDesc = normalizeDescriptionComparable(b.description);
  const descCompatible = isWordBoundaryDescriptionCompatible(
    aDesc,
    bDesc,
    !rutAgrees && !folioAgrees,
  );
  if (!descCompatible) return true;

  if (aHash && bHash && aHash !== bHash) {
    // Distinct rawHashes only represent the same movement across formats when corroborated by
    // agreeing RUT, agreeing folio, or compatible non-empty descriptions.
    const hasCorroboratingSig = Boolean(
      (aRut && aRut === bRut) ||
        (aFolio && aFolio === bFolio) ||
        (aDesc && bDesc && descCompatible),
    );
    if (!hasCorroboratingSig) return true;
  }

  return false;
}

/**
 * Synthetic FITIDs generated by `@cotejo/adapters` when the bank export carries no
 * operation id (`csv-<16 hex>` / `ofx-<16 hex>`). They embed the ROW INDEX, so the same
 * movement gets a different FITID in an overlapping export (e.g. Mon–Wed vs Tue–Thu).
 */
const SYNTHETIC_FITID_PATTERN = /^(?:csv|ofx)-[0-9a-f]{16}$/;

export function isSyntheticFitId(fitId: string | null | undefined): boolean {
  return typeof fitId === 'string' && SYNTHETIC_FITID_PATTERN.test(fitId.trim());
}

export function occurrenceDedupKey(rawHash: string, occurrenceIndex: number): string {
  return `rawHash:${rawHash.trim()}#${occurrenceIndex}`;
}

export function dedupKeyForTx(tx: {
  fitId?: string | undefined;
  rawHash?: string | undefined;
  id: string;
}): string {
  if (tx.fitId && tx.fitId.trim().length > 0) {
    return `fitId:${tx.fitId.trim()}`;
  }
  if (tx.rawHash && tx.rawHash.trim().length > 0) {
    return `rawHash:${tx.rawHash.trim()}`;
  }
  return `id:${tx.id}`;
}

export function movementDayKey(postedAt: Date | string): string {
  const d = postedAt instanceof Date ? postedAt : new Date(postedAt);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

/**
 * Full per-account movement identity key distinguishing rows that share a bank operation
 * number (`fitId`) across accounts, amounts, dates, or directions.
 */
export function buildMovementIdentityKey(input: {
  accountKey?: string | null | undefined;
  fitId: string;
  amountClp: number;
  postedAt: Date | string;
  direction: 'outflow' | 'inflow';
}): string {
  return `acct=${normalizeAccountKey(input.accountKey)}|fit=${input.fitId.trim()}|dir=${input.direction}|day=${movementDayKey(input.postedAt)}|amt=${input.amountClp}`;
}

/**
 * Content-only movement identity key `(fitId, direction, day, amount)` used exclusively for
 * cross-path matching when one side was ingested without an explicit account key (`'default'`).
 */
export function buildContentMovementIdentityKey(input: {
  fitId: string;
  amountClp: number;
  postedAt: Date | string;
  direction: 'outflow' | 'inflow';
}): string {
  return `fit=${input.fitId.trim()}|dir=${input.direction}|day=${movementDayKey(input.postedAt)}|amt=${input.amountClp}`;
}

/**
 * Canonical movement deduplication key for `bank_statement_movements`:
 * real bank FITIDs dedup by `fitId:<value>`; synthetic row-index FITIDs dedup by
 * `rawHash:<hash>#<occurrenceIndex>` so overlapping exports never re-insert a row
 * while distinct identical payments within the same statement are preserved.
 */
export function buildMovementDedupKey(
  tx: { fitId?: string | undefined; rawHash?: string | undefined; id: string },
  occurrenceIndex: number,
): string {
  const fitId = (tx.fitId ?? tx.id).trim();
  if (!isSyntheticFitId(fitId) && fitId.length > 0) {
    return `fitId:${fitId}`;
  }
  if (tx.rawHash && tx.rawHash.trim().length > 0) {
    return occurrenceDedupKey(tx.rawHash, occurrenceIndex);
  }
  return `id:${tx.id}`;
}

export interface ResolveOrInsertBankMovementInput {
  snapshotId: string;
  accountKey: string;
  currency: string;
  fitId: string;
  rawHash: string | null;
  occurrenceIndex: number | null;
  direction: 'outflow' | 'inflow';
  movementKind: BankMovementKind;
  amountClp: number;
  postedAt: Date;
  counterpartyRut: string | null;
  counterpartyName: string;
  description: string;
  referenceFolio: string | null;
  ruts?: Array<{ rut: string; source: string }> | null | undefined;
  folios?: string[] | undefined;
  invoiceFolios?: string[] | undefined;
  reversed?: boolean | undefined;
  /**
   * When true, allows matching an identical CLP movement previously ingested under `'default'`
   * (or matching across accounts when this upload omitted `accountKey`). Never collapses two
   * distinct numbered accounts or two rows whose `(amountClp, postedDay, direction)` differ.
   */
  allowCrossAccountDefaultMatch?: boolean | undefined;
  /**
   * Movement IDs already matched or inserted earlier in the SAME statement import batch,
   * preventing two distinct rows within one statement that share `(fitId, amount, day)` from
   * collapsing into a single row.
   */
  batchUsedMovementIds?: Set<string> | undefined;
}

/**
 * Resolves an existing `bank_statement_movements` row or inserts a new one without ever
 * collapsing two distinct movements that happen to share a bank operation number (`fitId`).
 */
export async function resolveOrInsertBankMovementInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  input: ResolveOrInsertBankMovementInput,
): Promise<{ id: string; inserted: boolean; dedupKey: string }> {
  const accountKey = normalizeAccountKey(input.accountKey);
  const currency = normalizeCurrencyCode(input.currency);
  const fitId = input.fitId.trim();
  const rawHash = input.rawHash?.trim() || null;
  const occIdx = input.occurrenceIndex;
  const postedDay = movementDayKey(input.postedAt);
  const synthetic = isSyntheticFitId(fitId) && rawHash !== null && occIdx !== null;
  const usedIds = input.batchUsedMovementIds;

  const insertWithKey = async (dedupKey: string): Promise<{ id: string; inserted: boolean; dedupKey: string }> => {
    const candidateId = crypto.randomUUID();
    const ins = await client.query<{ id: string }>(
      `INSERT INTO bank_statement_movements
        (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency,
         fit_id, dedup_key, raw_hash, occurrence_index, direction, movement_kind,
         amount_clp, posted_at, counterparty_rut, counterparty_name, description,
         reference_folio, ruts, folios, invoice_folios, reversed, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20::text[], $21::text[], $22, $23)
       ON CONFLICT (tenant_id, legal_entity_id, account_key, currency, dedup_key) DO NOTHING
       RETURNING id`,
      [
        scope.tenantId,
        scope.legalEntityId,
        candidateId,
        input.snapshotId,
        accountKey,
        currency,
        fitId,
        dedupKey,
        rawHash,
        occIdx,
        input.direction,
        input.movementKind,
        input.amountClp,
        input.postedAt,
        input.counterpartyRut,
        input.counterpartyName,
        input.description,
        input.referenceFolio,
        input.ruts ? JSON.stringify(input.ruts) : null,
        input.folios ?? [],
        input.invoiceFolios ?? [],
        Boolean(input.reversed),
        now,
      ],
    );
    if (ins.rows[0]) {
      usedIds?.add(ins.rows[0].id);
      return { id: ins.rows[0].id, inserted: true, dedupKey };
    }
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM bank_statement_movements
        WHERE account_key = $1 AND currency = $2 AND dedup_key = $3
        LIMIT 1`,
      [accountKey, currency, dedupKey],
    );
    const id = existing.rows[0]?.id ?? candidateId;
    usedIds?.add(id);
    return { id, inserted: false, dedupKey };
  };

  /**
   * Records an immutable 1-to-1 claim binding a `'default'`-account movement row to `accountKey`.
   * Returns true iff `accountKey` owns the claim (either freshly inserted or already recorded).
   */
  const recordDefaultAccountClaim = async (movementId: string): Promise<boolean> => {
    if (accountKey === 'default') return true;
    const claimIns = await client.query<{ claimed_account_key: string }>(
      `INSERT INTO bank_movement_account_claims
        (tenant_id, legal_entity_id, movement_id, claimed_account_key, source_snapshot_id, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, legal_entity_id, movement_id) DO NOTHING
       RETURNING claimed_account_key`,
      [scope.tenantId, scope.legalEntityId, movementId, accountKey, input.snapshotId, now],
    );
    if (claimIns.rows[0]) {
      return claimIns.rows[0].claimed_account_key === accountKey;
    }
    const existingClaim = await client.query<{ claimed_account_key: string }>(
      `SELECT claimed_account_key
         FROM bank_movement_account_claims
        WHERE movement_id = $1
        LIMIT 1`,
      [movementId],
    );
    return existingClaim.rows[0]?.claimed_account_key === accountKey;
  };

  if (synthetic) {
    const dedupKey = occurrenceDedupKey(rawHash!, occIdx!);
    const existingSameAcctSynth = await client.query<{ id: string }>(
      `SELECT id FROM bank_statement_movements
        WHERE account_key = $1 AND currency = $2 AND dedup_key = $3
        ORDER BY recorded_at ASC, id ASC`,
      [accountKey, currency, dedupKey],
    );
    const sameAcctHit = existingSameAcctSynth.rows.find((r) => !usedIds?.has(r.id));
    if (sameAcctHit) {
      usedIds?.add(sameAcctHit.id);
      return { id: sameAcctHit.id, inserted: false, dedupKey };
    }

    if (input.allowCrossAccountDefaultMatch && isClpCurrency(currency)) {
      if (accountKey === 'default') {
        const existingCross = await client.query<{ id: string }>(
          `SELECT id FROM bank_statement_movements
            WHERE currency = 'CLP' AND dedup_key = $1
            ORDER BY recorded_at ASC, id ASC`,
          [dedupKey],
        );
        const hit = existingCross.rows.find((r) => !usedIds?.has(r.id));
        if (hit) {
          usedIds?.add(hit.id);
          return { id: hit.id, inserted: false, dedupKey };
        }
      } else {
        const existingCross = await client.query<{
          id: string;
          claimed_account_key: string | null;
        }>(
          `SELECT m.id, c.claimed_account_key
             FROM bank_statement_movements m
             LEFT JOIN bank_movement_account_claims c
               ON c.tenant_id = m.tenant_id
              AND c.legal_entity_id = m.legal_entity_id
              AND c.movement_id = m.id
            WHERE m.account_key = 'default'
              AND m.currency = 'CLP'
              AND m.dedup_key = $1
              AND (c.claimed_account_key IS NULL OR c.claimed_account_key = $2)
            ORDER BY CASE WHEN c.claimed_account_key = $2 THEN 0 ELSE 1 END,
                     m.recorded_at ASC,
                     m.id ASC`,
          [dedupKey, accountKey],
        );
        for (const candidate of existingCross.rows) {
          if (usedIds?.has(candidate.id)) continue;
          const claimed =
            candidate.claimed_account_key === accountKey ||
            (await recordDefaultAccountClaim(candidate.id));
          if (claimed) {
            usedIds?.add(candidate.id);
            return { id: candidate.id, inserted: false, dedupKey };
          }
        }
      }
    }
    return insertWithKey(dedupKey);
  }

  // Real (non-synthetic) FITID: match existing rows by exact (fitId, direction, postedDay, amountClp)
  // AND non-conflicting content (rawHash / counterparty / description / folio), never collapsing
  // two distinct movements that happen to share a bank operation number.
  type ExistingMovRow = {
    id: string;
    dedup_key: string;
    direction: 'outflow' | 'inflow';
    amount_clp: string;
    posted_at: Date;
    raw_hash: string | null;
    occurrence_index: number | null;
    counterparty_rut: string | null;
    description: string;
    reference_folio: string | null;
    claimed_account_key?: string | null;
  };
  const sameContent = (r: ExistingMovRow): boolean =>
    r.direction === input.direction &&
    Number(r.amount_clp) === input.amountClp &&
    movementDayKey(r.posted_at) === postedDay &&
    !movementContentDisagrees(
      {
        rawHash: r.raw_hash,
        occurrenceIndex: r.occurrence_index,
        counterpartyRut: r.counterparty_rut,
        description: r.description,
        referenceFolio: r.reference_folio,
      },
      {
        rawHash,
        occurrenceIndex: occIdx,
        counterpartyRut: input.counterpartyRut,
        description: input.description,
        referenceFolio: input.referenceFolio,
      },
    );

  const findUnusedMatch = (
    rows: readonly ExistingMovRow[],
    skipIds?: ReadonlySet<string>,
  ): ExistingMovRow | undefined => {
    const candidates = rows.filter(
      (r) => !usedIds?.has(r.id) && !skipIds?.has(r.id) && sameContent(r),
    );
    if (candidates.length === 0) return undefined;
    if (rawHash) {
      const exactHashOcc = candidates.find(
        (r) =>
          r.raw_hash === rawHash &&
          (occIdx === null || r.occurrence_index === null || r.occurrence_index === occIdx),
      );
      if (exactHashOcc) return exactHashOcc;
    }
    return candidates[0];
  };

  const existingSameAcct = fitId
    ? (
        await client.query<ExistingMovRow>(
          `SELECT id, dedup_key, direction, amount_clp, posted_at, raw_hash,
                  occurrence_index, counterparty_rut, description, reference_folio
             FROM bank_statement_movements
            WHERE account_key = $1 AND currency = $2 AND fit_id = $3
            ORDER BY recorded_at ASC, id ASC`,
          [accountKey, currency, fitId],
        )
      ).rows
    : [];

  const matchedSameAcct = findUnusedMatch(existingSameAcct);
  if (matchedSameAcct) {
    usedIds?.add(matchedSameAcct.id);
    return { id: matchedSameAcct.id, inserted: false, dedupKey: matchedSameAcct.dedup_key };
  }

  if (fitId && input.allowCrossAccountDefaultMatch && isClpCurrency(currency)) {
    if (accountKey === 'default') {
      const existingCross = (
        await client.query<ExistingMovRow>(
          `SELECT id, dedup_key, direction, amount_clp, posted_at, raw_hash,
                  occurrence_index, counterparty_rut, description, reference_folio
             FROM bank_statement_movements
            WHERE currency = 'CLP' AND fit_id = $1
            ORDER BY recorded_at ASC, id ASC`,
          [fitId],
        )
      ).rows;
      const matchedCross = findUnusedMatch(existingCross);
      if (matchedCross) {
        usedIds?.add(matchedCross.id);
        return { id: matchedCross.id, inserted: false, dedupKey: matchedCross.dedup_key };
      }
    } else {
      const existingCross = (
        await client.query<ExistingMovRow>(
          `SELECT m.id, m.dedup_key, m.direction, m.amount_clp, m.posted_at, m.raw_hash,
                  m.occurrence_index, m.counterparty_rut, m.description, m.reference_folio,
                  c.claimed_account_key
             FROM bank_statement_movements m
             LEFT JOIN bank_movement_account_claims c
               ON c.tenant_id = m.tenant_id
              AND c.legal_entity_id = m.legal_entity_id
              AND c.movement_id = m.id
            WHERE m.account_key = 'default'
              AND m.currency = 'CLP'
              AND m.fit_id = $1
              AND (c.claimed_account_key IS NULL OR c.claimed_account_key = $2)
            ORDER BY CASE WHEN c.claimed_account_key = $2 THEN 0 ELSE 1 END,
                     m.recorded_at ASC,
                     m.id ASC`,
          [fitId, accountKey],
        )
      ).rows;

      const claimedBySelf = existingCross.filter((r) => r.claimed_account_key === accountKey);
      const matchedClaimed = findUnusedMatch(claimedBySelf);
      if (matchedClaimed) {
        usedIds?.add(matchedClaimed.id);
        return { id: matchedClaimed.id, inserted: false, dedupKey: matchedClaimed.dedup_key };
      }

      const unclaimed = existingCross.filter((r) => !r.claimed_account_key);
      const rejectedClaimIds = new Set<string>();
      for (;;) {
        const candidate = findUnusedMatch(unclaimed, rejectedClaimIds);
        if (!candidate) break;
        if (await recordDefaultAccountClaim(candidate.id)) {
          usedIds?.add(candidate.id);
          return { id: candidate.id, inserted: false, dedupKey: candidate.dedup_key };
        }
        rejectedClaimIds.add(candidate.id);
      }
    }
  }

  const takenDedupKeys = new Set(existingSameAcct.map((r) => r.dedup_key));
  const baseKey = fitId.length > 0 ? `fitId:${fitId}` : buildMovementDedupKey({ fitId, rawHash: rawHash ?? undefined, id: crypto.randomUUID() }, occIdx ?? 0);
  let chosenKey = baseKey;
  if (takenDedupKeys.has(chosenKey)) {
    const qualified = `fitId:${fitId}|${input.direction}|${postedDay}|${input.amountClp}`;
    chosenKey = qualified;
    if (takenDedupKeys.has(chosenKey) && rawHash) {
      chosenKey = `${qualified}|h:${rawHash.slice(0, 16)}${occIdx !== null ? `#${occIdx}` : ''}`;
    }
    let counter = 2;
    while (takenDedupKeys.has(chosenKey)) {
      chosenKey = `${qualified}#${counter}`;
      counter += 1;
    }
  }

  return insertWithKey(chosenKey);
}

export function isPaymentAllocationKind(
  allocationKind: ReconciliationAllocationKind,
  resolutionType: ReconciliationResolutionType | null,
  allocatedAmountClp?: number,
): boolean {
  return (
    allocationKind === 'payment_match' ||
    allocationKind === 'grouped_payment_split' ||
    (allocationKind === 'human_resolution' &&
      (resolutionType === 'assign_obligations' ||
        (resolutionType === 'assign_advance' &&
          (allocatedAmountClp === undefined || allocatedAmountClp > 0))))
  );
}

export function isRefundAllocationKind(
  allocationKind: ReconciliationAllocationKind,
  resolutionType: ReconciliationResolutionType | null,
): boolean {
  return (
    allocationKind === 'refund_return' ||
    allocationKind === 'confirmed_rejection' ||
    (allocationKind === 'human_resolution' &&
      (resolutionType === 'assign_refund' || resolutionType === 'confirm_rejection'))
  );
}

/**
 * Builds the ENTITY-WIDE set of `(rawHash, occurrenceIndex)` keys already persisted as
 * `bank_tx` evidence. Rows written before M10 carry no `occurrenceIndex`; they are assigned
 * the smallest free occurrence per `rawHash` in deterministic evidence order.
 */
export function buildPersistedOccurrenceKeys(
  rows: readonly Pick<BankTxEvidenceRow, 'payload'>[],
): Set<string> {
  const occupied = new Map<string, Set<number>>();
  const legacy: string[] = [];
  for (const row of rows) {
    const rawHash = row.payload.rawHash?.trim();
    if (!rawHash) continue;
    const idx = row.payload.occurrenceIndex;
    if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) {
      const set = occupied.get(rawHash) ?? new Set<number>();
      set.add(idx);
      occupied.set(rawHash, set);
    } else {
      legacy.push(rawHash);
    }
  }
  for (const rawHash of legacy) {
    const set = occupied.get(rawHash) ?? new Set<number>();
    let idx = 0;
    while (set.has(idx)) idx += 1;
    set.add(idx);
    occupied.set(rawHash, set);
  }
  const keys = new Set<string>();
  for (const [rawHash, set] of occupied) {
    for (const idx of set) keys.add(occurrenceDedupKey(rawHash, idx));
  }
  return keys;
}

/**
 * Canonical movement-to-legacy-evidence identity matcher shared by both
 * `/api/ingest/bank-statement` and batch reconciliation:
 * - Strict currency isolation: non-CLP movements NEVER collide with CLP `bank_tx` evidence.
 * - Exact `movementId` binding takes highest precedence and never crosses distinct movements.
 * - Compares `(accountKey, fitId, postedDay, direction)` plus exact/split amount and
 *   non-conflicting content (`rawHash` / counterparty / description / folio).
 * - Synthetic FITIDs match by `(rawHash, occurrenceIndex)`.
 */
export function matchMovementIdentityToEvidence<
  T extends { id: string; payload: BankTxEvidencePayload; effective_at?: Date | undefined },
>(
  movement: MovementIdentity,
  candidates: readonly T[],
  excludeEvidenceIds?: ReadonlySet<string>,
): T | null {
  if (!isClpCurrency(movement.currency)) return null;
  if (candidates.length === 0) return null;

  const movId = movement.id?.trim() || null;
  const movFit = movement.fitId?.trim() ?? '';
  const movAcct = movement.accountKey?.trim() || null;
  const movHash = movement.rawHash?.trim() || null;
  const movOcc = movement.occurrenceIndex ?? null;
  const movDay = movement.postedAt ? movementDayKey(movement.postedAt) : '';
  const movDir = movement.direction ?? null;
  const synthetic = isSyntheticFitId(movFit);

  const matchesAmount = (ev: T): boolean => {
    const evAmt = Number(ev.payload.amountClp);
    if (movement.expectedAmountClp !== undefined) {
      return evAmt === movement.expectedAmountClp;
    }
    if (movement.allowedSplitAmountsClp && movement.allowedSplitAmountsClp.size > 0) {
      if (movement.allowedSplitAmountsClp.has(evAmt)) return true;
      if (movement.amountClp !== undefined && movement.amountClp !== null) {
        return evAmt === movement.amountClp;
      }
      return false;
    }
    if (movement.amountClp !== undefined && movement.amountClp !== null) {
      return evAmt === movement.amountClp;
    }
    return true;
  };

  const matchesIdentity = (ev: T): boolean => {
    if (excludeEvidenceIds?.has(ev.id)) return false;
    const evMovId = ev.payload.movementId?.trim() || null;
    if (evMovId && movId) {
      if (evMovId !== movId) return false;
      return matchesAmount(ev);
    }
    if (!matchesAmount(ev)) return false;

    if (movDir && (ev.payload.direction ?? 'outflow') !== movDir) {
      return false;
    }
    if (movDay) {
      const evDay = movementDayKey(ev.payload.postedAt ?? ev.effective_at ?? '');
      if (evDay && evDay !== movDay) return false;
    }

    const evAcct = ev.payload.accountKey?.trim() || null;
    if (evAcct && movAcct && evAcct !== movAcct) return false;
    if (synthetic && movHash && movOcc !== null) {
      return (
        (ev.payload.rawHash?.trim() || null) === movHash &&
        (ev.payload.occurrenceIndex ?? 0) === movOcc
      );
    }
    if (movFit.length > 0) {
      if ((ev.payload.fitId || ev.payload.txId || '').trim() !== movFit) return false;
      if (
        movementContentDisagrees(
          {
            rawHash: movHash,
            occurrenceIndex: movOcc,
            counterpartyRut: movement.counterpartyRut,
            description: movement.description,
            referenceFolio: movement.referenceFolio,
          },
          {
            rawHash: ev.payload.rawHash ?? null,
            occurrenceIndex: ev.payload.occurrenceIndex ?? null,
            counterpartyRut: ev.payload.counterpartyRut ?? null,
            description: ev.payload.description ?? null,
            referenceFolio: ev.payload.referenceFolio ?? null,
          },
        )
      ) {
        return false;
      }
      return true;
    }
    return false;
  };

  return (
    (movId
      ? candidates.find(
          (ev) => matchesIdentity(ev) && (ev.payload.movementId?.trim() || null) === movId,
        )
      : undefined) ??
    candidates.find(
      (ev) =>
        matchesIdentity(ev) &&
        movAcct !== null &&
        (ev.payload.accountKey?.trim() || null) === movAcct &&
        movHash !== null &&
        (ev.payload.rawHash?.trim() || null) === movHash,
    ) ??
    candidates.find(
      (ev) =>
        matchesIdentity(ev) &&
        movAcct !== null &&
        (ev.payload.accountKey?.trim() || null) === movAcct,
    ) ??
    candidates.find(matchesIdentity) ??
    null
  );
}

/**
 * Mirrors an allocated CLP outflow into `evidence` (`kind = 'bank_tx'`) using the exact same
 * movement identity (`fitId`, `rawHash`, `occurrenceIndex`, `accountKey`) and deduplication
 * semantics as `ingestBankStatementAndReconcile`, while keeping non-CLP movements strictly
 * isolated from CLP `bank_tx` evidence.
 */
export async function mirrorBankTxEvidenceInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  params: {
    obligationId: string;
    movement: StatementMovementRecord;
    rawHash?: string | null | undefined;
    occurrenceIndex?: number | null | undefined;
    allocatedAmountClp: number;
    matchStrategy: 'explicit_link' | 'folio_and_rut' | 'exact_net_amount_and_rut';
    reversed?: boolean;
  },
): Promise<boolean> {
  if (!isClpCurrency(params.movement.currency)) return false;

  const fitId = params.movement.fitId.trim();
  const accountKey = normalizeAccountKey(params.movement.accountKey);
  const rawHash = params.rawHash?.trim() || null;
  const occurrenceIndex = params.occurrenceIndex ?? null;
  const synthetic = isSyntheticFitId(fitId);

  const existingByMovId = await client.query<{ id: string }>(
    `SELECT id
       FROM evidence
      WHERE kind = 'bank_tx'
        AND obligation_id = $1
        AND payload->>'movementId' = $2
        AND (payload->>'amountClp') = $3
      LIMIT 1`,
    [params.obligationId, params.movement.id, String(params.allocatedAmountClp)],
  );
  if (existingByMovId.rows[0]) return false;

  if (synthetic && rawHash && occurrenceIndex !== null) {
    const existingByOcc = await client.query<{ id: string }>(
      `SELECT id
         FROM evidence
        WHERE kind = 'bank_tx'
          AND obligation_id = $1
          AND payload->>'rawHash' = $2
          AND COALESCE(payload->>'occurrenceIndex', '0') = $3
          AND (payload->>'accountKey' IS NULL OR payload->>'accountKey' = $4)
          AND (payload->>'movementId' IS NULL OR payload->>'movementId' = $5)
        LIMIT 1`,
      [params.obligationId, rawHash, String(occurrenceIndex), accountKey, params.movement.id],
    );
    if (existingByOcc.rows[0]) return false;
  } else {
    const postedDay = movementDayKey(params.movement.postedAt);
    const existingByFit = await client.query<{ id: string; payload: BankTxEvidencePayload }>(
      `SELECT id, payload
         FROM evidence
        WHERE kind = 'bank_tx'
          AND obligation_id = $1
          AND (payload->>'fitId' = $2 OR payload->>'txId' = $2)
          AND (payload->>'accountKey' IS NULL OR payload->>'accountKey' = $3)
          AND COALESCE(payload->>'direction', 'outflow') = $4
          AND (payload->>'amountClp') = $5
          AND left(COALESCE(payload->>'postedAt', to_char(effective_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')), 10) = $6
          AND (payload->>'movementId' IS NULL OR payload->>'movementId' = $7)`,
      [
        params.obligationId,
        fitId,
        accountKey,
        params.movement.direction,
        String(params.allocatedAmountClp),
        postedDay,
        params.movement.id,
      ],
    );
    const sameExisting = existingByFit.rows.find(
      (r) =>
        !movementContentDisagrees(
          {
            rawHash,
            occurrenceIndex,
            counterpartyRut: params.movement.counterpartyRut,
            description: params.movement.description,
            referenceFolio: params.movement.referenceFolio,
          },
          {
            rawHash: r.payload.rawHash ?? null,
            occurrenceIndex: r.payload.occurrenceIndex ?? null,
            counterpartyRut: r.payload.counterpartyRut ?? null,
            description: r.payload.description ?? null,
            referenceFolio: r.payload.referenceFolio ?? null,
          },
        ),
    );
    if (sameExisting) return false;
  }

  const payload: BankTxEvidencePayload = {
    txId: fitId,
    fitId,
    movementId: params.movement.id,
    accountKey,
    ...(rawHash ? { rawHash } : {}),
    ...(occurrenceIndex !== null ? { occurrenceIndex } : {}),
    direction: params.movement.direction,
    amountClp: params.allocatedAmountClp,
    postedAt: params.movement.postedAt.toISOString(),
    counterpartyRut: params.movement.counterpartyRut,
    counterpartyName: params.movement.counterpartyName,
    description: params.movement.description,
    referenceFolio: params.movement.referenceFolio,
    matchStrategy: params.matchStrategy,
    ...(params.reversed ? { reversed: true } : {}),
  };

  await client.query(
    `INSERT INTO evidence
      (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
     VALUES ($1, $2, $3, $4, $5, 'bank_tx', $6::jsonb, $7, $8)`,
    [
      scope.tenantId,
      scope.legalEntityId,
      crypto.randomUUID(),
      params.obligationId,
      params.movement.sourceSnapshotId,
      JSON.stringify(payload),
      params.movement.postedAt,
      now,
    ],
  );
  return true;
}

export function mapBankTxEvidenceToInput(row: BankTxEvidenceRow): BankTransactionInput {
  const postedAt =
    row.payload.postedAt && !Number.isNaN(Date.parse(row.payload.postedAt))
      ? new Date(row.payload.postedAt)
      : row.effective_at;

  return {
    id: row.id,
    sourceSnapshotId: row.source_snapshot_id,
    fitId: row.payload.fitId || row.payload.txId || row.id,
    direction: row.payload.direction ?? 'outflow',
    amountClp: Number(row.payload.amountClp),
    postedAt,
    recordedAt: row.recorded_at,
    counterpartyRut: row.payload.counterpartyRut ?? null,
    counterpartyName: row.payload.counterpartyName ?? '',
    description: row.payload.description ?? '',
    referenceFolio: row.payload.referenceFolio ?? null,
    matchedObligationId: row.obligation_id,
    reversed: Boolean(row.payload.reversed),
  };
}

/**
 * Retires a pre-migration legacy unkeyed (`account_key === null`) complete CLP bank snapshot
 * once strictly newer named-account snapshots exist for the entity, preventing permanent
 * `BANK_STATEMENT_EXPIRED` lockouts after upgrading from unkeyed to account-keyed uploads.
 *
 * Fail-closed guarantees preserved:
 * - Named accounts NEVER retire other named accounts.
 * - Any `partial` or `failed` unkeyed snapshot is NEVER retired.
 * - An unkeyed snapshot uploaded AFTER a named-account snapshot is NEVER retired.
 */
export function selectActiveClpBankAccountSnapshots<
  T extends { account_key: string | null; status: SourceCoverageStatus; recorded_at: Date },
>(latestPerAccount: ReadonlyMap<string, T>): T[] {
  const defaultRow = latestPerAccount.get('default');
  const namedRows: T[] = [];
  for (const [acct, row] of latestPerAccount.entries()) {
    if (acct !== 'default') namedRows.push(row);
  }
  if (
    defaultRow &&
    namedRows.length > 0 &&
    defaultRow.account_key === null &&
    defaultRow.status === 'complete' &&
    namedRows.every((r) => r.recorded_at.getTime() > defaultRow.recorded_at.getTime())
  ) {
    return namedRows;
  }
  return Array.from(latestPerAccount.values());
}

/**
 * Aggregates CLP `bank_feed` snapshots per bank account so a `complete` upload for
 * CLP account B NEVER clears an incomplete/partial/expired statement on CLP account A.
 */
export function aggregateClpBankSnapshots(
  rows: readonly ClpBankSnapshotRow[],
): AggregatedClpBankSnapshots {
  if (rows.length === 0) {
    return { latestSummary: null, snapshotsForControl2: [] };
  }

  const ordered = [...rows].sort(
    (a, b) => b.recorded_at.getTime() - a.recorded_at.getTime() || b.id.localeCompare(a.id),
  );
  const latestPerClpAccount = new Map<string, ClpBankSnapshotRow>();
  for (const s of ordered) {
    const acct = normalizeAccountKey(s.account_key);
    if (!latestPerClpAccount.has(acct)) {
      latestPerClpAccount.set(acct, s);
    }
  }
  const latestAccountRows = selectActiveClpBankAccountSnapshots(latestPerClpAccount);
  const aggregatedStatus: SourceCoverageStatus = latestAccountRows.some((r) => r.status === 'failed')
    ? 'failed'
    : latestAccountRows.some((r) => r.status === 'partial')
      ? 'partial'
      : 'complete';
  const earliestValidUntil = latestAccountRows.reduce(
    (min, r) => (r.valid_until.getTime() < min.getTime() ? r.valid_until : min),
    latestAccountRows[0]!.valid_until,
  );
  const latest = ordered[0]!;

  return {
    latestSummary: {
      id: latest.id,
      status: aggregatedStatus,
      effectiveAt: latest.effective_at,
      validUntil: earliestValidUntil,
      recordedAt: latest.recorded_at,
    },
    snapshotsForControl2: ordered.map((s, idx) => ({
      id: s.id,
      source: s.source ?? 'bank_feed',
      status: idx === 0 ? aggregatedStatus : s.status,
      effectiveAt: s.effective_at,
      recordedAt: s.recorded_at,
      validUntil: idx === 0 ? earliestValidUntil : s.valid_until,
    })),
  };
}

/**
 * Loads and aggregates all CLP `bank_feed` snapshots per bank account inside the caller's
 * tenant-scoped transaction.
 */
export async function loadClpBankSnapshotsInTx(
  client: pg.PoolClient,
  options: { cutoff?: Date | undefined; latestPerAccountOnly?: boolean } = {},
): Promise<AggregatedClpBankSnapshots> {
  const params: unknown[] = [];
  let cutoffClause = '';
  if (options.cutoff) {
    params.push(options.cutoff);
    cutoffClause = `AND recorded_at <= $${params.length}`;
  }

  const sql = options.latestPerAccountOnly
    ? `SELECT DISTINCT ON (COALESCE(NULLIF(btrim(account_key), ''), 'default'))
          id, source, status, account_key, effective_at, recorded_at, valid_until
         FROM source_snapshots
        WHERE source = 'bank_feed'
          AND currency = 'CLP'
          ${cutoffClause}
        ORDER BY COALESCE(NULLIF(btrim(account_key), ''), 'default'), recorded_at DESC, id DESC`
    : `SELECT id, source, status, account_key, effective_at, recorded_at, valid_until
         FROM source_snapshots
        WHERE source = 'bank_feed'
          AND currency = 'CLP'
          ${cutoffClause}
        ORDER BY recorded_at DESC, id DESC`;

  const res = await client.query<ClpBankSnapshotRow>(sql, params);
  return aggregateClpBankSnapshots(res.rows);
}

/**
 * Combines persisted CLP payment allocations with deduplicated legacy-only `evidence`
 * (`kind = 'bank_tx'`) outflows into canonical opening allocations and movement links.
 * Foreign-currency movements are strictly ignored so they never collide with CLP evidence.
 */
export function buildCombinedLegacyEvidenceProjection(
  allocations: readonly PersistedAllocationRecord[],
  movementsById: ReadonlyMap<
    string,
    {
      id?: string | null | undefined;
      fitId: string;
      accountKey: string | null;
      currency: string | null;
      rawHash: string | null;
      occurrenceIndex: number | null;
      postedAt?: Date | string | null | undefined;
      direction?: 'outflow' | 'inflow' | null | undefined;
      amountClp?: number | null | undefined;
      counterpartyRut?: string | null | undefined;
      description?: string | null | undefined;
      referenceFolio?: string | null | undefined;
    }
  >,
  legacyEvidenceRows: readonly Pick<
    BankTxEvidenceRow,
    'id' | 'obligation_id' | 'payload' | 'effective_at' | 'recorded_at'
  >[],
): CombinedLegacyEvidenceProjection {
  const legacyEvByObl = new Map<string, typeof legacyEvidenceRows[number][]>();
  for (const ev of legacyEvidenceRows) {
    const list = legacyEvByObl.get(ev.obligation_id) ?? [];
    list.push(ev);
    legacyEvByObl.set(ev.obligation_id, list);
  }

  const representedEvidenceIds = new Set<string>();
  const evidenceIdByAllocId = new Map<string, string>();
  const effectiveAllocations = selectEffectiveAllocations(allocations);

  for (const a of effectiveAllocations) {
    if (!a.obligationId || !a.movementId) continue;
    if (!isPaymentAllocationKind(a.allocationKind, a.resolutionType, a.allocatedAmountClp)) continue;
    const mov = movementsById.get(a.movementId);
    if (!mov || !isClpCurrency(mov.currency)) continue;
    const oblEvs = legacyEvByObl.get(a.obligationId);
    if (!oblEvs || oblEvs.length === 0) continue;

    const matchedEv = matchMovementIdentityToEvidence(
      {
        ...mov,
        id: mov.id ?? a.movementId,
        expectedAmountClp: a.allocatedAmountClp,
      },
      oblEvs,
      representedEvidenceIds,
    );
    if (matchedEv) {
      representedEvidenceIds.add(matchedEv.id);
      evidenceIdByAllocId.set(a.id, matchedEv.id);
    }
  }

  // Any movement governed by a human `bank_payment_reviews` (`reviewSeq != null`) or whose prior
  // allocation was superseded MUST NOT resurrect stale mirrored `evidence(kind='bank_tx')` rows
  // on previously linked obligations as legacy opening balances — while strictly preserving
  // evidence rows belonging to OTHER movements that merely share the same `fitId`.
  const reviewedOrSupersededMovementIds = new Set<string>();
  const splitAmountsByMovId = new Map<string, Set<number>>();
  const effectiveIds = new Set(effectiveAllocations.map((a) => a.id));
  for (const a of allocations) {
    if (!a.movementId) continue;
    if (a.allocatedAmountClp > 0) {
      const set = splitAmountsByMovId.get(a.movementId) ?? new Set<number>();
      set.add(a.allocatedAmountClp);
      splitAmountsByMovId.set(a.movementId, set);
    }
    if (a.reviewSeq !== null && a.reviewSeq !== undefined) {
      reviewedOrSupersededMovementIds.add(a.movementId);
    } else if (!effectiveIds.has(a.id) && a.allocationKind !== 'ambiguous_hold') {
      reviewedOrSupersededMovementIds.add(a.movementId);
    }
  }
  for (const movId of reviewedOrSupersededMovementIds) {
    const mov = movementsById.get(movId);
    if (!mov || !isClpCurrency(mov.currency)) continue;
    const allowedSplits = new Set<number>(splitAmountsByMovId.get(movId) ?? []);
    if (mov.amountClp !== undefined && mov.amountClp !== null) {
      allowedSplits.add(mov.amountClp);
    }
    while (true) {
      const matchedEv = matchMovementIdentityToEvidence(
        {
          ...mov,
          id: mov.id ?? movId,
          ...(allowedSplits.size > 0 ? { allowedSplitAmountsClp: allowedSplits } : {}),
        },
        legacyEvidenceRows,
        representedEvidenceIds,
      );
      if (!matchedEv) break;
      representedEvidenceIds.add(matchedEv.id);
    }
  }

  const legacyOpeningAllocations: PersistedAllocationRecord[] = [];
  const legacyPostedAtById = new Map<string, Date>();
  const legacyUnrepresentedEvidence: LegacyUnrepresentedEvidence[] = [];

  for (const ev of legacyEvidenceRows) {
    if (representedEvidenceIds.has(ev.id)) continue;
    const postedAt =
      ev.payload.postedAt && !Number.isNaN(Date.parse(ev.payload.postedAt))
        ? new Date(ev.payload.postedAt)
        : ev.effective_at;
    const syntheticMovId = `legacy-ev:${ev.id}`;
    legacyPostedAtById.set(syntheticMovId, postedAt);
    evidenceIdByAllocId.set(syntheticMovId, ev.id);
    legacyUnrepresentedEvidence.push({
      evidenceId: ev.id,
      syntheticAllocId: syntheticMovId,
      obligationId: ev.obligation_id,
      movementId: ev.payload.movementId?.trim() || null,
      amountClp: Number(ev.payload.amountClp),
      postedAt,
      accountKey: ev.payload.accountKey?.trim() || null,
      fitId: (ev.payload.fitId || ev.payload.txId || '').trim(),
      rawHash: ev.payload.rawHash?.trim() || null,
      occurrenceIndex: ev.payload.occurrenceIndex ?? null,
      counterpartyRut: ev.payload.counterpartyRut ?? null,
      description: ev.payload.description ?? '',
      referenceFolio: ev.payload.referenceFolio ?? null,
    });
    legacyOpeningAllocations.push({
      id: syntheticMovId,
      movementId: syntheticMovId,
      obligationId: ev.obligation_id,
      batchId: null,
      allocationKind: 'payment_match',
      matchRule: 'unique_exact_net_amount_and_rut',
      allocatedAmountClp: Number(ev.payload.amountClp),
      candidateObligationIds: [ev.obligation_id],
      ambiguityReason: null,
      resolutionType: null,
      causeCode: 'LEGACY_BANK_TX_OPENING_BALANCE',
      rationale: null,
      actorId: 'system',
      supersedesAllocationId: null,
      recordedAt: ev.recorded_at,
    });
  }

  return {
    representedEvidenceIds,
    evidenceIdByAllocId,
    legacyOpeningAllocations,
    legacyPostedAtById,
    legacyUnrepresentedEvidence,
  };
}

/**
 * Loads effective confirmed refund/rejection offsets AND movement-specific reversal
 * attribution per `evidence.id` inside an active tenant-scoped transaction, combining
 * `reconciliation_allocations` (ordered by movement `posted_at` chronology) WITH any
 * legacy-only `evidence` (`kind = 'bank_tx'`) debits imported solely through
 * `/api/ingest/bank-statement`. Non-CLP movements are strictly isolated from CLP evidence.
 */
export async function loadEffectiveRefundAttributionInTx(
  client: pg.PoolClient,
  options: { cutoff?: Date | undefined; obligationIds?: readonly string[] | undefined } = {},
): Promise<EffectiveRefundAttribution> {
  const empty = (): EffectiveRefundAttribution => ({
    refundedByObligation: new Map(),
    reversedAmountByEvidenceId: new Map(),
  });
  const filterIds =
    options.obligationIds !== undefined ? Array.from(new Set(options.obligationIds)) : null;
  if (filterIds !== null && filterIds.length === 0) {
    return empty();
  }

  const allocParams: unknown[] = [];
  const allocWhere: string[] = ['ra.obligation_id IS NOT NULL'];
  if (filterIds !== null) {
    allocParams.push(filterIds);
    allocWhere.push(`ra.obligation_id = ANY($${allocParams.length}::uuid[])`);
  }
  if (options.cutoff) {
    allocParams.push(options.cutoff);
    const cutoffParam = `$${allocParams.length}`;
    allocWhere.push(`ra.recorded_at <= ${cutoffParam}`);
    allocWhere.push(
      `(ra.movement_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM bank_payment_reviews r
         WHERE r.tenant_id = ra.tenant_id
           AND r.legal_entity_id = ra.legal_entity_id
           AND r.movement_id = ra.movement_id
           AND r.recorded_at <= ${cutoffParam}
           AND (ra.review_seq IS NULL OR r.seq > ra.review_seq)
      ))`,
    );
    allocWhere.push(
      `NOT EXISTS (
        SELECT 1 FROM reconciliation_allocations s
         WHERE s.tenant_id = ra.tenant_id
           AND s.legal_entity_id = ra.legal_entity_id
           AND s.supersedes_allocation_id = ra.id
           AND s.recorded_at <= ${cutoffParam}
      )`,
    );
  } else {
    allocWhere.push(
      `(ra.movement_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM bank_payment_reviews r
         WHERE r.tenant_id = ra.tenant_id
           AND r.legal_entity_id = ra.legal_entity_id
           AND r.movement_id = ra.movement_id
           AND (ra.review_seq IS NULL OR r.seq > ra.review_seq)
      ))`,
    );
    allocWhere.push(
      `NOT EXISTS (
        SELECT 1 FROM reconciliation_allocations s
         WHERE s.tenant_id = ra.tenant_id
           AND s.legal_entity_id = ra.legal_entity_id
           AND s.supersedes_allocation_id = ra.id
      )`,
    );
  }

  const allocRes = await client.query<{
    id: string;
    movement_id: string | null;
    obligation_id: string;
    batch_id: string | null;
    allocation_kind: ReconciliationAllocationKind;
    resolution_type: ReconciliationResolutionType | null;
    allocated_amount_clp: string;
    recorded_at: Date;
    effective_at: Date;
    mov_account_key: string | null;
    mov_currency: string | null;
    mov_fit_id: string | null;
    mov_raw_hash: string | null;
    mov_occurrence_index: number | null;
    mov_posted_at: Date | null;
    mov_direction: 'outflow' | 'inflow' | null;
    mov_amount_clp: string | null;
    mov_counterparty_rut: string | null;
    mov_description: string | null;
    mov_reference_folio: string | null;
  }>(
    `SELECT ra.id, ra.movement_id, ra.obligation_id, ra.batch_id,
            ra.allocation_kind, ra.resolution_type, ra.allocated_amount_clp,
            ra.recorded_at, COALESCE(m.posted_at, ra.recorded_at) AS effective_at,
            m.account_key AS mov_account_key, m.currency AS mov_currency,
            m.fit_id AS mov_fit_id, m.raw_hash AS mov_raw_hash,
            m.occurrence_index AS mov_occurrence_index,
            m.posted_at AS mov_posted_at, m.direction AS mov_direction,
            m.amount_clp AS mov_amount_clp, m.counterparty_rut AS mov_counterparty_rut,
            m.description AS mov_description, m.reference_folio AS mov_reference_folio
       FROM reconciliation_allocations ra
       LEFT JOIN bank_statement_movements m
         ON m.tenant_id = ra.tenant_id
        AND m.legal_entity_id = ra.legal_entity_id
        AND m.id = ra.movement_id
      WHERE ${allocWhere.join(' AND ')}
      ORDER BY COALESCE(m.posted_at, ra.recorded_at) ASC, ra.recorded_at ASC, ra.id ASC`,
    allocParams,
  );

  if (allocRes.rows.length === 0) {
    return empty();
  }

  const oblsWithRefunds = new Set<string>();
  type AllocRowWithMov = (typeof allocRes.rows)[number];
  const allocRowsByObl = new Map<string, AllocRowWithMov[]>();

  for (const r of allocRes.rows) {
    if (r.movement_id && !isClpCurrency(r.mov_currency)) continue;
    if (isRefundAllocationKind(r.allocation_kind, r.resolution_type)) {
      oblsWithRefunds.add(r.obligation_id);
    }
    const list = allocRowsByObl.get(r.obligation_id) ?? [];
    list.push(r);
    allocRowsByObl.set(r.obligation_id, list);
  }

  if (oblsWithRefunds.size === 0) {
    return empty();
  }

  const evParams: unknown[] = [[...oblsWithRefunds]];
  const evWhere = [
    `kind = 'bank_tx'`,
    `obligation_id = ANY($1::uuid[])`,
    `COALESCE(payload->>'direction', 'outflow') = 'outflow'`,
    `COALESCE(payload->>'reversed', 'false') <> 'true'`,
    `(payload->>'amountClp') ~ '^[0-9]+$'`,
  ];
  if (options.cutoff) {
    evParams.push(options.cutoff);
    evWhere.push(`recorded_at <= $${evParams.length}`);
  }
  const evRes = await client.query<{
    id: string;
    obligation_id: string;
    payload: BankTxEvidencePayload;
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, obligation_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE ${evWhere.join(' AND ')}
      ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
    evParams,
  );

  const evRowsByObl = new Map<string, typeof evRes.rows>();
  for (const ev of evRes.rows) {
    const list = evRowsByObl.get(ev.obligation_id) ?? [];
    list.push(ev);
    evRowsByObl.set(ev.obligation_id, list);
  }

  const refundedByObligation = new Map<string, number>();
  const reversedAmountByEvidenceId = new Map<string, number>();

  for (const oblId of oblsWithRefunds) {
    const oblAllocRows = allocRowsByObl.get(oblId) ?? [];
    const oblEvRows = evRowsByObl.get(oblId) ?? [];

    const movementsById = new Map<
      string,
      {
        id: string;
        fitId: string;
        accountKey: string | null;
        currency: string | null;
        rawHash: string | null;
        occurrenceIndex: number | null;
        postedAt: Date | null;
        direction: 'outflow' | 'inflow' | null;
        amountClp: number | null;
        counterpartyRut: string | null;
        description: string | null;
        referenceFolio: string | null;
      }
    >();
    const oblAllocRecords: PersistedAllocationRecord[] = [];
    const effectiveAtByAllocId = new Map<string, Date>();

    for (const r of oblAllocRows) {
      if (r.movement_id) {
        movementsById.set(r.movement_id, {
          id: r.movement_id,
          fitId: r.mov_fit_id ?? '',
          accountKey: r.mov_account_key,
          currency: r.mov_currency,
          rawHash: r.mov_raw_hash,
          occurrenceIndex: r.mov_occurrence_index,
          postedAt: r.mov_posted_at,
          direction: r.mov_direction,
          amountClp: r.mov_amount_clp !== null ? Number(r.mov_amount_clp) : null,
          counterpartyRut: r.mov_counterparty_rut,
          description: r.mov_description,
          referenceFolio: r.mov_reference_folio,
        });
      }
      effectiveAtByAllocId.set(r.id, r.effective_at);
      oblAllocRecords.push({
        id: r.id,
        movementId: r.movement_id,
        obligationId: r.obligation_id,
        batchId: r.batch_id,
        allocationKind: r.allocation_kind,
        matchRule: 'unique_exact_net_amount_and_rut',
        allocatedAmountClp: Number(r.allocated_amount_clp),
        candidateObligationIds: [r.obligation_id],
        ambiguityReason: null,
        resolutionType: r.resolution_type,
        causeCode: '',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        recordedAt: r.recorded_at,
      });
    }

    const combined = buildCombinedLegacyEvidenceProjection(
      oblAllocRecords,
      movementsById,
      oblEvRows,
    );

    const oblAllocs = [
      ...oblAllocRecords.map((a) => ({
        id: a.id,
        movementId: a.movementId,
        batchId: a.batchId,
        allocationKind: a.allocationKind,
        resolutionType: a.resolutionType,
        allocatedAmountClp: a.allocatedAmountClp,
        recordedAt: a.recordedAt,
        effectiveAt: effectiveAtByAllocId.get(a.id) ?? a.recordedAt,
      })),
      ...combined.legacyOpeningAllocations.map((a) => ({
        id: a.id,
        movementId: null,
        batchId: null,
        allocationKind: a.allocationKind,
        resolutionType: a.resolutionType,
        allocatedAmountClp: a.allocatedAmountClp,
        recordedAt: a.recordedAt,
        effectiveAt: combined.legacyPostedAtById.get(a.id) ?? a.recordedAt,
      })),
    ];

    const eff = computeEffectiveAllocationTotals(oblAllocs);
    if (eff.refundedClp > 0) {
      refundedByObligation.set(oblId, eff.refundedClp);
    }
    for (const [allocId, reversedClp] of Object.entries(eff.reversedAmountByAllocationId)) {
      if (reversedClp <= 0) continue;
      const evId = combined.evidenceIdByAllocId.get(allocId);
      if (evId) {
        reversedAmountByEvidenceId.set(
          evId,
          (reversedAmountByEvidenceId.get(evId) ?? 0) + reversedClp,
        );
      }
    }
  }

  return { refundedByObligation, reversedAmountByEvidenceId };
}

/**
 * Loads effective confirmed refund/rejection offsets per obligation inside an active
 * tenant-scoped transaction (delegates to `loadEffectiveRefundAttributionInTx`).
 */
export async function loadEffectiveRefundOffsetsInTx(
  client: pg.PoolClient,
  options: { cutoff?: Date | undefined; obligationIds?: readonly string[] | undefined } = {},
): Promise<Map<string, number>> {
  const { refundedByObligation } = await loadEffectiveRefundAttributionInTx(client, options);
  return refundedByObligation;
}

/**
 * Loads the set of obligation IDs that have >= 2 verified CLP payments across
 * `reconciliation_allocations` plus deduplicated legacy `evidence` (`kind = 'bank_tx'`)
 * outflows (with at least 1 CLP row in `reconciliation_allocations`), used to distinguish
 * legitimate partial installments (e.g. 40k legacy + 60k new settling a 100k invoice)
 * from genuine duplicate payments in Control #2.
 */
export async function loadInstallmentBackedObligationIdsInTx(
  client: pg.PoolClient,
  options: { cutoff?: Date | undefined; obligationIds?: readonly string[] | undefined } = {},
): Promise<Set<string>> {
  const filterIds =
    options.obligationIds !== undefined ? Array.from(new Set(options.obligationIds)) : null;
  if (filterIds !== null && filterIds.length === 0) return new Set();

  const params: unknown[] = [];
  const where = [
    'ra.obligation_id IS NOT NULL',
    `(ra.allocation_kind IN ('payment_match', 'grouped_payment_split') OR (ra.allocation_kind = 'human_resolution' AND (ra.resolution_type = 'assign_obligations' OR (ra.resolution_type = 'assign_advance' AND ra.allocated_amount_clp > 0))))`,
  ];
  if (filterIds !== null) {
    params.push(filterIds);
    where.push(`ra.obligation_id = ANY($${params.length}::uuid[])`);
  }
  if (options.cutoff) {
    params.push(options.cutoff);
    const cutoffParam = `$${params.length}`;
    where.push(`ra.recorded_at <= ${cutoffParam}`);
    where.push(
      `(ra.movement_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM bank_payment_reviews r
         WHERE r.tenant_id = ra.tenant_id
           AND r.legal_entity_id = ra.legal_entity_id
           AND r.movement_id = ra.movement_id
           AND r.recorded_at <= ${cutoffParam}
           AND (ra.review_seq IS NULL OR r.seq > ra.review_seq)
      ))`,
    );
    where.push(
      `NOT EXISTS (
        SELECT 1 FROM reconciliation_allocations s
         WHERE s.tenant_id = ra.tenant_id
           AND s.legal_entity_id = ra.legal_entity_id
           AND s.supersedes_allocation_id = ra.id
           AND s.recorded_at <= ${cutoffParam}
      )`,
    );
  } else {
    where.push(
      `(ra.movement_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM bank_payment_reviews r
         WHERE r.tenant_id = ra.tenant_id
           AND r.legal_entity_id = ra.legal_entity_id
           AND r.movement_id = ra.movement_id
           AND (ra.review_seq IS NULL OR r.seq > ra.review_seq)
      ))`,
    );
    where.push(
      `NOT EXISTS (
        SELECT 1 FROM reconciliation_allocations s
         WHERE s.tenant_id = ra.tenant_id
           AND s.legal_entity_id = ra.legal_entity_id
           AND s.supersedes_allocation_id = ra.id
      )`,
    );
  }

  const res = await client.query<{
    obligation_id: string;
    movement_id: string | null;
    allocated_amount_clp: string;
    mov_account_key: string | null;
    mov_currency: string | null;
    mov_fit_id: string | null;
    mov_raw_hash: string | null;
    mov_occurrence_index: number | null;
    mov_posted_at: Date | null;
    mov_direction: 'outflow' | 'inflow' | null;
    mov_counterparty_rut: string | null;
    mov_description: string | null;
    mov_reference_folio: string | null;
  }>(
    `SELECT ra.obligation_id,
            ra.movement_id,
            ra.allocated_amount_clp,
            m.account_key AS mov_account_key,
            m.currency AS mov_currency,
            m.fit_id AS mov_fit_id,
            m.raw_hash AS mov_raw_hash,
            m.occurrence_index AS mov_occurrence_index,
            m.posted_at AS mov_posted_at,
            m.direction AS mov_direction,
            m.counterparty_rut AS mov_counterparty_rut,
            m.description AS mov_description,
            m.reference_folio AS mov_reference_folio
       FROM reconciliation_allocations ra
       LEFT JOIN bank_statement_movements m
         ON m.tenant_id = ra.tenant_id
        AND m.legal_entity_id = ra.legal_entity_id
        AND m.id = ra.movement_id
      WHERE ${where.join(' AND ')}`,
    params,
  );

  const rowsByObl = new Map<string, typeof res.rows>();
  for (const r of res.rows) {
    if (r.movement_id && !isClpCurrency(r.mov_currency)) continue;
    const list = rowsByObl.get(r.obligation_id) ?? [];
    list.push(r);
    rowsByObl.set(r.obligation_id, list);
  }

  const backed = new Set<string>();
  const singleAllocOblIds: string[] = [];
  for (const [oblId, rows] of rowsByObl.entries()) {
    if (rows.length >= 2) {
      backed.add(oblId);
    } else if (rows.length === 1) {
      singleAllocOblIds.push(oblId);
    }
  }

  if (singleAllocOblIds.length === 0) {
    return backed;
  }

  const evParams: unknown[] = [singleAllocOblIds];
  const evWhere = [
    `kind = 'bank_tx'`,
    `obligation_id = ANY($1::uuid[])`,
    `COALESCE(payload->>'direction', 'outflow') = 'outflow'`,
    `COALESCE(payload->>'reversed', 'false') <> 'true'`,
    `(payload->>'amountClp') ~ '^[0-9]+$'`,
  ];
  if (options.cutoff) {
    evParams.push(options.cutoff);
    evWhere.push(`recorded_at <= $${evParams.length}`);
  }
  const evRes = await client.query<{
    id: string;
    obligation_id: string;
    payload: BankTxEvidencePayload;
    effective_at: Date;
  }>(
    `SELECT id, obligation_id, payload, effective_at
       FROM evidence
      WHERE ${evWhere.join(' AND ')}`,
    evParams,
  );

  for (const ev of evRes.rows) {
    if (backed.has(ev.obligation_id)) continue;
    const allocRow = rowsByObl.get(ev.obligation_id)?.[0];
    if (!allocRow) continue;

    const matched = matchMovementIdentityToEvidence(
      {
        id: allocRow.movement_id,
        fitId: allocRow.mov_fit_id,
        accountKey: allocRow.mov_account_key,
        currency: allocRow.mov_currency,
        rawHash: allocRow.mov_raw_hash,
        occurrenceIndex: allocRow.mov_occurrence_index,
        postedAt: allocRow.mov_posted_at,
        direction: allocRow.mov_direction ?? 'outflow',
        expectedAmountClp: Number(allocRow.allocated_amount_clp),
        counterpartyRut: allocRow.mov_counterparty_rut,
        description: allocRow.mov_description,
        referenceFolio: allocRow.mov_reference_folio,
      },
      [ev],
    );
    if (!matched) {
      backed.add(ev.obligation_id);
    }
  }

  return backed;
}

/**
 * Tracks each projected `BankTransactionInput`'s original pre-refund debit amount so
 * `coalesceVerifiedInstallmentOutflows` always determines duplicate-transfer identity from
 * original bank debits (e.g., distinct 60k + 40k installments where a 20k partial refund
 * reduces 60k -> 40k are NOT falsely treated as duplicate 40k/40k debits, while genuine
 * duplicate 60k + 60k debits remain uncoalesced even after a 20k partial refund).
 */
const originalDebitAmountByProjectedTx = new WeakMap<BankTransactionInput, number>();

/**
 * Coalesces legitimate partial installment outflows (backed by `reconciliation_allocations`)
 * into a single aggregate `BankTransactionInput` per obligation before Control #2 evaluation
 * ONLY when ALL safety conditions hold.
 */
export function coalesceVerifiedInstallmentOutflows(
  inputs: readonly BankTransactionInput[],
  netPayableByObligation: ReadonlyMap<string, number>,
  installmentBackedOblIds: ReadonlySet<string>,
  duplicateWindowDays = 7,
  originalAmountById?: ReadonlyMap<string, number>,
): BankTransactionInput[] {
  if (installmentBackedOblIds.size === 0) return [...inputs];

  const groupedByObl = new Map<string, BankTransactionInput[]>();
  for (const tx of inputs) {
    if (
      tx.direction === 'outflow' &&
      !tx.reversed &&
      tx.matchedObligationId &&
      installmentBackedOblIds.has(tx.matchedObligationId)
    ) {
      const list = groupedByObl.get(tx.matchedObligationId) ?? [];
      list.push(tx);
      groupedByObl.set(tx.matchedObligationId, list);
    }
  }

  const windowMs = duplicateWindowDays * 24 * 60 * 60 * 1000;
  const coalescedByObl = new Map<string, BankTransactionInput>();
  for (const [oblId, txs] of groupedByObl.entries()) {
    if (txs.length < 2) continue;
    const netPayable = netPayableByObligation.get(oblId);
    if (netPayable === undefined || netPayable <= 0) continue;

    const totalPaid = txs.reduce((s, t) => s + t.amountClp, 0);
    if (totalPaid > netPayable) continue;
    if (txs.some((t) => t.amountClp <= 0 || t.amountClp >= netPayable)) continue;

    let hasPotentialDuplicatePair = false;
    for (let i = 0; i < txs.length && !hasPotentialDuplicatePair; i += 1) {
      for (let j = i + 1; j < txs.length; j += 1) {
        const a = txs[i]!;
        const b = txs[j]!;
        const origAmountA =
          originalAmountById?.get(a.id) ?? originalDebitAmountByProjectedTx.get(a) ?? a.amountClp;
        const origAmountB =
          originalAmountById?.get(b.id) ?? originalDebitAmountByProjectedTx.get(b) ?? b.amountClp;
        if (origAmountA !== origAmountB) continue;
        const rutA = a.counterpartyRut ? normalizeRutComparable(a.counterpartyRut) : null;
        const rutB = b.counterpartyRut ? normalizeRutComparable(b.counterpartyRut) : null;
        if (
          rutA &&
          rutB &&
          rutA === rutB &&
          Math.abs(a.postedAt.getTime() - b.postedAt.getTime()) <= windowMs
        ) {
          hasPotentialDuplicatePair = true;
          break;
        }
      }
    }
    if (hasPotentialDuplicatePair) continue;

    const sorted = [...txs].sort(
      (a, b) => a.postedAt.getTime() - b.postedAt.getTime() || a.id.localeCompare(b.id),
    );
    const latest = sorted[sorted.length - 1]!;
    coalescedByObl.set(oblId, {
      ...latest,
      amountClp: totalPaid,
    });
  }

  if (coalescedByObl.size === 0) return [...inputs];

  const emittedObls = new Set<string>();
  const result: BankTransactionInput[] = [];
  for (const tx of inputs) {
    if (
      tx.direction === 'outflow' &&
      !tx.reversed &&
      tx.matchedObligationId &&
      coalescedByObl.has(tx.matchedObligationId)
    ) {
      if (!emittedObls.has(tx.matchedObligationId)) {
        emittedObls.add(tx.matchedObligationId);
        result.push(coalescedByObl.get(tx.matchedObligationId)!);
      }
      continue;
    }
    result.push(tx);
  }
  return result;
}

/**
 * Applies movement-specific confirmed refund/rejection attribution onto immutable
 * `bank_tx` evidence inputs in-memory without mutating the ledger.
 */
export function applyConfirmedRefundOffsetsToBankTxInputs(
  inputs: readonly BankTransactionInput[],
  refundAttribution:
    | Pick<EffectiveRefundAttribution, 'reversedAmountByEvidenceId'>
    | ReadonlyMap<string, number>,
): BankTransactionInput[] {
  if ('reversedAmountByEvidenceId' in refundAttribution) {
    const { reversedAmountByEvidenceId } = refundAttribution;
    if (reversedAmountByEvidenceId.size === 0) return [...inputs];
    return inputs.map((tx) => {
      if (tx.direction !== 'outflow' || tx.reversed) return tx;
      const rev = reversedAmountByEvidenceId.get(tx.id) ?? 0;
      if (rev <= 0) return tx;
      if (rev >= tx.amountClp) return { ...tx, reversed: true };
      const projected: BankTransactionInput = { ...tx, amountClp: tx.amountClp - rev };
      originalDebitAmountByProjectedTx.set(
        projected,
        originalDebitAmountByProjectedTx.get(tx) ?? tx.amountClp,
      );
      return projected;
    });
  }

  if (refundAttribution.size === 0) return [...inputs];
  const remainingRefundByObl = new Map(refundAttribution);
  const result = [...inputs];
  const orderedIndices = inputs
    .map((tx, idx) => ({ tx, idx }))
    .filter(
      ({ tx }) => tx.direction === 'outflow' && !tx.reversed && Boolean(tx.matchedObligationId),
    )
    .sort(
      (a, b) =>
        a.tx.postedAt.getTime() - b.tx.postedAt.getTime() || a.tx.id.localeCompare(b.tx.id),
    );

  for (const { tx, idx } of orderedIndices) {
    const oblId = tx.matchedObligationId!;
    const refAvail = remainingRefundByObl.get(oblId) ?? 0;
    if (refAvail <= 0) continue;
    if (refAvail >= tx.amountClp) {
      remainingRefundByObl.set(oblId, refAvail - tx.amountClp);
      result[idx] = { ...tx, reversed: true };
    } else {
      remainingRefundByObl.set(oblId, 0);
      const projected: BankTransactionInput = { ...tx, amountClp: tx.amountClp - refAvail };
      originalDebitAmountByProjectedTx.set(
        projected,
        originalDebitAmountByProjectedTx.get(tx) ?? tx.amountClp,
      );
      result[idx] = projected;
    }
  }
  return result;
}

/**
 * Canonical projection step converting raw `bank_tx` evidence inputs into effective
 * Control #2 inputs with confirmed refund/rejection offsets and verified installment
 * coalescing applied consistently across legacy and batch ingestion paths.
 */
export async function projectEffectiveBankTxInputsInTx(
  client: pg.PoolClient,
  rawBankTxInputs: readonly BankTransactionInput[],
  netPayableByObligation: ReadonlyMap<string, number>,
  options: { cutoff?: Date | undefined; obligationIds?: readonly string[] | undefined } = {},
): Promise<{
  effectiveBankTxInputs: BankTransactionInput[];
  refundAttribution: EffectiveRefundAttribution;
  installmentBackedOblIds: Set<string>;
}> {
  const refundAttribution = await loadEffectiveRefundAttributionInTx(client, options);
  const installmentBackedOblIds = await loadInstallmentBackedObligationIdsInTx(client, options);
  const effectiveBankTxInputs = coalesceVerifiedInstallmentOutflows(
    applyConfirmedRefundOffsetsToBankTxInputs(rawBankTxInputs, refundAttribution),
    netPayableByObligation,
    installmentBackedOblIds,
  );
  return { effectiveBankTxInputs, refundAttribution, installmentBackedOblIds };
}

/**
 * Persists an immutable Control #2 (`cl.bank.reconciliation`) assessment + evidence links,
 * superseding stale `approve_for_payment` decisions (`superseded_by_recheck`) and
 * invalidating active approval bindings on superseding payment conflicts.
 */
export async function persistReconciliationAssessmentInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  obligation: Obligation,
  assessment: ReconciliationAssessment,
  validSnapshotIds: ReadonlySet<string>,
  validEvidenceIds: ReadonlySet<string>,
  options: {
    actorId?: string | undefined;
    reasonPrefix?: string | undefined;
  } = {},
): Promise<PersistedReconciliationAssessment> {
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

  for (const snapId of assessment.snapshotIds) {
    if (!validSnapshotIds.has(snapId)) continue;
    await client.query(
      `INSERT INTO assessment_evidence
        (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
       VALUES ($1, $2, $3, $4, NULL)`,
      [scope.tenantId, scope.legalEntityId, assessmentId, snapId],
    );
  }

  for (const evId of assessment.evidenceIds) {
    if (!validEvidenceIds.has(evId)) continue;
    await client.query(
      `INSERT INTO assessment_evidence
        (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
       VALUES ($1, $2, $3, NULL, $4)`,
      [scope.tenantId, scope.legalEntityId, assessmentId, evId],
    );
  }

  if (
    assessment.result === 'exception' &&
    SUPERSEDING_RECONCILIATION_REASON_CODES.has(assessment.reasonCode)
  ) {
    const reasonPrefix = options.reasonPrefix ?? 'Superseded by reconciliation recheck';
    for (const invalidatedDecisionId of assessment.invalidatesPriorDecisionIds) {
      await client.query(
        `INSERT INTO decision_events
          (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
         VALUES ($1, $2, $3, $4, 'superseded_by_recheck', $5, $6, $7)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          crypto.randomUUID(),
          invalidatedDecisionId,
          assessmentId,
          `${reasonPrefix} (${assessment.reasonCode})`,
          now,
        ],
      );
    }
    await invalidateActiveApprovalBindingsInTx(client, scope, {
      obligationId: obligation.id,
      reasonCode: assessment.reasonCode,
      changeCodes: ['EVIDENCE_CHANGED'],
      causedByAssessmentId: assessmentId,
      actorId: options.actorId ?? 'system:reconciliation',
      now,
    });
  }

  return {
    id: assessmentId,
    obligationId: obligation.id,
    folio: obligation.folio,
    assessment,
    recordedAt: now,
  };
}

/**
 * Re-evaluates Control #2 (`cl.bank.reconciliation`) for a specific set of obligations
 * inside the caller's serialized transaction using the canonical CLP snapshot aggregation,
 * combined legacy+batch refund/installment projection, and assessment persistence helpers.
 */
export async function reevaluateControl2ForObligationsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  affectedObligationIds: readonly string[],
  actorId: string,
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(affectedObligationIds)).sort();
  if (uniqueIds.length === 0) return [];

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
      WHERE id = ANY($1::uuid[])
      ORDER BY id ASC`,
    [uniqueIds],
  );
  if (oblRes.rows.length === 0) return [];

  const cnRes = await client.query<{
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
    `SELECT ol.from_obligation_id, ol.to_obligation_id, ol.recorded_at AS link_recorded_at,
            cn.folio AS cn_folio, cn.issuer_rut AS cn_issuer_rut, cn.amount_clp AS cn_amount_clp,
            cn.issued_at AS cn_issued_at, cn.effective_at AS cn_effective_at, cn.recorded_at AS cn_recorded_at
       FROM obligation_links ol
       JOIN obligations cn
         ON cn.tenant_id = ol.tenant_id
        AND cn.legal_entity_id = ol.legal_entity_id
        AND cn.id = ol.from_obligation_id
      WHERE ol.link_type = 'credit_note'
        AND ol.to_obligation_id = ANY($1::uuid[])`,
    [uniqueIds],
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
      WHERE kind = 'sii_rpetc_cession'
        AND obligation_id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  const { snapshotsForControl2: snapshots } = await loadClpBankSnapshotsInTx(client);
  const evRes = await client.query<BankTxEvidenceRow>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'bank_tx'
        AND obligation_id = ANY($1::uuid[])
      ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
    [uniqueIds],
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
    `SELECT
        d.id, d.obligation_id, d.assessment_id, a.result AS assessment_result,
        d.action, latest_ev.status, d.recorded_at
       FROM decisions d
       JOIN assessments a
         ON a.tenant_id = d.tenant_id
        AND a.legal_entity_id = d.legal_entity_id
        AND a.id = d.assessment_id
       JOIN LATERAL (
         SELECT de.status
           FROM decision_events de
          WHERE de.tenant_id = d.tenant_id
            AND de.legal_entity_id = d.legal_entity_id
            AND de.decision_id = d.id
          ORDER BY de.recorded_at DESC, de.id DESC
          LIMIT 1
       ) latest_ev ON TRUE
      WHERE d.obligation_id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  const companyRutRes = await client.query<{ value: string }>(
    `SELECT value
       FROM tax_identifiers
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND scheme = 'CL_RUT'
        AND recorded_at <= $3
      ORDER BY recorded_at DESC, id DESC
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId, now],
  );
  const companyRut = companyRutRes.rows[0]?.value ?? null;

  const creditNotes: CreditNoteAdjustment[] = cnRes.rows.map((r) => ({
    id: r.from_obligation_id,
    obligationId: r.to_obligation_id,
    folio: r.cn_folio,
    issuerRut: r.cn_issuer_rut,
    amountClp: Number(r.cn_amount_clp),
    issuedAt: r.cn_issued_at,
    effectiveAt: r.cn_effective_at,
    recordedAt:
      r.link_recorded_at.getTime() >= r.cn_recorded_at.getTime()
        ? r.link_recorded_at
        : r.cn_recorded_at,
  }));

  const cessions: CessionEvidence[] = cesRes.rows.map((r) => ({
    id: r.id,
    obligationId: r.obligation_id,
    cessionaireRut: r.payload.cessionaireRut,
    cessionaireName: r.payload.cessionaireName,
    effectiveAt: r.effective_at,
    recordedAt: r.recorded_at,
    sourceSnapshotId: r.source_snapshot_id,
  }));

  const cnTotalByObl = new Map<string, number>();
  for (const cn of creditNotes) {
    cnTotalByObl.set(cn.obligationId, (cnTotalByObl.get(cn.obligationId) ?? 0) + cn.amountClp);
  }
  const netPayableByObl = new Map<string, number>();
  for (const row of oblRes.rows) {
    netPayableByObl.set(
      row.id,
      Math.max(0, Number(row.amount_clp) - (cnTotalByObl.get(row.id) ?? 0)),
    );
  }

  const { effectiveBankTxInputs } = await projectEffectiveBankTxInputsInTx(
    client,
    evRes.rows.map(mapBankTxEvidenceToInput),
    netPayableByObl,
    { obligationIds: uniqueIds },
  );

  const validSnapshotIds = new Set([
    ...snapshots.map((s) => s.id),
    ...evRes.rows.map((e) => e.source_snapshot_id),
    ...cesRes.rows.map((c) => c.source_snapshot_id),
  ]);
  const validEvidenceIds = new Set([
    ...evRes.rows.map((e) => e.id),
    ...cesRes.rows.map((c) => c.id),
  ]);

  const priorByObl = new Map<string, PriorDecision[]>();
  for (const d of decRes.rows) {
    const list = priorByObl.get(d.obligation_id) ?? [];
    list.push({
      id: d.id,
      assessmentId: d.assessment_id,
      assessmentResult: d.assessment_result,
      action: d.action,
      status: d.status,
      recordedAt: d.recorded_at,
    });
    priorByObl.set(d.obligation_id, list);
  }

  const reevaluated: string[] = [];
  for (const row of oblRes.rows) {
    const obligation: Obligation = {
      id: row.id,
      issuerRut: row.issuer_rut,
      folio: row.folio,
      documentType: row.document_type,
      amountClp: Number(row.amount_clp),
      issuedAt: row.issued_at,
      effectiveAt: row.effective_at,
      recordedAt: row.recorded_at,
    };

    const assessment = evaluateReconciliationControl({
      companyRut,
      obligation,
      asOfRecordedAt: now,
      evaluatedAt: now,
      snapshots,
      bankTransactions: effectiveBankTxInputs,
      creditNotes,
      cessions,
      priorDecisions: priorByObl.get(obligation.id) ?? [],
    });

    await persistReconciliationAssessmentInTx(
      client,
      scope,
      now,
      obligation,
      assessment,
      validSnapshotIds,
      validEvidenceIds,
      {
        actorId,
        reasonPrefix: 'Auto-superseded by batch reconciliation control',
      },
    );

    reevaluated.push(obligation.id);
  }

  return reevaluated;
}
