import { z } from 'zod';
import { PriorDecisionSchema } from './types.js';
import type { ReadinessSummary } from './payment-readiness.js';
import type { PurchasesCoverage } from './purchases-coverage.js';

/**
 * M10 "Ayuda" co-pilot — Tier 1 deterministic Spanish intent classifier (100% local,
 * zero API keys, zero LLM). Pure TypeScript: zero DB, HTTP or wall-clock reads.
 *
 * The classifier only maps a free-text question to a CLOSED list of read-only intents
 * (plus `draft_decision_proposal`, which can only ever produce a draft that a human must
 * sign off). It never executes anything and never sees tool results or supplier data.
 */

export const CopilotIntentKindSchema = z.enum([
  'payment_readiness',
  'explain_obligation',
  'list_blocked',
  'list_missing_evidence',
  'claim_window_urgent',
  'duplicates_summary',
  'reconciliation_summary',
  'draft_decision_proposal',
  'daily_digest',
  'help_capabilities',
  'unknown',
]);
export type CopilotIntentKind = z.infer<typeof CopilotIntentKindSchema>;

export const CopilotDecisionActionSchema = PriorDecisionSchema.shape.action;
export type CopilotDecisionAction = z.infer<typeof CopilotDecisionActionSchema>;

export type CopilotIntent =
  | { kind: 'payment_readiness' }
  | {
      kind: 'explain_obligation';
      folio: string | null;
      rut: string | null;
      obligationId: string | null;
    }
  | { kind: 'list_blocked' }
  | { kind: 'list_missing_evidence' }
  | { kind: 'claim_window_urgent' }
  | { kind: 'duplicates_summary' }
  | { kind: 'reconciliation_summary' }
  | {
      kind: 'draft_decision_proposal';
      action: CopilotDecisionAction | null;
      folio: string | null;
      rut: string | null;
      obligationId: string | null;
    }
  | { kind: 'daily_digest' }
  | { kind: 'help_capabilities' }
  | { kind: 'unknown' };

export const MAX_COPILOT_PROMPT_LENGTH = 2000;

/** Suggested one-click chips for the `Ayuda` drawer (each classifies deterministically). */
export const COPILOT_SUGGESTED_PROMPTS_ES: readonly { label: string; intent: CopilotIntentKind }[] =
  [
    { label: '¿Qué puedo pagar hoy?', intent: 'payment_readiness' },
    { label: '¿Qué facturas están bloqueadas?', intent: 'list_blocked' },
    { label: '¿Qué vence hoy?', intent: 'claim_window_urgent' },
    { label: '¿Qué me falta subir?', intent: 'list_missing_evidence' },
    { label: 'Preparar borrador de retención', intent: 'draft_decision_proposal' },
    { label: 'Resumen del día para WhatsApp', intent: 'daily_digest' },
  ];

/** Lowercase, strip accents/diacritics, collapse whitespace. */
export function normalizeSpanishText(raw: string): string {
  return raw
    .slice(0, MAX_COPILOT_PROMPT_LENGTH)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[¿¡?!,;:()"'“”«»]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const RUT_PATTERN = /\b(\d{1,2}(?:\.\d{3}){2}|\d{7,8})\s*-\s*([\dk])\b/i;

/** Extracts the first Chilean RUT and normalizes it to `12345678-K` (no dots, uppercase DV). */
export function extractRut(text: string): string | null {
  const m = RUT_PATTERN.exec(text);
  if (!m) return null;
  const body = m[1]!.replace(/\./g, '').replace(/^0+/, '');
  if (body.length === 0) return null;
  return `${body}-${m[2]!.toUpperCase()}`;
}

const FOLIO_KEYWORD_PATTERNS: readonly RegExp[] = [
  /folio\s*(?:n°|nro\.?|numero|#)?\s*[:#]?\s*(\d{1,12})\b/i,
  /(?:factura|fact\.?|documento|nro\.?|n°|no\.|numero|#)\s*(?:n°|nro\.?|numero|#)?\s*[:#]?\s*(\d{1,12})\b/i,
];

/** Extracts a folio (keyword-anchored first, then a lone 1–12 digit number). Never a RUT. */
export function extractFolio(text: string): string | null {
  const withoutRut = text
    .replace(new RegExp(RUT_PATTERN.source, 'gi'), ' ')
    .replace(/\bdte\s*\d{2}\b/gi, ' ');
  for (const pattern of FOLIO_KEYWORD_PATTERNS) {
    const anchored = pattern.exec(withoutRut);
    if (anchored) return canonicalFolio(anchored[1]!);
  }
  const lone = /(?:^|\s)(\d{1,12})(?=\s|$|\.)/.exec(withoutRut);
  if (lone) return canonicalFolio(lone[1]!);
  return null;
}

function canonicalFolio(raw: string): string {
  const stripped = raw.replace(/^0+/, '');
  return stripped.length > 0 ? stripped : '0';
}

function has(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((p) => p.test(text));
}

const DRAFT_KEYWORDS = [
  /\bborrador/,
  /\bpropuesta/,
  /\bpropon/,
  /\bpreparar?\b/,
  /\bprepara(me)?\b/,
  /\bredact/,
  /\bsolicitud de (aprobacion|retencion)/,
];

const ACTION_PATTERNS: readonly { action: CopilotDecisionAction; patterns: RegExp[] }[] = [
  { action: 'mark_duplicate', patterns: [/marcar? (como )?duplicad/, /\bduplicad/] },
  {
    action: 'redirect_to_cessionaire',
    patterns: [/\bredirig/, /\bcesionari/, /pagar al factoring/, /pago al factoring/],
  },
  { action: 'escalate', patterns: [/\bescala/] },
  {
    action: 'hold_payment',
    patterns: [/\bretenc/, /\breten(er|gan?|la|lo|ga)?\b/, /\bcongela/, /\bpausar?\b/, /\bfrenar?\b/],
  },
  { action: 'approve_for_payment', patterns: [/\baproba/, /\baprueb/, /\baprobar\b/, /\bautoriza/] },
];

function detectAction(text: string): CopilotDecisionAction | null {
  for (const { action, patterns } of ACTION_PATTERNS) {
    if (has(text, patterns)) return action;
  }
  return null;
}

const DIGEST = [
  /resumen (del|de hoy|diario|para)/,
  /\bresumen\b.*\b(dia|hoy|whatsapp|correo|email|mail|jefe|gerente|directorio)/,
  /\bwhats ?app\b/,
  /\bdigest/,
  /reporte (del dia|diario|de hoy)/,
];

const HELP = [
  /^(ayuda|help|hola|buenas|menu|\?)$/,
  /que (puedes|sabes|podes) hacer/,
  /como (funciona|te uso|uso esto|se usa)/,
  /\bcomandos\b/,
  /\bcapacidades\b/,
  /en que me (puedes|podes) ayudar/,
  /\bayuda\b/,
];

const EXPLAIN = [
  /por ?que/,
  /\bexplica/,
  /que pasa con/,
  /que paso con/,
  /\bdetalle/,
  /estado de (la )?(factura|folio)/,
  /\bcomo esta (la )?(factura|folio)/,
  /\bmotivo\b/,
  /\brazon\b/,
];

const CLAIM_WINDOW = [
  /\bvence/,
  /\bvencen\b/,
  /\bvencimiento/,
  /\bplazo/,
  /\b8 dias\b/,
  /\bocho dias\b/,
  /\breclam/,
  /\burgente/,
  /\bacuse de recibo/,
];

const DUPLICATES = [/\bduplicad/, /\bdoble pago/, /\bpago doble/, /\brepetid/, /\bpagar dos veces/];

const RECONCILIATION = [
  /\bcartola/,
  /\bconcilia/,
  /\bbanco\b/,
  /\bmovimientos?\b/,
  /\bpagad[ao]s?\b/,
  /\bya (pague|pagamos|se pago)/,
  /\bpago parcial/,
  /\bpagos?\b.*\bpor revisar\b/,
  /\babonos?\b/,
];

const MISSING_EVIDENCE = [
  /\bfalta/,
  /sin verificar/,
  /\bevidencia/,
  /\brpetc\b/,
  /\brespaldo/,
  /que (me|nos) falta/,
  /\bsubir\b/,
  /\bcargar\b/,
  /\bdesactualizad/,
  /\bvigencia/,
];

const BLOCKED = [
  /\bbloquead/,
  /\bbloqueo/,
  /\brojas?\b/,
  /\brojos?\b/,
  /\bcedidas?\b/,
  /\bcesion/,
  /\bfactoring/,
  /no (puedo|podemos) pagar/,
  /\bretenidas?\b/,
  /\bproblemas?\b/,
  /\balertas?\b/,
];

const READINESS = [
  /que (puedo|podemos) pagar/,
  /\bpagar hoy\b/,
  /listas? para pagar/,
  /\bsemaforo/,
  /\bverdes?\b/,
  /\bnomina/,
  /\baprobadas\b/,
  /(puedo|podemos) pagar/,
  /\bpor aprobar\b/,
  /\bque hay para pagar/,
  /\bcuanto (hay que|debo|debemos|tengo que) pagar/,
];

/**
 * Deterministic Spanish intent matcher. `contextObligationId` (when the drawer is opened
 * from an obligation row) lets "¿por qué está bloqueada?" resolve without a folio.
 */
export function classifyCopilotIntent(prompt: string, contextObligationId?: string): CopilotIntent {
  const text = normalizeSpanishText(prompt ?? '');
  const contextId =
    contextObligationId && contextObligationId.trim().length > 0 ? contextObligationId.trim() : null;
  if (text.length === 0) return { kind: 'help_capabilities' };

  const rut = extractRut(prompt.slice(0, MAX_COPILOT_PROMPT_LENGTH));
  const folio = extractFolio(text);
  const subjectKnown = folio !== null || rut !== null || contextId !== null;

  // 1. Draft proposal (always non-binding; a human signs off via the review link).
  const action = detectAction(text);
  const draftKeyword = has(text, DRAFT_KEYWORDS);
  const imperativeOnSubject =
    action !== null &&
    (folio !== null || contextId !== null) &&
    /^(por favor )?(aproba|aprueb|reten|marca|escala|redirig|autoriza|congela|pausa|frena)/.test(
      text,
    );
  if ((draftKeyword && action !== null) || imperativeOnSubject) {
    return {
      kind: 'draft_decision_proposal',
      action,
      folio,
      rut,
      obligationId: contextId,
    };
  }

  // 2. Daily digest.
  if (has(text, DIGEST)) return { kind: 'daily_digest' };

  // 3. Explain a single obligation.
  if (has(text, EXPLAIN) && subjectKnown) {
    return { kind: 'explain_obligation', folio, rut, obligationId: contextId };
  }
  if (folio !== null && /\b(factura|folio|documento|dte)\b/.test(text) && !has(text, READINESS)) {
    return { kind: 'explain_obligation', folio, rut, obligationId: contextId };
  }

  // 4. Topic lists.
  if (has(text, DUPLICATES)) return { kind: 'duplicates_summary' };
  if (has(text, CLAIM_WINDOW)) return { kind: 'claim_window_urgent' };
  if (has(text, READINESS) && !has(text, BLOCKED)) return { kind: 'payment_readiness' };
  if (has(text, RECONCILIATION)) return { kind: 'reconciliation_summary' };
  if (has(text, MISSING_EVIDENCE)) return { kind: 'list_missing_evidence' };
  if (has(text, BLOCKED)) return { kind: 'list_blocked' };

  // 5. Explain with a context row but no explicit keyword ("¿y esta?").
  if (has(text, EXPLAIN) && contextId) {
    return { kind: 'explain_obligation', folio, rut, obligationId: contextId };
  }

  if (has(text, HELP)) return { kind: 'help_capabilities' };
  if (draftKeyword) {
    return { kind: 'draft_decision_proposal', action: null, folio, rut, obligationId: contextId };
  }
  return { kind: 'unknown' };
}

// ---------------------------------------------------------------------------
// Daily approval digest (WhatsApp / Email / Slack / Markdown)
// ---------------------------------------------------------------------------

export interface DigestEntityInfo {
  legalName: string;
  rut?: string | null;
  /** Optional absolute URL to open Cotejo (never a draft token). */
  appUrl?: string | null;
}

export interface ApprovalDigest {
  plainText: string;
  whatsappText: string;
  emailSubject: string;
  emailBody: string;
  markdown: string;
}

/** `$1.250.000` — deterministic CLP formatting (no locale/ICU dependence). */
export function formatClpPlain(clp: number): string {
  const value = Number.isFinite(clp) ? Math.trunc(clp) : 0;
  const sign = value < 0 ? '-' : '';
  const digits = Math.abs(value).toString();
  return `${sign}$${digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

const SANTIAGO_TZ = 'America/Santiago';

function formatSantiagoDateTime(date: Date): { date: string; time: string } {
  try {
    const parts = new Intl.DateTimeFormat('es-CL', {
      timeZone: SANTIAGO_TZ,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    return {
      date: `${get('day')}-${get('month')}-${get('year')}`,
      time: `${get('hour')}:${get('minute')}`,
    };
  } catch {
    const iso = date.toISOString();
    return { date: iso.slice(0, 10), time: `${iso.slice(11, 16)} UTC` };
  }
}

function sanitizeLine(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, ' ').replace(/[*_~`]/g, '').trim().slice(0, 200);
}

function countLabel(n: number, singular: string, pluralForm: string): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

export interface PossiblePayments {
  possiblyPaidCount: number;
  /** Payments still waiting for an answer in Pagos → Pagos por revisar. */
  blockingPaymentCount: number;
}

/** Where a person clears invoices that may already be paid, or null when there are none. */
export function describePossiblePayments({
  possiblyPaidCount: held,
  blockingPaymentCount: pending,
}: PossiblePayments): string | null {
  if (held === 0) return null;
  const waiting = pending > 0 ? ` (${countLabel(pending, 'pago', 'pagos')} por revisar)` : '';
  return `${countLabel(held, 'factura está retenida porque podría estar pagada', 'facturas están retenidas porque podrían estar pagadas')}${waiting}. Revisa los comprobantes en Pagos → Pagos por revisar o en la factura.`;
}

export type FormatApprovalDigestInput = ReadinessSummary & {
  blockingPaymentCount?: number;
  purchasesHold?: string | null;
  purchasesCoverage?: PurchasesCoverage;
};

/**
 * Pure daily digest. Contains ONLY aggregate counts/totals (no supplier names, folios or
 * bank descriptions), so it is safe to paste into WhatsApp/Slack/Email.
 */
export function formatApprovalDigest(
  summary: FormatApprovalDigestInput,
  entityInfo: DigestEntityInfo,
  evaluatedAt: Date,
): ApprovalDigest {
  const { date, time } = formatSantiagoDateTime(evaluatedAt);
  const entity = sanitizeLine(entityInfo.legalName) || 'tu empresa';
  const rut = entityInfo.rut ? sanitizeLine(entityInfo.rut) : null;
  const entityLabel = rut ? `${entity} (${rut})` : entity;
  const { verde, amarillo, rojo, gris } = summary.byLight;

  const lines: { emoji: string; text: string }[] = [
    {
      emoji: '🟢',
      text: `Listas para pagar: ${countLabel(summary.approvedReadyCount, 'factura', 'facturas')} por ${formatClpPlain(summary.approvedReadyClp)}`,
    },
    {
      emoji: '🟢',
      text: `Por aprobar: ${countLabel(summary.pendingApprovalCount, 'factura', 'facturas')} por ${formatClpPlain(summary.pendingApprovalClp)}`,
    },
    {
      emoji: '🟡',
      text: `Por revisar: ${countLabel(amarillo.count, 'factura', 'facturas')} por ${formatClpPlain(amarillo.outstandingClp)}`,
    },
    {
      emoji: '🔴',
      text: `Bloqueadas (no pagar): ${countLabel(rojo.count, 'factura', 'facturas')} por ${formatClpPlain(rojo.netClp)}`,
    },
    {
      emoji: '⚪',
      text: `Pagadas o sin saldo: ${countLabel(gris.count, 'factura', 'facturas')}`,
    },
  ];

  const possiblePayments = describePossiblePayments({
    possiblyPaidCount: summary.possiblyPaidCount ?? 0,
    blockingPaymentCount: summary.blockingPaymentCount ?? 0,
  });
  // The hold itself names suppliers, so only the fact goes in here.
  const purchases = summary.purchasesHold
    ? 'Las facturas abiertas están retenidas: puede faltar una nota de crédito en las compras del SII. El motivo está en cada factura, en Pagos.'
    : null;
  const missingMonths =
    summary.purchasesCoverage && !summary.purchasesCoverage.covered && verde.count + amarillo.count > 0
      ? summary.purchasesCoverage.messageEs
      : '';
  const validity = summary.earliestGreenValidUntil
    ? `Verificación de cesiones, compras y cartola vigente hasta las ${formatSantiagoDateTime(summary.earliestGreenValidUntil).time} (${formatSantiagoDateTime(summary.earliestGreenValidUntil).date}).`
    : verde.count > 0 || possiblePayments || purchases
      ? ''
      : 'Hoy no hay facturas en verde: falta verificar cesiones, cargar compras, subir la cartola o aprobar.';

  const nextStep =
    summary.approvedReadyCount > 0
      ? `Siguiente paso: preparar la nómina con ${countLabel(summary.approvedReadyCount, 'factura aprobada', 'facturas aprobadas')}.`
      : summary.pendingApprovalCount > 0
        ? `Siguiente paso: revisar y aprobar ${countLabel(summary.pendingApprovalCount, 'factura', 'facturas')}.`
        : possiblePayments
          ? 'Siguiente paso: revisar en Pagos los pagos que retienen facturas.'
          : purchases
            ? 'Siguiente paso: revisar en Pagos qué falta en las compras del SII.'
            : rojo.count > 0
              ? 'Siguiente paso: revisar las facturas bloqueadas antes de pagar.'
              : 'Siguiente paso: subir los archivos del día (Compras SII, Cesiones y Cartola).';
  const notes = [validity, possiblePayments, purchases, missingMonths].filter((note): note is string => !!note);

  const title = `Resumen de pagos · ${entityLabel}`;
  const stamp = `${date} ${time} (hora de Chile)`;
  const link = entityInfo.appUrl ? sanitizeLine(entityInfo.appUrl) : null;

  const plainText = [
    title,
    stamp,
    '',
    ...lines.map((l) => `- ${l.text}`),
    '',
    ...notes,
    nextStep,
    ...(link ? [`Ver en Cotejo: ${link}`] : []),
  ].join('\n');

  const whatsappText = [
    `*${title}*`,
    `_${stamp}_`,
    '',
    ...lines.map((l) => `${l.emoji} ${l.text}`),
    '',
    ...notes,
    `👉 ${nextStep}`,
    ...(link ? [link] : []),
  ].join('\n');

  const emailSubject = `Cotejo · ${date}: ${countLabel(summary.approvedReadyCount, 'lista', 'listas')} para pagar, ${countLabel(rojo.count, 'bloqueada', 'bloqueadas')}`;

  const emailBody = [
    'Hola,',
    '',
    `Este es el resumen de pagos de ${entityLabel} al ${stamp}:`,
    '',
    ...lines.map((l) => `• ${l.text}`),
    '',
    ...notes.flatMap((note) => [note, '']),
    nextStep,
    ...(link ? ['', `Ver en Cotejo: ${link}`] : []),
    '',
    'Este resumen solo incluye totales; el detalle por proveedor está en Cotejo.',
  ].join('\n');

  const markdown = [
    `### ${title}`,
    `_${stamp}_`,
    '',
    '| Estado | Facturas | Monto |',
    '|---|---:|---:|',
    `| 🟢 Listas para pagar | ${summary.approvedReadyCount} | ${formatClpPlain(summary.approvedReadyClp)} |`,
    `| 🟢 Por aprobar | ${summary.pendingApprovalCount} | ${formatClpPlain(summary.pendingApprovalClp)} |`,
    `| 🟡 Por revisar | ${amarillo.count} | ${formatClpPlain(amarillo.outstandingClp)} |`,
    `| 🔴 Bloqueadas | ${rojo.count} | ${formatClpPlain(rojo.netClp)} |`,
    `| ⚪ Pagadas o sin saldo | ${gris.count} | ${formatClpPlain(gris.netClp)} |`,
    '',
    ...notes.flatMap((note) => [note, '']),
    `**${nextStep}**`,
    ...(link ? ['', `[Ver en Cotejo](${link})`] : []),
  ].join('\n');

  return { plainText, whatsappText, emailSubject, emailBody, markdown };
}
