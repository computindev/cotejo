import { describe, expect, it } from 'vitest';
import {
  GuidedReviewSnapshotSchema,
  INITIAL_DEMO_FILES_STATE,
  evaluateGuidedDemoDossier,
  sortGuidedObligations,
  stateForPresetScenario,
} from './guided-review-contract';

describe('Mobile guided review contract double (Issue #15)', () => {
  it('never presents uncertain or missing-evidence amounts as verified/available and pinpoints exact missing file segments', () => {
    const initial = evaluateGuidedDemoDossier(INITIAL_DEMO_FILES_STATE);

    expect(initial.totals.verifiedForReviewClp).toBe(0);
    expect(initial.trustValidUntil).toBeNull();
    expect(initial.connectorState).toBe('off_file_flow');
    expect(initial.managedFlow).toBe(true);
    expect(initial.bindingDecisionsEnabled).toBe(false);

    const rcv = initial.sources.find((s) => s.source === 'sii_rcv');
    const rpetc = initial.sources.find((s) => s.source === 'sii_rpetc');
    const bank = initial.sources.find((s) => s.source === 'bank_feed');
    expect(rcv?.missingSegment).toContain('01/11/2026 al 30/11/2026');
    expect(rpetc?.missingSegment).toContain('01/10/2026 al 01/12/2026');
    expect(bank?.missingSegment).toContain('26/11/2026 al 01/12/2026');

    // Every item must carry source, version, owner, and concrete next step.
    for (const item of initial.items) {
      expect(item.sourceLabel.length).toBeGreaterThan(0);
      expect(item.revisionId).toBe('rev-2026-12-01.1');
      expect(item.ownerRole.length).toBeGreaterThan(0);
      expect(item.nextStep.length).toBeGreaterThan(0);
      expect(item.bucket).not.toBe('verified_for_review');
    }
  });

  it('orders obligations by risk (exception -> uncertain -> verified), amount at risk, and expiry, and keeps uncertain amounts separate', () => {
    const loaded = evaluateGuidedDemoDossier(stateForPresetScenario('all_files_loaded'));

    expect(loaded.totals.blockedExceptionClp).toBe(6_990_000);
    expect(loaded.totals.uncertainAmountClp).toBe(1_680_000);
    expect(loaded.totals.verifiedForReviewClp).toBe(4_170_000);
    expect(loaded.trustValidUntil).toBe('2026-12-02T11:50:00.000Z');
    expect(loaded.topChangeNotice).not.toBeNull();

    // Default risk_priority order: 5101 (blocked $4.85M) -> 5102 (blocked $2.14M) -> 5103 (uncertain $1.68M) -> verified 5104, 5105.
    expect(loaded.items.map((i) => i.folio)).toEqual(['5101', '5102', '5103', '5104', '5105']);

    // Amount-at-risk ordering places highest risk first.
    const byAmount = sortGuidedObligations(loaded.items, 'amount_desc');
    expect(byAmount[0]?.folio).toBe('5101');
    expect(byAmount[1]?.folio).toBe('5102');
    expect(byAmount[2]?.folio).toBe('5103');
  });

  it('explains before and after when a late RPETC cession invalidates a previously verified invoice', () => {
    const afterCession = evaluateGuidedDemoDossier(stateForPresetScenario('late_cession_change'));

    expect(afterCession.totals.verifiedForReviewClp).toBe(920_000);
    expect(afterCession.totals.blockedExceptionClp).toBe(10_240_000);
    const f5104 = afterCession.items.find((i) => i.folio === '5104');
    expect(f5104?.bucket).toBe('blocked_exception');
    expect(f5104?.changeDiff?.previousVersion).toBe('rev-2026-12-01.2');
    expect(f5104?.changeDiff?.currentVersion).toBe('rev-2026-12-01.3');
    expect(f5104?.changeDiff?.previousBucket).toBe('verified_for_review');
    expect(f5104?.changeDiff?.currentBucket).toBe('blocked_exception');
  });

  it('drops verifiedForReviewClp strictly to zero on expired RPETC evidence and refuses schema fabrication', () => {
    const expired = evaluateGuidedDemoDossier(stateForPresetScenario('expired_evidence'));

    expect(expired.totals.verifiedForReviewClp).toBe(0);
    expect(expired.trustValidUntil).toBeNull();
    const expiredRpetc = expired.sources.find((s) => s.source === 'sii_rpetc');
    expect(expiredRpetc?.status).toBe('expired');
    expect(expiredRpetc?.missingSegment).toContain('02/12 11:50 UTC');
    expect(expiredRpetc?.validUntil).toBe('2026-12-02T11:50:00.000Z');
    expect(expired.topChangeNotice?.currentVersion).toBe('rev-2026-12-02.4');

    // Schema must reject any attempt to fabricate non-zero verifiedForReviewClp when RPETC is expired.
    const forged = {
      ...expired,
      totals: { ...expired.totals, verifiedForReviewClp: 920_000 },
    };
    expect(GuidedReviewSnapshotSchema.safeParse(forged).success).toBe(false);
  });
});
