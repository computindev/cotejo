import { describe, expect, it } from 'vitest';
import { resolveBankCoverage } from './rpetc-coverage.js';
import type { SourceSnapshot } from './types.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-12-27T15:00:00Z');
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

let seq = 0;
/** `to` is inclusive. */
function statement(from: string | null, to: string | null, extra: Partial<SourceSnapshot> = {}): SourceSnapshot {
  const downloaded = extra.effectiveAt ?? new Date(NOW.getTime() - HOUR);
  seq += 1;
  return {
    id: `b${seq}`, source: 'bank_feed', status: 'complete', effectiveAt: downloaded, recordedAt: downloaded,
    validUntil: new Date(downloaded.getTime() + DAY), accountKey: '',
    windowStart: from ? day(from) : null, windowEnd: to ? new Date(day(to).getTime() + DAY) : null, ...extra,
  };
}
const resolve = (issued: string, snapshots: SourceSnapshot[], accounts: string[] = ['']) =>
  resolveBankCoverage({ issuedAt: day(issued), snapshots, accounts, evaluatedAt: NOW });

describe('resolveBankCoverage', () => {
  it('needs every day from a week before the issue date to the newest download, across several files', () => {
    const december = statement('2026-12-01', '2026-12-27');
    expect(resolve('2026-11-10', [])).toMatchObject({ covered: false, gap: 'BANK_STATEMENT_MISSING' });
    expect(resolve('2026-11-10', [december])).toMatchObject({
      covered: false, gap: 'BANK_PERIOD_NOT_COVERED', missingFrom: '2026-11-03', missingTo: '2026-11-30',
    });
    expect(resolve('2026-11-10', [december, statement('2026-11-01', '2026-11-30')])).toEqual({
      covered: true, through: '2026-12-27', validUntil: new Date(NOW.getTime() + 23 * HOUR),
    });
  });

  it('starts seven days before the issue date, because an invoice can be paid before it is issued', () => {
    expect(resolve('2026-12-10', [statement('2026-12-10', '2026-12-27')])).toMatchObject({
      gap: 'BANK_PERIOD_NOT_COVERED', missingFrom: '2026-12-03', missingTo: '2026-12-09',
    });
    expect(resolve('2026-12-10', [statement('2026-12-03', '2026-12-27')]).covered).toBe(true);
  });

  it('uploading today proves nothing about the days after the last one covered, nor after the download', () => {
    expect(resolve('2026-11-10', [statement('2026-11-01', '2026-12-20')])).toMatchObject({
      gap: 'BANK_PERIOD_NOT_COVERED', missingFrom: '2026-12-21', missingTo: '2026-12-27',
    });
    const yesterday = new Date(NOW.getTime() - 20 * HOUR);
    expect(resolve('2026-12-27', [statement('2026-11-01', '2026-12-31', { effectiveAt: yesterday })])).toMatchObject({
      gap: 'BANK_PERIOD_NOT_COVERED', missingFrom: '2026-12-27', missingTo: '2026-12-27',
    });
  });

  it('partial, undated and expired statements cover nothing', () => {
    expect(resolve('2026-12-01', [statement('2026-11-01', '2026-12-27', { status: 'partial' })])).toMatchObject({
      gap: 'BANK_STATEMENT_INCOMPLETE',
    });
    expect(resolve('2026-12-01', [statement(null, null)])).toMatchObject({ gap: 'BANK_PERIOD_NOT_COVERED' });
    const old = new Date(NOW.getTime() - 25 * HOUR);
    expect(resolve('2026-12-01', [statement('2026-11-01', '2026-12-27', { effectiveAt: old })])).toMatchObject({
      gap: 'BANK_STATEMENT_EXPIRED',
    });
  });

  it('a current account never hides one that is behind, and an unnamed one never stands in for it', () => {
    const a = statement('2026-11-01', '2026-12-27', { accountKey: 'aa' });
    expect(resolve('2026-12-01', [a], ['aa']).covered).toBe(true);
    expect(resolve('2026-12-01', [a], ['aa', 'bb'])).toMatchObject({ covered: false, gap: 'BANK_STATEMENT_EXPIRED' });
    expect(resolve('2026-12-01', [a, statement('2026-11-01', '2026-12-27')], ['aa', 'bb', '']).covered).toBe(false);
    const behind = statement('2026-11-01', '2026-12-10', { accountKey: 'bb' });
    expect(resolve('2026-12-01', [a, behind], ['aa', 'bb'])).toMatchObject({
      gap: 'BANK_PERIOD_NOT_COVERED', missingFrom: '2026-12-11', missingTo: '2026-12-27',
    });
    const both = statement('2026-11-01', '2026-12-27', { accountKey: 'aa,bb' });
    expect(resolve('2026-12-01', [both], ['aa', 'bb']).covered).toBe(true);
  });

  it('the newest download of any account sets the last day every account must reach, and the first deadline wins', () => {
    const early = new Date(NOW.getTime() - 20 * HOUR); // the day before, in Chile
    const a = statement('2026-11-01', '2026-12-27', { accountKey: 'aa' });
    const b = statement('2026-11-01', '2026-12-27', { accountKey: 'bb', effectiveAt: early });
    expect(resolve('2026-12-01', [a, b], ['aa', 'bb'])).toMatchObject({ covered: false, missingFrom: '2026-12-27' });
    const sooner = new Date(NOW.getTime() - 5 * HOUR);
    const c = statement('2026-11-01', '2026-12-27', { accountKey: 'bb', effectiveAt: sooner });
    expect(resolve('2026-12-01', [a, c], ['aa', 'bb'])).toMatchObject({
      covered: true, validUntil: new Date(sooner.getTime() + DAY),
    });
  });

  describe('an incomplete statement voids every earlier download', () => {
    const at = (hoursAgo: number) => ({ effectiveAt: new Date(NOW.getTime() - hoursAgo * HOUR) });
    const good = (accountKey: string, hoursAgo: number) =>
      statement('2026-11-01', '2026-12-27', { accountKey, ...at(hoursAgo) });
    const partial = (extra: Partial<SourceSnapshot>, hoursAgo = 3) =>
      statement(null, null, { status: 'partial', ...at(hoursAgo), ...extra });
    const INCOMPLETE = { covered: false, gap: 'BANK_STATEMENT_INCOMPLETE' };

    it.each([
      ['case 08: declared days that leave out the invoice', { accountKey: 'aa', windowStart: day('2026-11-01'), windowEnd: day('2026-11-11') }],
      ['case 12: another account', { accountKey: 'bb' }],
      ['case 12: an account nobody stated', { accountKey: '' }],
      ['case 13: a declared period that ends before the row nobody read', { accountKey: 'aa', windowStart: day('2026-11-01'), windowEnd: day('2026-12-02') }],
      ['a failed download', { accountKey: 'aa', status: 'failed' as const }],
    ])('%s', (_name, extra) => {
      const known = [...new Set(['aa', extra.accountKey])];
      expect(resolve('2026-12-10', [good('aa', 4), partial(extra)], known)).toMatchObject(INCOMPLETE);
    });

    it('case 09b: uploading an older download again changes nothing', () => {
      const again = { ...good('aa', 4), recordedAt: new Date(NOW.getTime() - HOUR) };
      expect(resolve('2026-12-10', [partial({ accountKey: 'aa' }), again], ['aa'])).toMatchObject(INCOMPLETE);
    });

    it('a download at the same instant does not count as later', () => {
      expect(resolve('2026-12-10', [partial({ accountKey: 'aa' }), good('aa', 3)], ['aa'])).toMatchObject(INCOMPLETE);
    });

    it('ends only when EVERY account has a complete statement downloaded later', () => {
      const before = [good('aa', 5), good('bb', 5), partial({ accountKey: 'aa' })];
      expect(resolve('2026-12-10', [...before, good('aa', 2)], ['aa', 'bb'])).toMatchObject(INCOMPLETE);
      expect(resolve('2026-12-10', [...before, good('aa', 2), good('bb', 1)], ['aa', 'bb']).covered).toBe(true);
    });

    it('says which days are left when the later statement is too short', () => {
      const short = statement('2026-12-06', '2026-12-27', { accountKey: 'aa', ...at(2) });
      expect(resolve('2026-12-10', [good('aa', 4), partial({ accountKey: 'aa' }), short], ['aa'])).toMatchObject({
        gap: 'BANK_PERIOD_NOT_COVERED', missingFrom: '2026-12-03', missingTo: '2026-12-05',
      });
    });
  });

  it('says in plain Spanish what is missing', () => {
    const message = (snapshots: SourceSnapshot[]) => {
      const coverage = resolve('2026-12-01', snapshots);
      return coverage.covered ? '' : coverage.messageEs;
    };
    expect(message([])).toContain('Falta la cartola');
    expect(message([statement('2026-11-01', '2026-12-27', { status: 'partial' })])).toContain('incompleta o sin confirmar');
    expect(message([statement('2026-11-01', '2026-12-20')])).toContain('del 21-12-2026 al 27-12-2026');
  });

  it('ignores statements recorded or downloaded after evaluatedAt (bitemporal as-of)', () => {
    const dec27Complete = statement('2026-11-01', '2026-12-27', {
      accountKey: 'aa',
      effectiveAt: new Date('2026-12-27T14:00:00Z'),
      recordedAt: new Date('2026-12-27T14:00:00Z'),
    });
    const dec28Partial = statement(null, null, {
      status: 'partial',
      accountKey: 'bb',
      effectiveAt: new Date('2026-12-28T10:00:00Z'),
      recordedAt: new Date('2026-12-28T10:00:00Z'),
    });
    // Historical evaluation at Dec 27 must not be retroactively invalidated or see future accounts/throughMs.
    expect(
      resolveBankCoverage({
        issuedAt: day('2026-12-01'),
        snapshots: [dec27Complete, dec28Partial],
        accounts: ['aa'],
        evaluatedAt: NOW,
      }),
    ).toEqual({
      covered: true,
      through: '2026-12-27',
      validUntil: new Date('2026-12-28T14:00:00Z'),
    });
    // Evaluating on Dec 28 sees the partial upload and reports BANK_STATEMENT_INCOMPLETE.
    expect(
      resolveBankCoverage({
        issuedAt: day('2026-12-01'),
        snapshots: [dec27Complete, dec28Partial],
        accounts: ['aa'],
        evaluatedAt: new Date('2026-12-28T12:00:00Z'),
      }),
    ).toMatchObject({ covered: false, gap: 'BANK_STATEMENT_INCOMPLETE' });
  });
});
