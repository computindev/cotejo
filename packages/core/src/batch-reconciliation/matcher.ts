import {
  extractFolioFromMemo,
  extractRutFromMemo,
  normalizeFolioPure,
  normalizeRutPure,
} from './helpers.js';
import { matchInflowMovement } from './match-inflow.js';
import { matchOutflowMovement } from './match-outflow.js';
import { createMatcherContext, type MatchBatchMovementsInput } from './matcher-state.js';
import type { ProposedStatementAllocation } from './types.js';

export type { MatchBatchMovementsInput };

/**
 * Pure, reproducible matcher that resolves ONLY unique matches and assigns every
 * ambiguous movement (duplicate candidates, ambiguous grouped payments, ambiguous
 * partial payments without folio, ambiguous refunds) to `ambiguous_hold` for human
 * review. Never guesses and never instructs payments.
 */
export function matchStatementMovementsToBatchesAndObligations(
  input: MatchBatchMovementsInput,
): ProposedStatementAllocation[] {
  const ctx = createMatcherContext(input);

  for (const mov of ctx.sortedMovements) {
    const movCurrency = (mov.currency || 'CLP').toUpperCase();
    // SII RCV obligations in Cotejo are denominated in CLP; never auto-match foreign-currency movements to CLP invoices.
    if (movCurrency !== 'CLP') {
      continue;
    }

    ctx.advanceExistingAllocationsUpTo(mov);

    const priorHold = ctx.activeHoldByMovementId.get(mov.id) ?? null;
    const txRut = normalizeRutPure(mov.counterpartyRut) ?? extractRutFromMemo(mov.description);
    const txFolio = normalizeFolioPure(mov.referenceFolio) ?? extractFolioFromMemo(mov.description);

    if (mov.direction === 'inflow') {
      matchInflowMovement(ctx, mov, priorHold, txRut, txFolio);
      continue;
    }

    matchOutflowMovement(ctx, mov, priorHold, txRut, txFolio);
  }

  return ctx.proposals;
}
