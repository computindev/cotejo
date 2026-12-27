import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { assertRuntimeRole, createPool, withTenantTx } from '../src/client.js';
import {
  confirmVaultCredentialWiden,
  createVaultCredential,
  listVaultAccessEvents,
  listVaultCredentials,
  listVaultCredentialsForDispatcher,
  narrowVaultCredentialLock,
  readVaultSecretForWorker,
  recordVaultAccessEvent,
  requestVaultCredentialWiden,
  revokeVaultCredential,
} from '../src/vault-repo.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const VAULT_URL =
  process.env.DATABASE_VAULT_URL ??
  'postgres://vault_runtime:vault_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const DISPATCHER_URL =
  process.env.DATABASE_DISPATCHER_URL ??
  'postgres://dispatcher_role:dispatcher_dev_only@127.0.0.1:5439/cotejo_dev';

function generateRsaKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

function unsealForVerification(input: {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  wrappedDek: Buffer;
  privateKeyPem: string;
  aad: {
    tenantId: string;
    legalEntityId: string;
    credentialId: string;
    secretVersion: number;
    kind: string;
  };
}): Buffer {
  const dek = crypto.privateDecrypt(
    {
      key: input.privateKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    input.wrappedDek,
  );
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, input.iv, {
      authTagLength: 16,
    });
    decipher.setAAD(
      Buffer.from(
        JSON.stringify({
          credentialId: input.aad.credentialId,
          kind: input.aad.kind,
          legalEntityId: input.aad.legalEntityId,
          secretVersion: input.aad.secretVersion,
          tenantId: input.aad.tenantId,
        }),
        'utf8',
      ),
    );
    decipher.setAuthTag(input.tag);
    return Buffer.concat([decipher.update(input.ciphertext), decipher.final()]);
  } finally {
    dek.fill(0);
  }
}

describe('PostgreSQL 17 Credential Vault Role Isolation, FORCE RLS & Lock State Machine', () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let authPool: pg.Pool;
  let vaultPool: pg.Pool;
  let dispatcherPool: pg.Pool;

  const keyPair = generateRsaKeyPair();

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
  const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
  const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    appPool = createPool(RUNTIME_URL);
    authPool = createPool(AUTH_URL);
    vaultPool = createPool(VAULT_URL);
    dispatcherPool = createPool(DISPATCHER_URL);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Vault Tenant A'), ($2, 'Vault Tenant B')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Vault Entity A1 SpA', 'CL'),
         ($1, $3, 'Vault Entity A2 Ltda', 'CL'),
         ($4, $5, 'Vault Entity B1 S.A.', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
  });

  afterAll(async () => {
    await appPool.end();
    await authPool.end();
    await vaultPool.end();
    await dispatcherPool.end();
    await adminPool.end();
  });

  it('Enforces non-superuser vault_runtime role and strict negative DB role isolation across all 4 roles', async () => {
    const verifiedVault = await assertRuntimeRole(vaultPool, 'vault_runtime');
    expect(verifiedVault).toEqual({
      currentUser: 'vault_runtime',
      sessionUser: 'vault_runtime',
    });

    // Rejects superuser & wrong runtime roles
    await expect(assertRuntimeRole(adminPool, 'vault_runtime')).rejects.toThrow(
      /UNSAFE_DB_RUNTIME_ROLE/,
    );
    await expect(assertRuntimeRole(appPool, 'vault_runtime')).rejects.toThrow(
      /UNSAFE_DB_RUNTIME_ROLE/,
    );
    await expect(assertRuntimeRole(authPool, 'vault_runtime')).rejects.toThrow(
      /UNSAFE_DB_RUNTIME_ROLE/,
    );

    // Anti-SET-ROLE hardening for vault_runtime
    const adminClient = await adminPool.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL ROLE vault_runtime');
      await expect(
        assertRuntimeRole(adminClient, 'vault_runtime'),
      ).rejects.toThrow(/UNSAFE_DB_RUNTIME_ROLE/);
    } finally {
      await adminClient.query('ROLLBACK');
      adminClient.release();
    }

    // 1. app_runtime has ZERO privileges on vault schema or any vault.* table
    await expect(
      withTenantTx(appPool, scopeA1, (client) =>
        client.query('SELECT id FROM vault.credentials LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(appPool, scopeA1, (client) =>
        client.query('SELECT credential_id FROM vault.credential_secrets LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(appPool, scopeA1, (client) =>
        client.query('SELECT seq FROM vault.credential_lock_events LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(appPool, scopeA1, (client) =>
        client.query('SELECT id FROM vault.credential_access_log LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 2. auth_runtime CANNOT SELECT from vault.credential_secrets (zero ciphertext reads)
    await expect(
      withTenantTx(authPool, scopeA1, (client) =>
        client.query('SELECT ciphertext FROM vault.credential_secrets LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(authPool, scopeA1, (client) =>
        client.query('SELECT count(*) FROM vault.credential_secrets'),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 3. vault_runtime CANNOT touch financial ledger tables in public schema
    await expect(
      withTenantTx(vaultPool, scopeA1, (client) =>
        client.query('SELECT id FROM public.obligations LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(vaultPool, scopeA1, (client) =>
        client.query('SELECT id FROM public.assessments LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(vaultPool, scopeA1, (client) =>
        client.query('SELECT id FROM public.decisions LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 4. dispatcher_role CANNOT read vault.credential_secrets or non-discovery columns
    await expect(
      dispatcherPool.query('SELECT credential_id FROM vault.credential_secrets LIMIT 1'),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      dispatcherPool.query('SELECT label FROM vault.credentials LIMIT 1'),
    ).rejects.toThrow(/permission denied/i);
  });

  it('Enforces FORCE RLS tenant/entity isolation and full vault CRUD + worker decrypt + dispatcher discovery', async () => {
    const secretPayload = '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(4200) + '\n-----END PRIVATE KEY-----';
    const initialExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const created = await createVaultCredential(authPool, scopeA1, {
      provider: 'banco_chile',
      kind: 'rs256_private_key',
      label: 'Banco Chile Tesoreria A1',
      createdBy: 'owner-user-a1',
      plaintext: secretPayload,
      publicKeyPem: keyPair.publicKeyPem,
      kekId: 'kek-rsa-2026-v1',
      hosts: ['api.bancochile.cl', 'oauth.bancochile.cl'],
      operations: ['bank.fetch_movements', 'bank.fetch_balance'],
      expiresAt: initialExpiry,
    });

    expect(created.lockState.seq).toBe(1);
    expect(created.lockState.lastEventKind).toBe('created');
    expect(created.lockState.revoked).toBe(false);
    expect(created.lockState.policy.hosts).toEqual([
      'api.bancochile.cl',
      'oauth.bancochile.cl',
    ]);

    // Worker (`vault_runtime`) reads ciphertext inside matching tenant/entity scope and unseals cleanly
    const workerRecord = await readVaultSecretForWorker(
      vaultPool,
      scopeA1,
      created.id,
    );
    expect(workerRecord).not.toBeNull();
    expect(workerRecord!.secret.kekId).toBe('kek-rsa-2026-v1');
    const decrypted = unsealForVerification({
      ciphertext: workerRecord!.secret.ciphertext,
      iv: workerRecord!.secret.iv,
      tag: workerRecord!.secret.tag,
      wrappedDek: workerRecord!.secret.wrappedDek,
      privateKeyPem: keyPair.privateKeyPem,
      aad: workerRecord!.secret.aad,
    });
    expect(decrypted.toString('utf8')).toBe(secretPayload);

    // Worker records intent + applied audit events
    const intentLog = await recordVaultAccessEvent(vaultPool, scopeA1, {
      credentialId: created.id,
      lockSeq: workerRecord!.lockState.seq,
      phase: 'intent',
      operation: 'bank.fetch_movements',
      host: 'api.bancochile.cl',
      reasonCode: 'AUTHORIZED',
    });
    expect(intentLog.id).toBeTruthy();

    await recordVaultAccessEvent(vaultPool, scopeA1, {
      credentialId: created.id,
      lockSeq: workerRecord!.lockState.seq,
      phase: 'applied',
      operation: 'bank.fetch_movements',
      host: 'api.bancochile.cl',
      reasonCode: 'AUTHORIZED',
    });

    const auditRows = await listVaultAccessEvents(authPool, scopeA1, created.id);
    expect(auditRows).toHaveLength(2);

    // FORCE RLS cross-entity (A2) and cross-tenant (B1) isolation under BOTH vault_runtime & auth_runtime
    expect(await readVaultSecretForWorker(vaultPool, scopeA2, created.id)).toBeNull();
    expect(await readVaultSecretForWorker(vaultPool, scopeB1, created.id)).toBeNull();
    expect(await listVaultCredentials(vaultPool, scopeA2)).toEqual([]);
    expect(await listVaultCredentials(vaultPool, scopeB1)).toEqual([]);
    expect(await listVaultCredentials(authPool, scopeA2)).toEqual([]);
    expect(await listVaultCredentials(authPool, scopeB1)).toEqual([]);

    // Fail-closed with no tenant context set
    const noCtxCount = await vaultPool.query<{ c: string }>(
      'SELECT count(*) AS c FROM vault.credential_secrets',
    );
    expect(Number(noCtxCount.rows[0]!.c)).toBe(0);

    // Dispatcher role discovers credential across tenants via 4-column grant ONLY
    const discovered = await listVaultCredentialsForDispatcher(dispatcherPool);
    expect(discovered).toContainEqual({
      tenantId: tenantA,
      legalEntityId: entityA1,
      id: created.id,
      provider: 'banco_chile',
    });
  });

  it('Enforces PG17 lock state machine trigger: rejects narrowing-widen, rejects stale widen_confirmed after narrow/revoke, blocks worker self-widen, and purges ciphertext on revoke', async () => {
    const tPlus5d = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
    const tPlus3d = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const tPlus10d = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

    const cred = await createVaultCredential(authPool, scopeA1, {
      provider: 'sii_chile',
      kind: 'sii_p12_certificate',
      label: 'SII Certificado Digital A1',
      createdBy: 'owner-user-a1',
      plaintext: 'pkcs12-secret-material-for-trigger-test',
      publicKeyPem: keyPair.publicKeyPem,
      kekId: 'kek-rsa-2026-v1',
      hosts: ['palena.sii.cl', 'www4.sii.cl'],
      operations: ['sii.fetch_rcv', 'sii.fetch_rpetc'],
      expiresAt: tPlus5d,
    });

    // 1. Rejects widening inside 'narrowed' (extra host, extra op, or later expires_at)
    await expect(
      narrowVaultCredentialLock(authPool, scopeA1, {
        credentialId: cred.id,
        hosts: ['palena.sii.cl', 'evil.sii.cl'],
        operations: ['sii.fetch_rcv'],
        expiresAt: tPlus3d,
        actorId: 'owner-user-a1',
      }),
    ).rejects.toThrow(/VAULT_LOCK_NARROW_VIOLATION/);

    await expect(
      narrowVaultCredentialLock(authPool, scopeA1, {
        credentialId: cred.id,
        hosts: ['palena.sii.cl'],
        operations: ['sii.fetch_rcv', 'sii.issue_dte'],
        expiresAt: tPlus3d,
        actorId: 'owner-user-a1',
      }),
    ).rejects.toThrow(/VAULT_LOCK_NARROW_VIOLATION/);

    await expect(
      narrowVaultCredentialLock(authPool, scopeA1, {
        credentialId: cred.id,
        hosts: ['palena.sii.cl'],
        operations: ['sii.fetch_rcv'],
        expiresAt: tPlus10d,
        actorId: 'owner-user-a1',
      }),
    ).rejects.toThrow(/VAULT_LOCK_NARROW_VIOLATION/);

    // 2. Valid narrowing succeeds (seq=2)
    const narrowed = await narrowVaultCredentialLock(authPool, scopeA1, {
      credentialId: cred.id,
      hosts: ['palena.sii.cl'],
      operations: ['sii.fetch_rcv'],
      expiresAt: tPlus3d,
      actorId: 'owner-user-a1',
    });
    expect(narrowed.seq).toBe(2);
    expect(narrowed.policy.hosts).toEqual(['palena.sii.cl']);

    // 3. Request widen (seq=3): active policy MUST still remain narrowed until confirmed!
    const widenReq1 = await requestVaultCredentialWiden(vaultPool, scopeA1, {
      credentialId: cred.id,
      hosts: ['palena.sii.cl', 'www4.sii.cl'],
      operations: ['sii.fetch_rcv', 'sii.fetch_rpetc'],
      expiresAt: tPlus10d,
      actorId: 'sync-worker-1',
    });
    expect(widenReq1.seq).toBe(3);
    expect(widenReq1.pendingWidenSeq).toBe(3);
    expect(widenReq1.policy.hosts).toEqual(['palena.sii.cl']);

    // Worker (`vault_runtime`) CANNOT confirm its own widen request (blocked by PG17 RLS WITH CHECK!)
    await expect(
      withTenantTx(vaultPool, scopeA1, (client) =>
        client.query(
          `INSERT INTO vault.credential_lock_events
             (tenant_id, legal_entity_id, credential_id, seq, kind, hosts, operations, expires_at, base_seq, actor_id)
           VALUES ($1, $2, $3, 4, 'widen_confirmed', $4::text[], $5::text[], $6, 3, 'rogue-worker')`,
          [
            scopeA1.tenantId,
            scopeA1.legalEntityId,
            cred.id,
            ['palena.sii.cl', 'www4.sii.cl'],
            ['sii.fetch_rcv', 'sii.fetch_rpetc'],
            tPlus10d,
          ],
        ),
      ),
    ).rejects.toThrow(/row-level security policy/i);

    // 4. Intervening 'narrowed' (seq=4) voids the pending widen request at seq=3!
    const narrowedAfterReq = await narrowVaultCredentialLock(authPool, scopeA1, {
      credentialId: cred.id,
      hosts: ['palena.sii.cl'],
      operations: ['sii.fetch_rcv'],
      expiresAt: tPlus3d,
      actorId: 'owner-user-a1',
    });
    expect(narrowedAfterReq.seq).toBe(4);
    expect(narrowedAfterReq.pendingWidenSeq).toBeNull();

    // Stale confirm referencing seq=3 MUST be rejected by trigger!
    await expect(
      confirmVaultCredentialWiden(authPool, scopeA1, {
        credentialId: cred.id,
        baseSeq: 3,
        hosts: ['palena.sii.cl', 'www4.sii.cl'],
        operations: ['sii.fetch_rcv', 'sii.fetch_rpetc'],
        expiresAt: tPlus10d,
        actorId: 'owner-user-a1',
      }),
    ).rejects.toThrow(/VAULT_LOCK_(NON_MONOTONIC_SEQ|STALE_WIDEN_CONFIRM)/);

    // Even trying seq=5 with base_seq=4 (which is 'narrowed', NOT 'widen_requested') MUST fail!
    await expect(
      confirmVaultCredentialWiden(authPool, scopeA1, {
        credentialId: cred.id,
        baseSeq: 4,
        hosts: ['palena.sii.cl', 'www4.sii.cl'],
        operations: ['sii.fetch_rcv', 'sii.fetch_rpetc'],
        expiresAt: tPlus10d,
        actorId: 'owner-user-a1',
      }),
    ).rejects.toThrow(/VAULT_LOCK_STALE_WIDEN_CONFIRM/);

    // 5. Fresh widen request (seq=5) followed by valid human confirm (seq=6) succeeds!
    const widenReq2 = await requestVaultCredentialWiden(authPool, scopeA1, {
      credentialId: cred.id,
      hosts: ['palena.sii.cl', 'www4.sii.cl'],
      operations: ['sii.fetch_rcv', 'sii.fetch_rpetc'],
      expiresAt: tPlus10d,
      actorId: 'owner-user-a1',
    });
    expect(widenReq2.seq).toBe(5);

    const confirmed = await confirmVaultCredentialWiden(authPool, scopeA1, {
      credentialId: cred.id,
      baseSeq: 5,
      hosts: ['palena.sii.cl', 'www4.sii.cl'],
      operations: ['sii.fetch_rcv', 'sii.fetch_rpetc'],
      expiresAt: tPlus10d,
      actorId: 'owner-user-a1',
      allowedManifestHosts: ['palena.sii.cl', 'www4.sii.cl'],
    });
    expect(confirmed.seq).toBe(6);
    expect(confirmed.lastEventKind).toBe('widen_confirmed');
    expect(confirmed.policy.hosts).toEqual(['palena.sii.cl', 'www4.sii.cl']);

    // 6. Fresh widen request (seq=7), then intervening 'revoked' (seq=8):
    //    - Deletes ciphertext in vault.credential_secrets immediately!
    //    - Rejects stale widen_confirmed AND any further lock events (terminal)!
    const widenReq3 = await requestVaultCredentialWiden(authPool, scopeA1, {
      credentialId: cred.id,
      hosts: ['palena.sii.cl', 'www4.sii.cl'],
      operations: ['sii.fetch_rcv', 'sii.fetch_rpetc'],
      expiresAt: tPlus10d,
      actorId: 'owner-user-a1',
    });
    expect(widenReq3.seq).toBe(7);

    const revoked = await revokeVaultCredential(authPool, scopeA1, {
      credentialId: cred.id,
      actorId: 'owner-user-a1',
    });
    expect(revoked.seq).toBe(8);
    expect(revoked.revoked).toBe(true);
    expect(revoked.policy.hosts).toEqual([]);

    // Ciphertext MUST be purged from vault.credential_secrets
    const secretCountRes = await adminPool.query<{ c: string }>(
      `SELECT count(*) AS c
         FROM vault.credential_secrets
        WHERE tenant_id = $1 AND legal_entity_id = $2 AND credential_id = $3`,
      [scopeA1.tenantId, scopeA1.legalEntityId, cred.id],
    );
    expect(Number(secretCountRes.rows[0]!.c)).toBe(0);

    // Worker read refuses revoked credential
    await expect(
      readVaultSecretForWorker(vaultPool, scopeA1, cred.id),
    ).rejects.toThrow(/VAULT_CREDENTIAL_REVOKED/);

    // Stale confirm after revoke MUST fail with VAULT_CREDENTIAL_REVOKED
    await expect(
      confirmVaultCredentialWiden(authPool, scopeA1, {
        credentialId: cred.id,
        baseSeq: 7,
        hosts: ['palena.sii.cl', 'www4.sii.cl'],
        operations: ['sii.fetch_rcv', 'sii.fetch_rpetc'],
        expiresAt: tPlus10d,
        actorId: 'owner-user-a1',
      }),
    ).rejects.toThrow(/VAULT_CREDENTIAL_REVOKED/);

    // Any further narrowing after revoke MUST fail with VAULT_CREDENTIAL_REVOKED
    await expect(
      narrowVaultCredentialLock(authPool, scopeA1, {
        credentialId: cred.id,
        hosts: [],
        operations: [],
        expiresAt: null,
        actorId: 'owner-user-a1',
      }),
    ).rejects.toThrow(/VAULT_CREDENTIAL_REVOKED/);
  });

  it('M8 Hardening: auth_runtime direct DELETE on vault.credential_secrets is denied (Migration 005), readVaultSecretForWorker enforces expectedLockSeq, and confirmVaultCredentialWiden inherits pending policy from baseSeq', async () => {
    const tPlus5d = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
    const tPlus10d = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

    const cred = await createVaultCredential(authPool, scopeA2, {
      provider: 'banco_chile',
      kind: 'rs256_private_key',
      label: 'M8 Vault Hardening Test',
      createdBy: 'owner-user-a2',
      plaintext: 'm8-vault-secret-payload',
      publicKeyPem: keyPair.publicKeyPem,
      kekId: 'kek-rsa-2026-v1',
      hosts: ['api.bancochile.cl'],
      operations: ['bank.fetch_movements'],
      expiresAt: tPlus5d,
    });

    // 1. Migration 005: auth_runtime CANNOT directly DELETE from vault.credential_secrets
    await expect(
      withTenantTx(authPool, scopeA2, (client) =>
        client.query(
          `DELETE FROM vault.credential_secrets WHERE credential_id = $1`,
          [cred.id],
        ),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 2. readVaultSecretForWorker verifies expectedLockSeq (rejects stale seq, accepts exact seq)
    await expect(
      readVaultSecretForWorker(vaultPool, scopeA2, cred.id, {
        expectedLockSeq: 99,
      }),
    ).rejects.toThrow(/VAULT_LOCK_SEQ_MISMATCH/);

    const validWorkerRead = await readVaultSecretForWorker(
      vaultPool,
      scopeA2,
      cred.id,
      { expectedLockSeq: 1 },
    );
    expect(validWorkerRead?.lockState.seq).toBe(1);

    // 3. confirmVaultCredentialWiden inherits (hosts, operations, expiresAt) from pending widen_requested
    //    when caller passes ONLY baseSeq!
    const widenReq = await requestVaultCredentialWiden(vaultPool, scopeA2, {
      credentialId: cred.id,
      hosts: ['api.bancochile.cl', 'sandbox.api.bancochile.cl'],
      operations: ['bank.fetch_movements', 'bank.fetch_balance'],
      expiresAt: tPlus10d,
      actorId: 'sync-worker-a2',
    });
    expect(widenReq.seq).toBe(2);

    const confirmedInherited = await confirmVaultCredentialWiden(
      authPool,
      scopeA2,
      {
        credentialId: cred.id,
        baseSeq: 2,
        actorId: 'owner-user-a2',
        allowedManifestHosts: ['api.bancochile.cl', 'sandbox.api.bancochile.cl'],
      },
    );
    expect(confirmedInherited.seq).toBe(3);
    expect(confirmedInherited.lastEventKind).toBe('widen_confirmed');
    expect(confirmedInherited.policy.hosts).toEqual([
      'api.bancochile.cl',
      'sandbox.api.bancochile.cl',
    ]);
    expect(confirmedInherited.policy.operations).toEqual([
      'bank.fetch_movements',
      'bank.fetch_balance',
    ]);

    // 4. Revocation STILL purges ciphertext atomically via SECURITY DEFINER trigger even without auth_runtime DELETE!
    const revoked = await revokeVaultCredential(authPool, scopeA2, {
      credentialId: cred.id,
      actorId: 'owner-user-a2',
    });
    expect(revoked.revoked).toBe(true);
    const remainingSecrets = await adminPool.query<{ c: string }>(
      `SELECT count(*) AS c FROM vault.credential_secrets WHERE credential_id = $1`,
      [cred.id],
    );
    expect(Number(remainingSecrets.rows[0]!.c)).toBe(0);
  });
});
