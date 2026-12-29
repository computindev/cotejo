import { describe, expect, it } from 'vitest';
import type { AuditPack } from './api';
import { buildHistory, recordedState } from './historial';

const check = (id: string, hour: string, result: 'clean' | 'exception', reasonCode: string, controlKey = 'cl.sii.rpetc_cession') => ({
  id, controlKey, result, reasonCode, summary: '', recordedAt: `2026-12-26T${hour}:00:00.000Z`,
  cleanValidUntil: result === 'clean' ? '2026-12-27T10:00:00.000Z' : null,
});
const cession = {
  id: 'e1', kind: 'sii_rpetc_cession', sourceSnapshotId: 's1', effectiveAt: '2026-12-20T00:00:00.000Z', recordedAt: '2026-12-26T12:30:00.000Z',
  payload: { cessionaireName: 'Factoring Inventado S.A.', cessionaireRut: '96888777-2' },
};
const pack = (over: Partial<AuditPack>): AuditPack => ({
  obligation: { id: 'o', issuerRut: '76111222-8', folio: '1', documentType: 'dte_33', amountClp: 1000, issuedAt: '2026-12-01T00:00:00.000Z', recordedAt: '2026-12-26T09:00:00.000Z' },
  asOfRecordedAt: '2026-12-26T15:00:00.000Z', assessments: [], evidence: [], decisions: [], ...over,
});
const cessionTone = (p: AuditPack, at: string) => recordedState(p, Date.parse(at))[0]?.reason.tone;

describe('recordedState', () => {
  it('never keeps a clean answer after its files expire, nor over a cession on file', () => {
    const clean = [check('a1', '10', 'clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT')];
    expect(cessionTone(pack({ assessments: clean }), '2026-12-26T15:00:00.000Z')).toBe('ok');
    expect(cessionTone(pack({ assessments: clean }), '2026-12-27T10:00:01.000Z')).toBe('missing');
    expect(cessionTone(pack({ assessments: clean, evidence: [cession] }), '2026-12-26T15:00:00.000Z')).toBe('conflict');
  });

  it('says every control is unchecked when nothing was recorded', () => {
    expect(recordedState(pack({}), 0).map(({ reason }) => reason.tone)).toEqual(['missing', 'missing', 'missing', 'missing']);
  });
});

describe('buildHistory', () => {
  it('joins repeated answers and says why a decision stopped counting', () => {
    const history = buildHistory(pack({
      assessments: [
        check('a1', '10', 'clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT'),
        check('a2', '11', 'clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT'),
        check('a3', '13', 'exception', 'LATE_CESSION_DETECTED'),
      ],
      evidence: [cession],
      decisions: [{
        id: 'd1', assessmentId: 'a2', actorId: 'cfo@ejemplo.cl', action: 'approve_for_payment', rationale: 'Todo en orden', recordedAt: '2026-12-26T11:30:00.000Z',
        events: [
          { id: 'v1', status: 'active', causedByAssessmentId: null, reason: '', recordedAt: '2026-12-26T11:30:00.000Z' },
          { id: 'v2', status: 'superseded_by_recheck', causedByAssessmentId: 'a3', reason: '', recordedAt: '2026-12-26T13:00:00.001Z' },
        ],
      }],
    }));
    expect(history.map(({ id }) => id)).toEqual(['v2', 'a3', 'e1', 'd1', 'a1']);
    expect(history[0]?.detail).toBe('Cambió Cesiones: Cedida después de revisarla.');
    expect(history[2]?.detail).toContain('Factoring Inventado S.A.');
    expect(history[4]?.repeats).toBe(1);
  });

  it('shows a payment once however many checks read it', () => {
    const payment = (id: string, txId: string) => ({ ...cession, id, kind: 'bank_tx', payload: { txId, amountClp: 5000, postedAt: '2026-12-02T00:00:00.000Z' } });
    expect(buildHistory(pack({ evidence: [payment('p1', 't1'), payment('p2', 't1'), payment('p3', 't2')] }))).toHaveLength(2);
  });
});
