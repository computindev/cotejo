import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  canonicalizeJson,
  createPool,
  type SignedAuditBundle,
} from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { BUYER_RUT, siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('Tamper-Evident Signed Bitemporal Audit Bundle E2E (Postgres 17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  const origin = 'http://localhost:5173';
  const secret = 'audit-bundle-e2e-signing-secret-32chars!';

  let app: ReturnType<typeof createCotejoApp>;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    // Hard invariant: app_runtime MUST be non-superuser, non-BYPASSRLS
    await assertRuntimeRole(runtimePool);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Audit Bundle Tenant A'), ($2, 'Audit Bundle Tenant B')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Audit A SpA', 'CL'),
         ($1, $3, 'Audit A Filial Ltda', 'CL'),
         ($4, $5, 'Audit B Corp', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantA, entityA1, crypto.randomUUID(), BUYER_RUT],
    );

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: secret,
      resolveSession: async (req) => {
        const auth = req.headers.get('authorization');
        if (auth === 'Bearer session-a1') {
          return { actorId: 'cfo@audita.cl', scope: { tenantId: tenantA, legalEntityId: entityA1 } };
        }
        if (auth === 'Bearer session-a2') {
          return { actorId: 'cfo@audita.cl', scope: { tenantId: tenantA, legalEntityId: entityA2 } };
        }
        if (auth === 'Bearer session-b1') {
          return { actorId: 'cfo@auditb.cl', scope: { tenantId: tenantB, legalEntityId: entityB1 } };
        }
        return null;
      },
    });
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('produces distinct verifiable bitemporal signed bundles at t1 (clean) and t2 (late cession exception), detects 1-byte tampering & forged signatures, and enforces FORCE RLS', async () => {
    const authA1 = {
      authorization: 'Bearer session-a1',
      'content-type': 'application/json',
      origin,
    };

    // 1. Ingest SII RCV CSV with payable DTE 33 (folio 5050) + credit note DTE 61 (folio 901)
    const rcvCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;5050;01/11/2026;8900000',
      '61;76.086.428-5;Logistica Austral SpA;901;02/11/2026;900000',
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ csv: rcvCsv }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      results: Array<{ obligationId: string; folio: string }>;
    };
    const invoiceId = rcvJson.results.find((r) => r.folio === '5050')!.obligationId;
    const creditNoteId = rcvJson.results.find((r) => r.folio === '901')!.obligationId;

    // 2. Upload empty complete RPETC snapshot -> DTE 33 becomes clean
    const cleanRpetc = siiCessionsTxt();
    const rpetc1 = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({
        format: 'csv',
        content: cleanRpetc,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetc1.status).toBe(200);

    // 3. Link DTE 61 credit note + ingest matching bank payment (Control #2)
    const linkRes = await app.request(`/api/obligations/${invoiceId}/credit-notes`, {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ creditNoteObligationId: creditNoteId }),
    });
    expect(linkRes.status).toBe(201);

    const bankCsv = [
      'Fecha;Descripcion;Cargo;Abono;N Operacion',
      '03/11/2026;TEF Logistica Austral RUT 76.086.428-5 Folio 5050;8.000.000;;OP-5050-1',
    ].join('\n');
    const bankRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ format: 'csv', content: bankCsv, status: 'complete' }),
    });
    expect(bankRes.status).toBe(200);

    // 4. Approve D1 on clean assessment
    const queueRes = await app.request('/api/queue', {
      headers: { authorization: 'Bearer session-a1' },
    });
    const queueJson = (await queueRes.json()) as {
      items: Array<{ obligationId: string; latestAssessment: { id: string; result: string } }>;
    };
    const cleanAssessment = queueJson.items.find((i) => i.obligationId === invoiceId)!
      .latestAssessment;
    expect(cleanAssessment.result).toBe('clean');

    const decRes = await app.request('/api/decisions', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({
        obligationId: invoiceId,
        expectedAssessmentId: cleanAssessment.id,
        action: 'approve_for_payment',
        idempotencyKey: `audit-bundle-approve-${invoiceId}`,
        rationale: 'Clean RPETC + reconciled net payment',
      }),
    });
    expect(decRes.status).toBe(201);

    // Capture DB clock_timestamp at t1 (clean state)
    const t1Row = await adminPool.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
    const t1Iso = t1Row.rows[0]!.ts.toISOString();

    // Download signed bundle at t1
    const bundleT1Res = await app.request(
      `/api/obligations/${invoiceId}/audit-bundle?asOf=${encodeURIComponent(t1Iso)}`,
      { headers: { authorization: 'Bearer session-a1' } },
    );
    expect(bundleT1Res.status).toBe(200);
    expect(bundleT1Res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(bundleT1Res.headers.get('content-disposition')).toBe(
      'attachment; filename="cotejo-audit-5050.json"',
    );

    const bundleT1 = (await bundleT1Res.json()) as SignedAuditBundle;
    expect(bundleT1Res.headers.get('x-cotejo-bundle-sha256')).toBe(
      bundleT1.integrity.payloadSha256,
    );
    expect(bundleT1Res.headers.get('x-cotejo-bundle-signature')).toBe(
      bundleT1.integrity.signature,
    );

    expect(bundleT1.payload.schemaVersion).toBe('cotejo.audit_bundle.v1');
    expect(bundleT1.payload.issuerLabel).toBe('cotejo-server');
    expect(bundleT1.payload.tenantId).toBe(tenantA);
    expect(bundleT1.payload.legalEntityId).toBe(entityA1);
    expect(bundleT1.payload.asOfRecordedAt).toBe(t1Iso);
    expect(bundleT1.payload.obligation.folio).toBe('5050');
    expect(bundleT1.payload.obligation.amountClp).toBe(8900000);
    expect(bundleT1.payload.ingestions).toHaveLength(1);
    expect(bundleT1.payload.linkedCreditNotes).toHaveLength(1);
    expect(bundleT1.payload.linkedCreditNotes[0]).toMatchObject({
      creditNoteObligationId: creditNoteId,
      folio: '901',
      amountClp: 900000,
    });
    expect(bundleT1.payload.evidence.some((e) => e.kind === 'bank_tx')).toBe(true);
    expect(bundleT1.payload.evidence.some((e) => e.kind === 'sii_rpetc_cession')).toBe(false);

    const t1CessionAssessments = bundleT1.payload.assessments.filter(
      (a) => a.controlKey === 'cl.sii.rpetc_cession',
    );
    expect(t1CessionAssessments.at(-1)?.result).toBe('clean');
    expect(
      bundleT1.payload.assessments.some((a) => a.controlKey === 'cl.bank.reconciliation'),
    ).toBe(true);
    expect(
      bundleT1.payload.assessments.some((a) => a.controlKey === 'cl.duplicate_obligation'),
    ).toBe(true);
    expect(bundleT1.payload.decisions).toHaveLength(1);
    expect(bundleT1.payload.decisions[0]?.events.map((e) => e.status)).toEqual(['active']);

    // 5. Late RPETC XML cession arrives at t2 -> transitions to exception & supersedes D1
    const lateXml = `
      <AEC><Cesion>
        <IdDTE><TipoDTE>33</TipoDTE><RUTEmisor>76.086.428-5</RUTEmisor><Folio>5050</Folio></IdDTE>
        <Cesionario><RUT>96.888.777-K</RUT><RazonSocial>Factoring Sur S.A.</RazonSocial></Cesionario>
        <FchCesion>2026-11-01</FchCesion>
      </Cesion></AEC>
    `;
    const rpetc2 = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({
        format: 'xml',
        content: lateXml,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetc2.status).toBe(200);

    // Download bundle at t2 (current time)
    const bundleT2Res = await app.request(`/api/obligations/${invoiceId}/audit-bundle`, {
      headers: { authorization: 'Bearer session-a1' },
    });
    expect(bundleT2Res.status).toBe(200);
    const bundleT2 = (await bundleT2Res.json()) as SignedAuditBundle;

    const t2CessionAssessments = bundleT2.payload.assessments.filter(
      (a) => a.controlKey === 'cl.sii.rpetc_cession',
    );
    expect(t2CessionAssessments.at(-1)?.result).toBe('exception');
    expect(bundleT2.payload.evidence.some((e) => e.kind === 'sii_rpetc_cession')).toBe(true);
    expect(bundleT2.payload.decisions[0]?.events.map((e) => e.status)).toEqual([
      'active',
      'superseded_by_recheck',
    ]);

    // Re-query historical AS OF t1 AFTER late cession: still clean!
    const bundleT1ReplayRes = await app.request(
      `/api/obligations/${invoiceId}/audit-bundle?asOf=${encodeURIComponent(t1Iso)}`,
      { headers: { authorization: 'Bearer session-a1' } },
    );
    expect(bundleT1ReplayRes.status).toBe(200);
    const bundleT1Replay = (await bundleT1ReplayRes.json()) as SignedAuditBundle;
    const replayCessionAssessments = bundleT1Replay.payload.assessments.filter(
      (a) => a.controlKey === 'cl.sii.rpetc_cession',
    );
    expect(replayCessionAssessments.at(-1)?.result).toBe('clean');
    expect(bundleT1Replay.payload.evidence.some((e) => e.kind === 'sii_rpetc_cession')).toBe(false);

    // Distinct hashes and signatures between t1 and t2
    expect(bundleT1.integrity.payloadSha256).not.toBe(bundleT2.integrity.payloadSha256);
    expect(bundleT1.integrity.signature).not.toBe(bundleT2.integrity.signature);

    // Both t1 and t2 bundles verify 200 OK via POST /api/audit-bundles/verify
    const verifyT1 = await app.request('/api/audit-bundles/verify', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ bundle: bundleT1 }),
    });
    expect(verifyT1.status).toBe(200);
    expect(await verifyT1.json()).toEqual({
      valid: true,
      reason: 'OK',
      computedSha256: bundleT1.integrity.payloadSha256,
    });

    const verifyT2 = await app.request('/api/audit-bundles/verify', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ bundle: bundleT2 }),
    });
    expect(verifyT2.status).toBe(200);
    expect(await verifyT2.json()).toEqual({
      valid: true,
      reason: 'OK',
      computedSha256: bundleT2.integrity.payloadSha256,
    });

    // 6. 1-byte payload tampering (amountClp +1 CLP) -> 422 PAYLOAD_HASH_MISMATCH
    const tamperedAmount: SignedAuditBundle = structuredClone(bundleT2);
    tamperedAmount.payload.obligation.amountClp += 1;

    const verifyTamperedAmount = await app.request('/api/audit-bundles/verify', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ bundle: tamperedAmount }),
    });
    expect(verifyTamperedAmount.status).toBe(422);
    const tamperedAmountJson = (await verifyTamperedAmount.json()) as {
      valid: boolean;
      reason: string;
      computedSha256: string;
    };
    expect(tamperedAmountJson.valid).toBe(false);
    expect(tamperedAmountJson.reason).toBe('PAYLOAD_HASH_MISMATCH');
    expect(tamperedAmountJson.computedSha256).toHaveLength(64);
    expect(tamperedAmountJson.computedSha256).not.toBe(bundleT2.integrity.payloadSha256);

    // 1-byte tampering on assessment result -> 422 PAYLOAD_HASH_MISMATCH
    const tamperedResult: SignedAuditBundle = structuredClone(bundleT2);
    tamperedResult.payload.assessments[tamperedResult.payload.assessments.length - 1]!.result =
      'clean';
    const verifyTamperedResult = await app.request('/api/audit-bundles/verify', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ bundle: tamperedResult }),
    });
    expect(verifyTamperedResult.status).toBe(422);
    expect(await verifyTamperedResult.json()).toMatchObject({
      valid: false,
      reason: 'PAYLOAD_HASH_MISMATCH',
    });

    // 7. Attacker recomputes payloadSha256 on tampered payload with forged signature -> 422 SIGNATURE_MISMATCH
    const rehashedSha256 = crypto
      .createHash('sha256')
      .update(canonicalizeJson(tamperedAmount.payload), 'utf8')
      .digest('hex');
    const forgedSignature = crypto
      .createHmac('sha256', 'attacker-wrong-secret')
      .update(
        `${rehashedSha256}:${tamperedAmount.payload.tenantId}:${tamperedAmount.payload.legalEntityId}:${tamperedAmount.payload.asOfRecordedAt}`,
        'utf8',
      )
      .digest('hex');
    const forgedBundle: SignedAuditBundle = {
      payload: tamperedAmount.payload,
      integrity: {
        ...tamperedAmount.integrity,
        payloadSha256: rehashedSha256,
        signature: forgedSignature,
      },
    };

    const verifyForged = await app.request('/api/audit-bundles/verify', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ bundle: forgedBundle }),
    });
    expect(verifyForged.status).toBe(422);
    expect(await verifyForged.json()).toEqual({
      valid: false,
      reason: 'SIGNATURE_MISMATCH',
      computedSha256: rehashedSha256,
    });

    // 8. Invalid schema -> 422 INVALID_SCHEMA
    const verifyInvalidSchema = await app.request('/api/audit-bundles/verify', {
      method: 'POST',
      headers: authA1,
      body: JSON.stringify({ bundle: { payload: { schemaVersion: 'wrong' } } }),
    });
    expect(verifyInvalidSchema.status).toBe(422);
    expect(await verifyInvalidSchema.json()).toEqual({
      valid: false,
      reason: 'INVALID_SCHEMA',
    });

    // 9. Bad asOf query -> 400 INVALID_AS_OF_TIMESTAMP
    const badAsOfRes = await app.request(
      `/api/obligations/${invoiceId}/audit-bundle?asOf=not-a-timestamp`,
      { headers: { authorization: 'Bearer session-a1' } },
    );
    expect(badAsOfRes.status).toBe(400);
    expect(await badAsOfRes.json()).toEqual({ error: 'INVALID_AS_OF_TIMESTAMP' });

    // 10. Cross-tenant & other legal-entity requests MUST fail closed with 404 NOT_FOUND (FORCE RLS)
    const otherEntityRes = await app.request(`/api/obligations/${invoiceId}/audit-bundle`, {
      headers: { authorization: 'Bearer session-a2' },
    });
    expect(otherEntityRes.status).toBe(404);
    expect(await otherEntityRes.json()).toEqual({ error: 'NOT_FOUND' });

    const otherTenantRes = await app.request(`/api/obligations/${invoiceId}/audit-bundle`, {
      headers: { authorization: 'Bearer session-b1' },
    });
    expect(otherTenantRes.status).toBe(404);
    expect(await otherTenantRes.json()).toEqual({ error: 'NOT_FOUND' });

    // 11. CSRF guard blocks cross-origin POST /api/audit-bundles/verify
    const csrfBlocked = await app.request('/api/audit-bundles/verify', {
      method: 'POST',
      headers: {
        authorization: 'Bearer session-a1',
        'content-type': 'application/json',
        origin: 'https://attacker.example',
      },
      body: JSON.stringify({ bundle: bundleT2 }),
    });
    expect(csrfBlocked.status).toBe(403);
    expect(await csrfBlocked.json()).toMatchObject({ error: 'CSRF_BLOCKED' });
  });
});
