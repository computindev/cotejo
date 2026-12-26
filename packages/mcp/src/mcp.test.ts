import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  READ_ONLY_MCP_TOOLS,
  signDecisionDraftToken,
  verifyDecisionDraftToken,
} from './index.js';

describe('@cotejo/mcp AX-First security invariants', () => {
  const secret = 'test-signing-secret-32-chars-minimum!';
  const basePayload = {
    tenantId: crypto.randomUUID(),
    legalEntityId: crypto.randomUUID(),
    obligationId: crypto.randomUUID(),
    expectedAssessmentId: crypto.randomUUID(),
    proposedAction: 'hold_payment' as const,
    rationale: 'Factoring cession detected in RPETC snapshot',
    agentLabel: 'claude-desktop',
    issuedAtEpochMs: 1_700_000_000_000,
    expiresAtEpochMs: 1_700_000_900_000,
  };

  it('exposes ONLY read-only + draft-proposal tools (zero binding write tools)', () => {
    expect([...READ_ONLY_MCP_TOOLS]).toEqual([
      'check_cession',
      'check_claim_window',
      'check_duplicates',
      'check_reconciliation',
      'get_audit_pack',
      'get_claim_window_queue',
      'get_duplicate_queue',
      'get_exception_queue',
      'get_reconciliation_queue',
      'list_policies',
      'propose_decision_draft',
    ]);
    expect(READ_ONLY_MCP_TOOLS).toHaveLength(11);
    for (const tool of READ_ONLY_MCP_TOOLS) {
      expect(tool).not.toMatch(/approve|execute|mutate|pay|delete/i);
    }
  });

  it('signs and verifies decision draft tokens, rejecting tampering and expiry', () => {
    const token = signDecisionDraftToken(basePayload, secret);
    const verified = verifyDecisionDraftToken(token, secret, 1_700_000_100_000);
    expect(verified).toEqual(basePayload);

    // Tampered payload rejected
    const tampered = `${token.slice(0, 5)}X${token.slice(6)}`;
    expect(() =>
      verifyDecisionDraftToken(tampered, secret, 1_700_000_100_000),
    ).toThrow(/INVALID_DRAFT_TOKEN_SIGNATURE/);

    // Wrong secret rejected
    expect(() =>
      verifyDecisionDraftToken(token, 'wrong-secret', 1_700_000_100_000),
    ).toThrow(/INVALID_DRAFT_TOKEN_SIGNATURE/);

    // Expired token rejected
    expect(() =>
      verifyDecisionDraftToken(token, secret, 1_700_001_000_000),
    ).toThrow(/DRAFT_TOKEN_EXPIRED/);
  });
});
