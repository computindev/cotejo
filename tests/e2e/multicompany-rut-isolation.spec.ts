import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { assertRuntimeRole, withTenantTx } from '../../packages/db/src/client.js';

/**
 * Issue #22 — Evidencia de cierre:
 * Demostración autónoma en navegador con dos estudios, tres entidades y roles distintos.
 * Se revoca una invitación durante la revisión y no se entrega información posterior.
 */

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

function loadPg() {
  const req = createRequire(path.resolve(__dirname, '../../packages/db/package.json'));
  return req('pg') as typeof import('pg');
}

function computeRutDv(digits: string): string {
  let sum = 0;
  let mul = 2;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    sum += Number(digits[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const rem = 11 - (sum % 11);
  if (rem === 11) return '0';
  if (rem === 10) return 'K';
  return String(rem);
}

function makeUniqueRut(seedNum: number): string {
  const digits = String(72_000_000 + (seedNum % 23_000_000));
  return `${digits}-${computeRutDv(digits)}`;
}

async function signInInBrowser(page: Page, email: string, password: string) {
  await page.goto('/?view=multicompany');
  await expect(page.getByRole('heading', { name: 'Iniciar sesión en Cotejo' })).toBeVisible();
  await page.getByLabel('Correo corporativo').fill(email);
  await page.getByLabel('Contraseña').fill(password);
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
  await expect(page.getByRole('heading', { name: 'Bandeja multiempresa y resumen móvil' })).toBeVisible();
}

test.describe('Issue #22: Autonomous browser demonstration (2 firms, 3 entities, distinct roles, mid-review revocation)', () => {
  test('isolates two firms across three RUTs, replicates routine template without data, redacts mobile viewer detail, and cuts access mid-review without affecting other entities', async ({
    browser,
    baseURL,
  }) => {
    const serverOrigin = (baseURL ?? 'http://127.0.0.1:4100').replace(/\/$/, '');
    const pg = loadPg();
    const adminPool = new pg.Pool({ connectionString: ADMIN_URL });
    const runtimePool = new pg.Pool({ connectionString: RUNTIME_URL });
    const authPool = new pg.Pool({ connectionString: AUTH_URL });

    const salt = Number.parseInt(crypto.randomBytes(3).toString('hex'), 16);
    const suffix = crypto.randomBytes(4).toString('hex');
    const password = 'CotejoBrowser2026!';

    const tenantFirm1 = crypto.randomUUID();
    const tenantFirm2 = crypto.randomUUID();
    const entity1 = crypto.randomUUID();
    const entity2 = crypto.randomUUID();
    const entity3 = crypto.randomUUID();

    const rut1 = makeUniqueRut(salt + 101);
    const rut2 = makeUniqueRut(salt + 202);
    const rut3 = makeUniqueRut(salt + 303);
    const supplierRut = makeUniqueRut(salt + 404);
    const factoringRut = makeUniqueRut(salt + 505);

    const owner1Email = `pw-owner1-${suffix}@norte.test`;
    const reviewer1Email = `pw-rev1-${suffix}@norte.test`;
    const viewer2Email = `pw-viewer2-${suffix}@sur.test`;

    async function signUpViaApi(email: string, name: string): Promise<string> {
      const res = await fetch(`${serverOrigin}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: serverOrigin,
        },
        body: JSON.stringify({ email, password, name }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { user: { id: string } };
      return data.user.id;
    }

    try {
      // 1. Seed 2 firms (tenants) & 3 isolated synthetic legal entities (RUTs)
      await adminPool.query(
        `INSERT INTO tenants (id, name) VALUES ($1, 'Estudio Contable Norte PW'), ($2, 'Estudio Contable Sur PW')`,
        [tenantFirm1, tenantFirm2],
      );
      await adminPool.query(
        `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
         VALUES
           ($1, $2, 'Taller Norte Uno SpA', 'CL'),
           ($1, $3, 'Servicios Norte Dos Ltda', 'CL'),
           ($4, $5, 'Agrícola Sur Tres SpA', 'CL')`,
        [tenantFirm1, entity1, entity2, tenantFirm2, entity3],
      );
      await adminPool.query(
        `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
         VALUES
           ($1, $2, $3, 'CL_RUT', $4),
           ($1, $5, $6, 'CL_RUT', $7),
           ($8, $9, $10, 'CL_RUT', $11)`,
        [
          tenantFirm1,
          entity1,
          crypto.randomUUID(),
          rut1,
          entity2,
          crypto.randomUUID(),
          rut2,
          tenantFirm2,
          entity3,
          crypto.randomUUID(),
          rut3,
        ],
      );

      // Seed synthetic obligations & offline heartbeat under app_runtime with FORCE RLS
      const now = new Date();
      const validUntil = new Date(now.getTime() + 16 * 60 * 60 * 1000);
      const issuedAt = new Date(now.getTime() - 12 * 24 * 60 * 60 * 1000);

      async function seedEntityData(
        tenantId: string,
        legalEntityId: string,
        folio: string,
        amountClp: number,
        withCession: boolean,
        withOfflineHeartbeat: boolean,
      ) {
        const client = await runtimePool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
          await client.query(`SELECT set_config('app.legal_entity_id', $1, true)`, [legalEntityId]);

          const snapRcvId = crypto.randomUUID();
          const snapRpetcId = crypto.randomUUID();
          const snapBankId = crypto.randomUUID();
          const windowStart = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);
          await client.query(
            `INSERT INTO source_snapshots
               (tenant_id, legal_entity_id, id, source, status, effective_at, valid_until, payload_sha256, window_start, window_end)
             VALUES
               ($1, $2, $3, 'sii_rcv', 'complete', $4, $5, $6, NULL, NULL),
               ($1, $2, $7, 'sii_rpetc', 'complete', $4, $5, $8, $11, $5),
               ($1, $2, $9, 'bank_feed', 'complete', $4, $5, $10, NULL, NULL)`,
            [
              tenantId,
              legalEntityId,
              snapRcvId,
              now,
              validUntil,
              `pw-rcv-${folio}-${suffix}`,
              snapRpetcId,
              `pw-rpetc-${folio}-${suffix}`,
              snapBankId,
              `pw-bank-${folio}-${suffix}`,
              windowStart,
            ],
          );

          const oblId = crypto.randomUUID();
          await client.query(
            `INSERT INTO obligations
               (tenant_id, legal_entity_id, id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at)
             VALUES ($1, $2, $3, $4, $5, 'dte_33', $6, $7, $7)`,
            [tenantId, legalEntityId, oblId, supplierRut, folio, amountClp, issuedAt],
          );
          await client.query(
            `INSERT INTO obligation_ingestions
               (tenant_id, legal_entity_id, id, obligation_id, source, raw_hash, is_duplicate, issuer_name)
             VALUES ($1, $2, $3, $4, 'sii_rcv_csv', $5, false, $6)`,
            [
              tenantId,
              legalEntityId,
              crypto.randomUUID(),
              oblId,
              `pw-hash-${folio}-${suffix}`,
              `Proveedor Sintético ${folio} SpA`,
            ],
          );

          if (withCession) {
            const evId = crypto.randomUUID();
            await client.query(
              `INSERT INTO evidence
                 (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at)
               VALUES ($1, $2, $3, $4, $5, 'sii_rpetc_cession', $6::jsonb, $7)`,
              [
                tenantId,
                legalEntityId,
                evId,
                oblId,
                snapRpetcId,
                JSON.stringify({
                  cessionId: `PW-CES-${folio}`,
                  cessionaireRut: factoringRut,
                  cessionaireName: 'Factoring Demo PW S.A.',
                }),
                now,
              ],
            );
            const assId = crypto.randomUUID();
            await client.query(
              `INSERT INTO assessments
                 (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at)
               VALUES ($1, $2, $3, $4, 'cl.sii.rpetc_cession', 'exception', 'CESSION_DETECTED', 'Factura cedida a factoring', NULL, $5)`,
              [tenantId, legalEntityId, assId, oblId, now],
            );
          } else {
            const assId = crypto.randomUUID();
            await client.query(
              `INSERT INTO assessments
                 (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at)
               VALUES ($1, $2, $3, $4, 'cl.sii.rpetc_cession', 'clean', 'NO_CESSION_FOUND', 'Sin cesiones vigentes', $5, $6)`,
              [tenantId, legalEntityId, assId, oblId, validUntil, now],
            );
          }

          if (withOfflineHeartbeat) {
            await client.query(
              `INSERT INTO entity_sync_heartbeats
                 (id, tenant_id, legal_entity_id, device_id, device_state, last_sync_at, reported_by_actor_id)
               VALUES ($1, $2, $3, 'laptop-taller-01', 'device_offline', $4, 'pw-seed')`,
              [crypto.randomUUID(), tenantId, legalEntityId, new Date(now.getTime() - 3_600_000)],
            );
          }

          await client.query('COMMIT');
        } finally {
          client.release();
        }
      }

      await seedEntityData(tenantFirm1, entity1, '8801', 3_420_000, true, true);
      await seedEntityData(tenantFirm1, entity2, '8802', 910_000, false, false);
      await seedEntityData(tenantFirm2, entity3, '8803', 6_150_000, true, false);

      // 2. Register 3 distinct-role users across the 2 firms
      const owner1Id = await signUpViaApi(owner1Email, 'Dueño Taller Norte');
      const reviewer1Id = await signUpViaApi(reviewer1Email, 'Revisora Estudio Norte');
      const viewer2Id = await signUpViaApi(viewer2Email, 'Lectura Estudio Sur');

      // Assign memberships & separate per-entity invitations
      await authPool.query(
        `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role)
         VALUES
           ($1, $2, $3, $4, 'owner'),
           ($5, $6, $3, $4, 'analyst'),
           ($7, $6, $3, $8, 'analyst'),
           ($9, $10, $11, $12, 'viewer')`,
        [
          crypto.randomUUID(),
          owner1Id,
          tenantFirm1,
          entity1,
          crypto.randomUUID(),
          reviewer1Id,
          crypto.randomUUID(),
          entity2,
          crypto.randomUUID(),
          viewer2Id,
          tenantFirm2,
          entity3,
        ],
      );

      async function insertInvitation(args: {
        tenantId: string;
        legalEntityId: string;
        entityRut: string;
        firmId: string;
        firmName: string;
        userId: string;
        email: string;
        role: string;
        capabilities: string[];
        fields: string[];
      }) {
        const client = await runtimePool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [args.tenantId]);
          await client.query(`SELECT set_config('app.legal_entity_id', $1, true)`, [
            args.legalEntityId,
          ]);
          const invId = crypto.randomUUID();
          await client.query(
            `INSERT INTO entity_invitations
               (id, tenant_id, legal_entity_id, entity_rut, firm_id, firm_name,
                invitee_user_id, invitee_email, role, capabilities, allowed_mobile_fields,
                valid_from, valid_until, invited_by_actor_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text[], $11::text[], $12, $13, $14)`,
            [
              invId,
              args.tenantId,
              args.legalEntityId,
              args.entityRut,
              args.firmId,
              args.firmName,
              args.userId,
              args.email,
              args.role,
              args.capabilities,
              args.fields,
              new Date(now.getTime() - 60_000),
              new Date(now.getTime() + 86_400_000),
              owner1Email,
            ],
          );
          await client.query(
            `INSERT INTO entity_invitation_events
               (id, tenant_id, legal_entity_id, invitation_id, event_type, reason_code, actor_id)
             VALUES ($1, $2, $3, $4, 'invited', 'PW_DEMO_INVITE', $5)`,
            [crypto.randomUUID(), args.tenantId, args.legalEntityId, invId, owner1Email],
          );
          await client.query('COMMIT');
        } finally {
          client.release();
        }
      }

      await insertInvitation({
        tenantId: tenantFirm1,
        legalEntityId: entity1,
        entityRut: rut1,
        firmId: 'firm-norte',
        firmName: 'Estudio Contable Norte PW',
        userId: reviewer1Id,
        email: reviewer1Email,
        role: 'analyst',
        capabilities: ['read', 'review'],
        fields: [
          'status',
          'urgency',
          'responsible',
          'validity',
          'coverage',
          'last_sync',
          'amounts',
          'supplier_name',
          'folio',
        ],
      });
      await insertInvitation({
        tenantId: tenantFirm1,
        legalEntityId: entity2,
        entityRut: rut2,
        firmId: 'firm-norte',
        firmName: 'Estudio Contable Norte PW',
        userId: reviewer1Id,
        email: reviewer1Email,
        role: 'analyst',
        capabilities: ['read', 'review'],
        fields: [
          'status',
          'urgency',
          'responsible',
          'validity',
          'coverage',
          'last_sync',
          'amounts',
          'supplier_name',
          'folio',
        ],
      });
      await insertInvitation({
        tenantId: tenantFirm2,
        legalEntityId: entity3,
        entityRut: rut3,
        firmId: 'firm-sur',
        firmName: 'Estudio Contable Sur PW',
        userId: viewer2Id,
        email: viewer2Email,
        role: 'viewer',
        capabilities: ['read'],
        fields: ['status', 'urgency', 'responsible', 'validity', 'coverage', 'last_sync'],
      });

      // 3. Browser Context 1: Firm 1 Reviewer on small mobile phone (360x740)
      const rev1Context = await browser.newContext({ viewport: { width: 360, height: 740 } });
      const rev1Page = await rev1Context.newPage();
      const pageErrors: string[] = [];
      rev1Page.on('pageerror', (err) => pageErrors.push(err.message));

      await signInInBrowser(rev1Page, reviewer1Email, password);

      // Mobile viewport: zero horizontal overflow
      const hasOverflow = await rev1Page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(hasOverflow).toBe(false);

      // Sees ONLY Entity 1 & Entity 2 in portfolio (ZERO Firm 2 / Entity 3)
      await expect(rev1Page.getByTestId('mc-active-entity')).toContainText('Taller Norte Uno SpA');
      await expect(rev1Page.getByTestId('mc-active-entity')).toContainText(rut1);
      await expect(rev1Page.getByTestId('mc-portfolio-list')).toContainText('Servicios Norte Dos Ltda');
      await expect(rev1Page.getByTestId('mc-portfolio-list')).not.toContainText('Agrícola Sur Tres SpA');
      await expect(rev1Page.getByTestId('mc-portfolio-list')).not.toContainText(rut3);

      // Surfaces device_offline, stale status, and Entity 1's own pending item (8801)
      await expect(rev1Page.getByTestId('mc-device-state')).toContainText('Equipo local apagado');
      await expect(rev1Page.getByTestId('mc-stale-state')).toContainText('Estado obsoleto');
      await expect(rev1Page.getByTestId('mc-pending-items')).toContainText('Factura 8801');
      await expect(rev1Page.getByTestId('mc-pending-items')).not.toContainText('8802');
      await expect(rev1Page.getByTestId('mc-pending-items')).not.toContainText('8803');

      // Sorting controls work cleanly (Responsable, Vigencia, Urgencia)
      await rev1Page.getByRole('button', { name: 'Responsable' }).click();
      await rev1Page.getByRole('button', { name: 'Vigencia' }).click();
      await rev1Page.getByRole('button', { name: 'Urgencia' }).click();

      // Replicate declarative routine template from Entity 1 -> Entity 2 (ZERO data copied)
      await rev1Page.getByRole('button', { name: 'Guardar plantilla en este RUT' }).click();
      await expect(rev1Page.getByTestId('mc-templates-list')).toContainText('rutina-semanal-pagos');
      await rev1Page.getByRole('button', { name: 'Replicar sin datos' }).click();
      await expect(rev1Page.getByTestId('mc-replication-result')).toContainText(
        'Expedientes copiados: 0 · Credenciales: 0 · Permisos: 0',
      );

      // Generate zero-leakage external notice (no RUT, no amount, no authority token)
      await rev1Page.getByRole('button', { name: 'Generar aviso externo seguro' }).click();
      const noticePreview = rev1Page.getByTestId('mc-external-notice-preview');
      await expect(noticePreview).toContainText('Token de autoridad: false');
      await expect(noticePreview).not.toContainText(rut1);
      await expect(noticePreview).not.toContainText('3.420.000');
      await expect(noticePreview).not.toContainText('8801');

      // Explicitly switch to Entity 2 and back to Entity 1 so cotejo_active_entity cookie binds Entity 1
      await rev1Page.getByRole('button', { name: 'Cambiar a este RUT' }).click();
      await expect(rev1Page.getByTestId('mc-active-entity')).toContainText('Servicios Norte Dos Ltda');
      await expect(rev1Page.getByTestId('mc-pending-items')).toContainText('Factura 8802');
      await expect(rev1Page.getByTestId('mc-pending-items')).not.toContainText('8801');
      await rev1Page.getByRole('button', { name: 'Cambiar a este RUT' }).click();
      await expect(rev1Page.getByTestId('mc-active-entity')).toContainText('Taller Norte Uno SpA');
      await expect(rev1Page.getByTestId('mc-pending-items')).toContainText('Factura 8801');

      // 4. Browser Context 2: Firm 2 Viewer (Entity 3 only, restricted mobile fields)
      const viewer2Context = await browser.newContext({ viewport: { width: 375, height: 740 } });
      const viewer2Page = await viewer2Context.newPage();
      await signInInBrowser(viewer2Page, viewer2Email, password);

      await expect(viewer2Page.getByTestId('mc-active-entity')).toContainText('Agrícola Sur Tres SpA');
      await expect(viewer2Page.getByTestId('mc-portfolio-list')).not.toContainText('Taller Norte Uno SpA');
      await expect(viewer2Page.getByTestId('mc-pending-items')).toContainText('Monto oculto');
      await expect(viewer2Page.getByTestId('mc-pending-items')).toContainText(
        'Confirmación bloqueada: ROLE_CANNOT_APPROVE',
      );
      await expect(viewer2Page.getByTestId('mc-pending-items')).not.toContainText('6.150.000');
      await expect(viewer2Page.getByTestId('mc-pending-items')).not.toContainText('8803');

      // 5. Browser Context 3: Entity 1 Owner revokes Firm 1 Reviewer mid-review!
      const owner1Context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const owner1Page = await owner1Context.newPage();
      await signInInBrowser(owner1Page, owner1Email, password);

      const invRow = owner1Page.getByTestId(`invitation-${reviewer1Email}`);
      await expect(invRow).toBeVisible();
      await invRow.getByRole('button', { name: 'Revocar invitación' }).click();
      await expect(invRow).toContainText('revoked');
      await expect(owner1Page.getByTestId('mc-audit-trail-count')).toContainText('2');

      // 6a. Back to Firm 1 Reviewer mid-review WITHOUT reload: very next query fails closed!
      await rev1Page.getByRole('button', { name: 'Responsable' }).click();
      await expect(rev1Page.getByTestId('multicompany-access-denied')).toBeVisible();
      await expect(rev1Page.locator('body')).not.toContainText('Factura 8801');
      await expect(rev1Page.locator('body')).not.toContainText('3.420.000');

      // 6b. Reload after revocation: activeScope is null (no silent fallback) & ZERO Entity 1 data!
      await rev1Page.reload();
      await expect(rev1Page.getByTestId('no-active-entity-scope')).toBeVisible();
      await expect(rev1Page.locator('body')).not.toContainText('Factura 8801');
      await expect(rev1Page.locator('body')).not.toContainText('3.420.000');

      // Reviewer switches explicitly to unaffected Entity 2 -> Entity 1 is gone from portfolio,
      // Entity 2 has the replicated template and ONLY Folio 8802!
      await rev1Page
        .getByRole('button', { name: new RegExp(`Abrir Servicios Norte Dos Ltda`) })
        .click();
      await expect(rev1Page.getByTestId('mc-active-entity')).toContainText(
        'Servicios Norte Dos Ltda',
      );
      await expect(rev1Page.getByTestId('mc-portfolio-list')).not.toContainText(
        'Taller Norte Uno SpA',
      );
      await expect(rev1Page.getByTestId('mc-pending-items')).toContainText('Factura 8802');
      await expect(rev1Page.getByTestId('mc-pending-items')).not.toContainText('8801');
      await expect(rev1Page.getByTestId('mc-templates-list')).toContainText('rutina-semanal-pagos');

      // Firm 2 Viewer on Entity 3 remains completely unaffected
      await viewer2Page.reload();
      await expect(viewer2Page.getByTestId('mc-active-entity')).toContainText('Agrícola Sur Tres SpA');

      expect(pageErrors).toEqual([]);

      await rev1Context.close();
      await viewer2Context.close();
      await owner1Context.close();
    } finally {
      await runtimePool.end();
      await authPool.end();
      await adminPool.end();
    }
  });
});

test.describe('Issue #76: Multicompany reauthentication vs explicit final revision approval', () => {
  test('separates preview/reauth/confirm/receipt across two companies and roles, enforces 0 decisions on reauth/cancel/RUT-switch/account-change/expiry, guards double-click, and shows local-only guidance without remote approval', async ({
    browser,
    baseURL,
  }) => {
    const serverOrigin = (baseURL ?? 'http://127.0.0.1:4100').replace(/\/$/, '');
    const pg = loadPg();
    const adminPool = new pg.Pool({ connectionString: ADMIN_URL });
    const runtimePool = new pg.Pool({ connectionString: RUNTIME_URL });
    const authPool = new pg.Pool({ connectionString: AUTH_URL });

    const salt = Number.parseInt(crypto.randomBytes(3).toString('hex'), 16);
    const suffix = crypto.randomBytes(4).toString('hex');
    const password = 'CotejoReauth2026!';
    const rawAccountNumber = '00998877665566';

    const tenantId = crypto.randomUUID();
    const entityLogistica = crypto.randomUUID();
    const entityInmobiliaria = crypto.randomUUID();
    const rutLogistica = makeUniqueRut(salt + 611);
    const rutInmobiliaria = makeUniqueRut(salt + 722);
    const supplierRut = makeUniqueRut(salt + 833);

    const approverEmail = `pw-cfo-${suffix}@andino.test`;
    const analystEmail = `pw-analyst-${suffix}@andino.test`;

    async function signUpViaApi(email: string, name: string): Promise<string> {
      const res = await fetch(`${serverOrigin}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: serverOrigin },
        body: JSON.stringify({ email, password, name }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { user: { id: string } };
      return data.user.id;
    }

    async function assertPg17ForceRlsRuntime() {
      // Hard Invariant #3: PG17 + non-superuser/non-bypassrls app_runtime + effective FORCE RLS
      const verRes = await runtimePool.query<{ server_version_num: string }>(
        `SHOW server_version_num`,
      );
      const versionNum = Number(verRes.rows[0]?.server_version_num ?? '0');
      expect(versionNum, 'Expected PostgreSQL 17+').toBeGreaterThanOrEqual(170000);

      const verifiedRole = await assertRuntimeRole(runtimePool, 'app_runtime');
      expect(verifiedRole.currentUser).toBe('app_runtime');
      expect(verifiedRole.sessionUser).toBe('app_runtime');

      const requiredRlsTables = [
        'obligations',
        'obligation_ingestions',
        'source_snapshots',
        'assessments',
        'assessment_evidence',
        'decisions',
        'payees',
        'payee_accounts',
        'payee_account_events',
        'approval_step_up_challenges',
        'approval_bindings',
        'approval_binding_events',
        'entity_sync_heartbeats',
      ];
      const rlsRes = await runtimePool.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = ANY($1::text[])`,
        [requiredRlsTables],
      );
      expect(rlsRes.rows.map((r) => r.relname).sort()).toEqual([...requiredRlsTables].sort());
      for (const row of rlsRes.rows) {
        expect(row.relrowsecurity, `RLS disabled on ${row.relname}`).toBe(true);
        expect(row.relforcerowsecurity, `FORCE RLS disabled on ${row.relname}`).toBe(true);
      }
    }

    async function countDecisionsAndBindings(
      legalEntityId: string,
      obligationId: string,
    ): Promise<{ decisions: number; bindings: number }> {
      return withTenantTx(
        runtimePool,
        { tenantId, legalEntityId },
        async (client) => {
          const gucRes = await client.query<{ tid: string; eid: string }>(
            `SELECT current_setting('app.tenant_id', true) AS tid,
                    current_setting('app.legal_entity_id', true) AS eid`,
          );
          expect(gucRes.rows[0]).toEqual({ tid: tenantId, eid: legalEntityId });
          const dRes = await client.query<{ c: string }>(
            `SELECT count(*)::text AS c FROM decisions
              WHERE tenant_id = $1 AND legal_entity_id = $2 AND obligation_id = $3`,
            [tenantId, legalEntityId, obligationId],
          );
          const bRes = await client.query<{ c: string }>(
            `SELECT count(*)::text AS c FROM approval_bindings
              WHERE tenant_id = $1 AND legal_entity_id = $2 AND obligation_id = $3`,
            [tenantId, legalEntityId, obligationId],
          );
          return {
            decisions: Number(dRes.rows[0]?.c ?? '0'),
            bindings: Number(bRes.rows[0]?.c ?? '0'),
          };
        },
        { readOnly: true },
      );
    }

    try {
      await assertPg17ForceRlsRuntime();

      // 1. Seed 2 synthetic companies under Grupo Andino
      await adminPool.query(
        `INSERT INTO tenants (id, name) VALUES ($1, 'Grupo Andino Sintetico')`,
        [tenantId],
      );
      await adminPool.query(
        `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
         VALUES
           ($1, $2, 'Andino Logistica SpA', 'CL'),
           ($1, $3, 'Andino Inmobiliaria Ltda', 'CL')`,
        [tenantId, entityLogistica, entityInmobiliaria],
      );
      await adminPool.query(
        `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
         VALUES
           ($1, $2, $3, 'CL_RUT', $4),
           ($1, $5, $6, 'CL_RUT', $7)`,
        [
          tenantId,
          entityLogistica,
          crypto.randomUUID(),
          rutLogistica,
          entityInmobiliaria,
          crypto.randomUUID(),
          rutInmobiliaria,
        ],
      );

      const now = new Date();
      const validUntil = new Date(now.getTime() + 18 * 60 * 60 * 1000);
      const issuedAt = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
      const windowStart = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);

      const obl4101 = crypto.randomUUID();
      const obl4102 = crypto.randomUUID();
      const obl4103 = crypto.randomUUID();
      const obl5201 = crypto.randomUUID();
      const payeeLogId = crypto.randomUUID();
      const accountLogId = crypto.randomUUID();

      // Seed Andino Logistica SpA via withTenantTx (app_runtime + FORCE RLS)
      await withTenantTx(
        runtimePool,
        { tenantId, legalEntityId: entityLogistica },
        async (client) => {
          const snapRpetcLogId = crypto.randomUUID();
          await client.query(
            `INSERT INTO source_snapshots
               (tenant_id, legal_entity_id, id, source, status, effective_at, valid_until, payload_sha256, window_start, window_end)
             VALUES
               ($1, $2, $3, 'sii_rcv', 'complete', $4, $5, $6, $11, $5),
               ($1, $2, $7, 'sii_rpetc', 'complete', $4, $5, $8, $11, $5),
               ($1, $2, $9, 'bank_feed', 'complete', $4, $5, $10, $11, $5)`,
            [
              tenantId,
              entityLogistica,
              crypto.randomUUID(),
              now,
              validUntil,
              `pw76-rcv-log-${suffix}`,
              snapRpetcLogId,
              `pw76-rpetc-log-${suffix}`,
              crypto.randomUUID(),
              `pw76-bank-log-${suffix}`,
              windowStart,
            ],
          );

          await client.query(
            `INSERT INTO payees
               (id, tenant_id, legal_entity_id, issuer_rut, legal_name, provenance_source, provenance_ref, created_by_actor_id)
             VALUES ($1, $2, $3, $4, 'Transportes Australes SpA', 'supplier_onboarding', 'onb-andino-01', 'analyst@andino.test')`,
            [payeeLogId, tenantId, entityLogistica, supplierRut],
          );
          const accountFingerprint = crypto
            .createHash('sha256')
            .update(`001:checking:${rawAccountNumber}`)
            .digest('hex');
          await client.query(
            `INSERT INTO payee_accounts
               (id, tenant_id, legal_entity_id, payee_id, bank_code, account_type,
                account_last4, account_fingerprint_sha256, currency, provenance_source, provenance_ref, proposed_by_actor_id)
             VALUES ($1, $2, $3, $4, '001', 'checking', '5566', $5, 'CLP', 'bank_confirmation', 'cert-andino-01', 'analyst@andino.test')`,
            [accountLogId, tenantId, entityLogistica, payeeLogId, accountFingerprint],
          );
          await client.query(
            `INSERT INTO payee_account_events
               (id, tenant_id, legal_entity_id, payee_id, account_id, event_type,
                verification_channel, verification_ref, valid_until, actor_id, actor_is_human, reason_code)
             VALUES
               ($1, $2, $3, $4, $5, 'proposed', NULL, NULL, NULL, 'analyst@andino.test', true, 'PROPOSED'),
               ($6, $2, $3, $4, $5, 'verified', 'known_callback', 'cb-andino-01', $7, 'controller@andino.test', true, 'VERIFIED')`,
            [
              crypto.randomUUID(),
              tenantId,
              entityLogistica,
              payeeLogId,
              accountLogId,
              crypto.randomUUID(),
              new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
            ],
          );

          for (const inv of [
            { id: obl4101, folio: '4101', amount: 1_250_000 },
            { id: obl4102, folio: '4102', amount: 980_000 },
            { id: obl4103, folio: '4103', amount: 740_000 },
          ]) {
            await client.query(
              `INSERT INTO obligations
                 (tenant_id, legal_entity_id, id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at)
               VALUES ($1, $2, $3, $4, $5, 'dte_33', $6, $7, $7)`,
              [tenantId, entityLogistica, inv.id, supplierRut, inv.folio, inv.amount, issuedAt],
            );
            await client.query(
              `INSERT INTO obligation_ingestions
                 (tenant_id, legal_entity_id, id, obligation_id, source, raw_hash, is_duplicate, issuer_name)
               VALUES ($1, $2, $3, $4, 'sii_rcv_csv', $5, false, 'Transportes Australes SpA')`,
              [
                tenantId,
                entityLogistica,
                crypto.randomUUID(),
                inv.id,
                `pw76-hash-${inv.folio}-${suffix}`,
              ],
            );
            const assId = crypto.randomUUID();
            await client.query(
              `INSERT INTO assessments
                 (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at)
               VALUES ($1, $2, $3, $4, 'cl.sii.rpetc_cession', 'clean', 'NO_CESSION_FOUND', 'Sin cesiones vigentes', $5, $6)`,
              [tenantId, entityLogistica, assId, inv.id, validUntil, now],
            );
            await client.query(
              `INSERT INTO assessment_evidence
                 (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
               VALUES ($1, $2, $3, $4, NULL)`,
              [tenantId, entityLogistica, assId, snapRpetcLogId],
            );
          }
        },
        { serializeEntityWrites: true },
      );

      // Seed Andino Inmobiliaria Ltda via withTenantTx & verify effective cross-entity FORCE RLS isolation
      await withTenantTx(
        runtimePool,
        { tenantId, legalEntityId: entityInmobiliaria },
        async (client) => {
          // Verify FORCE RLS blocks reading entityLogistica's obligation from entityInmobiliaria scope
          const leakedRes = await client.query<{ id: string }>(
            `SELECT id FROM obligations WHERE id = $1`,
            [obl4101],
          );
          expect(leakedRes.rows).toHaveLength(0);

          await client.query(
            `INSERT INTO source_snapshots
               (tenant_id, legal_entity_id, id, source, status, effective_at, valid_until, payload_sha256, window_start, window_end)
             VALUES
               ($1, $2, $3, 'sii_rcv', 'complete', $4, $5, $6, $11, $5),
               ($1, $2, $7, 'sii_rpetc', 'complete', $4, $5, $8, $11, $5),
               ($1, $2, $9, 'bank_feed', 'complete', $4, $5, $10, $11, $5)`,
            [
              tenantId,
              entityInmobiliaria,
              crypto.randomUUID(),
              now,
              validUntil,
              `pw76-rcv-inm-${suffix}`,
              crypto.randomUUID(),
              `pw76-rpetc-inm-${suffix}`,
              crypto.randomUUID(),
              `pw76-bank-inm-${suffix}`,
              windowStart,
            ],
          );
          await client.query(
            `INSERT INTO obligations
               (tenant_id, legal_entity_id, id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at)
             VALUES ($1, $2, $3, $4, '5201', 'dte_33', 2400000, $5, $5)`,
            [tenantId, entityInmobiliaria, obl5201, supplierRut, issuedAt],
          );
          await client.query(
            `INSERT INTO obligation_ingestions
               (tenant_id, legal_entity_id, id, obligation_id, source, raw_hash, is_duplicate, issuer_name)
             VALUES ($1, $2, $3, $4, 'sii_rcv_csv', $5, false, 'Constructora Austral SpA')`,
            [tenantId, entityInmobiliaria, crypto.randomUUID(), obl5201, `pw76-hash-5201-${suffix}`],
          );
          await client.query(
            `INSERT INTO assessments
               (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at)
             VALUES ($1, $2, $3, $4, 'cl.sii.rpetc_cession', 'clean', 'NO_CESSION_FOUND', 'Sin cesiones vigentes', $5, $6)`,
            [tenantId, entityInmobiliaria, crypto.randomUUID(), obl5201, validUntil, now],
          );
          await client.query(
            `INSERT INTO entity_sync_heartbeats
               (id, tenant_id, legal_entity_id, device_id, device_state, last_sync_at, reported_by_actor_id)
             VALUES ($1, $2, $3, 'pc-inmobiliaria-01', 'device_offline', $4, 'pw-seed')`,
            [crypto.randomUUID(), tenantId, entityInmobiliaria, new Date(now.getTime() - 1_800_000)],
          );
        },
        { serializeEntityWrites: true },
      );

      // 2. Register 2 distinct roles: CFO approver (both entities) & Analyst reviewer (Logistica only, no approve)
      const approverId = await signUpViaApi(approverEmail, 'CFO Andino');
      const analystId = await signUpViaApi(analystEmail, 'Analista Andino');
      await authPool.query(
        `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role)
         VALUES
           ($1, $2, $3, $4, 'cfo'),
           ($5, $2, $3, $6, 'cfo'),
           ($7, $8, $3, $4, 'analyst')`,
        [
          crypto.randomUUID(),
          approverId,
          tenantId,
          entityLogistica,
          crypto.randomUUID(),
          entityInmobiliaria,
          crypto.randomUUID(),
          analystId,
        ],
      );

      // 3. Role boundary check: Analyst sees Factura 4101 but CANNOT approve
      const analystCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const analystPage = await analystCtx.newPage();
      await signInInBrowser(analystPage, analystEmail, password);
      await expect(analystPage.getByTestId('mc-active-entity')).toContainText('Andino Logistica SpA');
      await expect(analystPage.getByTestId('mc-item-4101')).toContainText(
        'Confirmación bloqueada: ROLE_CANNOT_APPROVE',
      );
      await expect(analystPage.getByTestId('mc-open-approval-preview-4101')).toHaveCount(0);
      await analystCtx.close();

      // 4. Approver flow across Andino Logistica SpA & Andino Inmobiliaria Ltda
      const approverCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await approverCtx.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await signInInBrowser(page, approverEmail, password);

      // Ensure we start on Andino Logistica SpA
      const activeText = await page.getByTestId('mc-active-entity').textContent();
      if (!activeText?.includes('Andino Logistica SpA')) {
        await page
          .getByTestId(`portfolio-rut-${rutLogistica}`)
          .getByRole('button', { name: 'Cambiar a este RUT' })
          .click();
        await expect(page.getByTestId('mc-active-entity')).toContainText('Andino Logistica SpA');
      }

      // --- Scenario A: Preview -> Reauth alone leaves 0 decisions -> Cancel leaves 0 decisions ---
      await page.getByTestId('mc-open-approval-preview-4101').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'preview');
      await expect(page.getByTestId('mc-approval-company')).toContainText('Andino Logistica SpA');
      await expect(page.getByTestId('mc-approval-company')).toContainText(rutLogistica);
      await expect(page.getByTestId('mc-approval-document')).toContainText('Folio 4101');
      await expect(page.getByTestId('mc-approval-amount')).toContainText('$1.250.000');
      await expect(page.getByTestId('mc-approval-beneficiary')).toContainText(
        'Transportes Australes SpA',
      );
      await expect(page.getByTestId('mc-approval-account')).toContainText('Banco 001');
      await expect(page.getByTestId('mc-approval-account')).toContainText('••••5566');
      await expect(page.getByTestId('mc-approval-account')).toContainText('Verificada');
      await expect(page.getByTestId('mc-approval-validity')).not.toBeEmpty();
      const previewRevisionId = (
        await page.getByTestId('mc-approval-revision').textContent()
      )?.trim();
      expect(previewRevisionId).toMatch(/^rev_[0-9a-f]{64}$/);
      // Raw account number MUST NEVER appear anywhere in DOM
      await expect(page.locator('body')).not.toContainText(rawAccountNumber);

      // Step 2: Reauthentication (identity check ONLY)
      await page.getByTestId('mc-approval-start-reauth').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'reauth');
      await expect(page.getByTestId('mc-approval-reauth-notice')).toContainText('0 decisiones');
      await page.getByTestId('mc-approval-reauth-password').fill(password);
      await page.getByTestId('mc-approval-submit-reauth').click();

      // Reaches explicit confirmation stage — STILL 0 decisions recorded!
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'confirm');
      await expect(page.getByTestId('mc-approval-confirm-notice')).toContainText(
        'Aún 0 decisiones registradas',
      );
      expect(await countDecisionsAndBindings(entityLogistica, obl4101)).toEqual({
        decisions: 0,
        bindings: 0,
      });

      // Zero auth proofs / passwords in browser storage
      const storageDump = await page.evaluate(() => ({
        local: JSON.stringify(window.localStorage),
        session: JSON.stringify(window.sessionStorage),
      }));
      expect(storageDump.local).not.toContain(password);
      expect(storageDump.session).not.toContain(password);
      expect(storageDump.local).not.toContain('reauthProof');
      expect(storageDump.session).not.toContain('reauthProof');

      // Cancel mid-flow -> clears transient state and keeps 0 decisions
      await page.getByTestId('mc-approval-cancel').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveCount(0);
      await expect(page.getByTestId('mc-approval-invalidated')).toHaveAttribute(
        'data-reason',
        'CANCELLED',
      );
      expect(await countDecisionsAndBindings(entityLogistica, obl4101)).toEqual({
        decisions: 0,
        bindings: 0,
      });

      // --- Scenario B: RUT switch mid-flow clears transient state + Local-only policy guidance on Company 2 ---
      await page.getByTestId('mc-open-approval-preview-4101').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'preview');
      await page.getByTestId('mc-approval-start-reauth').click();
      await page.getByTestId('mc-approval-reauth-password').fill(password);
      await page.getByTestId('mc-approval-submit-reauth').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'confirm');

      // Switch RUT to Andino Inmobiliaria Ltda mid-flow
      await page
        .getByTestId(`portfolio-rut-${rutInmobiliaria}`)
        .getByRole('button', { name: 'Cambiar a este RUT' })
        .click();
      await expect(page.getByTestId('mc-active-entity')).toContainText('Andino Inmobiliaria Ltda');
      await expect(page.getByTestId('mc-approval-flow')).toHaveCount(0);
      await expect(page.getByTestId('mc-approval-invalidated')).toHaveAttribute(
        'data-reason',
        'ENTITY_SWITCHED',
      );
      expect(await countDecisionsAndBindings(entityLogistica, obl4101)).toEqual({
        decisions: 0,
        bindings: 0,
      });

      // On Andino Inmobiliaria Ltda (device_offline), local confirmation guidance is shown WITHOUT any remote approval button
      await expect(page.getByTestId('mc-device-state')).toContainText('Equipo local apagado');
      await expect(page.getByTestId('mc-local-confirmation-guidance')).toContainText(
        'Confirmación local requerida',
      );
      await expect(page.getByTestId('mc-local-confirmation-guidance')).toContainText(
        'Andino Inmobiliaria Ltda',
      );
      await expect(page.getByTestId('mc-open-approval-preview-5201')).toHaveCount(0);
      await expect(page.getByTestId('mc-approval-confirm-btn')).toHaveCount(0);

      // --- Scenario C: Explicit confirmation with double-click guard records EXACTLY 1 decision ---
      await page
        .getByTestId(`portfolio-rut-${rutLogistica}`)
        .getByRole('button', { name: 'Cambiar a este RUT' })
        .click();
      await expect(page.getByTestId('mc-active-entity')).toContainText('Andino Logistica SpA');

      let confirmPostCount = 0;
      await page.route('**/api/approvals/confirm', async (route) => {
        confirmPostCount += 1;
        await route.continue();
      });

      await page.getByTestId('mc-open-approval-preview-4101').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'preview');
      await page.getByTestId('mc-approval-start-reauth').click();
      await page.getByTestId('mc-approval-reauth-password').fill(password);
      await page.getByTestId('mc-approval-submit-reauth').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'confirm');

      // Double-click confirmation button rapidly
      const confirmBtn = page.getByTestId('mc-approval-confirm-btn');
      await confirmBtn.dblclick();

      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'receipt');
      await expect(page.getByTestId('mc-approval-receipt')).toContainText(
        'Aprobación confirmada por el servidor',
      );
      await expect(page.getByTestId('mc-receipt-revision-id')).toHaveText(previewRevisionId!);
      expect(confirmPostCount).toBe(1);
      expect(await countDecisionsAndBindings(entityLogistica, obl4101)).toEqual({
        decisions: 1,
        bindings: 1,
      });
      await page.unroute('**/api/approvals/confirm');
      await page.getByTestId('mc-approval-close').click();

      // --- Scenario D: Challenge expiration clears transient state & requires fresh review ---
      await page.route('**/api/approvals/step-up', async (route) => {
        const res = await route.fetch();
        const json = (await res.json()) as Record<string, unknown>;
        json.expiresAt = new Date(Date.now() + 1500).toISOString();
        await route.fulfill({ response: res, json });
      });

      await page.getByTestId('mc-open-approval-preview-4102').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'preview');
      await page.getByTestId('mc-approval-start-reauth').click();
      await page.getByTestId('mc-approval-reauth-password').fill(password);
      await page.getByTestId('mc-approval-submit-reauth').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'confirm');

      // Wait for challenge TTL to expire -> transient state clears automatically
      await expect(page.getByTestId('mc-approval-invalidated')).toHaveAttribute(
        'data-reason',
        'CHALLENGE_EXPIRED',
      );
      await expect(page.getByTestId('mc-approval-flow')).toHaveCount(0);
      expect(await countDecisionsAndBindings(entityLogistica, obl4102)).toEqual({
        decisions: 0,
        bindings: 0,
      });
      await page.unroute('**/api/approvals/step-up');

      // --- Scenario E: Account revocation mid-flow rejects stale confirm & clears transient state ---
      await page.getByTestId('mc-open-approval-preview-4103').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'preview');
      await page.getByTestId('mc-approval-start-reauth').click();
      await page.getByTestId('mc-approval-reauth-password').fill(password);
      await page.getByTestId('mc-approval-submit-reauth').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveAttribute('data-stage', 'confirm');

      // Mutate destination account in PG17 via withTenantTx (revoke verified account) while user sits on Confirm step
      await withTenantTx(
        runtimePool,
        { tenantId, legalEntityId: entityLogistica },
        async (client) => {
          await client.query(
            `INSERT INTO payee_account_events
               (id, tenant_id, legal_entity_id, payee_id, account_id, event_type,
                actor_id, actor_is_human, reason_code)
             VALUES ($1, $2, $3, $4, $5, 'revoked', 'controller@andino.test', true, 'ACCOUNT_REVOKED_MID_REVIEW')`,
            [crypto.randomUUID(), tenantId, entityLogistica, payeeLogId, accountLogId],
          );
        },
        { serializeEntityWrites: true },
      );

      await page.getByTestId('mc-approval-confirm-btn').click();
      await expect(page.getByTestId('mc-approval-flow')).toHaveCount(0);
      await expect(page.getByTestId('mc-approval-invalidated')).toHaveAttribute(
        'data-reason',
        'ACCOUNT_OR_EVIDENCE_CHANGED',
      );
      expect(await countDecisionsAndBindings(entityLogistica, obl4103)).toEqual({
        decisions: 0,
        bindings: 0,
      });

      expect(pageErrors).toEqual([]);
      await approverCtx.close();
    } finally {
      await runtimePool.end();
      await authPool.end();
      await adminPool.end();
    }
  });
});
