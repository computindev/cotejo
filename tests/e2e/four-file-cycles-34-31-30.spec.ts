import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';

/**
 * Issue #77: End-to-end authenticated browser acceptance suite for the canonical
 * 34 ($22.320.000) -> 31 ($18.400.000) -> 30 ($17.150.000) synthetic file-only cycles,
 * late cession on Folio 8041 ($1.250.000), second modification invalidation, explicit
 * human UI confirmation, corrected CSV export, post-export late cession in BatchHistory
 * with zero operational downloads, bank reconciliation resolution via UI, read-only MCP
 * cross-checks, mobile viewport (375x812), keyboard navigation, and retry idempotency.
 */

const requireFromDb = createRequire(path.resolve('packages/db/package.json'));
const pg = requireFromDb('pg') as typeof import('pg');

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const admin = new pg.Pool({ connectionString: ADMIN_URL });
const runtimePool = new pg.Pool({ connectionString: RUNTIME_URL });

/**
 * Hard Invariant #3: verify PostgreSQL 17+, non-superuser / non-bypassrls `app_runtime`,
 * and effective `FORCE ROW LEVEL SECURITY` on ledger tables before running any assertions.
 */
test.beforeAll(async () => {
  const versionRes = await runtimePool.query<{ version_num: number }>(
    `SELECT current_setting('server_version_num')::int AS version_num`,
  );
  expect(Number(versionRes.rows[0]?.version_num ?? 0)).toBeGreaterThanOrEqual(170000);

  const roleRes = await runtimePool.query<{
    current_user: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(
    `SELECT current_user, r.rolsuper, r.rolbypassrls
       FROM pg_roles r
      WHERE r.rolname = current_user`,
  );
  expect(roleRes.rows[0]).toEqual({
    current_user: 'app_runtime',
    rolsuper: false,
    rolbypassrls: false,
  });

  const requiredRlsTables = [
    'obligations',
    'decisions',
    'payment_batches',
    'payment_batch_items',
    'payment_batch_proposals',
    'payment_batch_proposal_events',
    'payment_batch_lifecycle_events',
  ];
  const rlsRes = await runtimePool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
      WHERE relname = ANY($1::text[])
        AND relkind = 'r'`,
    [requiredRlsTables],
  );
  expect(rlsRes.rows).toHaveLength(requiredRlsTables.length);
  for (const row of rlsRes.rows) {
    expect(row.relrowsecurity).toBe(true);
    expect(row.relforcerowsecurity).toBe(true);
  }
});

test.afterAll(async () => {
  await runtimePool.end();
  await admin.end();
});

async function withTenantTx<T>(
  scope: { tenantId: string; legalEntityId: string },
  fn: (client: import('pg').PoolClient) => Promise<T>,
): Promise<T> {
  const client = await runtimePool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [scope.tenantId]);
    await client.query(`SELECT set_config('app.legal_entity_id', $1, true)`, [scope.legalEntityId]);
    const value = await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const PASSWORD = 'CotejoE2E-2026!';
const ENTITY_RUT = '77410001-6';
const SECOND_ENTITY_RUT = '77410009-1';
const VECTORS_DIR = path.resolve('docs/vectors/four-file-cycles-v1');

interface Company {
  tenantId: string;
  legalEntityId: string;
  legalName: string;
  rut: string;
}

function toDdMmYyyy(d: Date): string {
  const iso = d.toISOString().slice(0, 10);
  const [y, m, day] = iso.split('-');
  return `${day}${m}${y}`;
}

function toDdSlashMmSlashYyyy(d: Date): string {
  const iso = d.toISOString().slice(0, 10);
  const [y, m, day] = iso.split('-');
  return `${day}/${m}/${y}`;
}

/**
 * Re-anchors the synthetic vector dates relative to `now` while keeping issued dates
 * in the current UTC month so single-month RCV coverage holds on any calendar day in CI.
 */
function adaptDatesRelativeToNow(
  raw: string,
  now: Date,
  opts: { rpetcToOffsetDays?: number } = {},
): string {
  const issuedDate =
    now.getUTCDate() >= 5
      ? new Date(now.getTime() - 4 * 24 * 60 * 60 * 1000)
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 12, 0, 0));
  const fromDate = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const toDate = new Date(
    now.getTime() + (opts.rpetcToOffsetDays ?? 1) * 24 * 60 * 60 * 1000,
  );
  const bankDay1 = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
  const bankDay2 = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
  const bankDay3 = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000);
  const cessionDay = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000);

  const replacements: Record<string, string> = {
    '24/12/2026': toDdSlashMmSlashYyyy(issuedDate),
    '25/12/2026': toDdSlashMmSlashYyyy(bankDay1),
    '26/12/2026': toDdSlashMmSlashYyyy(bankDay2),
    '27/12/2026': toDdSlashMmSlashYyyy(bankDay3),
    '28/12/2026': toDdSlashMmSlashYyyy(now),
    'DESDE_DDMMAAAA=01122026': `DESDE_DDMMAAAA=${toDdMmYyyy(fromDate)}`,
    'HASTA_DDMMAAAA=28122026': `HASTA_DDMMAAAA=${toDdMmYyyy(toDate)}`,
    '2026-12-24': issuedDate.toISOString().slice(0, 10),
    '2026-12-26': cessionDay.toISOString().slice(0, 10),
    '2026-12-28': now.toISOString().slice(0, 10),
  };

  return raw.replace(
    /DESDE_DDMMAAAA=01122026|HASTA_DDMMAAAA=28122026|2[4-8]\/12\/2026|2026-12-2[468]/g,
    (match) => replacements[match] ?? match,
  );
}

async function readVector(filename: string): Promise<string> {
  return fs.readFile(path.join(VECTORS_DIR, filename), 'utf8');
}

async function createCompany(legalName: string, rut = ENTITY_RUT, tenantId?: string): Promise<Company> {
  const tid = tenantId ?? crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  if (!tenantId) {
    await admin.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Four Cycles E2E Tenant')`, [tid]);
  }
  await admin.query(
    `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code) VALUES ($1, $2, $3, 'CL')`,
    [tid, legalEntityId, legalName],
  );
  await admin.query(
    `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
     VALUES ($1, $2, $3, 'CL_RUT', $4)`,
    [tid, legalEntityId, crypto.randomUUID(), rut],
  );
  return { tenantId: tid, legalEntityId, legalName, rut };
}

async function createUser(
  browser: Browser,
  baseURL: string,
  role: string,
  companies: Company[],
): Promise<string> {
  const email = `e2e-cycles-${crypto.randomUUID()}@cotejo.test`;
  const context = await browser.newContext();
  const res = await context.request.post(`${baseURL}/api/auth/sign-up/email`, {
    headers: { origin: baseURL },
    data: { email, password: PASSWORD, name: 'CFO Sintetico E2E' },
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

async function apiPost(page: Page, baseURL: string, routePath: string, data: unknown) {
  return page.request.post(`${baseURL}${routePath}`, {
    headers: { origin: baseURL, 'content-type': 'application/json' },
    data,
  });
}

async function createReadOnlyMcpKey(page: Page, baseURL: string): Promise<string> {
  const res = await apiPost(page, baseURL, '/api/auth/api-keys', {
    label: 'e2e-readonly-cross-check',
    scopes: ['mcp:read'],
  });
  expect(res.status()).toBe(201);
  const body = (await res.json()) as { rawKey: string };
  expect(body.rawKey).toMatch(/^ctk_/);
  return body.rawKey;
}

async function callMcpReadTool<T>(
  page: Page,
  baseURL: string,
  apiKey: string,
  toolName: 'get_semaforo' | 'get_exception_queue',
  args: Record<string, unknown>,
): Promise<T> {
  const res = await page.request.post(`${baseURL}/mcp`, {
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    },
  });
  expect(res.status()).toBe(200);
  const rpc = (await res.json()) as { result: { content: Array<{ text: string }> } };
  return JSON.parse(rpc.result.content[0]!.text) as T;
}

/**
 * Seeds Cycle 1 synthetic vector files (34 invoices = $22.320.000) and baseline
 * approvals for folios 8001..8030 + duplicate mark on 8102, leaving Folio 8041
 * ($1.250.000) ready to be approved through the real browser UI.
 */
async function seedCycle1FilesAndBaseline30(page: Page, baseURL: string, now: Date) {
  const [rcvRaw, rpetcRaw, bankRaw] = await Promise.all([
    readVector('cycle1-rcv-34-invoices.synthetic.csv'),
    readVector('cycle1-rpetc-initial.synthetic.txt'),
    readVector('cycle1-bank-complete.synthetic.csv'),
  ]);

  const rcvRes = await apiPost(page, baseURL, '/api/ingest/rcv', {
    csv: adaptDatesRelativeToNow(rcvRaw, now),
  });
  expect(rcvRes.status()).toBe(200);

  const rpetcRes = await apiPost(page, baseURL, '/api/ingest/rpetc', {
    format: 'csv',
    content: adaptDatesRelativeToNow(rpetcRaw, now),
    status: 'complete',
    validForHours: 24,
    downloadedAt: new Date(now.getTime() - 120_000).toISOString(),
  });
  expect(rpetcRes.status()).toBe(200);

  const bankRes = await apiPost(page, baseURL, '/api/ingest/bank-statement', {
    format: 'csv',
    content: adaptDatesRelativeToNow(bankRaw, now),
    status: 'complete',
    validForHours: 24,
  });
  expect(bankRes.status()).toBe(200);

  const semRes = await page.request.get(`${baseURL}/api/semaforo?limit=100`);
  expect(semRes.status()).toBe(200);
  const sem = (await semRes.json()) as {
    items: Array<{ obligationId: string; folio: string; cessionAssessmentId: string }>;
  };
  expect(sem.items).toHaveLength(34);

  for (const item of sem.items) {
    const num = Number(item.folio);
    if (num >= 8001 && num <= 8030) {
      const dec = await apiPost(page, baseURL, '/api/decisions', {
        obligationId: item.obligationId,
        expectedAssessmentId: item.cessionAssessmentId,
        action: 'approve_for_payment',
        idempotencyKey: `e2e-base-${item.folio}`,
        rationale: 'Aprobacion base ciclo 1',
      });
      expect(dec.status()).toBe(201);
    } else if (item.folio === '8102') {
      const dup = await apiPost(page, baseURL, '/api/decisions', {
        obligationId: item.obligationId,
        expectedAssessmentId: item.cessionAssessmentId,
        action: 'mark_duplicate',
        idempotencyKey: 'e2e-base-dup-8102',
        rationale: 'Posible duplicado ciclo 1',
      });
      expect(dup.status()).toBe(201);
    }
  }
}

function parseExportedCsvSummary(csvText: string): {
  dataRows: string[];
  folios: string[];
  totalClp: number;
} {
  const lines = csvText
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  const dataRows = lines.slice(1);
  const folios: string[] = [];
  let totalClp = 0;
  for (const row of dataRows) {
    const cols = row.split(';');
    folios.push(cols[3] ?? '');
    totalClp += Number(cols[4] ?? 0);
  }
  return { dataRows, folios, totalClp };
}

test.describe('Issue #77: Authenticated 34 -> 31 -> 30 Acceptance + Post-Export Reconciliation', () => {
  test('desktop full lifecycle: 34 ($22.32M) -> 31 ($18.4M) -> incomplete bank blocks -> Folio 8041 ($1.25M) cession -> second modification -> UI approval -> 30 ($17.15M) CSV -> post-export cession & UI reconciliation + MCP parity', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const now = new Date();
    const company = await createCompany('Taller del Lago Sintetico SpA', ENTITY_RUT);
    const email = await createUser(browser, baseURL!, 'cfo', [company]);

    await page.goto('/');
    await signIn(page, email);
    await expect(page.getByRole('heading', { name: 'Empieza subiendo tus archivos' })).toBeVisible();

    // Verify session has zero automatic external provider enabled.
    const connRes = await page.request.get(`${baseURL}/api/connections`);
    expect(connRes.status()).toBe(200);
    const conn = (await connRes.json()) as {
      connectors: Array<{ id: string; availability: string }>;
    };
    expect(conn.connectors).toEqual(
      expect.arrayContaining([
        { id: 'files', availability: 'available' },
        { id: 'sii', availability: 'coming_soon' },
        { id: 'banco_chile', availability: 'coming_soon' },
      ]),
    );

    const mcpKey = await createReadOnlyMcpKey(page, baseURL!);
    await seedCycle1FilesAndBaseline30(page, baseURL!, now);

    // Reload Pagos and explicitly approve Folio 8041 ($1.250.000) through the browser UI!
    await page.reload();
    const card8041 = page
      .getByRole('list', { name: /^Facturas: / })
      .getByRole('listitem')
      .filter({ hasText: 'Factura 8041' });
    await expect(card8041).toBeVisible();
    await card8041.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await card8041.getByLabel(/^Motivo/).fill('Conformidad ciclo 1 folio 8041');
    await card8041.getByRole('button', { name: /^Aprobar \$/ }).click();

    // Cycle 1 UI assertions: 31 approved ($18.400.000), 34 total ($22.320.000), 3 held ($3.920.000).
    await expect(page.getByRole('button', { name: 'Preparar nómina con 31 aprobadas' })).toBeVisible();
    await expect(page.getByText('$18.400.000')).toBeVisible();

    const [semC1Res, mcpSemC1, mcpQueueC1] = await Promise.all([
      page.request.get(`${baseURL}/api/semaforo?limit=100`),
      callMcpReadTool<{
        summary: {
          totalCount: number;
          totalNetClp: number;
          approvedReadyCount: number;
          approvedReadyClp: number;
        };
        reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string };
      }>(page, baseURL!, mcpKey, 'get_semaforo', { limit: 1 }),
      callMcpReadTool<{ count: number }>(page, baseURL!, mcpKey, 'get_exception_queue', {
        limit: 50,
      }),
    ]);
    const semC1 = (await semC1Res.json()) as {
      summary: {
        totalCount: number;
        totalNetClp: number;
        approvedReadyCount: number;
        approvedReadyClp: number;
      };
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string };
    };
    const rev31 = semC1.reviewRevision.readyBatchRevisionId;
    expect(semC1.summary.totalCount).toBe(34);
    expect(semC1.summary.totalNetClp).toBe(22_320_000);
    expect(semC1.summary.approvedReadyCount).toBe(31);
    expect(semC1.summary.approvedReadyClp).toBe(18_400_000);
    expect(semC1.summary.totalCount - semC1.summary.approvedReadyCount).toBe(3);
    expect(semC1.summary.totalNetClp - semC1.summary.approvedReadyClp).toBe(3_920_000);
    expect(mcpSemC1.summary.totalCount).toBe(34);
    expect(mcpSemC1.summary.totalNetClp).toBe(22_320_000);
    expect(mcpSemC1.summary.approvedReadyCount).toBe(31);
    expect(mcpSemC1.summary.approvedReadyClp).toBe(18_400_000);
    expect(mcpSemC1.reviewRevision.readyBatchRevisionId).toBe(rev31);
    expect(mcpSemC1.reviewRevision.entityRevisionId).toBe(semC1.reviewRevision.entityRevisionId);
    expect(mcpQueueC1.count).toBeGreaterThanOrEqual(1);

    // Cycle 2: Incomplete bank statement blocks ALL downloads (0 CSV bytes).
    const bankIncompleteRaw = await readVector('cycle2-bank-incomplete.synthetic.csv');
    const bankPartialRes = await apiPost(page, baseURL!, '/api/ingest/bank-statement', {
      format: 'csv',
      content: adaptDatesRelativeToNow(bankIncompleteRaw, now),
      status: 'complete',
      validForHours: 24,
    });
    expect(bankPartialRes.status()).toBe(200);
    expect(((await bankPartialRes.json()) as { status: string }).status).toBe('partial');

    await page.reload();
    await expect(page.getByRole('button', { name: /Preparar nómina/ })).toHaveCount(0);
    const mcpSemC2 = await callMcpReadTool<{
      summary: { approvedReadyCount: number; approvedReadyClp: number };
    }>(page, baseURL!, mcpKey, 'get_semaforo', { limit: 1 });
    expect(mcpSemC2.summary.approvedReadyCount).toBe(0);
    expect(mcpSemC2.summary.approvedReadyClp).toBe(0);

    // Restore complete bank statement and open BatchReview on rev31 (31 / $18.400.000).
    const bankCorrectedRaw = await readVector('cycle4-bank-corrected-complete.synthetic.csv');
    const bankFixedRes = await apiPost(page, baseURL!, '/api/ingest/bank-statement', {
      format: 'csv',
      content: adaptDatesRelativeToNow(bankCorrectedRaw, now),
      status: 'complete',
      validForHours: 24,
    });
    expect(bankFixedRes.status()).toBe(200);
    expect(((await bankFixedRes.json()) as { status: string }).status).toBe('complete');

    await page.reload();
    await page.getByRole('button', { name: 'Preparar nómina con 31 aprobadas' }).click();
    const review = page.getByTestId('batch-review');
    await expect(review).toBeVisible();
    await expect(review.getByTestId('batch-summary-total')).toContainText('31 facturas');
    await expect(review.getByTestId('batch-summary-total')).toContainText('$18.400.000');
    await expect(review.getByTestId('batch-revision-id')).toHaveAttribute('data-revision-id', rev31);
    await expect(review.getByTestId('batch-cutoff-time')).toBeVisible();

    // Cycle 3: Late cession arrives on Folio 8041 ($1.250.000) during review!
    const late8041Raw = await readVector('cycle3-rpetc-late-cession-8041.synthetic.txt');
    const rpetcLateRes = await apiPost(page, baseURL!, '/api/ingest/rpetc', {
      format: 'csv',
      content: adaptDatesRelativeToNow(late8041Raw, now),
      status: 'complete',
      validForHours: 24,
      downloadedAt: new Date(now.getTime() - 30_000).toISOString(),
    });
    expect(rpetcLateRes.status()).toBe(200);

    let downloads = 0;
    page.on('download', () => {
      downloads += 1;
    });

    await review.getByTestId('batch-export-button').click();

    // Download MUST be completely blocked (0 CSV bytes), showing before/after, Folio 8041, $1.25M diff, cutoff & next step.
    await expect(review.getByTestId('batch-blocked-panel')).toBeVisible();
    await expect(review.getByTestId('batch-export-button')).toHaveCount(0);
    expect(downloads).toBe(0);

    await expect(review.getByTestId('batch-blocked-panel')).toContainText('No se descargó nada');
    await expect(review.getByTestId('batch-diff-before')).toContainText('31 facturas');
    await expect(review.getByTestId('batch-diff-before')).toContainText('$18.400.000');
    await expect(review.getByTestId('batch-diff-after')).toContainText('30 facturas');
    await expect(review.getByTestId('batch-diff-after')).toContainText('$17.150.000');
    await expect(review.getByTestId('batch-diff-delta')).toContainText('$1.250.000');
    await expect(review.getByTestId('batch-blocked-item-8041')).toContainText('Factura 8041');
    await expect(review.getByTestId('batch-blocked-cutoff-time')).toBeVisible();
    await expect(review.getByTestId('batch-next-step')).toBeVisible();

    const rev30V1 = await review.getByTestId('batch-proposed-revision-id').getAttribute('data-revision-id');
    expect(rev30V1).toMatch(/^batch_[0-9a-f]{64}$/);
    expect(rev30V1).not.toBe(rev31);

    // Cross-check Cycle 3 revision & totals with Server + Read-only MCP.
    const [semC3Res, mcpSemC3] = await Promise.all([
      page.request.get(`${baseURL}/api/semaforo?limit=1`),
      callMcpReadTool<{
        summary: { approvedReadyCount: number; approvedReadyClp: number };
        reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string };
      }>(page, baseURL!, mcpKey, 'get_semaforo', { limit: 1 }),
    ]);
    const semC3 = (await semC3Res.json()) as {
      summary: { approvedReadyCount: number; approvedReadyClp: number };
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string };
    };
    expect(semC3.summary.approvedReadyCount).toBe(30);
    expect(semC3.summary.approvedReadyClp).toBe(17_150_000);
    expect(semC3.reviewRevision.readyBatchRevisionId).toBe(rev30V1);
    expect(mcpSemC3.summary.approvedReadyCount).toBe(30);
    expect(mcpSemC3.summary.approvedReadyClp).toBe(17_150_000);
    expect(mcpSemC3.reviewRevision.readyBatchRevisionId).toBe(rev30V1);

    // Second modification BEFORE confirming: fresh RPETC snapshot shifts the 30-invoice revision rev30V1 -> rev30V2!
    const refreshedRpetcRes = await apiPost(page, baseURL!, '/api/ingest/rpetc', {
      format: 'csv',
      content: adaptDatesRelativeToNow(late8041Raw, now, { rpetcToOffsetDays: 2 }),
      status: 'complete',
      validForHours: 18,
      downloadedAt: new Date(now.getTime() - 10_000).toISOString(),
    });
    expect(refreshedRpetcRes.status()).toBe(200);

    // Attempting to confirm stale rev30V1 through the UI MUST fail closed, invalidate, and refresh!
    await expect(review.getByTestId('batch-proposal-approve-button')).toBeDisabled();
    await review.getByTestId('batch-proposal-rationale').fill('Intento sobre revision previa rev30V1');
    await review.getByTestId('batch-proposal-confirm-checkbox').click();
    await review.getByTestId('batch-proposal-approve-button').click();

    await expect(review.getByTestId('batch-invalidation-alert')).toBeVisible();
    await expect(review.getByTestId('batch-invalidation-alert')).toContainText(/revisión.*cambió/i);
    await expect(review.getByTestId('batch-export-button')).toBeVisible();
    const rev30V2 = await review.getByTestId('batch-revision-id').getAttribute('data-revision-id');
    expect(rev30V2).toMatch(/^batch_[0-9a-f]{64}$/);
    expect(rev30V2).not.toBe(rev30V1);

    // Clicking export on rev30V2 triggers server superseding of stale proposal -> 0 downloads -> fresh proposal for rev30V2!
    await review.getByTestId('batch-export-button').click();
    expect(downloads).toBe(0);
    await expect(review.getByTestId('batch-proposal-confirm-panel')).toBeVisible();
    await expect(review.getByTestId('batch-proposed-revision-id')).toHaveAttribute(
      'data-revision-id',
      rev30V2!,
    );

    // Cycle 4: Explicit human confirmation through UI controls on current rev30V2!
    await expect(review.getByTestId('batch-proposal-approve-button')).toBeDisabled();
    await review
      .getByTestId('batch-proposal-rationale')
      .fill('Apruebo 30 facturas por $17.150.000 excluyendo folio 8041 cedido');
    await review.getByTestId('batch-proposal-confirm-checkbox').click();
    await expect(review.getByTestId('batch-proposal-approve-button')).toBeEnabled();
    await review.getByTestId('batch-proposal-approve-button').click();

    await expect(review.getByTestId('batch-proposal-approved-banner')).toBeVisible();
    await expect(review.getByTestId('batch-revision-id')).toHaveAttribute('data-revision-id', rev30V2!);

    // Download the approved 30-invoice batch via UI and inspect exact CSV bytes.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      review.getByTestId('batch-export-button').click(),
    ]);
    expect(downloads).toBe(1);
    const csvBytes = await fs.readFile(await download.path(), 'utf8');
    const parsedCsv = parseExportedCsvSummary(csvBytes);
    expect(parsedCsv.dataRows).toHaveLength(30);
    expect(parsedCsv.totalClp).toBe(17_150_000);
    expect(parsedCsv.folios).not.toContain('8041');
    expect(new Set(parsedCsv.folios).size).toBe(30);

    // Verify receipt explicitly distinguishes file generated from bank payment confirmation.
    await expect(review.getByTestId('batch-export-receipt')).toBeVisible();
    await expect(review.getByTestId('batch-receipt-summary')).toContainText('30 facturas');
    await expect(review.getByTestId('batch-receipt-summary')).toContainText('$17.150.000');
    await expect(review.getByTestId('batch-receipt-revision-id')).toHaveAttribute(
      'data-revision-id',
      rev30V2!,
    );
    await expect(review.getByTestId('batch-receipt-disclaimer')).toContainText(
      'No acredita un pago ejecutado',
    );

    // Verify zero duplicates, single confirmation, and FORCE RLS isolation as `app_runtime` inside `withTenantTx`.
    const dbSummary = await withTenantTx(company, async (client) => {
      const batches = await client.query<{ id: string }>(`SELECT id FROM payment_batches`);
      const approved = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM payment_batch_proposal_events WHERE event_type = 'approved'`,
      );
      const obligations = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM obligations`,
      );
      return {
        batchIds: batches.rows.map((r) => r.id),
        approvedCount: Number(approved.rows[0]?.cnt ?? 0),
        obligationCount: Number(obligations.rows[0]?.cnt ?? 0),
      };
    });
    expect(dbSummary.batchIds).toHaveLength(1);
    const batchId = dbSummary.batchIds[0]!;
    expect(dbSummary.approvedCount).toBe(1);
    expect(dbSummary.obligationCount).toBe(34);

    // Cross-entity FORCE RLS check: querying as `app_runtime` scoped to an unrelated entity sees ZERO rows.
    const foreignCount = await withTenantTx(
      { tenantId: company.tenantId, legalEntityId: crypto.randomUUID() },
      async (client) => {
        const res = await client.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM payment_batches`);
        return Number(res.rows[0]?.cnt ?? 0);
      },
    );
    expect(foreignCount).toBe(0);

    // Post-export late cession arrives on Folio 8001 (already in the exported 30-invoice batch)!
    const postExportLine =
      '76555444-6;Cesion Vigente;77410001-6;null;33;Factura Electronica;8001;2026-12-24;415000;76555444-6;PROVEEDOR SINTETICO AUSTRAL SPA;pagos@proveedor.invalid;96888777-7;Factoring PostSalida S.A.;cobranza@factoring.invalid;2026-12-28 12:30;415000;2027-01-23';
    const postExportRpetc = await apiPost(page, baseURL!, '/api/ingest/rpetc', {
      format: 'csv',
      content: adaptDatesRelativeToNow(`${late8041Raw.trim()}\n${postExportLine}\n`, now, {
        rpetcToOffsetDays: 3,
      }),
      status: 'complete',
      validForHours: 24,
      downloadedAt: new Date().toISOString(),
    });
    expect(postExportRpetc.status()).toBe(200);

    // Navigate via UI to BatchHistory ("Ver nóminas") and verify superseded state + ZERO download button!
    await review.getByTestId('batch-view-history-button').click();
    const historyPage = page.getByTestId('batch-history-page');
    await expect(historyPage).toBeVisible();
    await expect(historyPage.getByTestId('batch-history-alerts-banner')).toBeVisible();

    const batchCard = historyPage.getByTestId(`batch-card-${batchId}`);
    await expect(batchCard).toHaveAttribute('data-lifecycle-status', 'superseded_post_export');
    await expect(batchCard.getByTestId(`batch-download-button-${batchId}`)).toHaveCount(0);
    await expect(batchCard.getByTestId(`batch-download-blocked-${batchId}`)).toBeVisible();
    await expect(batchCard.getByTestId(`batch-cannot-recall-${batchId}`)).toContainText(
      'Cotejo no puede retirar un archivo ya entregado al banco',
    );
    await expect(batchCard.getByTestId(`batch-affected-items-${batchId}`)).toContainText(
      'Factura 8001',
    );
    // Uncertainty stays selected by default, blocking submission until bank outcome is confirmed.
    await expect(
      batchCard.getByTestId(`batch-reconcile-uncertainty-hold-${batchId}`),
    ).toBeVisible();
    await expect(batchCard.getByTestId(`batch-reconcile-submit-${batchId}`)).toHaveCount(0);

    // Authorized CFO resolves reconciliation via UI controls ("No se envió al banco").
    await batchCard
      .getByTestId(`batch-reconcile-option-not_submitted_to_bank-${batchId}`)
      .check();
    await batchCard
      .getByTestId(`batch-reconcile-rationale-${batchId}`)
      .fill('Tesorería confirmó en portal bancario que el archivo no fue cargado');
    await batchCard.getByTestId(`batch-reconcile-submit-${batchId}`).click();

    await expect(batchCard).toHaveAttribute('data-lifecycle-status', 'reconciliation_confirmed');
    await expect(batchCard.getByTestId(`batch-reconciled-summary-${batchId}`)).toContainText(
      'No se envió al banco',
    );
    await expect(batchCard.getByTestId(`batch-download-button-${batchId}`)).toHaveCount(0);
    await expect(
      batchCard.getByTestId(`batch-timeline-event-exported-${batchId}`),
    ).toBeVisible();
    await expect(
      batchCard.getByTestId(`batch-timeline-event-superseded_post_export-${batchId}`),
    ).toBeVisible();
    await expect(
      batchCard.getByTestId(`batch-timeline-event-reconciliation_confirmed-${batchId}`),
    ).toBeVisible();
    await expect(historyPage.getByTestId('batch-history-alerts-banner')).toHaveCount(0);

    expect(downloads).toBe(1);
    expect(pageErrors).toEqual([]);
  });

  test('small mobile viewport (375x812) + keyboard navigation + export retry idempotency + unaffected second company isolation', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 375, height: 812 });
    const now = new Date();
    const companyA = await createCompany('Taller Mobile A SpA', ENTITY_RUT);
    const companyB = await createCompany('Andino Mobile B SpA', SECOND_ENTITY_RUT, companyA.tenantId);
    const email = await createUser(browser, baseURL!, 'cfo', [companyA, companyB]);

    await page.goto('/');
    await signIn(page, email);
    await expect(page.getByRole('heading', { name: 'Empieza subiendo tus archivos' })).toBeVisible();
    await seedCycle1FilesAndBaseline30(page, baseURL!, now);

    // Approve Folio 8041 via UI on mobile viewport.
    await page.reload();
    const card8041 = page
      .getByRole('list', { name: /^Facturas: / })
      .getByRole('listitem')
      .filter({ hasText: 'Factura 8041' });
    await card8041.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await card8041.getByLabel(/^Motivo/).fill('Aprobacion movil folio 8041');
    await card8041.getByRole('button', { name: /^Aprobar \$/ }).click();

    await expect(page.getByRole('button', { name: 'Preparar nómina con 31 aprobadas' })).toBeVisible();
    const noOverflowHome = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(noOverflowHome).toBe(true);

    // Open BatchReview, trigger late cession on 8041, then complete approval via keyboard!
    await page.getByRole('button', { name: 'Preparar nómina con 31 aprobadas' }).click();
    const review = page.getByTestId('batch-review');
    await expect(review.getByTestId('batch-summary-total')).toContainText('31 facturas');

    const late8041Raw = await readVector('cycle3-rpetc-late-cession-8041.synthetic.txt');
    const rpetcLateRes = await apiPost(page, baseURL!, '/api/ingest/rpetc', {
      format: 'csv',
      content: adaptDatesRelativeToNow(late8041Raw, now),
      status: 'complete',
      validForHours: 24,
      downloadedAt: new Date(now.getTime() - 20_000).toISOString(),
    });
    expect(rpetcLateRes.status()).toBe(200);

    await review.getByTestId('batch-export-button').click();
    await expect(review.getByTestId('batch-blocked-panel')).toBeVisible();
    await expect(review.getByTestId('batch-diff-delta')).toContainText('$1.250.000');

    // Keyboard interaction on mobile: focus rationale, focus checkbox + Space, focus approve button + Enter.
    const rationale = review.getByTestId('batch-proposal-rationale');
    await rationale.focus();
    await rationale.fill('Aprobacion por teclado movil 30 facturas por $17.150.000');
    const checkbox = review.getByTestId('batch-proposal-confirm-checkbox');
    await checkbox.focus();
    await expect(checkbox).toBeFocused();
    await page.keyboard.press('Space');
    const approveBtn = review.getByTestId('batch-proposal-approve-button');
    await approveBtn.focus();
    await expect(approveBtn).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(review.getByTestId('batch-proposal-approved-banner')).toBeVisible();

    // Inject ONE transient 503 on export to verify retry sends the EXACT SAME idempotencyKey + expectedBatchRevisionId.
    const capturedExportBodies: Array<{ idempotencyKey?: string; expectedBatchRevisionId?: string }> = [];
    let failOnce = true;
    await page.route('**/api/export/payment-batch', async (route) => {
      const req = route.request();
      if (req.method() === 'POST') {
        const body = JSON.parse(req.postData() ?? '{}') as {
          idempotencyKey?: string;
          expectedBatchRevisionId?: string;
        };
        capturedExportBodies.push(body);
        if (failOnce) {
          failOnce = false;
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'TRANSIENT_UNAVAILABLE' }),
          });
          return;
        }
      }
      await route.continue();
    });

    const exportBtn = review.getByTestId('batch-export-button');
    await exportBtn.focus();
    await page.keyboard.press('Enter');
    await expect(review.getByTestId('batch-transient-error')).toBeVisible();
    await expect(exportBtn).toContainText('Reintentar descarga');

    // Retry via keyboard Enter -> succeeds with identical idempotencyKey & expectedBatchRevisionId!
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      (async () => {
        await exportBtn.focus();
        await page.keyboard.press('Enter');
      })(),
    ]);
    await page.unroute('**/api/export/payment-batch');

    expect(capturedExportBodies).toHaveLength(2);
    expect(capturedExportBodies[0]?.idempotencyKey).toBeTruthy();
    expect(capturedExportBodies[1]?.idempotencyKey).toBe(capturedExportBodies[0]?.idempotencyKey);
    expect(capturedExportBodies[1]?.expectedBatchRevisionId).toBe(
      capturedExportBodies[0]?.expectedBatchRevisionId,
    );

    const parsedCsv = parseExportedCsvSummary(await fs.readFile(await download.path(), 'utf8'));
    expect(parsedCsv.dataRows).toHaveLength(30);
    expect(parsedCsv.totalClp).toBe(17_150_000);
    expect(parsedCsv.folios).not.toContain('8041');

    // Verify mobile BatchHistory view & company switch isolation (Company B has clean empty history).
    await review.getByTestId('batch-view-history-button').click();
    await expect(page.getByTestId('batch-history-page')).toBeVisible();
    await expect(page.getByTestId('batch-history-list')).toContainText('$17.150.000');

    const noOverflowHistory = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(noOverflowHistory).toBe(true);

    // Switch to Company B -> Company A's batch & alerts do not leak into Company B.
    const entitySwitcher = page.getByRole('combobox', { name: 'Cambiar entidad legal activa' });
    await expect(entitySwitcher).toBeVisible();
    await entitySwitcher.click();
    const entityListbox = page.getByRole('listbox', { name: 'Cambiar entidad legal activa' });
    const companyBOption = entityListbox.getByRole('option', { name: /Andino Mobile B SpA/ });
    await expect(companyBOption).toBeVisible();
    await companyBOption.click();
    await expect(entitySwitcher).toContainText('Andino Mobile B SpA');
    await expect(page.getByTestId('batch-history-empty')).toBeVisible();

    expect(pageErrors).toEqual([]);
  });
});
