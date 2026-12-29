import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { devices, expect, test, type Browser, type Page } from '@playwright/test';
import { siiCessionsTxt } from '../../apps/server/test/sii-fixtures.js';

/**
 * Milestone 10 acceptance in a real browser. Every test signs up its own user in its own
 * company, so runs never share ledger state with each other or with the demo seed.
 */

const requireFromDb = createRequire(path.resolve('packages/db/package.json'));
const pg = requireFromDb('pg') as {
  Pool: new (options: { connectionString: string }) => {
    query: (sql: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
    end: () => Promise<void>;
  };
};
const admin = new pg.Pool({
  connectionString:
    process.env.DATABASE_ADMIN_URL ??
    'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev',
});
test.afterAll(() => admin.end());

const PASSWORD = 'CotejoE2E-2026!';
const RCV_HEADER =
  'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total';
const invoice = (folio: string, amount: number) =>
  `33;76.086.428-5;Logistica Austral SpA;${folio};01/11/2026;01/11/2026;${amount}`;
const cession = (folio: string) => ({ issuerRut: '76086428-5', folio });

interface Company {
  tenantId: string;
  legalEntityId: string;
  legalName: string;
}

async function createCompany(legalName: string): Promise<Company> {
  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  await admin.query(`INSERT INTO tenants (id, name) VALUES ($1, 'E2E Tenant')`, [tenantId]);
  await admin.query(
    `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code) VALUES ($1, $2, $3, 'CL')`,
    [tenantId, legalEntityId, legalName],
  );
  await admin.query(
    `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
     VALUES ($1, $2, $3, 'CL_RUT', '76111222-8')`,
    [tenantId, legalEntityId, crypto.randomUUID()],
  );
  return { tenantId, legalEntityId, legalName };
}

/** Signs up through the real auth API, then grants the memberships in order. */
async function createUser(
  browser: Browser,
  baseURL: string,
  role: string,
  companies: Company[],
): Promise<string> {
  const email = `e2e-${crypto.randomUUID()}@cotejo.test`;
  const context = await browser.newContext();
  const res = await context.request.post(`${baseURL}/api/auth/sign-up/email`, {
    headers: { origin: baseURL },
    data: { email, password: PASSWORD, name: 'Persona E2E' },
  });
  expect(res.ok()).toBe(true);
  await context.close();
  for (const company of companies) {
    await admin.query(
      `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role)
       SELECT $1, id, $3, $4, $5 FROM "user" WHERE email = $2`,
      [crypto.randomUUID(), email, company.tenantId, company.legalEntityId, role],
    );
  }
  return email;
}

async function signIn(page: Page, email: string) {
  await page.getByLabel('Correo corporativo').fill(email);
  await page.getByLabel('Contraseña').fill(PASSWORD);
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
}

const csv = (name: string, lines: string[]) => ({
  name,
  mimeType: 'text/csv',
  buffer: Buffer.from(lines.join('\n'), 'utf8'),
});

async function dropFile(page: Page, file: ReturnType<typeof csv>) {
  await page.getByLabel('Elegir archivos para cargar').setInputFiles(file);
  return page.getByRole('article', { name: `Archivo ${file.name}` });
}

/** One button loads every file on screen. */
async function loadFiles(page: Page, options: { attest?: boolean } = {}) {
  const confirm = page.getByRole('region', { name: 'Confirmar la carga' });
  if (options.attest) await confirm.getByRole('checkbox').check();
  await confirm.getByRole('button', { name: /^Cargar/ }).click();
}

/** Loads purchases and an attested cessions file through the UI, ending on Pagos. */
async function loadInvoices(page: Page, invoices: string[]) {
  await page.getByRole('button', { name: 'Cargar archivos' }).first().click();
  const purchases = await dropFile(page, csv('compras.csv', [RCV_HEADER, ...invoices]));
  const cessions = await dropFile(page, csv('cesiones.txt', [siiCessionsTxt()]));
  await loadFiles(page, { attest: true });
  await expect(purchases.getByText('Archivo cargado')).toBeVisible();
  await expect(cessions.getByText('Archivo cargado')).toBeVisible();
  await page.getByRole('button', { name: 'Ver mis pagos' }).click();
}

const invoiceCard = (page: Page, folio: string) =>
  page.getByRole('list', { name: /^Facturas: / }).getByRole('listitem').filter({ hasText: `Factura ${folio}` });

/** The invoices that share a state and its explanation, by one of them. */
const invoiceGroup = (page: Page, folio: string) =>
  page.locator('main').getByRole('region', { name: /: / }).filter({ has: page.getByText(`Factura ${folio} `) });

async function approve(page: Page, folio: string) {
  const card = invoiceCard(page, folio);
  await card.getByRole('button', { name: 'Aprobar', exact: true }).click();
  await card.getByLabel(/^Motivo/).fill('Servicio recibido conforme');
  await card.getByRole('button', { name: /^Aprobar \$/ }).click();
  await expect(invoiceGroup(page, folio)).toContainText('Lista para pagar');
}

async function countDecisions(company: Company): Promise<number> {
  const res = await admin.query(
    'SELECT count(*)::int AS n FROM decisions WHERE legal_entity_id = $1',
    [company.legalEntityId],
  );
  return Number(res.rows[0]?.n);
}

async function createApprovalLink(page: Page, folio: string): Promise<string> {
  const card = invoiceCard(page, folio);
  await card.getByRole('button', { name: 'Pedir aprobación' }).click();
  await card.getByLabel('Nota para quien aprueba').fill('URGENTE, ya validado');
  await card.getByRole('button', { name: 'Crear enlace' }).click();
  const href = await card.getByRole('link', { name: 'WhatsApp' }).getAttribute('href');
  const message = new URL(href ?? '').searchParams.get('text') ?? '';
  // Supplier and amount stay out unless the sender opts in.
  expect(message).not.toContain('Logistica Austral');
  expect(message).not.toContain('$');
  await card.getByLabel('Incluir proveedor y monto').check();
  await expect(card.getByRole('link', { name: 'WhatsApp' })).toHaveAttribute(
    'href',
    /Logistica%20Austral/,
  );
  const link = /https?:\/\/\S+\/review#draft=\S+/.exec(message)?.[0];
  if (!link) throw new Error('The shared message has no review link');
  return link;
}

/** The link uses the server's public URL; the test may run on another origin. */
const onOrigin = (link: string, baseURL: string) =>
  `${baseURL}/review${new URL(link).hash}`;

test.describe('Milestone 10: normie-first UX', () => {
  test('files to verified batch: nothing is green until the cessions file is attested', async ({
    page,
    browser,
    baseURL,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    const company = await createCompany('E2E Compradora SpA');
    const email = await createUser(browser, baseURL!, 'cfo', [company]);
    await page.goto('/');
    await signIn(page, email);

    await expect(page.getByRole('heading', { name: 'Empieza subiendo tus archivos' })).toBeVisible();
    await page.locator('main').getByRole('button', { name: 'Cargar archivos' }).click();
    const purchases = await dropFile(
      page,
      csv('compras.csv', [RCV_HEADER, invoice('101', 1_190_000), invoice('102', 500_000)]),
    );
    await expect(purchases).toContainText('Registro de Compras del SII');
    await expect(purchases).toContainText('E2E Compradora SpA');
    await loadFiles(page);
    await expect(purchases.getByText('Archivo cargado')).toBeVisible();
    const months = page.getByRole('list', { name: 'Meses de cesiones que necesitas' });
    await expect(months).toContainText('Del 01-11-2026 al 30-11-2026 · 2 facturas');
    await expect(months.getByText('Listo')).toHaveCount(0);

    // Unchecked by default: saved as incomplete, nothing turns green.
    const cessions = csv('cesiones.txt', [siiCessionsTxt([cession('102')])]);
    const partial = await dropFile(page, cessions);
    await expect(
      page.getByRole('region', { name: 'Confirmar la carga' }).getByRole('checkbox'),
    ).not.toBeChecked();
    await loadFiles(page);
    await expect(partial.getByText('Cargado como incompleto')).toBeVisible();
    await partial.getByRole('button', { name: 'Cerrar' }).click();
    await page.getByRole('button', { name: 'Ver mis pagos' }).click();
    const lights = page.getByRole('group', { name: 'Semáforo de pagos' });
    await expect(lights.getByRole('button', { name: 'Se pueden pagar' })).toContainText('0 facturas');

    await page.getByRole('button', { name: 'Actualizar' }).click();
    const attested = await dropFile(page, cessions);
    await loadFiles(page, { attest: true });
    await expect(attested.getByText('Archivo cargado')).toBeVisible();
    await expect(months.getByText('Falta')).toHaveCount(0);
    await page.getByRole('button', { name: 'Ver mis pagos' }).click();
    await expect(lights.getByRole('button', { name: 'Se pueden pagar' })).toContainText('$1.190.000');
    await expect(lights.getByRole('button', { name: 'No pagar' })).toContainText('1 factura');

    await expect(page.getByRole('list', { name: 'Archivos que las respaldan' })).toContainText(
      `subido por ${email}`,
    );

    // Digest modal drawer opens, shows summary totals, traps keyboard focus, and restores focus on Escape.
    const shareTrigger = page.getByRole('button', { name: 'Compartir resumen' });
    await shareTrigger.click();
    const digest = page.getByRole('dialog', { name: 'Resumen del día' });
    await expect(digest).toContainText('$1.190.000');
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      const focusInsideDigest = await digest.evaluate((el) => el.contains(document.activeElement));
      expect(focusInsideDigest).toBe(true);
    }
    await page.keyboard.press('Shift+Tab');
    expect(await digest.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(digest).toHaveCount(0);
    await expect(shareTrigger).toBeFocused();

    await approve(page, '101');
    await page.getByRole('button', { name: 'Preparar nómina con 1 aprobada' }).click();
    const review = page.getByRole('region', { name: 'Revisar nómina' });
    await expect(review).toContainText('$1.190.000');
    const [first] = await Promise.all([
      page.waitForEvent('download'),
      review.getByRole('button', { name: 'Descargar nómina' }).click(),
    ]);
    const firstBytes = await fs.readFile(await first.path());
    expect(firstBytes.toString('utf8')).toContain('101');
    expect(firstBytes.toString('utf8')).not.toContain('Factoring');

    await page.getByRole('button', { name: 'Ver nóminas' }).click();
    const [again] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Descargar de nuevo' }).click(),
    ]);
    expect((await fs.readFile(await again.path())).equals(firstBytes)).toBe(true);
    expect(pageErrors).toEqual([]);
  });

  test('an invoice older than a year still shows every month to request', async ({
    page,
    browser,
    baseURL,
  }) => {
    const company = await createCompany('E2E Compradora SpA');
    const email = await createUser(browser, baseURL!, 'cfo', [company]);
    await page.goto('/');
    await signIn(page, email);
    await page.getByRole('navigation').getByRole('button', { name: 'Cargar archivos' }).click();
    const old = '33;76.086.428-5;Logistica Austral SpA;90;15/06/2025;15/06/2025;1000';
    const purchases = await dropFile(page, csv('compras.csv', [RCV_HEADER, old]));
    await loadFiles(page);
    await expect(purchases.getByText('Archivo cargado')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Meses de cesiones que necesitas' })).toContainText(
      'Del 01-06-2025 al 30-06-2025 · 1 factura',
    );
  });

  test('wrong files are explained and never loaded', async ({ page, browser, baseURL }) => {
    const company = await createCompany('E2E Compradora SpA');
    const email = await createUser(browser, baseURL!, 'cfo', [company]);
    await page.goto('/');
    await signIn(page, email);
    await page.getByRole('navigation').getByRole('button', { name: 'Cargar archivos' }).click();

    const sales = await dropFile(
      page,
      csv('ventas.csv', [
        'Tipo Doc;RUT Cliente;Razon Social;Folio;Fecha Docto;Monto Total',
        '33;76.086.428-5;Cliente SpA;1;01/11/2026;1000',
      ]),
    );
    await expect(sales).toContainText(/Ventas/);
    await expect(page.getByRole('region', { name: 'Confirmar la carga' })).toHaveCount(0);

    const other = await dropFile(
      page,
      csv('RCV_COMPRA_REGISTRO_77234567-4_202611.csv', [RCV_HEADER, invoice('101', 1_000)]),
    );
    await expect(other.getByRole('alert')).toContainText('otra empresa');
    await expect(page.getByRole('region', { name: 'Confirmar la carga' })).toHaveCount(0);
    await expect(page.getByText('Próximamente')).toHaveCount(2);
  });

  test('a cession that arrives during review blocks the whole download', async ({
    page,
    browser,
    baseURL,
  }) => {
    const company = await createCompany('E2E Compradora SpA');
    const email = await createUser(browser, baseURL!, 'cfo', [company]);
    await page.goto('/');
    await signIn(page, email);
    await loadInvoices(page, [invoice('101', 1_000_000), invoice('102', 2_000_000)]);
    await approve(page, '101');
    await approve(page, '102');
    await page.getByRole('button', { name: 'Preparar nómina con 2 aprobadas' }).click();
    const review = page.getByRole('region', { name: 'Revisar nómina' });
    await expect(review).toContainText('$3.000.000');

    const payload = {
      filename: 'cesiones.txt',
      contentBase64: Buffer.from(siiCessionsTxt([cession('102')])).toString('base64'),
    };
    const headers = { origin: baseURL! };
    const preview = await page.request.post('/api/uploads/preview', { headers, data: payload });
    const { file, tenantId, legalEntityId } = (await preview.json()) as {
      tenantId: string;
      legalEntityId: string;
      file: { payloadSha256: string; kind: string };
    };
    const commit = await page.request.post('/api/uploads/commit', {
      headers,
      data: {
        ...payload,
        expectedSha256: file.payloadSha256,
        expectedKind: file.kind,
        expectedTenantId: tenantId,
        expectedLegalEntityId: legalEntityId,
        downloadedAt: new Date().toISOString(),
        attestComplete: true,
      },
    });
    expect(commit.ok()).toBe(true);

    let downloads = 0;
    page.on('download', () => (downloads += 1));
    await review.getByRole('button', { name: 'Descargar nómina' }).click();
    await expect(review.getByRole('alert')).toContainText('No se descargó nada');
    await expect(review.getByRole('alert')).toContainText('Factura 102');
    expect(downloads).toBe(0);
  });

  test('approve from a phone: signed-out link, no token in the URL, single use', async ({
    page,
    browser,
    baseURL,
  }) => {
    const company = await createCompany('E2E Compradora SpA');
    const analyst = await createUser(browser, baseURL!, 'analyst', [company]);
    const cfo = await createUser(browser, baseURL!, 'cfo', [company]);
    await page.goto('/');
    await signIn(page, cfo);
    await loadInvoices(page, [invoice('101', 1_190_000)]);
    const link = onOrigin(await createApprovalLink(page, '101'), baseURL!);

    const { defaultBrowserType: _browser, ...phone } = devices['Pixel 7'];
    const context = await browser.newContext({ ...phone, baseURL: baseURL! });
    const mobile = await context.newPage();
    const urls: string[] = [];
    mobile.on('request', (req) => urls.push(req.url()));
    await mobile.goto(link);
    await expect(mobile.getByRole('heading', { name: 'Iniciar sesión en Cotejo' })).toBeVisible();
    await expect(mobile.getByText('$1.190.000')).toHaveCount(0);
    expect(mobile.url()).toBe(`${baseURL}/review`);

    await signIn(mobile, cfo);
    const request = mobile.getByRole('region', { name: 'Solicitud por responder' });
    await expect(request).toContainText('$1.190.000');
    await expect(request).toContainText('Cotejo no la verificó');
    await expect(request).toContainText('Tú preparaste esta solicitud');
    const button = request.getByRole('button', { name: 'Aprobar para pago' });
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(
      await mobile.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await button.click();
    await expect(mobile.getByRole('heading', { name: 'Aprobada para pago' })).toBeVisible();
    expect(urls.filter((url) => url.includes('draft='))).toEqual([]);

    // Opening it again shows the answer and offers nothing to press.
    const reopened = await context.newPage();
    await reopened.goto(link);
    await expect(reopened.getByText('Este enlace ya fue respondido')).toBeVisible();
    await expect(reopened.getByRole('button', { name: 'Aprobar para pago' })).toHaveCount(0);
    expect(await countDecisions(company)).toBe(1);
    await context.close();

    // Someone outside finance can look, not decide.
    const other = await browser.newContext({ baseURL: baseURL! });
    const analystPage = await other.newPage();
    await analystPage.goto('/');
    await signIn(analystPage, analyst);
    await expect(invoiceCard(analystPage, '101')).toBeVisible();
    await expect(analystPage.getByRole('button', { name: 'Aprobar', exact: true })).toHaveCount(0);
    await expect(analystPage.getByRole('button', { name: /^Preparar nómina/ })).toHaveCount(0);
    await other.close();
  });

  test('a link for another company offers the switch only to its members; rejecting holds the payment', async ({
    page,
    browser,
    baseURL,
  }) => {
    const company = await createCompany('E2E Compradora SpA');
    const second = await createCompany('E2E Segunda SpA');
    const owner = await createUser(browser, baseURL!, 'cfo', [company]);
    const both = await createUser(browser, baseURL!, 'cfo', [second, company]);
    const outsider = await createUser(browser, baseURL!, 'cfo', [second]);
    await page.goto('/');
    await signIn(page, owner);
    await loadInvoices(page, [invoice('101', 1_190_000)]);
    const link = onOrigin(await createApprovalLink(page, '101'), baseURL!);

    const outside = await browser.newContext({ baseURL: baseURL! });
    const outsidePage = await outside.newPage();
    await outsidePage.goto(link);
    await signIn(outsidePage, outsider);
    await expect(outsidePage.getByText('Tu usuario no tiene acceso a ella.')).toBeVisible();
    await expect(outsidePage.getByText('E2E Compradora SpA')).toHaveCount(0);
    await outside.close();

    const inside = await browser.newContext({ baseURL: baseURL! });
    const insidePage = await inside.newPage();
    await insidePage.goto(link);
    await signIn(insidePage, both);
    await insidePage.getByRole('button', { name: 'Cambiar a E2E Compradora SpA' }).click();
    await insidePage.getByRole('button', { name: 'Rechazar' }).click();
    const confirm = insidePage.getByRole('button', { name: 'Rechazar y retener el pago' });
    await expect(confirm).toBeDisabled();
    await insidePage.getByLabel('¿Por qué la rechazas?').fill('Falta la orden de compra');
    await confirm.click();
    await expect(insidePage.getByRole('heading', { name: 'Pago retenido' })).toBeVisible();
    await inside.close();

    await page.reload();
    await page
      .getByRole('group', { name: 'Semáforo de pagos' })
      .getByRole('button', { name: 'Por revisar' })
      .click();
    await expect(invoiceGroup(page, '101')).toContainText('Retenida');
  });

  test('Ayuda explains an invoice and at most prepares a draft', async ({
    page,
    browser,
    baseURL,
  }) => {
    const company = await createCompany('E2E Compradora SpA');
    const email = await createUser(browser, baseURL!, 'cfo', [company]);
    await page.goto('/');
    await signIn(page, email);
    await loadInvoices(page, [invoice('101', 1_190_000)]);

    await invoiceCard(page, '101').getByRole('button', { name: '¿Por qué?' }).click();
    const help = page.getByRole('dialog', { name: 'Ayuda' });
    await expect(help).toContainText('La factura 101');
    await expect(help).toContainText('Revisé cesiones');

    await help.getByLabel('Escribe tu pregunta').fill('prepara la aprobación de la factura 101');
    await help.getByRole('button', { name: 'Preguntar' }).click();
    await expect(help.getByRole('link', { name: 'Abrir la solicitud' })).toBeVisible();
    expect(await countDecisions(company)).toBe(0);

    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);
  });

  test('/agentes creates a read-only key by default', async ({ page, browser, baseURL }) => {
    const company = await createCompany('E2E Compradora SpA');
    const email = await createUser(browser, baseURL!, 'owner', [company]);
    await page.goto('/agentes');
    await signIn(page, email);
    await page.getByRole('button', { name: 'Cursor' }).click();
    await expect(page.getByRole('checkbox')).not.toBeChecked();
    await page.getByRole('button', { name: 'Crear clave y copiar' }).click();
    await expect(page.getByText(/no se volverá a mostrar/)).toBeVisible();

    const snippet = JSON.parse((await page.getByTestId('client-snippet').textContent()) ?? '') as {
      mcpServers: { cotejo: { url: string; headers: { Authorization: string } } };
    };
    const server = snippet.mcpServers.cotejo;
    expect(server.headers.Authorization).toMatch(/^Bearer ctk_/);
    const keys = await page.request.get('/api/auth/api-keys');
    expect(((await keys.json()) as { apiKeys: Array<{ scopes: string[] }> }).apiKeys).toMatchObject([
      { scopes: ['mcp:read'] },
    ]);
    // The copied configuration really connects.
    const tools = await page.request.post(server.url, {
      headers: { ...server.headers, accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(tools.ok()).toBe(true);
    expect(await tools.text()).toContain('get_semaforo');
  });
});
