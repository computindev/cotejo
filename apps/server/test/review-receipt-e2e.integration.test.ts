import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  applyReceiptCurrencyLookup,
  computeDocumentRefHash,
  generateReceiptSigningKeyPair,
  verifyReviewReceiptOffline,
} from '@cotejo/adapters';
import {
  assertRuntimeRole,
  computeAuditBundleContentSha256,
  createPool,
  verifySignedAuditBundle,
} from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import type { ReceiptKeyringConfig } from '../src/review-receipt-routes.js';
import { siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const ORIGIN = 'http://localhost:5173';
const HMAC_SECRET = 'receipt-e2e-hmac-secret-32-chars-min!';
const RCV_HEADER =
  'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total';

type Json = Record<string, any>;

describe('Issue #25: Portable Ed25519 Review Receipts E2E (PG17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool, 'app_runtime');
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  async function seedOrg(label: string, rut: string) {
    const tenantId = crypto.randomUUID();
    const legalEntityId = crypto.randomUUID();
    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [tenantId, `${label} Tenant`]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, $3, 'CL')`,
      [tenantId, legalEntityId, label],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, legalEntityId, crypto.randomUUID(), rut],
    );
    return { tenantId, legalEntityId };
  }

  it('fails closed with 503 when receipt Ed25519 keyring is not configured', async () => {
    const scope = await seedOrg('Unconfigured Receipt SpA', '76111222-8');
    const app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: HMAC_SECRET,
      resolveSession: async () => ({
        actorId: 'cfo@unconfigured.test',
        userId: 'u-unconf',
        role: 'cfo',
        scope,
      }),
    });

    const keysRes = await app.request('/api/receipt-keys');
    expect(keysRes.status).toBe(503);
    expect(await keysRes.json()).toEqual({ error: 'RECEIPT_SIGNING_NOT_CONFIGURED' });

    const recRes = await app.request(`/api/obligations/${crypto.randomUUID()}/review-receipt`);
    expect(recRes.status).toBe(503);
    expect(await recRes.json()).toEqual({ error: 'RECEIPT_SIGNING_NOT_CONFIGURED' });
  });

  it('emits Ed25519 receipts, preserves HMAC compatibility, separates offline vs live currency, and enforces supersession, expiry, revocation and FORCE RLS', async () => {
    const orgA = await seedOrg('Sintetica Alfa SpA', '76111222-8');
    const orgB = await seedOrg('Sintetica Beta Ltda', '77111222-6');

    const keyV1 = generateReceiptSigningKeyPair({
      kid: 'alfa-ed25519-2026-01',
      validFrom: '2026-01-01T00:00:00.000Z',
    });
    const keyV2 = generateReceiptSigningKeyPair({
      kid: 'alfa-ed25519-2026-02',
      validFrom: '2026-01-01T00:00:00.000Z',
    });

    let activeKeyring: ReceiptKeyringConfig = {
      activeKey: {
        kid: keyV1.kid,
        privateKeyPem: keyV1.privateKeyPem,
        validFrom: keyV1.validFrom,
      },
      historicalKeys: [],
    };

    const BEARER_A_READ = 'ctk_synthetic_org_a_readonly_01';
    const BEARER_B_READ = 'ctk_synthetic_org_b_readonly_01';

    const app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: HMAC_SECRET,
      receiptKeyring: () => activeKeyring,
      resolveSession: async (req) => {
        if (req.headers.get('x-unauth') === '1') return null;
        const org = req.headers.get('x-org') === 'B' ? orgB : orgA;
        return {
          actorId: org === orgB ? 'cfo@beta.test' : 'cfo@alfa.test',
          userId: org === orgB ? 'u-beta' : 'u-alfa',
          role: 'cfo',
          scope: org,
        };
      },
      resolveMcpSession: async (req) => {
        const authHeader = req.headers.get('authorization');
        if (authHeader === `Bearer ${BEARER_A_READ}`) {
          return {
            actorId: 'verifier@thirdparty.test',
            role: 'viewer',
            scopes: ['mcp:read'],
            scope: orgA,
          };
        }
        if (authHeader === `Bearer ${BEARER_B_READ}`) {
          return {
            actorId: 'verifier@beta.test',
            role: 'viewer',
            scopes: ['mcp:read'],
            scope: orgB,
          };
        }
        return null;
      },
    });

    const post = async (path: string, body: unknown) => {
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Json };
    };

    // 1. Seed synthetic obligation + fresh RPETC coverage + approval for Org A
    const rcvRes = await post('/api/ingest/rcv', {
      csv: [
        RCV_HEADER,
        '33;66.666.666-6;Proveedor Sintetico SpA;4010;01/11/2026;01/11/2026;1500000',
      ].join('\n'),
    });
    expect(rcvRes.status).toBe(200);
    const obligationId = rcvRes.json.results[0].obligationId as string;

    const rpetcContent = siiCessionsTxt([], { rut: '76111222-8' });
    const rpetcSha256 = crypto.createHash('sha256').update(rpetcContent, 'utf8').digest('hex');
    const rpetcRes = await post('/api/ingest/rpetc', {
      format: 'csv',
      content: rpetcContent,
      status: 'complete',
      downloadedAt: new Date().toISOString(),
    });
    expect(rpetcRes.status).toBe(200);

    const queueRes = await app.request('/api/queue?results=clean');
    const queueJson = (await queueRes.json()) as Json;
    const item = queueJson.items.find((i: Json) => i.obligationId === obligationId);
    expect(item?.latestAssessment?.result).toBe('clean');
    const cleanAssessmentId = item.latestAssessment.id as string;

    const decRes = await post('/api/decisions', {
      obligationId,
      expectedAssessmentId: cleanAssessmentId,
      action: 'approve_for_payment',
      idempotencyKey: `approve-${obligationId}`,
      rationale: 'Synthetic E2E approval',
    });
    expect(decRes.status).toBe(201);

    // 2. Export public trust store (ZERO private key material)
    const keysRes = await app.request('/api/receipt-keys', {
      headers: { authorization: `Bearer ${BEARER_A_READ}` },
    });
    expect(keysRes.status).toBe(200);
    const trustStoreText = await keysRes.text();
    expect(trustStoreText).not.toMatch(/PRIVATE KEY/);
    expect(trustStoreText).not.toContain('"d":');
    const trustStore = JSON.parse(trustStoreText) as Json;

    // 3. Emit minimal external_counterparty Ed25519 receipt
    const extRes = await app.request(
      `/api/obligations/${obligationId}/review-receipt?audience=external_counterparty`,
    );
    expect(extRes.status).toBe(200);
    expect(extRes.headers.get('x-cotejo-receipt-alg')).toBe('EdDSA');
    const extReceipt = (await extRes.json()) as Json;

    // Minimal projection guarantees: no folio, issuerRut, amountClp, actorId, or raw cartola,
    // AND includes the snapshot-only supporting RPETC coverage link (`evidenceId: null`).
    expect(extReceipt.payload.audience).toBe('external_counterparty');
    expect(extReceipt.payload.purpose).toBe('verification_only');
    expect(extReceipt.payload.subject.folio).toBeUndefined();
    expect(extReceipt.payload.subject.issuerRut).toBeUndefined();
    expect(extReceipt.payload.subject.amountClp).toBeUndefined();
    expect(extReceipt.payload.review.decision.actorId).toBeUndefined();
    expect(extReceipt.payload.review.evidence).toEqual([
      expect.objectContaining({
        evidenceId: null,
        kind: 'sii_rpetc_snapshot',
        source: 'sii_rpetc',
        sourceSnapshotId: rpetcRes.json.snapshotId,
        payloadSha256: rpetcSha256,
      }),
    ]);
    expect(extReceipt.payload.subject.documentRefHash).toBe(
      computeDocumentRefHash({
        issuerRut: '066.666.666-6',
        documentType: 'dte_33',
        folio: '004010',
        amountClp: 1_500_000,
        issuedAt: '2026-11-01T00:00:00.000Z',
      }),
    );

    // 4. Emit auditor receipt and verify reproducible HMAC audit bundle cross-link even when downloaded later
    const audRes = await app.request(
      `/api/obligations/${obligationId}/review-receipt?audience=auditor&asOf=${encodeURIComponent(extReceipt.payload.review.asOfRecordedAt)}`,
    );
    expect(audRes.status).toBe(200);
    const audReceipt = (await audRes.json()) as Json;
    expect(audReceipt.payload.subject).toMatchObject({
      folio: '4010',
      issuerRut: '66666666-6',
      amountClp: 1_500_000,
    });
    expect(audReceipt.payload.review.decision.actorId).toBe('cfo@alfa.test');

    // Wait briefly so the independent audit-bundle download gets a strictly newer `exportedAt`
    await new Promise((r) => setTimeout(r, 25));
    const hmacRes = await app.request(
      `/api/obligations/${obligationId}/audit-bundle?asOf=${encodeURIComponent(extReceipt.payload.review.asOfRecordedAt)}`,
    );
    expect(hmacRes.status).toBe(200);
    const hmacBundle = (await hmacRes.json()) as Json;
    expect(verifySignedAuditBundle(hmacBundle, HMAC_SECRET)).toMatchObject({ valid: true, reason: 'OK' });
    expect(audReceipt.payload.review.auditBundleRef).toEqual({
      schemaVersion: 'cotejo.audit_bundle.v1',
      asOfRecordedAt: hmacBundle.payload.asOfRecordedAt,
      contentSha256: computeAuditBundleContentSha256(hmacBundle.payload),
      keyFingerprint: hmacBundle.integrity.keyFingerprint,
    });

    // 5. Two independent verifiers verify the same receipt offline (currency MUST be unknown & blocked)
    const verifierOneOffline = verifyReviewReceiptOffline(extReceipt, trustStore);
    const verifierTwoOffline = verifyReviewReceiptOffline(extReceipt, trustStore);
    expect(verifierOneOffline.localVerification).toMatchObject({
      integrityValid: true,
      provenanceValid: true,
      locallyExpired: false,
      reasonCode: 'OK',
    });
    expect(verifierTwoOffline.localVerification).toEqual(verifierOneOffline.localVerification);
    expect(verifierOneOffline.currencyVerification).toMatchObject({
      mode: 'offline_unconfirmed',
      status: 'unknown',
    });
    expect(verifierOneOffline.authorization).toMatchObject({
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: false,
    });

    // 6. Authenticated live currency lookup (scoped read-only Bearer mcp:read key)
    const statusParams = new URLSearchParams({
      obligationId,
      assessmentId: cleanAssessmentId,
      controlKey: 'cl.sii.rpetc_cession',
      kid: extReceipt.proof.kid,
      decisionId: extReceipt.payload.review.decision.decisionId,
    });

    // Unauthenticated -> 401
    const unauthStatus = await app.request(`/api/review-receipts/status?${statusParams}`, {
      headers: { 'x-unauth': '1' },
    });
    expect(unauthStatus.status).toBe(401);

    // Omitting kid MUST fail closed (400 INVALID_QUERY) so revoked-key checks can never be skipped
    const missingKidParams = new URLSearchParams({
      obligationId,
      assessmentId: cleanAssessmentId,
      controlKey: 'cl.sii.rpetc_cession',
    });
    const missingKidRes = await app.request(`/api/review-receipts/status?${missingKidParams}`, {
      headers: { authorization: `Bearer ${BEARER_A_READ}` },
    });
    expect(missingKidRes.status).toBe(400);
    expect(await missingKidRes.json()).toMatchObject({ error: 'INVALID_QUERY' });

    // Cross-tenant Org B -> not_found under PG17 FORCE RLS
    const crossTenantStatus = await app.request(`/api/review-receipts/status?${statusParams}`, {
      headers: { authorization: `Bearer ${BEARER_B_READ}` },
    });
    expect(crossTenantStatus.status).toBe(200);
    expect(await crossTenantStatus.json()).toMatchObject({ status: 'not_found' });

    // Authorized Org A verifier -> current, still never authorizes payment or source file access
    const currentStatusRes = await app.request(`/api/review-receipts/status?${statusParams}`, {
      headers: { authorization: `Bearer ${BEARER_A_READ}` },
    });
    expect(currentStatusRes.status).toBe(200);
    const currentCombined = applyReceiptCurrencyLookup(verifierOneOffline, {
      kind: 'response',
      response: await currentStatusRes.json(),
    });
    expect(currentCombined.currencyVerification).toMatchObject({
      mode: 'online_confirmed',
      status: 'current',
    });
    expect(currentCombined.authorization).toEqual({
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: true,
      blockedReason: null,
    });

    // 7. Key rotation (v1 -> rotated_grace) & revocation (v1 -> revoked)
    activeKeyring = {
      activeKey: {
        kid: keyV2.kid,
        privateKeyPem: keyV2.privateKeyPem,
        validFrom: keyV2.validFrom,
      },
      historicalKeys: [
        {
          kid: keyV1.kid,
          status: 'revoked',
          publicKeyJwk: keyV1.publicKeyJwk,
          keyThumbprint: keyV1.keyThumbprint,
          validFrom: keyV1.validFrom,
          revokedAt: new Date().toISOString(),
          revocationReason: 'E2E synthetic revocation test',
        },
      ],
    };

    const updatedTrustStore = (await (
      await app.request('/api/receipt-keys', {
        headers: { authorization: `Bearer ${BEARER_A_READ}` },
      })
    ).json()) as Json;
    expect(verifyReviewReceiptOffline(extReceipt, updatedTrustStore).localVerification).toMatchObject({
      provenanceValid: false,
      keyStatus: 'revoked',
      reasonCode: 'KEY_REVOKED',
    });
    const revokedLiveRes = await app.request(`/api/review-receipts/status?${statusParams}`, {
      headers: { authorization: `Bearer ${BEARER_A_READ}` },
    });
    expect(await revokedLiveRes.json()).toMatchObject({
      status: 'revoked',
      reasonCode: 'SIGNING_KEY_REVOKED',
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
    });

    // 8. Supersession: late cession arrives -> new assessment supersedes the receipt issued with v2
    const v2ReceiptRes = await app.request(
      `/api/obligations/${obligationId}/review-receipt?audience=external_counterparty`,
    );
    expect(v2ReceiptRes.status).toBe(200);
    const v2Receipt = (await v2ReceiptRes.json()) as Json;
    expect(v2Receipt.proof.kid).toBe(keyV2.kid);

    const lateCessionRes = await post('/api/ingest/rpetc', {
      format: 'csv',
      content: siiCessionsTxt([{ issuerRut: '66666666-6', folio: '4010' }], { rut: '76111222-8' }),
      status: 'complete',
      downloadedAt: new Date().toISOString(),
    });
    expect(lateCessionRes.status).toBe(200);

    const v2StatusParams = new URLSearchParams({
      obligationId,
      assessmentId: v2Receipt.payload.review.assessmentId,
      controlKey: 'cl.sii.rpetc_cession',
      kid: v2Receipt.proof.kid,
      decisionId: v2Receipt.payload.review.decision.decisionId,
    });
    const supersededLive = (await (
      await app.request(`/api/review-receipts/status?${v2StatusParams}`, {
        headers: { authorization: `Bearer ${BEARER_A_READ}` },
      })
    ).json()) as Json;
    expect(supersededLive).toMatchObject({
      status: 'superseded',
      reasonCode: 'ASSESSMENT_SUPERSEDED',
      decisionStatus: 'superseded_by_recheck',
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
    });
    expect(supersededLive.supersededByAssessmentId).toBeTruthy();

    // New receipt emitted after supersession explicitly links `supersedes.previousAssessmentId`
    const afterCessionReceipt = (await (
      await app.request(`/api/obligations/${obligationId}/review-receipt?audience=external_counterparty`)
    ).json()) as Json;
    expect(afterCessionReceipt.payload.review.result).toBe('exception');
    expect(afterCessionReceipt.payload.review.validUntil).toBeNull();
    expect(afterCessionReceipt.payload.review.supersedes?.previousAssessmentId).toBe(
      cleanAssessmentId,
    );

    // 9. Live expiry check on a short-TTL clean assessment
    const expOrg = await seedOrg('Sintetica Expiracion SpA', '55555555-5');
    const expApp = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: HMAC_SECRET,
      receiptKeyring: () => activeKeyring,
      resolveSession: async () => ({
        actorId: 'cfo@exp.test',
        userId: 'u-exp',
        role: 'cfo',
        scope: expOrg,
      }),
    });
    const expRcv = await expApp.request('/api/ingest/rcv', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({
        csv: [
          RCV_HEADER,
          '33;44.444.444-4;Proveedor Exp SpA;4099;01/11/2026;01/11/2026;900000',
        ].join('\n'),
      }),
    });
    const expOblId = ((await expRcv.json()) as Json).results[0].obligationId as string;
    await expApp.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({
        format: 'csv',
        content: siiCessionsTxt([], { rut: '55555555-5' }),
        status: 'complete',
        downloadedAt: new Date().toISOString(),
        validForHours: 0.0002, // ~0.72s
      }),
    });
    const expReceipt = (await (
      await expApp.request(`/api/obligations/${expOblId}/review-receipt`)
    ).json()) as Json;
    await new Promise((r) => setTimeout(r, 900));
    const expStatus = (await (
      await expApp.request(
        `/api/review-receipts/status?obligationId=${expOblId}&assessmentId=${expReceipt.payload.review.assessmentId}&controlKey=cl.sii.rpetc_cession&kid=${expReceipt.proof.kid}`,
      )
    ).json()) as Json;
    expect(expStatus).toMatchObject({
      status: 'expired',
      reasonCode: 'ASSESSMENT_EXPIRED',
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
    });

    // 10. P2 regression: bound-decision expiry (payee verification expires before cession TTL)
    // is evaluated live without requiring a persisted invalidation event.
    const boundOrg = await seedOrg('Sintetica Bound Expiry SpA', '33333333-3');
    const boundApp = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: HMAC_SECRET,
      receiptKeyring: () => activeKeyring,
      resolveSession: async (req) => ({
        actorId: req.headers.get('x-actor') ?? 'cfo@bound.test',
        userId: req.headers.get('x-actor') ?? 'u-bound',
        role: 'cfo',
        scope: boundOrg,
      }),
      verifyStepUpAuth: async () => ({ verified: true }),
    });
    const bPost = async (path: string, body: unknown, actor = 'cfo@bound.test') => {
      const res = await boundApp.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-actor': actor },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Json };
    };

    const bRcv = await bPost('/api/ingest/rcv', {
      csv: [
        RCV_HEADER,
        '33;22.222.222-2;Proveedor Bound SpA;4199;01/11/2026;01/11/2026;800000',
      ].join('\n'),
    });
    const bOblId = bRcv.json.results[0].obligationId as string;
    await bPost('/api/ingest/rpetc', {
      format: 'csv',
      content: siiCessionsTxt([], { rut: '33333333-3' }),
      status: 'complete',
      downloadedAt: new Date().toISOString(),
      validForHours: 24, // Long assessment TTL (24h)
    });

    const payee = await bPost('/api/payees', {
      issuerRut: '22222222-2',
      legalName: 'Proveedor Bound SpA',
      provenanceSource: 'supplier_onboarding',
      provenanceRef: 'onb-bound-1',
    }, 'analyst@bound.test');
    expect(payee.status).toBe(201);
    const acc = await bPost(`/api/payees/${payee.json.payeeId}/accounts`, {
      bankCode: '001',
      accountType: 'checking',
      accountNumber: '001122334455',
      provenanceSource: 'bank_confirmation',
      provenanceRef: 'cert-bound-1',
    }, 'analyst@bound.test');
    expect(acc.status).toBe(201);
    const verifyAcc = await bPost(
      `/api/payees/${payee.json.payeeId}/accounts/${acc.json.account.accountId}/verify`,
      {
        verificationChannel: 'known_callback',
        verificationRef: 'cb-short-ttl',
        validUntil: new Date(Date.now() + 900).toISOString(), // Expires in ~0.9s (< 24h cession TTL!)
      },
      'controller@bound.test',
    );
    expect(verifyAcc.status).toBe(200);

    const bQueue = (await (await boundApp.request('/api/queue?results=clean')).json()) as Json;
    const bAssessmentId = bQueue.items.find((i: Json) => i.obligationId === bOblId)
      ?.latestAssessment?.id as string;
    expect(bAssessmentId).toBeTruthy();

    const preview = await bPost('/api/approvals/preview', { obligationId: bOblId });
    expect(preview.status).toBe(200);
    const stepUp = await bPost('/api/approvals/step-up', {
      revisionId: preview.json.revisionId,
      authMethod: 'passkey_webauthn',
      reauthProof: 'valid-test-proof',
    });
    expect(stepUp.status).toBe(201);
    const confirm = await bPost('/api/approvals/confirm', {
      obligationId: bOblId,
      expectedAssessmentId: bAssessmentId,
      expectedRevisionId: preview.json.revisionId,
      stepUpChallengeId: stepUp.json.challengeId,
      idempotencyKey: `bound-confirm-${crypto.randomUUID()}`,
      rationale: 'Bound approval with short payee verification TTL',
    });
    expect(confirm.status).toBe(201);

    const bReceipt = (await (
      await boundApp.request(`/api/obligations/${bOblId}/review-receipt`)
    ).json()) as Json;
    expect(bReceipt.payload.review.decision?.decisionId).toBeTruthy();

    // Wait for payee verification TTL to expire while cession assessment TTL (24h) is still fresh
    await new Promise((r) => setTimeout(r, 1100));
    const bStatus = (await (
      await boundApp.request(
        `/api/review-receipts/status?obligationId=${bOblId}&assessmentId=${bReceipt.payload.review.assessmentId}&controlKey=cl.sii.rpetc_cession&kid=${bReceipt.proof.kid}&decisionId=${bReceipt.payload.review.decision.decisionId}`,
      )
    ).json()) as Json;
    expect(bStatus).toMatchObject({
      status: 'expired',
      decisionStatus: 'superseded_by_recheck',
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
    });
    expect(bStatus.reasonCode).toMatch(/^BOUND_DECISION_EXPIRED:/);

    // 11. P2 regression: a newer human decision (e.g. hold_payment) recorded on the same
    // assessment immediately supersedes an earlier approval receipt without mutating prior events.
    const holdOrg = await seedOrg('Sintetica Newer Decision SpA', '44444444-4');
    const holdApp = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: HMAC_SECRET,
      receiptKeyring: () => activeKeyring,
      resolveSession: async () => ({
        actorId: 'cfo@hold.test',
        userId: 'u-hold',
        role: 'cfo',
        scope: holdOrg,
      }),
    });
    const hPost = async (path: string, body: unknown) => {
      const res = await holdApp.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Json };
    };
    const hRcv = await hPost('/api/ingest/rcv', {
      csv: [
        RCV_HEADER,
        '33;66.666.666-6;Proveedor Hold SpA;4299;01/11/2026;01/11/2026;750000',
      ].join('\n'),
    });
    const hOblId = hRcv.json.results[0].obligationId as string;
    await hPost('/api/ingest/rpetc', {
      format: 'csv',
      content: siiCessionsTxt([], { rut: '44444444-4' }),
      status: 'complete',
      downloadedAt: new Date().toISOString(),
    });
    const hQueue = (await (await holdApp.request('/api/queue?results=clean')).json()) as Json;
    const hAssId = hQueue.items.find((i: Json) => i.obligationId === hOblId)
      ?.latestAssessment?.id as string;
    const hApprove = await hPost('/api/decisions', {
      obligationId: hOblId,
      expectedAssessmentId: hAssId,
      action: 'approve_for_payment',
      idempotencyKey: `hold-approve-${crypto.randomUUID()}`,
      rationale: 'Initial approval before hold',
    });
    expect(hApprove.status).toBe(201);
    const hReceipt = (await (
      await holdApp.request(`/api/obligations/${hOblId}/review-receipt`)
    ).json()) as Json;
    expect(hReceipt.payload.review.decision?.decisionId).toBe(hApprove.json.id);

    // Human appends hold_payment against the EXACT SAME assessment
    const hHold = await hPost('/api/decisions', {
      obligationId: hOblId,
      expectedAssessmentId: hAssId,
      action: 'hold_payment',
      idempotencyKey: `hold-later-${crypto.randomUUID()}`,
      rationale: 'Hold payment pending commercial review',
    });
    expect(hHold.status).toBe(201);

    const hStatus = (await (
      await holdApp.request(
        `/api/review-receipts/status?obligationId=${hOblId}&assessmentId=${hAssId}&controlKey=cl.sii.rpetc_cession&kid=${hReceipt.proof.kid}&decisionId=${hApprove.json.id}`,
      )
    ).json()) as Json;
    expect(hStatus).toMatchObject({
      status: 'superseded',
      reasonCode: 'DECISION_SUPERSEDED_BY_NEWER_DECISION',
      decisionStatus: 'overridden',
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
    });
    expect(hStatus.supersededAt).toBeTruthy();
  });
});
