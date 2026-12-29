import { expect, test } from '@playwright/test';

/**
 * Issue #15: Reproducible mobile guided review E2E suite using synthetic
 * dossiers only — zero third-party credentials, zero live SII/bank calls.
 */

test.describe('Issue #15: Mobile guided review from files to decision', () => {
  test('small phone (360x740): guides RCV/RPETC/cartola missing ranges, hides uncertain amounts from available, shows connector off and zero third-party credential forms', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto('/guia');

    await expect(
      page.getByRole('heading', { name: 'Revisión móvil guiada desde archivos' }),
    ).toBeVisible();

    // No horizontal overflow on a 360px phone viewport.
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(hasOverflow).toBe(false);

    // Connector is explicitly off and zero password/credential forms appear in managed flow.
    await expect(page.getByText('Conector automático: apagado (solo archivos)')).toBeVisible();
    await expect(page.getByText('Flujo gestionado: sin claves del SII ni del banco')).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Exportar nómina|Aprobar \$/i })).toHaveCount(0);

    // Uncertain amounts MUST NEVER be presented as available/verified initially ($0 verified).
    await expect(page.getByTestId('total-verified')).toContainText('$0');
    await expect(page.getByTestId('total-uncertain')).toContainText('$10.700.000');
    await expect(page.getByTestId('total-blocked')).toContainText('$2.140.000');

    // Exact file names & missing tramos for RCV, RPETC, and Cartola are visible in the checklist.
    const rcvCard = page.locator('li[data-source="sii_rcv"]');
    const rpetcCard = page.locator('li[data-source="sii_rpetc"]');
    const bankCard = page.locator('li[data-source="bank_feed"]');
    await expect(rcvCard).toContainText('RCV_Compras_2026-11.csv');
    await expect(rcvCard).toContainText(/01\/11\/2026 al 30\/11\/2026/);
    await expect(rpetcCard).toContainText('RPETC_Cesiones_Deudor_2026-12-01.csv');
    await expect(rpetcCard).toContainText(/01\/10\/2026 al 01\/12\/2026/);
    await expect(bankCard).toContainText('Cartola_Cta1001_2026-11-26_a_12-01.csv');
    await expect(bankCard).toContainText(/26\/11\/2026 al 01\/12\/2026/);

    // Load all 3 synthetic files step by step through the guided checklist.
    await page.getByRole('button', { name: /Cargar RCV_Compras_2026-11\.csv/ }).click();
    await page.getByRole('button', { name: /Cargar RPETC_Cesiones_Deudor_2026-12-01\.csv/ }).click();
    await page
      .getByRole('button', { name: /Cargar Cartola_Cta1001_2026-11-26_a_12-01\.csv/ })
      .click();

    // After completing all 3 files: exact separated buckets & risk-first ordering.
    await expect(page.getByTestId('total-blocked')).toContainText('$6.990.000');
    await expect(page.getByTestId('total-uncertain')).toContainText('$1.680.000');
    await expect(page.getByTestId('total-verified')).toContainText('$4.170.000');

    const foliosInOrder = await page
      .locator('article[data-folio]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-folio')));
    expect(foliosInOrder).toEqual(['5101', '5102', '5103', '5104', '5105']);

    // Verify source, cutoff, version, owner, and next step are rendered on top blocked invoice.
    const firstCard = page.locator('article[data-folio="5101"]');
    await expect(firstCard).toContainText('Cesiones SII (RPETC)');
    await expect(firstCard).toContainText('rev-2026-12-01.2');
    await expect(firstCard).toContainText('Finanzas / Contraloría');
    await expect(firstCard).toContainText('No pagar al proveedor');

    // Before/after change explanation is visible after loading files.
    await expect(
      page.getByRole('heading', { name: 'Qué cambió en este corte (antes y después)' }),
    ).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test('explains before/after on late cession and drops verified amount to $0 on expired evidence', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/guia');

    // Trigger late cession scenario -> Folio 5104 flips verified -> blocked with Before/After diff.
    await page.getByRole('button', { name: '3. Cambio: cesión tardía' }).click();
    await expect(page.getByTestId('total-verified')).toContainText('$920.000');
    await expect(page.getByTestId('total-blocked')).toContainText('$10.240.000');

    const f5104 = page.locator('article[data-folio="5104"]');
    await expect(f5104).toHaveAttribute('data-bucket', 'blocked_exception');
    await expect(f5104).toContainText('Antes (rev-2026-12-01.2)');
    await expect(f5104).toContainText('Después (rev-2026-12-01.3)');

    // Trigger expired evidence scenario (>24h) -> verified drops strictly to $0!
    await page.getByRole('button', { name: '4. Evidencia vencida' }).click();
    await expect(page.getByTestId('total-verified')).toContainText('$0');
    await expect(page.locator('li[data-source="sii_rpetc"]')).toHaveAttribute(
      'data-status',
      'expired',
    );
    await expect(page.getByText(/Resumen sin confianza vigente/)).toBeVisible();
    await expect(page.getByText('Antes (rev-2026-12-01.2)').first()).toBeVisible();
    await expect(page.getByText('Después (rev-2026-12-02.4)').first()).toBeVisible();
  });

  test('supports full keyboard navigation and offline mode without errors', async ({
    page,
    context,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto('/guia');

    // Keyboard: first Tab focuses the skip link; activating it moves focus to #guia-main.
    await page.keyboard.press('Tab');
    const skipLink = page.getByRole('link', { name: 'Saltar al contenido principal' });
    await expect(skipLink).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#guia-main')).toBeFocused();

    // Activate scenario & sort controls via keyboard (focus + Enter/Space).
    const allFilesBtn = page.getByRole('button', { name: '2. Archivos completos' });
    await allFilesBtn.focus();
    await expect(allFilesBtn).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(allFilesBtn).toHaveAttribute('aria-pressed', 'true');

    const sortExpiryBtn = page.getByRole('button', { name: 'Vence antes' });
    await sortExpiryBtn.focus();
    await page.keyboard.press('Space');
    await expect(sortExpiryBtn).toHaveAttribute('aria-pressed', 'true');

    // Collapsible download steps open & close with proper aria-expanded state.
    const whereTrigger = page.getByRole('button', { name: 'Dónde descargar este archivo' }).first();
    await expect(whereTrigger).toHaveAttribute('aria-expanded', 'false');
    await whereTrigger.click();
    await expect(whereTrigger).toHaveAttribute('aria-expanded', 'true');
    await whereTrigger.click();
    await expect(whereTrigger).toHaveAttribute('aria-expanded', 'false');

    // Offline mode: browser disconnects from network; local guided review continues seamlessly!
    await context.setOffline(true);
    await expect(
      page.getByText('Sin conexión · modo local con último corte guardado'),
    ).toBeVisible();

    // Scenario switching and before/after explanations still work 100% offline.
    await page.getByRole('button', { name: '4. Evidencia vencida' }).click();
    await expect(page.getByTestId('total-verified')).toContainText('$0');
    await expect(page.locator('li[data-source="sii_rpetc"]')).toContainText(/Corte vencido/);

    await context.setOffline(false);
    expect(pageErrors).toEqual([]);
  });
});
