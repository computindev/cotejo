import type { ControlResult, DocumentType } from '@cotejo/core';

export interface PaymentBatchCandidate {
  obligationId: string;
  issuerRut: string;
  issuerName?: string;
  documentType: DocumentType;
  folio: string;
  amountClp: number;
  latestAssessment: {
    id: string;
    result: ControlResult;
    reasonCode: string;
    cleanValidUntil: Date | null;
  } | null;
  latestDecision: {
    id: string;
    action: string;
    status: string;
  } | null;
}

export interface BlockedPaymentItem {
  obligationId: string;
  folio: string;
  reason: string;
}

export type PaymentBatchExportResult =
  | {
      ok: true;
      csv: string;
      exportedCount: number;
      totalAmountClp: number;
      blockedItems: [];
    }
  | {
      ok: false;
      csv: null;
      exportedCount: 0;
      totalAmountClp: 0;
      blockedItems: BlockedPaymentItem[];
    };

function sanitizeCsvField(raw: string): string {
  const hasLeadingTabOrCr = /^[\t\r]/.test(raw);
  let clean = raw.replace(/[\r\n]+/g, ' ').replace(/;/g, ' ').trim();
  // Strip any leading quotes/whitespace when inspecting for spreadsheet formula triggers
  // so values like `"=1+1"` or `""+cmd` cannot bypass neutralization behind RFC-4180 quotes.
  const withoutLeadingQuotes = clean.replace(/^"+/, '');
  const withoutLeadingQuotesAndSpace = clean.replace(/^["'\s]+/, '');
  if (
    hasLeadingTabOrCr ||
    /^[=+\-@\t]/.test(clean) ||
    /^[=+\-@\t\r]/.test(withoutLeadingQuotes) ||
    /^[=+\-@\t]/.test(withoutLeadingQuotesAndSpace)
  ) {
    clean = `'${clean}`;
  }
  if (clean.includes('"') || clean.includes(';')) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

/**
 * Deterministic fail-closed bank payment batch exporter (Chilean `;` CSV).
 *
 * HARD INVARIANT: Refuses the ENTIRE batch if ANY candidate obligation is:
 * - duplicated within `candidates` (`DUPLICATE_OBLIGATION_ID_IN_BATCH`)
 * - missing an assessment or not `clean`
 * - past its `cleanValidUntil` TTL at `exportedAt`
 * - missing an `active` `approve_for_payment` decision (e.g., `superseded_by_recheck`)
 */
export function buildPaymentBatchCsv(
  candidates: readonly PaymentBatchCandidate[],
  exportedAt: Date,
): PaymentBatchExportResult {
  const blockedItems: BlockedPaymentItem[] = [];
  const seenObligationIds = new Set<string>();

  for (const item of candidates) {
    if (seenObligationIds.has(item.obligationId)) {
      blockedItems.push({
        obligationId: item.obligationId,
        folio: item.folio,
        reason: 'DUPLICATE_OBLIGATION_ID_IN_BATCH',
      });
      continue;
    }
    seenObligationIds.add(item.obligationId);

    if (!item.latestAssessment) {
      blockedItems.push({
        obligationId: item.obligationId,
        folio: item.folio,
        reason: 'NO_ASSESSMENT',
      });
      continue;
    }

    if (item.latestAssessment.result !== 'clean') {
      blockedItems.push({
        obligationId: item.obligationId,
        folio: item.folio,
        reason: `ASSESSMENT_NOT_CLEAN:${item.latestAssessment.result}:${item.latestAssessment.reasonCode}`,
      });
      continue;
    }

    if (
      !item.latestAssessment.cleanValidUntil ||
      item.latestAssessment.cleanValidUntil.getTime() < exportedAt.getTime()
    ) {
      blockedItems.push({
        obligationId: item.obligationId,
        folio: item.folio,
        reason: 'CLEAN_TTL_EXPIRED',
      });
      continue;
    }

    if (
      !item.latestDecision ||
      item.latestDecision.action !== 'approve_for_payment' ||
      item.latestDecision.status !== 'active'
    ) {
      blockedItems.push({
        obligationId: item.obligationId,
        folio: item.folio,
        reason: `NO_ACTIVE_APPROVAL:${item.latestDecision?.status ?? 'none'}`,
      });
    }
  }

  if (blockedItems.length > 0) {
    return {
      ok: false,
      csv: null,
      exportedCount: 0,
      totalAmountClp: 0,
      blockedItems,
    };
  }

  const header =
    'RUT Beneficiario;Nombre;Tipo Doc;Folio;Monto CLP;Assessment ID;Decision ID;Clean Valid Until';
  const lines = [header];
  let totalAmountClp = 0;

  for (const item of candidates) {
    totalAmountClp += item.amountClp;
    lines.push(
      [
        sanitizeCsvField(item.issuerRut),
        sanitizeCsvField(item.issuerName ?? ''),
        sanitizeCsvField(item.documentType),
        sanitizeCsvField(item.folio),
        String(item.amountClp),
        sanitizeCsvField(item.latestAssessment!.id),
        sanitizeCsvField(item.latestDecision!.id),
        item.latestAssessment!.cleanValidUntil!.toISOString(),
      ].join(';'),
    );
  }

  return {
    ok: true,
    csv: `${lines.join('\n')}\n`,
    exportedCount: candidates.length,
    totalAmountClp,
    blockedItems: [],
  };
}
