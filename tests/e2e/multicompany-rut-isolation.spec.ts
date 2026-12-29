import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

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
