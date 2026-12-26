import { z } from 'zod';

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CliErrorOptions {
  status?: number | undefined;
  detail?: unknown;
}

export class CliError extends Error {
  readonly code: string;
  readonly status?: number | undefined;
  readonly detail?: unknown;

  constructor(code: string, message: string, options: CliErrorOptions = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.detail !== undefined) {
      this.detail = options.detail;
    }
  }
}

export interface CotejoHttpClientOptions {
  baseUrl: string;
  apiKey?: string | undefined;
  cookie?: string | undefined;
  fetchImpl?: FetchLike | undefined;
}

const JsonRpcErrorSchema = z.object({
  code: z.number(),
  message: z.string(),
  data: z.unknown().optional(),
});

const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0').optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional(),
});

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new CliError(
        'INVALID_URL',
        `Unsupported URL protocol "${parsed.protocol}" in "${raw}". Use http:// or https://.`,
      );
    }
    return trimmed;
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError('INVALID_URL', `Invalid --url value: "${raw}".`);
  }
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function parseSseJsonPayload(sseText: string): unknown {
  const dataLines: string[] = [];
  for (const line of sseText.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim());
    }
  }
  for (let i = dataLines.length - 1; i >= 0; i -= 1) {
    const candidate = dataLines[i];
    if (!candidate || candidate === '[DONE]') continue;
    const parsed = tryParseJson(candidate);
    if (parsed.ok) return parsed.value;
  }
  throw new CliError(
    'INVALID_RESPONSE_JSON',
    'MCP server returned an event stream without a valid JSON-RPC payload.',
  );
}

function extractHttpErrorMessage(status: number, statusText: string, body: unknown): string {
  if (body && typeof body === 'object' && 'error' in body) {
    const serverError = (body as { error?: unknown }).error;
    if (typeof serverError === 'string' && serverError.length > 0) {
      return `HTTP ${status}: ${serverError}`;
    }
  }
  return `HTTP ${status}${statusText ? ` ${statusText}` : ''}`;
}

/**
 * Strictly read-only / inspection HTTP & Streamable HTTP MCP client for `@cotejo/cli`.
 *
 * Intentionally exposes ONLY `GET` for `/api/*` endpoints and `POST /mcp` JSON-RPC
 * (`tools/list`, `tools/call`) so the CLI never performs direct mutating `/api/*` writes.
 */
export class CotejoHttpClient {
  readonly baseUrl: string;
  private readonly apiKey?: string | undefined;
  private readonly cookie?: string | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(options: CotejoHttpClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.cookie = options.cookie;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private buildUrl(
    pathname: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): string {
    const url = new URL(pathname.startsWith('/') ? pathname : `/${pathname}`, `${this.baseUrl}/`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private buildAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.apiKey) {
      headers['authorization'] = `Bearer ${this.apiKey}`;
    }
    if (this.cookie) {
      headers['cookie'] = this.cookie;
    }
    return headers;
  }

  async getJson(
    pathname: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<unknown> {
    const url = this.buildUrl(pathname, query);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.buildAuthHeaders({
          accept: 'application/json',
        }),
      });
    } catch (err) {
      throw new CliError(
        'NETWORK_ERROR',
        `Failed to connect to ${url}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const rawText = await res.text();
    const parsed = rawText.length > 0 ? tryParseJson(rawText) : { ok: false as const };

    if (!res.ok) {
      const detail = parsed.ok ? parsed.value : rawText || undefined;
      throw new CliError(
        'HTTP_ERROR',
        extractHttpErrorMessage(res.status, res.statusText, detail),
        {
          status: res.status,
          detail,
        },
      );
    }

    if (!parsed.ok) {
      throw new CliError(
        'INVALID_RESPONSE_JSON',
        `Server returned non-JSON body for GET ${pathname}.`,
        { status: res.status, detail: rawText.slice(0, 500) },
      );
    }

    return parsed.value;
  }

  async mcpRequest(
    method: 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    id = 1,
  ): Promise<unknown> {
    const url = this.buildUrl('/mcp');
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: this.buildAuthHeaders({
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        }),
        body,
      });
    } catch (err) {
      throw new CliError(
        'NETWORK_ERROR',
        `Failed to connect to ${url}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const rawText = await res.text();
    const contentType = res.headers.get('content-type') ?? '';

    if (!res.ok) {
      const parsedErr = tryParseJson(rawText);
      const detail = parsedErr.ok ? parsedErr.value : rawText || undefined;
      throw new CliError(
        'HTTP_ERROR',
        extractHttpErrorMessage(res.status, res.statusText, detail),
        {
          status: res.status,
          detail,
        },
      );
    }

    let rawEnvelope: unknown;
    if (contentType.includes('text/event-stream')) {
      rawEnvelope = parseSseJsonPayload(rawText);
    } else {
      const parsed = tryParseJson(rawText);
      if (!parsed.ok) {
        throw new CliError(
          'INVALID_RESPONSE_JSON',
          'MCP endpoint returned non-JSON response.',
          { status: res.status, detail: rawText.slice(0, 500) },
        );
      }
      rawEnvelope = parsed.value;
    }

    const rpc = JsonRpcResponseSchema.safeParse(rawEnvelope);
    if (!rpc.success) {
      throw new CliError('INVALID_MCP_RESPONSE', 'Unexpected JSON-RPC envelope from /mcp.', {
        detail: rawEnvelope,
      });
    }

    if (rpc.data.error) {
      throw new CliError('MCP_RPC_ERROR', rpc.data.error.message, {
        detail: rpc.data.error,
      });
    }

    return rpc.data.result;
  }
}
