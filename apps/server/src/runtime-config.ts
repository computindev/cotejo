import { hkdfSync } from 'node:crypto';
import { z } from 'zod';
import { TrustedIssuerKeySchema, type TrustedIssuerKey } from '@cotejo/core';
import { parseAssistantLlmUrl, type AssistantLlmConfig } from './copilot-routes.js';
import type { ReceiptKeyringConfig } from './review-receipt-routes.js';

export const DEV_BETTER_AUTH_SECRET =
  'cotejo-dev-better-auth-secret-change-in-prod-32bytes!';
export const DEV_DRAFT_SIGNING_SECRET =
  'cotejo-dev-draft-secret-change-in-prod!';

export const DEV_DATABASE_URL =
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
export const DEV_DATABASE_AUTH_URL =
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

export interface ResolvedServerRuntimeConfig {
  nodeEnv: string;
  isProduction: boolean;
  port: number;
  databaseUrl: string;
  databaseAuthUrl: string;
  webBaseUrl: string;
  betterAuthUrl: string;
  betterAuthSecret: string;
  draftSigningSecret: string;
  /** Approval-link key: derived from the auth secret, which audit-bundle verifiers never get. */
  draftLinkSecret: string;
  assistantLlm: AssistantLlmConfig | null;
  allowedOrigins: string[];
  vaultPublicKeyPem: string | null;
  vaultKekId: string;
  receiptKeyring: ReceiptKeyringConfig | null;
}

function isPlaceholderOrDevSecret(value: string | undefined, devDefault: string): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (trimmed === devDefault) return true;
  if (/^CHANGE_ME/i.test(trimmed)) return true;
  return false;
}

/**
 * Resolves and validates HTTP server runtime configuration.
 *
 * Fail-closed production invariants:
 * - When `NODE_ENV === 'production'`, `BETTER_AUTH_SECRET` and `DRAFT_SIGNING_SECRET`
 *   MUST be explicitly configured and MUST NOT match dev defaults or `CHANGE_ME*`.
 * - `http://localhost:*` / `http://127.0.0.1:*` origins are ONLY added to
 *   `allowedOrigins` when `NODE_ENV !== 'production'`.
 */
export function resolveServerRuntimeConfig(
  env: Record<string, string | undefined>,
): ResolvedServerRuntimeConfig {
  if (env.COTEJO_PROFILE !== undefined && env.COTEJO_PROFILE !== 'self-hosted') {
    throw new Error('INCOMPATIBLE_SETTING: COTEJO_PROFILE (expected self-hosted)');
  }
  const nodeEnv = (env.NODE_ENV ?? 'development').trim() || 'development';
  const isProduction = nodeEnv === 'production';

  const parsedPort = Number(env.PORT ?? 4100);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 4100;

  if (isProduction) {
    if (isPlaceholderOrDevSecret(env.BETTER_AUTH_SECRET, DEV_BETTER_AUTH_SECRET)) {
      throw new Error(
        'PROD_SECRET_MISCONFIGURED: BETTER_AUTH_SECRET must be set to a strong non-default secret when NODE_ENV=production',
      );
    }
    if (isPlaceholderOrDevSecret(env.DRAFT_SIGNING_SECRET, DEV_DRAFT_SIGNING_SECRET)) {
      throw new Error(
        'PROD_SECRET_MISCONFIGURED: DRAFT_SIGNING_SECRET must be set to a strong non-default secret when NODE_ENV=production',
      );
    }
  }

  const databaseUrl = env.DATABASE_URL ?? DEV_DATABASE_URL;
  const databaseAuthUrl = env.DATABASE_AUTH_URL ?? DEV_DATABASE_AUTH_URL;
  const webBaseUrl = (env.WEB_BASE_URL ?? 'http://localhost:5173').replace(/\/$/, '');
  const betterAuthUrl = (env.BETTER_AUTH_URL ?? `http://127.0.0.1:${port}`).replace(
    /\/$/,
    '',
  );
  const betterAuthSecret = env.BETTER_AUTH_SECRET?.trim() || DEV_BETTER_AUTH_SECRET;
  const draftSigningSecret = env.DRAFT_SIGNING_SECRET?.trim() || DEV_DRAFT_SIGNING_SECRET;

  const draftLinkSecret = Buffer.from(
    hkdfSync('sha256', betterAuthSecret, '', 'cotejo:draft-link-secret:v1', 32),
  ).toString('hex');

  const llmUrl = env.COTEJO_ASSISTANT_LLM_URL?.trim();
  const llmModel = env.COTEJO_ASSISTANT_LLM_MODEL?.trim();
  const llmApiKey = env.COTEJO_ASSISTANT_LLM_API_KEY?.trim();
  const assistantLlm =
    llmUrl && llmModel
      ? { url: parseAssistantLlmUrl(llmUrl), model: llmModel, ...(llmApiKey ? { apiKey: llmApiKey } : {}) }
      : null;

  const originList = [webBaseUrl, betterAuthUrl];
  if (!isProduction) {
    originList.push(`http://localhost:${port}`, `http://127.0.0.1:${port}`);
  }
  const allowedOrigins = Array.from(new Set(originList));

  const rawVaultPem = env.VAULT_PUBLIC_KEY_PEM?.trim() ?? '';
  const vaultPublicKeyPem = rawVaultPem.length > 0 ? rawVaultPem : null;
  const vaultKekId = env.VAULT_KEK_ID?.trim() || 'kek-v1';

  const rawReceiptPem = env.RECEIPT_SIGNING_PRIVATE_KEY_PEM?.trim().replace(/\\n/g, '\n') ?? '';
  let receiptKeyring: ReceiptKeyringConfig | null = null;
  if (rawReceiptPem.length > 0) {
    const kid = env.RECEIPT_SIGNING_KID?.trim() || 'receipt-ed25519-v1';
    const validFrom = env.RECEIPT_SIGNING_VALID_FROM?.trim() || '2026-01-01T00:00:00.000Z';
    let historicalKeys: TrustedIssuerKey[] | undefined;
    if (env.RECEIPT_HISTORICAL_KEYS_JSON?.trim()) {
      const parsedHist = z
        .array(TrustedIssuerKeySchema)
        .safeParse(JSON.parse(env.RECEIPT_HISTORICAL_KEYS_JSON));
      if (!parsedHist.success) {
        throw new Error(
          `INVALID_RECEIPT_HISTORICAL_KEYS_JSON: ${parsedHist.error.issues[0]?.message ?? 'invalid JSON'}`,
        );
      }
      historicalKeys = parsedHist.data;
    }
    receiptKeyring = {
      activeKey: { kid, privateKeyPem: rawReceiptPem, validFrom },
      ...(historicalKeys ? { historicalKeys } : {}),
    };
  }

  return {
    nodeEnv,
    isProduction,
    port,
    databaseUrl,
    databaseAuthUrl,
    webBaseUrl,
    betterAuthUrl,
    betterAuthSecret,
    draftSigningSecret,
    draftLinkSecret,
    assistantLlm,
    allowedOrigins,
    vaultPublicKeyPem,
    vaultKekId,
    receiptKeyring,
  };
}
