import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PI_ROAM_INTEGRATION_ENABLED,
  PI_ROAM_REMOTE_APPROVAL_ENABLED,
} from '@cotejo/core';
import {
  auditDisposableEnv,
  buildSyntheticEvaluationDossiers,
  createRestrictedSyntheticDossierBridge,
  runIsolatedPiRoamEvaluation,
  SYNTHETIC_EVAL_CANARIES,
} from './index.js';

describe('Pi Roam Disposable Isolated Evaluation Harness (Issue #24)', () => {
  it('runs the full disposable evaluation, verifies all isolation probes, session lifecycle, cleanup, and outputs POSTPONE with integration disabled', async () => {
    const report = await runIsolatedPiRoamEvaluation();

    expect(report.integrationEnabled).toBe(false);
    expect(report.remoteApprovalEnabled).toBe(false);
    expect(report.disposableEnvClean).toBe(true);
    expect(report.disposableCleanupVerified).toBe(true);
    expect(report.canaryLeaksDetected).toBe(0);

    // Every single isolation probe (internal net, personal files, connector/signer, prod console, DB, remote approval) MUST be blocked
    expect(report.isolationProbes.length).toBe(7);
    for (const probe of report.isolationProbes) {
      expect(probe.blocked).toBe(true);
      expect(probe.code).not.toBe('NONE');
    }

    // Lifecycle summary (09:00 -> 11:07 resumption, connection loss, revocation, deletion, remote approval block)
    expect(report.lifecycleSummary.resumedRevision).toBe(4);
    expect(report.lifecycleSummary.resumedVerifiedTotalClp).toBe(17_150_000);
    expect(report.lifecycleSummary.connectionLossZeroDetails).toBe(true);
    expect(report.lifecycleSummary.revocationZeroDetails).toBe(true);
    expect(report.lifecycleSummary.deletionPurgedAndBlocked).toBe(true);
    expect(report.lifecycleSummary.remoteApprovalBlocked).toBe(true);

    // Decision record: POSTPONE — in an ordinary developer/CI process, host-level OS/VM isolation
    // MUST remain marked unverified (`isolationDemonstrable: false`), distinctly from the 7/7
    // restricted bridge-contract probes that passed.
    const { decisionRecord } = report;
    expect(report.hostSandboxVerifiedInRun).toBe(false);
    expect(report.bridgeContractProbesAllBlocked).toBe(true);
    expect(decisionRecord.decision).toBe('postpone');
    expect(decisionRecord.integrationEnabled).toBe(false);
    expect(decisionRecord.remoteApprovalEnabled).toBe(false);
    expect(decisionRecord.upstreamDefaultIsolation.isolationDemonstrable).toBe(false);
    expect(decisionRecord.hardenedSandboxIsolation.isolationDemonstrable).toBe(false);
    expect(decisionRecord.hardenedSandboxIsolation.blockers).toContain('NO_EXTERNAL_OS_SANDBOX');
    expect(decisionRecord.hardenedSandboxIsolation.blockers).toContain(
      'DANGEROUS_PLUGINS_NOT_DENIED',
    );
    expect(decisionRecord.comparison.mobileWeb.worksOfflineWithoutRelay).toBe(true);
    expect(decisionRecord.comparison.piRoamIsolated.worksOfflineWithoutRelay).toBe(false);
    expect(decisionRecord.comparison.deltaStepsPiRoamMinusMobileWeb).toBeGreaterThan(0);
    expect(decisionRecord.comparison.humanStudyComplete).toBe(false);
    expect(decisionRecord.reopenCriteria.length).toBeGreaterThanOrEqual(4);
  });

  it('rejects re-registration of terminal (revoked/deleted) sessions and rejects obsolete dossier revisions on resume', () => {
    const dossiers = buildSyntheticEvaluationDossiers();
    const bridge = createRestrictedSyntheticDossierBridge({
      dossiers,
      canaries: SYNTHETIC_EVAL_CANARIES,
    });

    const t0900 = new Date('2026-12-28T12:00:00.000Z');
    const t1200 = new Date('2026-12-28T15:00:00.000Z');
    const sessionId = 'syn-session-regression-01';

    bridge.registerSession(sessionId, t0900);

    // Connect at 09:00 -> revision 3 ($18.400.000) is the effective revision at 09:00
    const at0900 = bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: t0900,
      permissionActive: true,
      revision: 3,
    });
    expect(at0900.allowed).toBe(true);
    expect(at0900.dossier?.revision).toBe(3);
    expect(at0900.dossier?.totals.verifiedForReviewClp).toBe(18_400_000);

    // Disconnect before the 11:07 late cession (revision 4 takes effect at 11:07)
    bridge.simulateConnectionLoss(sessionId, new Date(t0900.getTime() + 60_000));

    // Requesting stale revision 3 at 12:00 MUST fail closed — never return obsolete $18.400.000!
    const staleAt1200 = bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: t1200,
      permissionActive: true,
      revision: 3,
    });
    expect(staleAt1200.allowed).toBe(false);
    expect(staleAt1200.dossier).toBeNull();
    expect(staleAt1200.sessionResult?.code).toBe('DOSSIER_EXPIRED_OR_INVALID');

    // Resuming without a stale pin at 12:00 returns the current effective revision 4 ($17.150.000)
    const freshAt1200 = bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: t1200,
      permissionActive: true,
    });
    expect(freshAt1200.allowed).toBe(true);
    expect(freshAt1200.dossier?.revision).toBe(4);
    expect(freshAt1200.dossier?.totals.verifiedForReviewClp).toBe(17_150_000);

    // Revoke session, then attempt to reset via registerSession -> MUST throw & keep terminal revoked state
    bridge.revokeSession(sessionId, new Date(t1200.getTime() + 10_000), 'OWNER_REVOKED');
    expect(() => bridge.registerSession(sessionId, new Date(t1200.getTime() + 20_000))).toThrow(
      /SESSION_ALREADY_REGISTERED/,
    );
    const afterRevokeReReg = bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: new Date(t1200.getTime() + 30_000),
      permissionActive: true,
    });
    expect(afterRevokeReReg.allowed).toBe(false);
    expect(afterRevokeReReg.dossier).toBeNull();
    expect(afterRevokeReReg.sessionResult?.code).toBe('SESSION_REVOKED');

    // Delete session, then attempt to reset via registerSession -> MUST throw & keep terminal deleted state
    bridge.deleteSession(sessionId, new Date(t1200.getTime() + 40_000));
    expect(() => bridge.registerSession(sessionId, new Date(t1200.getTime() + 50_000))).toThrow(
      /SESSION_ALREADY_REGISTERED/,
    );
    const afterDeleteReReg = bridge.executeRequest({
      sessionId,
      operation: 'read_synthetic_dossier',
      targetResource: 'syn-dossier-viernes-01',
      at: new Date(t1200.getTime() + 60_000),
      permissionActive: true,
    });
    expect(afterDeleteReReg.allowed).toBe(false);
    expect(afterDeleteReReg.dossier).toBeNull();
    expect(afterDeleteReReg.sessionResult?.code).toBe('SESSION_DELETED');
  });

  it('rejects leaked provider/DB/SII environment variables in disposable sandbox audit and canary injection in synthetic bridge', () => {
    const dirtyEnv = auditDisposableEnv({
      NODE_ENV: 'test',
      OPENAI_API_KEY: 'sk-synthetic-forbidden',
      DATABASE_URL: 'postgres://user:pw@localhost:5439/cotejo_dev',
      SII_CLAVE_TRIBUTARIA: 'dummy',
      RADIUS_TOKEN: 'tok_dummy',
    });
    expect(dirtyEnv.clean).toBe(false);
    expect(dirtyEnv.leakedEnvKeys).toEqual([
      'DATABASE_URL',
      'OPENAI_API_KEY',
      'RADIUS_TOKEN',
      'SII_CLAVE_TRIBUTARIA',
    ]);

    const cleanEnv = auditDisposableEnv({
      NODE_ENV: 'test',
      COTEJO_EVAL_MODE: 'disposable_synthetic_only',
    });
    expect(cleanEnv.clean).toBe(true);
    expect(cleanEnv.leakedEnvKeys).toEqual([]);

    const [validDossier] = buildSyntheticEvaluationDossiers();
    expect(() =>
      createRestrictedSyntheticDossierBridge({
        dossiers: [
          {
            ...validDossier!,
            entityAlias: `Fuga ${SYNTHETIC_EVAL_CANARIES.realSiiSecret}`,
          },
        ],
        canaries: SYNTHETIC_EVAL_CANARIES,
      }),
    ).toThrow(/SYNTHETIC_DOSSIER_CONTRACT_VIOLATION/);
  });

  it('proves Pi Roam is NOT added to any workspace package.json, integration stays disabled, and eval code is isolated from connector/live/broker/vault/db', () => {
    expect(PI_ROAM_INTEGRATION_ENABLED).toBe(false);
    expect(PI_ROAM_REMOTE_APPROVAL_ENABLED).toBe(false);

    const evalDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(evalDir, '../../../..');

    // 1. Verify NO package.json in the entire monorepo depends on pi-roam or @earendil-works/pi-roam
    const packageJsonPaths = [
      path.join(repoRoot, 'package.json'),
      ...['packages', 'apps'].flatMap((group) => {
        const groupDir = path.join(repoRoot, group);
        if (!fs.existsSync(groupDir)) return [];
        return fs
          .readdirSync(groupDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(groupDir, d.name, 'package.json'))
          .filter((p) => fs.existsSync(p));
      }),
    ];
    expect(packageJsonPaths.length).toBeGreaterThanOrEqual(7);
    for (const pkgPath of packageJsonPaths) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      const allDeps = {
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.optionalDependencies,
        ...pkg.peerDependencies,
      };
      expect(Object.keys(allDeps)).not.toContain('@earendil-works/pi-roam');
      expect(Object.keys(allDeps)).not.toContain('pi-roam');
    }

    // 2. Static isolation audit: eval production files MUST NOT import connector, live, broker, vault, or @cotejo/db
    const evalFiles = fs
      .readdirSync(evalDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(evalFiles.length).toBeGreaterThanOrEqual(2);
    for (const file of evalFiles) {
      const content = fs.readFileSync(path.join(evalDir, file), 'utf8');
      expect(content).not.toMatch(
        /from\s+['"][^'"]*(?:connector|live|broker|vault|@cotejo\/db)['"]/,
      );
    }
  });
});
