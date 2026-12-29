/**
 * Operator-only command: creates a company and its first user, without SQL.
 *
 *   pnpm company:create --rut ... --name ... --email ... --user-name ... --role cfo
 *   node dist-server/apps/server/src/create-company.js ...   (production build, no tsx)
 *
 * It holds the database admin role and runs on import: no other source file may import it.
 */
import crypto from 'node:crypto';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { hashPassword } from 'better-auth/crypto';
import type pg from 'pg';
import { z } from 'zod';
import { isValidRut, normalizeRut } from '@cotejo/adapters';
import {
  assertRuntimeRole,
  createPool,
  MEMBERSHIP_ROLES,
  withTenantTx,
  type TenantScope,
} from '@cotejo/db';
import { DEV_DATABASE_AUTH_URL } from './runtime-config.js';

const DEV_DATABASE_ADMIN_URL =
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';

const USAGE = `Uso:
  company:create --rut 77000111-0 --name "Empresa SpA" --email cfo@empresa.cl \\
    --user-name "Nombre Apellido" --role ${MEMBERSHIP_ROLES.join('|')} [--password-stdin]
  company:create --rut ... --name ... --email ... --role ... --existing-user

La contraseña se pide en pantalla, nunca como argumento.`;

/** An expected refusal. The message is shown to the operator, so it never carries a password. */
class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** `isValidRut` alone accepts `1-9` and ignores stray characters. */
const STRICT_RUT_RE = /^(?:[1-9]\d{6,7}|[1-9]\d?\.\d{3}\.\d{3})-[\dkK]$/;

const InputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().toLowerCase().email(),
  userName: z.string().trim().min(1).max(200).optional(),
  role: z.enum(MEMBERSHIP_ROLES),
  existingUser: z.boolean(),
  passwordStdin: z.boolean(),
});
type Input = z.infer<typeof InputSchema> & { rut: string };

function parseInput(argv: string[]): Input {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        rut: { type: 'string' },
        name: { type: 'string' },
        email: { type: 'string' },
        'user-name': { type: 'string' },
        role: { type: 'string' },
        'existing-user': { type: 'boolean', default: false },
        'password-stdin': { type: 'boolean', default: false },
      },
    }));
  } catch {
    // Node's message quotes the argument, which could be a password typed by mistake.
    throw new Refusal('INVALID_ARGUMENTS', `Hay un argumento que no corresponde.\n${USAGE}`);
  }
  const rut = values.rut?.trim() ?? '';
  if (!STRICT_RUT_RE.test(rut) || !isValidRut(rut)) {
    throw new Refusal('INVALID_RUT', 'El RUT no es válido. Escríbelo completo, por ejemplo 77000111-0.');
  }
  const parsed = InputSchema.safeParse({
    name: values.name,
    email: values.email,
    userName: values['user-name'],
    role: values.role,
    existingUser: values['existing-user'],
    passwordStdin: values['password-stdin'],
  });
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Refusal('INVALID_ARGUMENTS', `Falta o no es válido: ${fields}.\n${USAGE}`);
  }
  if (!parsed.data.existingUser && !parsed.data.userName) {
    throw new Refusal('INVALID_ARGUMENTS', `Falta --user-name.\n${USAGE}`);
  }
  return { ...parsed.data, rut: normalizeRut(rut) };
}

async function promptPasswordTwice(): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Refusal('PASSWORD_REQUIRED', 'Usa una terminal para escribir la contraseña, o --password-stdin.');
  }
  // Terminal mode turns off the echo, and the muted output keeps readline from drawing the text.
  const rl = readline.createInterface({
    input: process.stdin,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
    historySize: 0,
  });
  const ask = async (label: string) => {
    process.stderr.write(label);
    const answer = await new Promise<string>((resolve, reject) => {
      rl.once('close', () => reject(new Refusal('CANCELLED', 'Cancelado. No se creó nada.')));
      rl.question('', resolve);
    });
    process.stderr.write('\n');
    return answer;
  };
  try {
    const password = await ask('Contraseña para la persona: ');
    if ((await ask('Repite la contraseña: ')) !== password) {
      throw new Refusal('PASSWORD_MISMATCH', 'Las contraseñas no coinciden. No se creó nada.');
    }
    return password;
  } finally {
    rl.close();
  }
}

async function readPassword(fromStdin: boolean): Promise<string> {
  const password = fromStdin
    ? (await text(process.stdin)).replace(/\r?\n$/, '')
    : await promptPasswordTwice();
  // Same limits better-auth applies to sign-up.
  if (password.length < 8 || password.length > 128) {
    throw new Refusal('INVALID_PASSWORD', 'La contraseña debe tener entre 8 y 128 caracteres. No se creó nada.');
  }
  return password;
}

/** RUTs are unique per tenant only, so this looks across all of them. */
async function findCompany(
  db: pg.Pool | pg.PoolClient,
  { rut, name }: Input,
): Promise<TenantScope | null> {
  const { rows } = await db.query<{ tenant_id: string; legal_entity_id: string; legal_name: string }>(
    `SELECT ti.tenant_id, ti.legal_entity_id, le.legal_name
       FROM tax_identifiers ti
       JOIN legal_entities le ON le.tenant_id = ti.tenant_id AND le.id = ti.legal_entity_id
      WHERE ti.scheme = 'CL_RUT' AND ti.value = $1`,
    [rut],
  );
  const [found, ...others] = rows;
  if (!found) return null;
  if (others.length > 0) {
    throw new Refusal('RUT_AMBIGUOUS', `El RUT ${rut} está en ${rows.length} empresas. No se cambió nada.`);
  }
  if (found.legal_name !== name) {
    throw new Refusal('RUT_ALREADY_EXISTS', `El RUT ${rut} ya existe con otro nombre: "${found.legal_name}". No se cambió nada.`);
  }
  return { tenantId: found.tenant_id, legalEntityId: found.legal_entity_id };
}

/** Finds the user and membership this run would reuse, or refuses. */
async function findAccess(db: pg.PoolClient, input: Input) {
  const known = await findCompany(db, input);
  const user = (
    await db.query<{ id: string }>('SELECT id FROM "user" WHERE lower(email) = $1', [input.email])
  ).rows[0];
  const membership =
    user && known
      ? (
          await db.query<{ role: string }>(
            `SELECT role FROM tenant_memberships
              WHERE user_id = $1 AND tenant_id = $2 AND legal_entity_id = $3`,
            [user.id, known.tenantId, known.legalEntityId],
          )
        ).rows[0]
      : undefined;
  if (membership && membership.role !== input.role) {
    throw new Refusal('ROLE_ALREADY_SET', `${input.email} ya tiene el rol ${membership.role} en esta empresa. Este comando no cambia roles.`);
  }
  // Sign-up is public: whoever registered this email first may not be the person you expect.
  if (user && !membership && !input.existingUser) {
    throw new Refusal('EMAIL_ALREADY_EXISTS', `${input.email} ya tiene una cuenta. Confirma con esa persona que es suya y repite con --existing-user.`);
  }
  if (!user && input.existingUser) {
    throw new Refusal('USER_NOT_FOUND', `No hay una cuenta con ${input.email}. Revisa el correo o quita --existing-user.`);
  }
  return { user, membership };
}

/** Runs for the same email take turns, so none refuses because of another's half-finished work. */
function withAccessLocked<T>(
  authPool: pg.Pool,
  scope: TenantScope,
  input: Input,
  fn: (client: pg.PoolClient, access: Awaited<ReturnType<typeof findAccess>>) => Promise<T>,
): Promise<T> {
  return withTenantTx(authPool, scope, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `cotejo:user:${input.email}`,
    ]);
    return fn(client, await findAccess(client, input));
  });
}

async function createCompany(input: Input, adminPool: pg.Pool, authPool: pg.Pool) {
  await assertRuntimeRole(authPool, 'auth_runtime');
  const fresh: TenantScope = { tenantId: crypto.randomUUID(), legalEntityId: crypto.randomUUID() };

  // Refuse before asking for a password, and let go of the lock while the person types it.
  const isNewUser = await withAccessLocked(authPool, fresh, input, async (_client, { user }) => !user);
  const passwordHash = isNewUser ? await hashPassword(await readPassword(input.passwordStdin)) : null;

  // Checked again: another run may have finished meanwhile. Refusals still come before any write.
  // One transaction: a stopped run never leaves a user that a rerun would take for a stranger's.
  return withAccessLocked(authPool, fresh, input, async (client, { user, membership }) => {
    const company = await findOrCreateCompany(input, adminPool, fresh);
    const userId = user?.id ?? crypto.randomUUID();
    if (!user) {
      await client.query('INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)', [
        userId, input.userName, input.email,
      ]);
      await client.query(
        `INSERT INTO "account" (id, "accountId", "providerId", "userId", password)
         VALUES ($1, $2, 'credential', $2, $3)`,
        [crypto.randomUUID(), userId, passwordHash],
      );
    }
    if (!membership) {
      await client.query(
        `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role)
         VALUES ($1, $2, $3, $4, $5)`,
        [crypto.randomUUID(), userId, company.tenantId, company.legalEntityId, input.role],
      );
    }
    return {
      ok: true,
      company: { ...company, rut: input.rut, name: input.name },
      // `reused` = the account keeps the password it already had.
      user: { id: userId, email: input.email, status: user ? 'reused' : 'created' },
      membership: { role: input.role, status: membership ? 'reused' : 'created' },
    };
  });
}

function findOrCreateCompany(input: Input, adminPool: pg.Pool, fresh: TenantScope) {
  return withTenantTx(adminPool, fresh, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `cotejo:company:${input.rut}`,
    ]);
    const existing = await findCompany(client, input);
    if (existing) return { ...existing, status: 'reused' };
    await client.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [fresh.tenantId, input.name]);
    await client.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code) VALUES ($1, $2, $3, 'CL')`,
      [fresh.tenantId, fresh.legalEntityId, input.name],
    );
    await client.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [fresh.tenantId, fresh.legalEntityId, crypto.randomUUID(), input.rut],
    );
    return { ...fresh, status: 'created' };
  });
}

async function main(): Promise<void> {
  const input = parseInput(process.argv.slice(2));
  const { DATABASE_ADMIN_URL: adminUrl, DATABASE_AUTH_URL: authUrl } = process.env;
  const production = process.env.NODE_ENV === 'production';
  if (Boolean(adminUrl) !== Boolean(authUrl) || (production && !adminUrl)) {
    throw new Refusal('DATABASE_URLS_REQUIRED', 'Define DATABASE_ADMIN_URL y DATABASE_AUTH_URL, las dos para la misma base de datos.');
  }
  const adminPool = createPool(adminUrl || DEV_DATABASE_ADMIN_URL);
  const authPool = createPool(authUrl || DEV_DATABASE_AUTH_URL);
  try {
    console.log(JSON.stringify(await createCompany(input, adminPool, authPool), null, 2));
  } finally {
    await Promise.all([adminPool.end(), authPool.end()]);
  }
}

main().catch((err: unknown) => {
  const code = err instanceof Refusal ? err.code : 'COMPANY_CREATE_FAILED';
  const message = err instanceof Error ? err.message : String(err);
  console.error(JSON.stringify({ ok: false, code, message }, null, 2));
  process.exitCode = 1;
});
