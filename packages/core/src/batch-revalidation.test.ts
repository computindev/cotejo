import { describe, expect, it } from 'vitest';
import {
  buildPostExportAlertPayload,
  buildReplacementBatchProposal,
  computeBatchRevisionId,
  computeEntityReviewRevisionId,
  computeExportReceiptDigest,
  EXPORT_RECEIPT_DISCLAIMER_ES,
  type BatchRevisionMember,
} from './batch-revalidation.js';

const NOW = new Date('2026-12-28T14:07:00.000Z');
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const ENTITY_ID = '22222222-2222-4222-8222-222222222222';
const ENTITY_RUT = '77.111.222-3';

function member(idx: number, amountClp: number, overrides: Partial<BatchRevisionMember> = {}): BatchRevisionMember {
  const hex = idx.toString(16).padStart(12, '0');
  return {
    obligationId: `00000000-0000-4000-8000-${hex}`,
    documentType: 'dte_33',
    netPayableClp: amountClp,
    cessionAssessmentId: `10000000-0000-4000-8000-${hex}`,
    cessionCleanValidUntil: new Date('2026-12-29T12:00:00.000Z'),
    latestDecisionId: `20000000-0000-4000-8000-${hex}`,
    latestDecisionStatus: 'active',
    readinessState: 'lista',
    ...overrides,
  };
}

describe('Full batch export revalidation & receipts (@cotejo/core)', () => {
  it('computes deterministic batch and entity revision IDs independent of input order and sensitive to any material change', () => {
    const m1 = member(1, 550_000);
    const m2 = member(2, 1_250_000);
    const revA = computeBatchRevisionId({
      tenantId: TENANT_ID,
      legalEntityId: ENTITY_ID,
      entityRut: ENTITY_RUT,
      members: [m1, m2],
    });
    const revB = computeBatchRevisionId({
      tenantId: TENANT_ID,
      legalEntityId: ENTITY_ID,
      entityRut: '77111222-3',
      members: [m2, m1],
    });
    expect(revA).toMatch(/^batch_[0-9a-f]{64}$/);
    expect(revA).toBe(revB);

    // Changing any member amount or assessment produces a distinct revision ID
    const revChanged = computeBatchRevisionId({
      tenantId: TENANT_ID,
      legalEntityId: ENTITY_ID,
      entityRut: ENTITY_RUT,
      members: [m1, { ...m2, netPayableClp: 1_200_000 }],
    });
    expect(revChanged).not.toBe(revA);

    const entRev = computeEntityReviewRevisionId({
      tenantId: TENANT_ID,
      legalEntityId: ENTITY_ID,
      entityRut: ENTITY_RUT,
      members: [m1, m2],
    });
    expect(entRev).toMatch(/^ent_[0-9a-f]{64}$/);
  });

  it('builds a distinct 30-document ($17.150.000) replacement proposal requiring fresh approval when 1 of 31 is ceded', () => {
    const thirty = [
      ...Array.from({ length: 29 }, (_, i) => member(i + 1, 550_000)),
      member(30, 1_200_000),
    ];
    const ceded = member(31, 1_250_000, { readinessState: 'cedida' });
    const all31 = [...thirty, ceded];

    const prevRev = computeBatchRevisionId({
      tenantId: TENANT_ID,
      legalEntityId: ENTITY_ID,
      entityRut: ENTITY_RUT,
      members: all31,
    });

    const proposal = buildReplacementBatchProposal({
      tenantId: TENANT_ID,
      legalEntityId: ENTITY_ID,
      entityRut: ENTITY_RUT,
      bankFormat: 'cl_standard_csv_v1',
      previousBatchRevisionId: prevRev,
      requestedMembers: all31,
      blockedObligationIds: new Set([ceded.obligationId]),
    });

    expect(proposal).not.toBeNull();
    expect(proposal!.rowCount).toBe(30);
    expect(proposal!.totalAmountClp).toBe(17_150_000);
    expect(proposal!.excludedObligationIds).toEqual([ceded.obligationId]);
    expect(proposal!.proposedBatchRevisionId).not.toBe(prevRev);
    expect(proposal!.requiresNewApproval).toBe(true);
    expect(proposal!.status).toBe('pending_human_review');
  });

  it('builds an export receipt digest explicitly distinguished from bank confirmation', () => {
    const digest = computeExportReceiptDigest({
      batchId: '33333333-3333-4333-8333-333333333333',
      batchRevisionId: `batch_${'a'.repeat(64)}`,
      entityRut: ENTITY_RUT,
      policyVersion: 1,
      bankFormat: 'cl_standard_csv_v1',
      rowCount: 30,
      totalAmountClp: 17_150_000,
      csvSha256: 'b'.repeat(64),
      exportedAtIso: NOW.toISOString(),
      exportedByActorRef: 'user-owner-1',
    });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(EXPORT_RECEIPT_DISCLAIMER_ES).toContain('No constituye confirmación bancaria');
  });

  it('builds a strictly privacy-safe post-export cession alert containing zero sensitive identifiers', () => {
    const alert = buildPostExportAlertPayload({
      batchId: '44444444-4444-4444-8444-444444444444',
      affectedObligationCount: 1,
      recordedAt: NOW,
    });
    expect(alert.cannotRecallFromBank).toBe(true);
    expect(alert.reconciliationRequired).toBe(true);
    expect(alert.alertKind).toBe('POST_EXPORT_CESSION_DETECTED');

    const serialized = JSON.stringify(alert);
    // Must not contain raw batch UUID, RUTs, emails, or CLP amounts
    expect(serialized).not.toContain('44444444-4444-4444-8444-444444444444');
    expect(serialized).not.toMatch(/\b\d{1,2}\.?\d{3}\.?\d{3}-[0-9kK]\b/);
    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain('$');
  });
});
