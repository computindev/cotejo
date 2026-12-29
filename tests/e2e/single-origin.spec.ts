import fs from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

const DEMO_EMAIL = 'cfo@grupoandino.cl';
const DEMO_PASSWORD = 'CotejoDemo2026!';

async function signInAsDemoCfo(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Iniciar sesión en Cotejo' })).toBeVisible();

  await page.getByLabel('Correo corporativo').fill(DEMO_EMAIL);
  await page.getByLabel('Contraseña').fill(DEMO_PASSWORD);
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();

  await expect(page.getByLabel('Cambiar entidad legal activa')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Semáforo de pagos' })).toBeVisible();
}

/** Controls are in the side menu; the rest are sections of Configuración. */
async function openExpertView(page: Page, name: string) {
  const nav = page.getByRole('navigation', { name: 'Vistas principales' });
  if (name === 'Políticas' || name === 'Claves') {
    await page.getByRole('button', { name: 'Configuración' }).click();
    await page
      .getByRole('navigation', { name: 'Secciones de configuración' })
      .getByRole('button', { name })
      .click();
    return;
  }
  await nav.getByRole('button', { name, exact: true }).click();
}

/** One invoice in a control screen; `document` is what the row is called, such as "Factura 4002". */
const controlRow = (page: Page, document: string) =>
  page.getByRole('listitem', { name: document, exact: true });
/** Invoices that share one finding. */
const finding = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

async function ensureActiveEntity(page: Page, entityNameSubstring: string) {
  const select = page.getByLabel('Cambiar entidad legal activa');
  await expect(select).toBeVisible();
  const options = await select.locator('option').all();
  for (const option of options) {
    const label = (await option.textContent()) ?? '';
    if (label.includes(entityNameSubstring)) {
      const value = await option.getAttribute('value');
      if (value) {
        const current = await select.inputValue();
        if (current !== value) {
          await select.selectOption(value);
        }
        return;
      }
    }
  }
  throw new Error(`Could not find legal entity option containing "${entityNameSubstring}"`);
}

test.describe('Cotejo Single-Origin Browser E2E', () => {
  test('Test 1: Unauthenticated visit fails closed to SignInPanel (zero financial rows leaked) and sign-in lands in the Semáforo', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');

    // Fail-closed: SignInPanel rendered, zero financial rows or seeded folios leaked
    await expect(page.getByRole('heading', { name: 'Iniciar sesión en Cotejo' })).toBeVisible();
    await expect(page.locator('[data-invoice]')).toHaveCount(0);
    await expect(page.getByText('4002')).toHaveCount(0);
    await expect(page.getByText('Andino Logistica SpA')).toHaveCount(1); // only inside demo hint text

    // Authenticate as seeded CFO
    await page.getByLabel('Correo corporativo').fill(DEMO_EMAIL);
    await page.getByLabel('Contraseña').fill(DEMO_PASSWORD);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();

    // Lands in the Semáforo scoped to Andino Logistica SpA
    const entitySelect = page.getByLabel('Cambiar entidad legal activa');
    await expect(entitySelect).toBeVisible();
    await expect(entitySelect.locator('option:checked')).toContainText('Andino Logistica SpA');

    await expect(page.getByRole('group', { name: 'Semáforo de pagos' })).toBeVisible();
    await page
      .getByRole('group', { name: 'Semáforo de pagos' })
      .getByRole('button', { name: 'No pagar' })
      .click();
    await expect(page.getByRole('region', { name: 'No pagar: Cedida a factoring' })).toContainText(
      'Factura 4002',
    );

    // Every invoice is in Cesiones at once, with nothing to open or filter
    await openExpertView(page, 'Cesiones');
    for (const folio of ['4001', '4002', '4003']) {
      await expect(controlRow(page, `Factura ${folio}`)).toBeVisible();
    }

    expect(pageErrors).toEqual([]);
  });

  test('Test 2: Multi-RUT FORCE RLS switching isolates Andino Logistica SpA vs Andino Inmobiliaria Ltda with zero cross-entity leakage', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await signInAsDemoCfo(page);
    await ensureActiveEntity(page, 'Andino Logistica SpA');
    await openExpertView(page, 'Cesiones');
    await expect(controlRow(page, 'Factura 4001')).toBeVisible();
    await expect(controlRow(page, 'Factura 4002')).toBeVisible();
    await expect(controlRow(page, 'Factura 7001')).toHaveCount(0);

    // Switch to Andino Inmobiliaria Ltda (PG17 FORCE RLS)
    await ensureActiveEntity(page, 'Andino Inmobiliaria Ltda');
    await expect(controlRow(page, 'Factura 7001')).toBeVisible();
    await expect(controlRow(page, 'Factura 4001')).toHaveCount(0);
    await expect(controlRow(page, 'Factura 4002')).toHaveCount(0);

    // Switch back to Andino Logistica SpA cleanly
    await ensureActiveEntity(page, 'Andino Logistica SpA');
    await expect(controlRow(page, 'Factura 4001')).toBeVisible();
    await expect(controlRow(page, 'Factura 4002')).toBeVisible();
    await expect(controlRow(page, 'Factura 7001')).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test('Test 3: Navigate across the four controls, Políticas and Claves with real seeded data and zero runtime errors', async ({
    page,
  }) => {
    await signInAsDemoCfo(page);
    await ensureActiveEntity(page, 'Andino Logistica SpA');

    // Start collecting pageerror & console.error AFTER authenticated session is established
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await openExpertView(page, 'Cesiones');
    await expect(finding(page, 'Cedida después de revisarla')).toContainText('Factura 4002');
    // A decision needs a reason, and closing the form records nothing
    await controlRow(page, 'Factura 4002').getByRole('button', { name: 'Retener el pago' }).click();
    const decision = page.getByRole('form', { name: 'Retener el pago: factura 4002' });
    await decision.getByLabel('Motivo (queda en el historial)').fill('');
    await expect(decision.getByRole('button', { name: 'Retener el pago' })).toBeDisabled();
    await decision.getByRole('button', { name: 'Cancelar' }).click();
    await expect(decision).toHaveCount(0);

    await openExpertView(page, 'Conciliación');
    await expect(finding(page, 'Posible pago doble')).toContainText('Factura 4004');
    await expect(finding(page, 'Pago exacto')).toContainText('Factura 4001');
    await expect(page.getByRole('progressbar', { name: 'Avance de pago factura 4001' })).toBeVisible();
    await expect(page.getByRole('meter').first()).toBeVisible();

    await openExpertView(page, 'Duplicados');
    const lookalikes = finding(page, 'Se parece a otra factura');
    await expect(
      lookalikes.getByRole('listitem', { name: 'Factura 4005', exact: true }),
    ).toContainText('4008');
    await expect(
      lookalikes.getByRole('listitem', { name: 'Factura 4008', exact: true }),
    ).toContainText('4005');

    await openExpertView(page, 'Plazo de reclamo');
    await expect(finding(page, 'Nota de crédito que el factoring puede rechazar')).toContainText(
      'Factura 4002',
    );
    await expect(finding(page, 'Aceptada')).toContainText('Factura 4001');
    await expect(finding(page, 'Sin plazo de reclamo')).toContainText('Nota de crédito 801');
    await expect(page.getByRole('button', { name: 'Revisar de nuevo' })).toBeVisible();
    const scanSelect = page.getByRole('combobox', { name: 'Avisar cuando falten' });
    await scanSelect.click();
    await page
      .getByRole('listbox', { name: 'Avisar cuando falten' })
      .getByRole('option', { name: '1 día' })
      .click();
    await expect(scanSelect).toHaveAttribute('aria-expanded', 'false');
    await expect(scanSelect).toContainText('1 día');

    await openExpertView(page, 'Políticas');
    await expect(finding(page, 'Proponen')).toContainText('Pagar al factoring');
    await expect(finding(page, 'En prueba')).toContainText('Retener el pago');
    // Archiving uses @ui-sdk/react/alert-dialog and cancels cleanly via Escape without mutating state
    await page.getByRole('button', { name: 'Archivar' }).first().click();
    const archiveDialog = page.getByRole('alertdialog', { name: 'Archivar esta regla' });
    await expect(archiveDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(archiveDialog).toHaveCount(0);

    // Create a key and revoke it at once, so the seeded company stays clean
    await openExpertView(page, 'Claves');
    await expect(finding(page, 'Funcionan')).toContainText('ctk_dev_');
    const label = `Playwright E2E Temp Key ${Date.now()}`;
    await page.getByLabel('Quién la usará').fill(label);
    const durationSelect = page.getByRole('combobox', { name: 'Cuánto dura' });
    await durationSelect.click();
    await page
      .getByRole('listbox', { name: 'Cuánto dura' })
      .getByRole('option', { name: '30 días' })
      .click();
    await expect(durationSelect).toContainText('30 días');
    await page.getByRole('button', { name: 'Crear clave' }).click();
    await expect(page.getByTestId('created-raw-key')).toContainText(/^ctk_/);
    await page.getByRole('button', { name: 'Ya la guardé' }).click();
    await expect(page.getByTestId('created-raw-key')).toHaveCount(0);
    await page.getByRole('button', { name: `Revocar ${label}` }).click();
    await page.getByRole('button', { name: 'Revocar para siempre' }).click();
    await expect(finding(page, 'Revocadas')).toContainText(label);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('Test 4: Fail-closed payment batch export blocks ceded Folio 4002 and AuditDrawer downloads valid HMAC-SHA256 Signed Audit Bundle', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await signInAsDemoCfo(page);
    await ensureActiveEntity(page, 'Andino Logistica SpA');
    // The server refuses the whole batch when one invoice is ceded
    const queue = (await (await page.request.get('/api/queue?limit=500')).json()) as {
      items: Array<{ obligationId: string; folio: string }>;
    };
    const ids = ['4001', '4002'].map(
      (folio) => queue.items.find((item) => item.folio === folio)?.obligationId,
    );
    expect(ids.every(Boolean)).toBe(true);
    const blocked = await page.evaluate(async (obligationIds) => {
      const res = await fetch('/api/export/payment-batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ obligationIds }),
      });
      return { status: res.status, body: await res.text() };
    }, ids);
    expect(blocked.status).toBe(409);
    expect(blocked.body).toContain('PAYMENT_BATCH_BLOCKED');
    expect(blocked.body).toContain('4002');

    await openExpertView(page, 'Cesiones');
    await page.getByRole('button', { name: 'Historial de 4002' }).click();
    const drawer = page.getByRole('dialog', { name: 'Historial de factura 4002' });
    await expect(drawer.getByRole('list', { name: 'Qué pasó' })).toContainText(
      'Cedida después de revisarla',
    );
    await expect(drawer).toContainText('Factoring Austral S.A.');
    // Any past moment can be seen again
    await drawer.getByRole('button', { name: /^Ver cómo estaba/ }).last().click();
    await expect(drawer).toContainText('Así estaba el');
    await drawer.getByRole('button', { name: 'Volver a hoy' }).click();

    const signedBundleButton = drawer.getByRole('button', { name: 'Descargar copia firmada' });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      signedBundleButton.click(),
    ]);
    expect(download.suggestedFilename()).toBe('cotejo-audit-4002.json');
    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();

    const rawBundle = await fs.readFile(downloadedPath!, 'utf8');
    const parsedBundle = JSON.parse(rawBundle) as {
      payload: {
        schemaVersion: string;
        obligation: { folio: string; issuerRut: string };
        assessments: unknown[];
      };
      integrity: {
        algorithm: string;
        payloadSha256: string;
        signature: string;
        keyFingerprint: string;
      };
    };

    expect(parsedBundle.payload.schemaVersion).toBe('cotejo.audit_bundle.v1');
    expect(parsedBundle.payload.obligation.folio).toBe('4002');
    expect(parsedBundle.payload.assessments.length).toBeGreaterThan(0);
    expect(parsedBundle.integrity.algorithm).toBe('HMAC-SHA256');
    expect(parsedBundle.integrity.payloadSha256).toMatch(/^[0-9a-f]{64}$/i);
    expect(parsedBundle.integrity.signature).toMatch(/^[0-9a-f]{64}$/i);
    expect(parsedBundle.integrity.keyFingerprint).toMatch(/^[0-9a-f]{16}$/i);

    await expect(drawer.getByRole('status')).toContainText(
      `HMAC-SHA256, llave ${parsedBundle.integrity.keyFingerprint}`,
    );

    // Close drawer cleanly with Escape
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });
});
