import crypto from 'node:crypto';
import type pg from 'pg';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { describe, expect, it } from 'vitest';
import {
  createCotejoMcpServer,
  MCP_READ_TOOLS,
  READ_ONLY_MCP_TOOLS,
  signDecisionDraftToken,
  verifyDecisionDraftToken,
  type McpScope,
} from './index.js';

async function callMcpJsonRpc(
  scopes: readonly McpScope[] | undefined,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const server = createCotejoMcpServer({
    pool: {} as pg.Pool,
    scope: {
      tenantId: crypto.randomUUID(),
      legalEntityId: crypto.randomUUID(),
    },
    webBaseUrl: 'http://localhost:5173',
    draftSigningSecret: 'test-signing-secret-32-chars-minimum!',
    ...(scopes !== undefined ? { scopes } : {}),
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    const req = new Request('http://localhost:4100/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    });
    const res = await transport.handleRequest(
      req as unknown as Parameters<typeof transport.handleRequest>[0],
    );
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  } finally {
    await transport.close();
    await server.close();
  }
}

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
      'get_semaforo',
      'list_policies',
      'propose_decision_draft',
    ]);
    expect(READ_ONLY_MCP_TOOLS).toHaveLength(12);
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

  it('enforces MCP scopes: default registers all 12 tools, mcp:read registers 11 (no propose_decision_draft), mcp:draft registers ONLY propose_decision_draft', async () => {
    // 1. Default (scopes omitted): all 12 tools
    const defaultList = await callMcpJsonRpc(undefined, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    expect(defaultList.status).toBe(200);
    const defaultTools = (
      defaultList.json.result as { tools: Array<{ name: string }> }
    ).tools
      .map((t) => t.name)
      .sort();
    expect(defaultTools).toEqual([...READ_ONLY_MCP_TOOLS]);
    // Clients use these hints to decide what may run without asking the person.
    const { tools } = defaultList.json.result as {
      tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }>;
    };
    const readOnlyHinted = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
    expect(readOnlyHinted.sort()).toEqual([...MCP_READ_TOOLS]);
    expect(tools.find((t) => t.name === 'propose_decision_draft')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });

    // 2. mcp:read only -> 11 read-only tools, NO propose_decision_draft
    const readOnlyList = await callMcpJsonRpc(['mcp:read'], {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    expect(readOnlyList.status).toBe(200);
    const readOnlyTools = (
      readOnlyList.json.result as { tools: Array<{ name: string }> }
    ).tools
      .map((t) => t.name)
      .sort();
    expect(readOnlyTools).toEqual([...MCP_READ_TOOLS]);
    expect(readOnlyTools).toHaveLength(11);
    expect(readOnlyTools).not.toContain('propose_decision_draft');

    // Calling propose_decision_draft on an mcp:read-only server MUST fail
    const readOnlyDraftCall = await callMcpJsonRpc(['mcp:read'], {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'propose_decision_draft',
        arguments: {
          obligationId: crypto.randomUUID(),
          expectedAssessmentId: crypto.randomUUID(),
          proposedAction: 'hold_payment',
          rationale: 'Should be rejected under mcp:read scope',
        },
      },
    });
    const draftErr = readOnlyDraftCall.json.error as { code?: number; message?: string } | undefined;
    const draftResult = readOnlyDraftCall.json.result as { isError?: boolean } | undefined;
    expect(Boolean(draftErr) || draftResult?.isError === true).toBe(true);

    // 3. mcp:draft only -> ONLY propose_decision_draft (1 tool)
    const draftOnlyList = await callMcpJsonRpc(['mcp:draft'], {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/list',
      params: {},
    });
    expect(draftOnlyList.status).toBe(200);
    const draftOnlyTools = (
      draftOnlyList.json.result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(draftOnlyTools).toEqual(['propose_decision_draft']);

    // Calling check_cession on an mcp:draft-only server MUST fail
    const draftOnlyReadCall = await callMcpJsonRpc(['mcp:draft'], {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'check_cession',
        arguments: { obligationId: crypto.randomUUID() },
      },
    });
    const readErr = draftOnlyReadCall.json.error as { code?: number; message?: string } | undefined;
    const readResult = draftOnlyReadCall.json.result as { isError?: boolean } | undefined;
    expect(Boolean(readErr) || readResult?.isError === true).toBe(true);
  });
});
