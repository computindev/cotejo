import { describe, expect, it } from 'vitest';
import {
  FOUR_FILE_CYCLES_SCHEMA_VERSION,
  loadAndVerifyFourFileCyclesBundle,
  runFourSyntheticFileCyclesOffline,
} from './index.js';

describe('Four Synthetic File Cycles — Offline Deterministic Verifier (Issue #20)', () => {
  it('verifies SHA-256 checksums of all 7 published synthetic vector files without network or credentials', () => {
    const bundle = loadAndVerifyFourFileCyclesBundle();
    expect(bundle.manifest.schemaVersion).toBe(FOUR_FILE_CYCLES_SCHEMA_VERSION);
    expect(bundle.manifest.syntheticOnly).toBe(true);
    expect(bundle.manifest.requiresExternalCredentials).toBe(false);
    expect(bundle.manifest.requiresLlmModel).toBe(false);
    expect(bundle.manifest.requiresAutomaticConnector).toBe(false);
    expect(Object.keys(bundle.rawFiles)).toHaveLength(7);
  });

  it('reproduces all 4 file-only cycles with exact totals, provenance, fail-closed blocks, and byte-identical offline determinism', () => {
    const run1 = runFourSyntheticFileCyclesOffline();
    const run2 = runFourSyntheticFileCyclesOffline();

    // Byte-for-byte deterministic when repeated offline
    expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
    expect(run1.manifestSha256Verified).toBe(true);

    // Idempotent re-import check
    expect(run1.idempotentReimport.duplicateObligationsAdded).toBe(0);
    expect(run1.idempotentReimport.duplicateBusinessEventsAdded).toBe(0);
    expect(run1.idempotentReimport.duplicatePaymentBatchesAdded).toBe(0);
    expect(run1.idempotentReimport.entityRevisionUnchanged).toBe(true);

    const [c1, c2, c3, c4] = run1.cycles;

    // Cycle 1: 34 docs ($22.320.000), 31 approved ($18.400.000) with visible provenance
    expect(c1.totalDocuments).toBe(34);
    expect(c1.totalAmountClp).toBe(22_320_000);
    expect(c1.approvedReadyCount).toBe(31);
    expect(c1.approvedReadyClp).toBe(18_400_000);
    expect(c1.exportAllowed).toBe(true);
    expect(c1.exportedCsvRowCount).toBe(31);
    expect(c1.exportedTotalClp).toBe(18_400_000);
    expect(c1.provenance).toHaveLength(3);
    expect(c1.provenance.map((p) => p.source)).toEqual(['sii_rcv', 'sii_rpetc', 'bank_feed']);

    // Cycle 2: incomplete bank statement + missing RPETC period + expired re-import ALL block the whole batch
    expect(c2.approvedReadyCount).toBe(0);
    expect(c2.approvedReadyClp).toBe(0);
    expect(c2.exportAllowed).toBe(false);
    expect(c2.exportedCsvRowCount).toBe(0);
    expect(run1.cycle2Subchecks.incompleteBankBlockedAll).toBe(true);
    expect(run1.cycle2Subchecks.incompleteBankBlocker).toBe('BANK_STATEMENT_PARTIAL');
    expect(run1.cycle2Subchecks.missingPeriodBlockedAll).toBe(true);
    expect(run1.cycle2Subchecks.missingPeriodCause).toBe('RPETC_PERIOD_NOT_COVERED');
    expect(run1.cycle2Subchecks.expiredReimportBlockedRenewal).toBe(true);
    expect(run1.cycle2Subchecks.expiredReimportCause).toBe('RPETC_SNAPSHOT_STALE');

    // Cycle 3: late cession on Folio 8041 ($1.250.000) supersedes prior approval & blocks obsolete 31-doc batch
    expect(c3.exportAllowed).toBe(false);
    expect(c3.approvedReadyCount).toBe(30);
    expect(c3.approvedReadyClp).toBe(17_150_000);
    expect(c3.readyBatchRevisionId).not.toBe(c1.readyBatchRevisionId);
    expect(run1.cycle3Subchecks.folio8041Ceded).toBe(true);
    expect(run1.cycle3Subchecks.folio8041PriorDecisionSuperseded).toBe(true);
    expect(run1.cycle3Subchecks.obsolete31BatchBlockedZeroBytes).toBe(true);
    expect(run1.cycle3Subchecks.proposedReplacementCount).toBe(30);
    expect(run1.cycle3Subchecks.proposedReplacementClp).toBe(17_150_000);
    expect(run1.cycle3Subchecks.unapprovedReplacementBlockedZeroBytes).toBe(true);

    // Cycle 4: corrected revision explicitly approved -> 30 docs for $17.150.000, Folio 8041 excluded, not bank confirmation
    expect(c4.exportAllowed).toBe(true);
    expect(c4.approvedReadyCount).toBe(30);
    expect(c4.approvedReadyClp).toBe(17_150_000);
    expect(c4.exportedCsvRowCount).toBe(30);
    expect(c4.exportedTotalClp).toBe(17_150_000);
    expect(c4.exportedCsvSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(c4.provenance).toHaveLength(3);
    expect(run1.cycle4Subchecks.isBankConfirmation).toBe(false);
    expect(run1.cycle4Subchecks.bankConfirmationStatus).toBe('not_confirmed_by_bank');
    expect(run1.cycle4Subchecks.folio8041ExcludedFromCsv).toBe(true);
  });
});
