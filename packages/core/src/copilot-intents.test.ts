import { describe, expect, it } from 'vitest';
import {
  COPILOT_SUGGESTED_PROMPTS_ES,
  classifyCopilotIntent,
  extractFolio,
  extractRut,
  formatApprovalDigest,
  formatClpPlain,
  normalizeSpanishText,
} from './copilot-intents.js';
import { purchasesCoverageGap } from './purchases-coverage.js';
import { emptyReadinessSummary } from './payment-readiness.js';

describe('classifyCopilotIntent', () => {
  it('classifies every suggested chip to its declared intent', () => {
    for (const chip of COPILOT_SUGGESTED_PROMPTS_ES) {
      expect(classifyCopilotIntent(chip.label).kind, chip.label).toBe(chip.intent);
    }
  });

  it.each([
    ['¿Qué puedo pagar hoy?', 'payment_readiness'],
    ['¿Cuánto debo pagar esta semana?', 'payment_readiness'],
    ['Muéstrame el semáforo', 'payment_readiness'],
    ['¿Qué facturas están bloqueadas?', 'list_blocked'],
    ['¿Cuáles están cedidas a factoring?', 'list_blocked'],
    ['¿Qué me falta subir?', 'list_missing_evidence'],
    ['Facturas sin verificar', 'list_missing_evidence'],
    ['¿Qué vence hoy?', 'claim_window_urgent'],
    ['¿Cuáles están por vencer el plazo de 8 días?', 'claim_window_urgent'],
    ['¿Hay pagos duplicados?', 'duplicates_summary'],
    ['¿Pagamos algo dos veces? pago doble', 'duplicates_summary'],
    ['¿Qué ya está pagado según la cartola?', 'reconciliation_summary'],
    ['Facturas con pago parcial', 'reconciliation_summary'],
    ['¿Qué pagos tengo por revisar?', 'reconciliation_summary'],
    ['Resumen del día para WhatsApp', 'daily_digest'],
    ['Mándame el resumen diario', 'daily_digest'],
    ['ayuda', 'help_capabilities'],
    ['¿Qué puedes hacer?', 'help_capabilities'],
    ['', 'help_capabilities'],
    ['xyzzy plugh', 'unknown'],
  ] as const)('%s -> %s', (prompt, kind) => {
    expect(classifyCopilotIntent(prompt).kind).toBe(kind);
  });

  it('extracts folio and RUT for explain_obligation', () => {
    expect(classifyCopilotIntent('¿Por qué está bloqueada la factura 001234?')).toEqual({
      kind: 'explain_obligation',
      folio: '1234',
      rut: null,
      obligationId: null,
    });
    expect(classifyCopilotIntent('Explícame el folio 778 del proveedor 76.111.222-3')).toEqual({
      kind: 'explain_obligation',
      folio: '778',
      rut: '76111222-3',
      obligationId: null,
    });
  });

  it('uses the context obligation when no folio is given', () => {
    expect(classifyCopilotIntent('¿Por qué está en amarillo?', 'obl-123')).toEqual({
      kind: 'explain_obligation',
      folio: null,
      rut: null,
      obligationId: 'obl-123',
    });
  });

  it('classifies draft proposals with action + folio, never binding', () => {
    expect(classifyCopilotIntent('Preparar borrador de retención para la factura 55')).toEqual({
      kind: 'draft_decision_proposal',
      action: 'hold_payment',
      folio: '55',
      rut: null,
      obligationId: null,
    });
    expect(classifyCopilotIntent('Aprobar la factura 9001')).toMatchObject({
      kind: 'draft_decision_proposal',
      action: 'approve_for_payment',
      folio: '9001',
    });
    expect(
      classifyCopilotIntent('Prepara una propuesta para marcar como duplicada la factura 77'),
    ).toMatchObject({ kind: 'draft_decision_proposal', action: 'mark_duplicate', folio: '77' });
    expect(classifyCopilotIntent('Propón escalar esta factura', 'obl-9')).toMatchObject({
      kind: 'draft_decision_proposal',
      action: 'escalate',
      obligationId: 'obl-9',
    });
    // Asking about approved invoices is NOT a draft.
    expect(classifyCopilotIntent('¿Qué facturas aprobadas puedo pagar?').kind).toBe(
      'payment_readiness',
    );
  });
});

describe('extractors', () => {
  it('normalizes accents and punctuation', () => {
    expect(normalizeSpanishText('  ¿Qué  VENCE  hoy?  ')).toBe('que vence hoy');
  });

  it('extracts RUT without confusing it with a folio', () => {
    expect(extractRut('rut 9.876.543-k')).toBe('9876543-K');
    expect(extractRut('sin rut')).toBeNull();
    expect(extractFolio('factura de 76.111.222-3')).toBeNull();
    expect(extractFolio('folio n° 00045')).toBe('45');
    expect(extractFolio('dte 33 folio 555')).toBe('555');
  });
});

describe('formatApprovalDigest', () => {
  const COVERED = { covered: true as const, validUntil: new Date('2026-12-28T15:00:00Z') };

  it('works with plain ReadinessSummary without optional fields (backwards compatibility)', () => {
    const summary = emptyReadinessSummary();
    summary.approvedReadyCount = 1;
    summary.approvedReadyClp = 500_000;
    summary.byLight.verde = { count: 1, netClp: 500_000, outstandingClp: 500_000 };
    const digest = formatApprovalDigest(summary, { legalName: 'Alfa SpA' }, new Date('2026-12-27T15:05:00Z'));
    expect(digest.plainText).toContain('Listas para pagar: 1 factura por $500.000');
    expect(digest.plainText).not.toContain('Pagos por revisar');
  });

  it('names the months of purchases that are missing, only while an invoice needs them', () => {
    const summary = { ...emptyReadinessSummary(), blockingPaymentCount: 0, purchasesHold: null, purchasesCoverage: purchasesCoverageGap(['202612'], []) };
    const digest = () => formatApprovalDigest(summary, { legalName: 'Alfa SpA' }, new Date('2026-12-27T15:05:00Z')).plainText;
    expect(digest()).not.toContain('12-2026.');
    summary.byLight.amarillo = { count: 1, netClp: 1, outstandingClp: 1 };
    expect(digest()).toContain('Faltan las compras del SII de 12-2026.');
  });

  it('produces aggregate-only digest variants in Chilean Spanish', () => {
    const summary = emptyReadinessSummary();
    summary.totalCount = 7;
    summary.approvedReadyCount = 2;
    summary.approvedReadyClp = 1_250_000;
    summary.pendingApprovalCount = 1;
    summary.pendingApprovalClp = 300_000;
    summary.byLight.verde = { count: 3, netClp: 1_550_000, outstandingClp: 1_550_000 };
    summary.byLight.rojo = { count: 1, netClp: 990_000, outstandingClp: 990_000 };
    summary.byLight.amarillo = { count: 2, netClp: 500_000, outstandingClp: 200_000 };
    summary.byLight.gris = { count: 1, netClp: 10_000, outstandingClp: 0 };
    summary.earliestGreenValidUntil = new Date('2026-12-27T20:30:00Z');

    const digest = formatApprovalDigest(
      { ...summary, blockingPaymentCount: 0, purchasesHold: null, purchasesCoverage: COVERED },
      { legalName: 'Alfa SpA\n*bold*', rut: '76.111.222-3', appUrl: 'https://cotejo.example.cl/' },
      new Date('2026-12-27T15:05:00Z'),
    );

    expect(digest.plainText).toContain('Resumen de pagos · Alfa SpA bold (76.111.222-3)');
    expect(digest.plainText).toContain('27-12-2026 12:05 (hora de Chile)');
    expect(digest.plainText).toContain('Listas para pagar: 2 facturas por $1.250.000');
    expect(digest.plainText).toContain('Bloqueadas (no pagar): 1 factura por $990.000');
    expect(digest.plainText).toContain('vigente hasta las 17:30');
    expect(digest.whatsappText.startsWith('*Resumen de pagos')).toBe(true);
    expect(digest.whatsappText).toContain('🔴 Bloqueadas');
    expect(digest.emailSubject).toBe('Cotejo · 27-12-2026: 2 listas para pagar, 1 bloqueada');
    expect(digest.emailBody).toContain('solo incluye totales');
    expect(digest.markdown).toContain('| 🟢 Listas para pagar | 2 | $1.250.000 |');
    expect(digest.markdown).toContain('preparar la nómina con 2 facturas aprobadas');
    expect(digest.plainText).not.toContain('Pagos por revisar');
  });

  it('sends possible payments to Pagos in every variant, before asking for more files', () => {
    const summary = { ...emptyReadinessSummary(), possiblyPaidCount: 3, blockingPaymentCount: 2, purchasesHold: null, purchasesCoverage: COVERED };
    summary.byLight.amarillo = { count: 3, netClp: 900_000, outstandingClp: 900_000 };
    summary.byLight.rojo = { count: 1, netClp: 1, outstandingClp: 1 };
    const { emailSubject: _subject, ...texts } = formatApprovalDigest(summary, { legalName: 'Alfa SpA' }, new Date('2026-12-27T15:05:00Z'));
    for (const text of Object.values(texts)) {
      expect(text).toContain('3 facturas están retenidas porque podrían estar pagadas (2 pagos por revisar). Revisa los comprobantes en Pagos → Pagos por revisar');
      expect(text).toContain('Siguiente paso: revisar en Pagos los pagos que retienen facturas.');
    }
  });

  it('says that purchases are incomplete in every variant, without naming the supplier', () => {
    const summary = { ...emptyReadinessSummary(), blockingPaymentCount: 0, purchasesHold: 'Falta la nota de Proveedor Secreto', purchasesCoverage: COVERED };
    const { emailSubject: _subject, ...texts } = formatApprovalDigest(summary, { legalName: 'Alfa SpA' }, new Date('2026-12-27T15:05:00Z'));
    for (const text of Object.values(texts)) {
      expect(text).toContain('puede faltar una nota de crédito en las compras del SII');
      expect(text).not.toContain('Secreto');
    }
  });

  it('formats CLP deterministically', () => {
    expect(formatClpPlain(1_250_000)).toBe('$1.250.000');
    expect(formatClpPlain(0)).toBe('$0');
    expect(formatClpPlain(-5_000)).toBe('-$5.000');
    expect(formatClpPlain(999)).toBe('$999');
  });
});
