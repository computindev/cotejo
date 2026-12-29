import type pg from 'pg';
import { z } from 'zod';
import {
  buildTrustedIssuerRegistry,
  deriveEd25519PublicKeyFromPrivatePem,
  signReviewReceipt,
} from '@cotejo/adapters';
import {
  ReceiptAudienceSchema,
  buildCanonicalOrganizationId,
  type TrustedIssuerKey,
} from '@cotejo/core';
import {
  buildReviewReceiptPayload,
  checkReviewReceiptCurrency,
  getEntityProfile,
  type TenantScope,
} from '@cotejo/db';
import type { CotejoHono } from './http.js';

export interface ReceiptSignerKeyConfig {
  kid: string;
  privateKeyPem: string;
  validFrom: string;
}

export interface ReceiptKeyringConfig {
  activeKey: ReceiptSignerKeyConfig;
  historicalKeys?: TrustedIssuerKey[] | undefined;
}

export type ReceiptKeyringResolver =
  | ReceiptKeyringConfig
  | ((scope: TenantScope) => ReceiptKeyringConfig | null);

const UuidParamSchema = z.string().uuid();

const CurrencyQuerySchema = z.object({
  obligationId: z.string().uuid(),
  assessmentId: z.string().uuid(),
  controlKey: z.string().min(1).max(120).default('cl.sii.rpetc_cession'),
  /** Required so live currency checks can NEVER skip signing-key revocation verification. */
  kid: z.string().min(2).max(128),
  decisionId: z.string().uuid().optional(),
});

function resolveKeyringForScope(
  resolver: ReceiptKeyringResolver | undefined,
  scope: TenantScope,
): ReceiptKeyringConfig | null {
  if (!resolver) return null;
  return typeof resolver === 'function' ? resolver(scope) : resolver;
}

function resolveKeyStatusInKeyring(
  keyring: ReceiptKeyringConfig | null,
  kid: string | undefined,
): 'active' | 'rotated_grace' | 'revoked' | 'unknown' {
  if (!keyring || !kid) return 'unknown';
  if (keyring.activeKey.kid === kid) return 'active';
  const historical = keyring.historicalKeys?.find((k) => k.kid === kid);
  return historical ? historical.status : 'unknown';
}

export function registerReviewReceiptRoutes(
  app: CotejoHono,
  options: {
    pool: pg.Pool;
    webBaseUrl: string;
    draftSigningSecret: string;
    receiptKeyring?: ReceiptKeyringResolver | undefined;
  },
): void {
  const { pool, webBaseUrl, draftSigningSecret, receiptKeyring } = options;

  app.get('/api/receipt-keys', async (c) => {
    const session = c.get('session');
    const keyring = resolveKeyringForScope(receiptKeyring, session.scope);
    if (!keyring) {
      return c.json({ error: 'RECEIPT_SIGNING_NOT_CONFIGURED' }, 503);
    }

    const entity = await getEntityProfile(pool, session.scope);
    const { publicKeyJwk, keyThumbprint } = deriveEd25519PublicKeyFromPrivatePem(
      keyring.activeKey.privateKeyPem,
    );
    const activePublicKey: TrustedIssuerKey = {
      kid: keyring.activeKey.kid,
      status: 'active',
      publicKeyJwk,
      keyThumbprint,
      validFrom: keyring.activeKey.validFrom,
    };

    const keys: TrustedIssuerKey[] = [
      activePublicKey,
      ...(keyring.historicalKeys ?? []).filter((k) => k.kid !== activePublicKey.kid),
    ];

    const registry = buildTrustedIssuerRegistry({
      updatedAt: new Date().toISOString(),
      issuers: [
        {
          organizationId: buildCanonicalOrganizationId(
            session.scope.tenantId,
            session.scope.legalEntityId,
          ),
          tenantId: session.scope.tenantId,
          legalEntityId: session.scope.legalEntityId,
          issuerLabel: entity?.legalName ?? 'cotejo',
          keys,
        },
      ],
    });

    return c.json(registry, 200);
  });

  app.get('/api/obligations/:id/review-receipt', async (c) => {
    const session = c.get('session');
    const keyring = resolveKeyringForScope(receiptKeyring, session.scope);
    if (!keyring) {
      return c.json({ error: 'RECEIPT_SIGNING_NOT_CONFIGURED' }, 503);
    }

    const parsedId = UuidParamSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return c.json({ error: 'INVALID_OBLIGATION_ID' }, 400);
    }

    const asOfRaw = c.req.query('asOf');
    const asOf = asOfRaw ? new Date(asOfRaw) : undefined;
    if (asOf && Number.isNaN(asOf.getTime())) {
      return c.json({ error: 'INVALID_AS_OF_TIMESTAMP' }, 400);
    }

    const rawAudience = c.req.query('audience') ?? 'external_counterparty';
    const parsedAudience = ReceiptAudienceSchema.safeParse(rawAudience);
    if (!parsedAudience.success) {
      return c.json({ error: 'INVALID_AUDIENCE' }, 400);
    }

    const controlKey = c.req.query('controlKey')?.trim() || 'cl.sii.rpetc_cession';
    const includeAuditBundleRef = c.req.query('includeAuditBundleRef') !== 'false';
    const statusEndpoint = `${webBaseUrl.replace(/\/$/, '')}/api/review-receipts/status`;

    const payload = await buildReviewReceiptPayload(pool, session.scope, parsedId.data, {
      ...(asOf ? { asOf } : {}),
      controlKey,
      audience: parsedAudience.data,
      statusEndpoint,
      ...(includeAuditBundleRef ? { hmacSigningSecret: draftSigningSecret } : {}),
    });

    if (!payload) {
      return c.json({ error: 'NOT_FOUND' }, 404);
    }

    const signed = signReviewReceipt(payload, {
      kid: keyring.activeKey.kid,
      organizationId: payload.issuer.organizationId,
      privateKeyPem: keyring.activeKey.privateKeyPem,
    });

    const shortId = signed.payload.receiptId.slice(0, 8);
    return new Response(JSON.stringify(signed), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="cotejo-receipt-${shortId}.json"`,
        'x-cotejo-receipt-sha256': signed.proof.payloadSha256,
        'x-cotejo-receipt-kid': signed.proof.kid,
        'x-cotejo-receipt-alg': signed.proof.algorithm,
      },
    });
  });

  app.get('/api/review-receipts/status', async (c) => {
    const session = c.get('session');
    const parsedQuery = CurrencyQuerySchema.safeParse({
      obligationId: c.req.query('obligationId'),
      assessmentId: c.req.query('assessmentId'),
      controlKey: c.req.query('controlKey') || 'cl.sii.rpetc_cession',
      kid: c.req.query('kid') || undefined,
      decisionId: c.req.query('decisionId') || undefined,
    });

    if (!parsedQuery.success) {
      return c.json({ error: 'INVALID_QUERY', issues: parsedQuery.error.issues }, 400);
    }

    const keyring = resolveKeyringForScope(receiptKeyring, session.scope);
    const keyStatus = resolveKeyStatusInKeyring(keyring, parsedQuery.data.kid);

    const status = await checkReviewReceiptCurrency(pool, session.scope, {
      obligationId: parsedQuery.data.obligationId,
      assessmentId: parsedQuery.data.assessmentId,
      controlKey: parsedQuery.data.controlKey,
      ...(parsedQuery.data.decisionId ? { decisionId: parsedQuery.data.decisionId } : {}),
      keyStatus,
    });

    return c.json(status, 200);
  });
}
