import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import type { SemaforoItem } from './cockpit-api';
import {
  CHECK_COPY,
  STATE_COPY,
  describeBlockReason,
  describeError,
  describeSource,
  explainReadiness,
} from './copy-es';

const PURCHASES = { covered: true as const, validUntil: '2026-12-28T15:00:00Z' };
const NO_PURCHASES = {
  covered: false as const,
  months: ['202612'],
  monthsEs: '12-2026',
  messageEs: 'Faltan las compras del SII de 12-2026.',
};

describe('copy-es PARTIAL_PAYMENT guardrail', () => {
  it('never tells anyone to pay the balance of a partly paid invoice', () => {
    const readiness = {
      state: 'pago_parcial',
      blockers: ['PARTIAL_PAYMENT'],
    } as SemaforoItem['readiness'];
    for (const text of [
      STATE_COPY.pago_parcial.explain,
      explainReadiness(readiness),
      describeBlockReason('PARTIAL_PAYMENT'),
      describeBlockReason('PARTIAL_PAYMENT:x'),
    ]) {
      expect(text).toMatch(
        /Cotejo no aprueba el saldo.*Antes de pagar la diferencia.*cartolas anteriores.*confirma con el proveedor cuánto falta.*no esté cedida/,
      );
      expect(text).not.toMatch(/págal|fuera de Cotejo/i);
    }
  });
});

describe('describeSource', () => {
  it('falls back to snapshot coverage when purchases/bank coverage are omitted', () => {
    const fresh = {
      status: 'complete' as const,
      effectiveAt: '',
      validUntil: '2026-12-28T15:00:00Z',
      recordedBy: null,
      fresh: true,
    };
    const status = describeSource('sii_rcv', { sii_rcv: fresh, sii_rpetc: null, bank_feed: null }, []);
    expect(status).toMatchObject({ ok: true, text: expect.stringMatching(/^al día hasta 28.12/) });
    expect(
      describeSource('bank_feed', { sii_rcv: fresh, sii_rpetc: null, bank_feed: null }, []),
    ).toEqual({ ok: false, text: 'falta subir' });
  });

  it('purchases are up to date only when no month is missing, whatever the newest file says', () => {
    const fresh = {
      status: 'complete' as const,
      effectiveAt: '',
      validUntil: '2026-12-28T15:00:00Z',
      recordedBy: null,
      fresh: true,
    };
    const status = (purchases: typeof PURCHASES | typeof NO_PURCHASES) =>
      describeSource(
        'sii_rcv',
        { sii_rcv: fresh, sii_rpetc: null, bank_feed: null, purchases },
        [],
        { covered: false, gap: '', messageEs: '' },
        null,
      );
    expect(status(NO_PURCHASES)).toEqual({ ok: false, text: 'falta 12-2026' });
    expect(status({ ...NO_PURCHASES, months: ['202611', '202612'] })).toEqual({
      ok: false,
      text: 'faltan 2 meses',
    });
    expect(status(PURCHASES)).toMatchObject({
      ok: true,
      text: expect.stringMatching(/^al día hasta 28.12/),
    });
  });

  it('says up to which day payments were checked, apart from when that check expires', () => {
    const coverage = { sii_rcv: null, sii_rpetc: null, bank_feed: null, purchases: PURCHASES };
    const { ok, text } = describeSource(
      'bank_feed',
      coverage,
      [],
      {
        covered: true,
        through: '2026-12-27',
        validUntil: '2026-12-28T15:00:00.000Z',
      },
      null,
    );
    expect(ok).toBe(true);
    expect(text).toMatch(/^pagos revisados hasta el 27-12-2026, vigente hasta 28.12/);
  });
});

describe('explainReadiness', () => {
  it('explains missing cessions cleanly even when optional coverage fields are omitted', () => {
    const readiness = {
      state: 'sin_verificar',
      blockers: ['RPETC_MISSING'],
    } as SemaforoItem['readiness'];
    expect(explainReadiness(readiness)).toBe(STATE_COPY.sin_verificar.explain);
  });

  it('names every file that is missing, and cessions only when they are', () => {
    const bankCoverage = {
      covered: false as const,
      gap: 'BANK_STATEMENT_MISSING',
      messageEs: 'Falta la cartola.',
    };
    const explain = (blockers: string[], bank: object = { covered: true }) =>
      explainReadiness({
        state: 'sin_verificar',
        blockers,
        bankCoverage: bank,
        purchasesCoverage: NO_PURCHASES,
      } as unknown as SemaforoItem['readiness']);
    expect(explain(['PURCHASES_MONTH_MISSING'])).toBe('Faltan las compras del SII de 12-2026.');
    expect(explain(['BANK_STATEMENT_MISSING', 'PURCHASES_MONTH_MISSING'], bankCoverage)).toBe(
      'Falta la cartola. Faltan las compras del SII de 12-2026.',
    );
    expect(explain(['RPETC_MISSING', 'PURCHASES_MONTH_MISSING'])).toMatch(
      /^Faltan archivos de cesiones.*Faltan las compras/,
    );
    expect(describeBlockReason('PURCHASES_MONTH_MISSING')).toContain('compras del SII');
  });

  it('names the possible payment even when a credit note also holds the invoice', () => {
    const readiness = {
      state: 'retenida',
      blockers: ['AMBIGUOUS_BANK_PAYMENT', 'UNLINKED_CREDIT_NOTE'],
    } as SemaforoItem['readiness'];
    expect(explainReadiness(readiness)).toMatch(/podría corresponder a esta factura.*Conciliación/);
  });

  it('says why the purchases hold it, and an older hold wins over a newer complete file', () => {
    const readiness = {
      state: 'retenida',
      blockers: ['PURCHASES_INCOMPLETE'],
      purchasesHold: 'Falta la nota 45.',
    } as unknown as SemaforoItem['readiness'];
    expect(explainReadiness(readiness)).toBe('Falta la nota 45.');
    expect(describeBlockReason('PURCHASES_INCOMPLETE')).toContain('nota de crédito');
    const fresh = {
      status: 'complete' as const,
      effectiveAt: '',
      validUntil: '',
      recordedBy: null,
      fresh: true,
    };
    expect(
      describeSource(
        'sii_rcv',
        { sii_rcv: fresh, sii_rpetc: null, bank_feed: null, purchases: PURCHASES },
        [],
        { covered: false, gap: '', messageEs: '' },
        'Falta',
      ),
    ).toEqual({ ok: false, text: 'incompleto' });
  });

  it('says what to do when the invoice of a credit note is not loaded', () => {
    const readiness = {
      state: 'retenida',
      blockers: ['UNLINKED_CREDIT_NOTE'],
    } as SemaforoItem['readiness'];
    for (const text of [
      explainReadiness(readiness),
      describeBlockReason('UNLINKED_CREDIT_NOTE'),
      describeError(new ApiError({ message: '', status: 409, code: 'UNLINKED_CREDIT_NOTE' })),
    ]) {
      expect(text).toContain('Si no aparece la factura, carga las compras de ese mes.');
    }
  });
});

describe('CHECK_COPY and ERROR_COPY compatibility', () => {
  it('defines labels for all 4 check states', () => {
    expect(CHECK_COPY).toEqual({
      ok: 'Revisado',
      missing: 'Falta',
      review: 'Por revisar',
      conflict: 'No pagar',
    });
  });

  it('accepts both UPLOAD_ENTITY_MISMATCH and UPLOAD_COMPANY_CHANGED and preserves main error codes', () => {
    const entityMismatch = describeError(
      new ApiError({ message: '', status: 409, code: 'UPLOAD_ENTITY_MISMATCH' }),
    );
    const companyChanged = describeError(
      new ApiError({ message: '', status: 409, code: 'UPLOAD_COMPANY_CHANGED' }),
    );
    expect(entityMismatch).toContain('Cambiaste de empresa');
    expect(companyChanged).toBe(entityMismatch);

    for (const code of [
      'ACTIVE_ENTITY_MISMATCH',
      'INVITATION_REVOKED',
      'INVITATION_EXPIRED',
      'FORBIDDEN_ENTITY_SCOPE',
      'FORBIDDEN_TARGET_ENTITY_SCOPE',
      'TEMPLATE_CONTAINS_ENTITY_DATA',
    ]) {
      expect(describeError(new ApiError({ message: '', status: 403, code }))).not.toContain(
        'Algo salió mal',
      );
    }

    for (const reason of [
      'ALREADY_SETTLED_AT_BANK_CONFIRMED',
      'POST_EXPORT_RECONCILIATION_REQUIRED',
      'BANK_STATEMENT_PARTIAL',
      'RCV_SNAPSHOT_PARTIAL',
      'NET_PAYABLE_CHANGED',
    ]) {
      expect(describeBlockReason(reason)).not.toContain('verificación de cesiones vigente');
    }
  });
});
