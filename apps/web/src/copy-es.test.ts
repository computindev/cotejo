import { describe, expect, it } from 'vitest';
import { describeBlockReason, STATE_COPY } from './copy-es';

describe('copy-es PARTIAL_PAYMENT guardrail', () => {
  it('never tells anyone to pay the balance of a partly paid invoice', () => {
    for (const text of [STATE_COPY.pago_parcial.explain, describeBlockReason('PARTIAL_PAYMENT')]) {
      expect(text).toMatch(
        /Cotejo no aprueba el saldo.*Antes de pagar la diferencia.*cartolas anteriores.*confirma con el proveedor cuánto falta.*no esté cedida/,
      );
      expect(text).not.toMatch(/págal|fuera de Cotejo/i);
    }
  });
});
