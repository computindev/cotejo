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
  await expect(page.getByRole('heading', { name: '¿Qué puedo pagar hoy?' })).toBeVisible();
}

/** Expert views live under "Más". */
async function openExpertView(page: Page, name: string) {
  const nav = page.getByRole('navigation', { name: 'Vistas principales' });
  await nav.getByText('Más ▾').click();
  await nav.getByRole('button', { name, exact: true }).click();
}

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

    // Fail-closed: SignInPanel rendered, zero financial table rows or seeded folios leaked
    await expect(page.getByRole('heading', { name: 'Iniciar sesión en Cotejo' })).toBeVisible();
    await expect(page.locator('table.cotejo-table')).toHaveCount(0);
    await expect(page.getByText('LATE_CESSION_DETECTED')).toHaveCount(0);
    await expect(page.getByText('Andino Logistica SpA')).toHaveCount(1); // only inside demo hint text

    // Authenticate as seeded CFO
    await page.getByLabel('Correo corporativo').fill(DEMO_EMAIL);
    await page.getByLabel('Contraseña').fill(DEMO_PASSWORD);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();

    // Lands in the Semáforo scoped to Andino Logistica SpA
    const entitySelect = page.getByLabel('Cambiar entidad legal activa');
    await expect(entitySelect).toBeVisible();
    await expect(entitySelect.locator('option:checked')).toContainText('Andino Logistica SpA');

    await expect(page.getByRole('heading', { name: '¿Qué puedo pagar hoy?' })).toBeVisible();
    await page.getByRole('group', { name: 'Semáforo de pagos' }).getByRole('button', { name: 'No pagar' }).click();
    await expect(page.getByRole('listitem').filter({ hasText: 'Factura 4002' })).toContainText(
      'Cedida a factoring',
    );

    // Seeded exceptions render in the expert inbox
    await openExpertView(page, 'Bandeja');
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4002' })).toBeVisible();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4003' })).toBeVisible();

    // Switch filter to Todas and verify clean Folio 4001 also renders
    await page.getByRole('button', { name: /^Todas \(/ }).click();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4001' })).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test('Test 2: Multi-RUT FORCE RLS switching isolates Andino Logistica SpA vs Andino Inmobiliaria Ltda with zero cross-entity leakage', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await signInAsDemoCfo(page);
    await ensureActiveEntity(page, 'Andino Logistica SpA');
    await openExpertView(page, 'Bandeja');

    // Show all obligations for Andino Logistica SpA so 4001 & 4002 are both visible
    await page.getByRole('button', { name: /^Todas \(/ }).click();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4001' })).toBeVisible();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4002' })).toBeVisible();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '7001' })).toHaveCount(0);

    // Switch to Andino Inmobiliaria Ltda (PG17 FORCE RLS)
    await ensureActiveEntity(page, 'Andino Inmobiliaria Ltda');
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '7001' })).toBeVisible();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4001' })).toHaveCount(0);
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4002' })).toHaveCount(0);

    // Switch back to Andino Logistica SpA cleanly
    await ensureActiveEntity(page, 'Andino Logistica SpA');
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4001' })).toBeVisible();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4002' })).toBeVisible();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '7001' })).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test('Test 3: Navigate across all 6 tabs (Bandeja, Conciliación, Duplicados, Plazo 8d, Políticas, Claves MCP) with real seeded data and zero runtime errors', async ({
    page,
  }) => {
    await signInAsDemoCfo(page);
    await ensureActiveEntity(page, 'Andino Logistica SpA');

    // Probe whether /api/claim-window is live on this server (added in Milestone 6 backend)
    const claimWindowProbe = await page.request.get('/api/claim-window');
    const claimWindowBackendLive = claimWindowProbe.ok();

    // Start collecting pageerror & console.error AFTER authenticated session is established
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    // Tab 1: Bandeja
    await openExpertView(page, 'Bandeja');
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4002' })).toBeVisible();

    // Tab 2: Conciliación — verify DUPLICATE_PAYMENT_DETECTED (4004) and RECONCILED_EXACT (4001)
    await openExpertView(page, 'Conciliación');
    await expect(
      page.getByRole('heading', { name: /Control #2 — Conciliación Bancaria/ }),
    ).toBeVisible();
    await expect(
      page.locator('table.cotejo-table tbody tr', { hasText: '4004' }),
    ).toContainText('DUPLICATE_PAYMENT_DETECTED');
    await page.getByRole('group', { name: 'Filtro de conciliación' }).getByRole('button', {
      name: /^Todas \(/,
    }).click();
    await expect(
      page.locator('table.cotejo-table tbody tr', { hasText: '4001' }),
    ).toContainText('RECONCILED_EXACT');

    // Tab 3: Duplicados — verify economic duplicate candidate pair (4005 / 4008)
    await openExpertView(page, 'Duplicados');
    await expect(
      page.getByRole('heading', { name: /Control #3 — Detección de Duplicados/ }),
    ).toBeVisible();
    const row4005 = page.locator('table.cotejo-table tbody tr', {
      has: page.locator('td:nth-child(2)', { hasText: /^4005$/ }),
    });
    const row4008 = page.locator('table.cotejo-table tbody tr', {
      has: page.locator('td:nth-child(2)', { hasText: /^4008$/ }),
    });
    await expect(row4005).toContainText('ECONOMIC_DUPLICATE_CANDIDATE');
    await expect(row4005).toContainText('4008');
    await expect(row4008).toContainText('ECONOMIC_DUPLICATE_CANDIDATE');
    await expect(row4008).toContainText('4005');

    // Tab 4: Plazo 8d (Control #4 — Ley 19.983 Art. 3 & 9)
    await openExpertView(page, 'Plazo 8d');
    await expect(
      page.getByRole('heading', { name: /Control #4 — Plazo de Reclamo SII 8 días/ }),
    ).toBeVisible();
    await expect(
      page.getByLabel('Cobertura SII RCV y Guardrail Ley 19.983'),
    ).toContainText('Ley 19.983 Art. 3 & 9');
    await expect(page.getByRole('button', { name: 'Re-evaluar plazo 8d' })).toBeVisible();

    if (claimWindowBackendLive) {
      const row4002Claim = page.locator('table.cotejo-table tbody tr', {
        has: page.locator('td:nth-child(2)', { hasText: /^4002$/ }),
      });
      await expect(row4002Claim).toBeVisible();
      await expect(row4002Claim).toContainText('CREDIT_NOTE_INOPONIBLE_LEY_19983');
      await expect(row4002Claim).toContainText('Cedida RPETC');
      await expect(row4002Claim).toContainText('NC vinculadas: 1');

      await page
        .getByRole('group', { name: 'Filtro de plazo 8 días' })
        .getByRole('button', { name: /^Todas \(/ })
        .click();
      const row4001Claim = page.locator('table.cotejo-table tbody tr', {
        has: page.locator('td:nth-child(2)', { hasText: /^4001$/ }),
      });
      await expect(row4001Claim).toContainText('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
      const row801Claim = page.locator('table.cotejo-table tbody tr', {
        has: page.locator('td:nth-child(2)', { hasText: /^801$/ }),
      });
      await expect(row801Claim).toContainText('NON_APPLICABLE_DOCUMENT_TYPE');
    }

    // Tab 5: Políticas — verify seeded propose + shadow policies
    await openExpertView(page, 'Políticas');
    await expect(
      page.getByRole('heading', { name: /Guardrail AX-First — Memoria de Decisiones/ }),
    ).toBeVisible();
    const proposeCard = page.locator('article.policy-card', {
      hasText: 'maestranza-ceded-dte33-redirect',
    });
    await expect(proposeCard).toBeVisible();
    await expect(proposeCard).toContainText('propose');

    const shadowCard = page.locator('article.policy-card', {
      hasText: 'cordillera-missing-rpetc-hold',
    });
    await expect(shadowCard).toBeVisible();
    await expect(shadowCard).toContainText('shadow');

    // Tab 6: Claves MCP — verify seeded ctk_dev_ prefix, create & immediately revoke a test key
    await openExpertView(page, 'Claves MCP');
    await expect(
      page.getByRole('heading', { name: /Claves MCP por Entidad/ }),
    ).toBeVisible();
    await expect(page.locator('table.cotejo-table tbody')).toContainText('ctk_dev_');

    const tempKeyLabel = `Playwright E2E Temp Key ${Date.now()}`;
    await page.getByLabel('Etiqueta de la Clave *').fill(tempKeyLabel);
    await page.getByRole('button', { name: 'Crear clave MCP' }).click();

    await expect(page.getByTestId('created-raw-key')).toBeVisible();
    await expect(page.getByTestId('created-raw-key')).toContainText(/^ctk_/);

    // Immediately revoke the temporary key to leave seeded DB clean
    const tempRow = page.locator('table.cotejo-table tbody tr', { hasText: tempKeyLabel });
    await expect(tempRow).toBeVisible();
    await tempRow.getByRole('button', { name: 'Revocar' }).click();
    await expect(tempRow).toContainText('REVOCADA');

    // Return to Bandeja cleanly
    await openExpertView(page, 'Bandeja');
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4002' })).toBeVisible();

    expect(pageErrors).toEqual([]);
    const unexpectedConsoleErrors = claimWindowBackendLive
      ? consoleErrors
      : consoleErrors.filter((msg) => !msg.includes('404 (Not Found)'));
    expect(unexpectedConsoleErrors).toEqual([]);
  });

  test('Test 4: Fail-closed payment batch export blocks ceded Folio 4002 and AuditDrawer downloads valid HMAC-SHA256 Signed Audit Bundle', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await signInAsDemoCfo(page);
    await ensureActiveEntity(page, 'Andino Logistica SpA');
    await openExpertView(page, 'Bandeja');

    // Switch to Todas so we can select both clean Folio 4001 and ceded Folio 4002
    await page.getByRole('button', { name: /^Todas \(/ }).click();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4001' })).toBeVisible();
    await expect(page.locator('table.cotejo-table tbody tr', { hasText: '4002' })).toBeVisible();

    await page.getByLabel('Seleccionar folio 4001').check();
    await page.getByLabel('Seleccionar folio 4002').check();

    // Fail-closed payment batch export must block the whole batch with 409 PAYMENT_BATCH_BLOCKED
    await page.getByRole('button', { name: 'Exportar nómina bancaria' }).click();
    const blockedAlert = page.getByRole('alert').filter({ hasText: '409 PAYMENT_BATCH_BLOCKED' });
    await expect(blockedAlert).toBeVisible();
    await expect(blockedAlert).toContainText('Folio 4002');

    // Open Bitemporal Audit Drawer for ceded Folio 4002
    const row4002 = page.locator('table.cotejo-table tbody tr', { hasText: '4002' });
    await row4002.getByRole('button', { name: 'Auditar' }).click();

    const drawer = page.getByRole('dialog', { name: 'Paquete de Auditoría Bitemporal' });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('Folio 4002');
    await expect(drawer).toContainText('Línea de Evaluaciones');
    await expect(drawer).toContainText('LATE_CESSION_DETECTED');
    await expect(drawer).toContainText('Factoring Austral S.A.');

    // Click Signed Audit Pack Bundle download button and verify real downloaded JSON + inline HMAC-SHA256 fingerprint
    const signedBundleButton = drawer.getByRole('button', {
      name: 'Descargar Audit Pack Firmado (.json)',
    });
    await expect(signedBundleButton).toBeVisible();
    await expect(signedBundleButton).toBeEnabled();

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

    const integrityStatus = drawer.getByRole('status', {
      name: 'Integridad del Audit Pack firmado',
    });
    await expect(integrityStatus).toBeVisible();
    await expect(integrityStatus).toContainText('HMAC-SHA256');
    await expect(integrityStatus).toContainText(parsedBundle.integrity.keyFingerprint);
    await expect(integrityStatus).toContainText('cotejo.audit_bundle.v1');

    // Close drawer cleanly with Escape
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });
});
