import { describe, expect, it } from 'vitest';
import {
  PORTABLE_EXPORT_COMPATIBILITY_MATRIX,
  PORTABLE_EXPORT_EXCLUDED_CATEGORIES,
  PORTABLE_EXPORT_FORMAT_MAJOR,
  PORTABLE_EXPORT_FORMAT_MINOR,
  PORTABLE_EXPORT_MAX_BYTES,
  PORTABLE_EXPORT_SCHEMA_ID,
  PORTABLE_EXPORT_SCOPE_MANIFEST,
  anonymizeHistoricalActorRef,
  compareInstallationSnapshots,
  deriveRestoredUuid,
  sealPortableExportPayload,
  validatePortableExportPackageRaw,
  type InstallationDomainSnapshot,
  type PortableEntityExportPayload,
} from './portable-export.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const ENTITY_A = '22222222-2222-4222-8222-222222222222';
const ENTITY_OTHER = '33333333-3333-4333-8333-333333333333';

const SNAP_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OBL_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const RULE_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const ASM_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const DEC_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';

function buildValidPayload(): PortableEntityExportPayload {
  return {
    schemaId: PORTABLE_EXPORT_SCHEMA_ID,
    formatVersion: {
      major: PORTABLE_EXPORT_FORMAT_MAJOR,
      minor: PORTABLE_EXPORT_FORMAT_MINOR,
    },
    appVersion: '0.1.0-test',
    exportedAt: '2026-12-28T12:00:00.000Z',
    sourceScope: {
      tenantId: TENANT_A,
      legalEntityId: ENTITY_A,
      legalName: 'Taller del Lago Sintetico SpA',
      countryCode: 'CL',
      primaryTaxIdentifier: { scheme: 'CL_RUT', value: '77410001-6' },
    },
    portabilityBoundary: {
      credentialsIncluded: false,
      sessionsIncluded: false,
      permissionsIncluded: false,
      deviceKeysIncluded: false,
      reauthorizationRequiredAtDestination: true,
      excludedCategories: [...PORTABLE_EXPORT_EXCLUDED_CATEGORIES],
    },
    manifest: {
      counts: {
        taxIdentifiers: 1,
        ruleVersions: 1,
        ruleEvents: 1,
        sourceSnapshots: 1,
        obligations: 1,
        obligationIngestions: 1,
        obligationLinks: 0,
        evidence: 0,
        unmatchedCessions: 0,
        unmatchedBankOutflows: 0,
        assessments: 1,
        assessmentEvidence: 1,
        decisions: 1,
        decisionEvents: 2,
        payees: 0,
        payeeAccounts: 0,
        payeeAccountEvents: 0,
        paymentBatches: 0,
        paymentBatchItems: 0,
        paymentBatchReceipts: 0,
        paymentBatchLifecycleEvents: 0,
      },
    },
    sections: {
      taxIdentifiers: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: '10000000-0000-4000-8000-000000000001',
          scheme: 'CL_RUT',
          value: '77410001-6',
          recordedAt: '2026-12-28T09:00:00.000Z',
        },
      ],
      ruleVersions: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: RULE_1,
          ruleKey: 'hold_high_amount_gt_5m',
          version: 1,
          mode: 'enforce',
          definition: {
            recommendedAction: 'hold_payment',
            rationaleTemplate: 'Retener montos sobre 5M para doble firma',
            matchDocumentType: 'dte_33',
            maxAmountClp: 5_000_000,
          },
          shadowMatches: 4,
          shadowConflicts: 0,
          recordedAt: '2026-12-28T09:05:00.000Z',
        },
      ],
      ruleEvents: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: '10000000-0000-4000-8000-000000000002',
          ruleVersionId: RULE_1,
          eventType: 'promoted',
          actorRef: anonymizeHistoricalActorRef('owner-a@install-a.test'),
          recordedAt: '2026-12-28T09:06:00.000Z',
        },
      ],
      sourceSnapshots: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: SNAP_1,
          source: 'sii_rpetc',
          status: 'complete',
          effectiveAt: '2026-12-28T09:00:00.000Z',
          recordedAt: '2026-12-28T09:01:00.000Z',
          validUntil: '2026-12-29T09:00:00.000Z',
          payloadSha256: 'a'.repeat(64),
          windowStart: '2026-12-01T00:00:00.000Z',
          windowEnd: '2026-12-28T23:59:59.000Z',
          accountKey: null,
          recordedByRef: anonymizeHistoricalActorRef('upload:owner-a'),
        },
      ],
      obligations: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: OBL_1,
          issuerRut: '76555444-6',
          folio: '8001',
          documentType: 'dte_33',
          amountClp: 1_250_000,
          issuedAt: '2026-12-10T00:00:00.000Z',
          effectiveAt: '2026-12-10T00:00:00.000Z',
          recordedAt: '2026-12-28T09:00:00.000Z',
          siiReceivedAt: '2026-12-10T12:00:00.000Z',
        },
      ],
      obligationIngestions: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: '10000000-0000-4000-8000-000000000003',
          obligationId: OBL_1,
          source: 'sii_rcv',
          rawHash: 'b'.repeat(64),
          isDuplicate: false,
          amountClp: 1_250_000,
          issuerName: 'Proveedor Sintetico SpA',
          recordedAt: '2026-12-28T09:00:00.000Z',
        },
      ],
      obligationLinks: [],
      evidence: [],
      unmatchedCessions: [],
      unmatchedBankOutflows: [],
      assessments: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: ASM_1,
          obligationId: OBL_1,
          controlKey: 'cession_control',
          result: 'clean',
          reasonCode: 'NO_CESSION_FOUND',
          summary: 'Sin cesion en corte vigente',
          cleanValidUntil: '2026-12-29T09:00:00.000Z',
          effectiveAt: '2026-12-28T09:00:00.000Z',
          recordedAt: '2026-12-28T09:02:00.000Z',
        },
      ],
      assessmentEvidence: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          assessmentId: ASM_1,
          sourceSnapshotId: SNAP_1,
          evidenceId: null,
        },
      ],
      decisions: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: DEC_1,
          obligationId: OBL_1,
          assessmentId: ASM_1,
          actorRef: anonymizeHistoricalActorRef('owner-a@install-a.test'),
          action: 'approve_for_payment',
          idempotencyKey: 'dec-key-8001',
          rationale: 'Aprobada en revision inicial',
          recordedAt: '2026-12-28T09:10:00.000Z',
        },
      ],
      decisionEvents: [
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: '10000000-0000-4000-8000-000000000004',
          decisionId: DEC_1,
          status: 'active',
          causedByAssessmentId: ASM_1,
          reason: 'Initial approval',
          recordedAt: '2026-12-28T09:10:00.000Z',
        },
        {
          sourceTenantId: TENANT_A,
          sourceLegalEntityId: ENTITY_A,
          id: '10000000-0000-4000-8000-000000000005',
          decisionId: DEC_1,
          status: 'revoked',
          causedByAssessmentId: null,
          reason: 'Revoked prior to export',
          recordedAt: '2026-12-28T09:20:00.000Z',
        },
      ],
      payees: [],
      payeeAccounts: [],
      payeeAccountEvents: [],
      paymentBatches: [],
      paymentBatchItems: [],
      paymentBatchReceipts: [],
      paymentBatchLifecycleEvents: [],
    },
  };
}

describe('Portable Export Contract, Compatibility Matrix & Fail-Closed Validator (Issue #26)', () => {
  it('explicitly separates portable data/rules from non-portable credentials, sessions, permissions, and device keys', () => {
    const included = PORTABLE_EXPORT_SCOPE_MANIFEST.filter((e) => e.includedInPortableExport);
    const excluded = PORTABLE_EXPORT_SCOPE_MANIFEST.filter((e) => !e.includedInPortableExport);
    expect(included.length).toBeGreaterThanOrEqual(5);
    expect(excluded.map((e) => e.category).sort()).toEqual(
      [...PORTABLE_EXPORT_EXCLUDED_CATEGORIES].sort(),
    );
    expect(PORTABLE_EXPORT_COMPATIBILITY_MATRIX.length).toBeGreaterThanOrEqual(10);

    const sealed = sealPortableExportPayload(buildValidPayload());
    const raw = JSON.stringify(sealed);
    const res = validatePortableExportPackageRaw(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.payloadSha256).toBe(sealed.integrity.payloadSha256);
      expect(res.bundle.payload.portabilityBoundary.credentialsIncluded).toBe(false);
      expect(res.bundle.payload.portabilityBoundary.permissionsIncluded).toBe(false);
      expect(res.bundle.payload.portabilityBoundary.reauthorizationRequiredAtDestination).toBe(true);
    }
  });

  it('rejects truncated JSON, duplicate keys, incompatible format versions, unknown schemas, and tampered hashes', () => {
    const sealed = sealPortableExportPayload(buildValidPayload());
    const raw = JSON.stringify(sealed);

    // 1. Truncated JSON
    const truncated = validatePortableExportPackageRaw(raw.slice(0, Math.floor(raw.length / 2)));
    expect(truncated).toMatchObject({ ok: false, code: 'INVALID_JSON_OR_TRUNCATED' });

    // 2. BOM / NUL rejected
    expect(validatePortableExportPackageRaw(`\uFEFF${raw}`)).toMatchObject({
      ok: false,
      code: 'INVALID_JSON_OR_TRUNCATED',
    });

    // 3. Duplicate JSON keys rejected
    const dupKeyRaw = `{"schemaId":"${PORTABLE_EXPORT_SCHEMA_ID}","schemaId":"${PORTABLE_EXPORT_SCHEMA_ID}"}`;
    expect(validatePortableExportPackageRaw(dupKeyRaw)).toMatchObject({
      ok: false,
      code: 'DUPLICATE_JSON_KEY',
    });

    // 4. Unsupported schemaId (e.g. audit_bundle)
    const wrongSchema = { ...sealed, schemaId: 'cotejo.audit_bundle.v1' };
    expect(validatePortableExportPackageRaw(JSON.stringify(wrongSchema))).toMatchObject({
      ok: false,
      code: 'UNSUPPORTED_SCHEMA_ID',
    });

    // 5. Incompatible format major & minor versions
    const v2 = { ...sealed, formatVersion: { major: 2, minor: 0 } };
    expect(validatePortableExportPackageRaw(JSON.stringify(v2))).toMatchObject({
      ok: false,
      code: 'INCOMPATIBLE_FORMAT_VERSION',
    });
    const v11 = { ...sealed, formatVersion: { major: 1, minor: 1 } };
    expect(validatePortableExportPackageRaw(JSON.stringify(v11))).toMatchObject({
      ok: false,
      code: 'INCOMPATIBLE_FORMAT_VERSION',
    });

    // 6. Incomplete bundle (missing required section & count mismatch)
    const missingSection = JSON.parse(raw) as Record<string, unknown>;
    delete ((missingSection.payload as Record<string, unknown>).sections as Record<string, unknown>).decisions;
    expect(validatePortableExportPackageRaw(JSON.stringify(missingSection))).toMatchObject({
      ok: false,
      code: 'INCOMPLETE_BUNDLE',
    });

    const wrongCount = JSON.parse(raw) as typeof sealed;
    wrongCount.payload.manifest.counts.obligations = 99;
    expect(validatePortableExportPackageRaw(JSON.stringify(wrongCount))).toMatchObject({
      ok: false,
      code: 'INCOMPLETE_BUNDLE',
    });

    // 7. Tampered payload hash
    const tampered = JSON.parse(raw) as typeof sealed;
    tampered.payload.sections.obligations[0]!.amountClp = 9_999_999;
    expect(validatePortableExportPackageRaw(JSON.stringify(tampered))).toMatchObject({
      ok: false,
      code: 'INTEGRITY_HASH_MISMATCH',
    });
  });

  it('rejects mixed entities, forbidden credentials/sessions/permissions, dangling references, and false clean rows', () => {
    // 1. Mixed legal entity inside sections
    const mixedPayload = buildValidPayload();
    mixedPayload.sections.obligations[0]!.sourceLegalEntityId = ENTITY_OTHER;
    const mixedSealed = sealPortableExportPayload(mixedPayload);
    expect(validatePortableExportPackageRaw(JSON.stringify(mixedSealed))).toMatchObject({
      ok: false,
      code: 'MIXED_ENTITY_BUNDLE',
    });

    // 2. Conflicting CL_RUT tax identifiers inside one single-entity export
    const conflictingRutPayload = buildValidPayload();
    conflictingRutPayload.sections.taxIdentifiers.push({
      sourceTenantId: TENANT_A,
      sourceLegalEntityId: ENTITY_A,
      id: '10000000-0000-4000-8000-000000000099',
      scheme: 'CL_RUT',
      value: '76555444-6',
      recordedAt: '2026-12-28T09:00:00.000Z',
    });
    conflictingRutPayload.manifest.counts.taxIdentifiers = 2;
    const conflictingRutSealed = sealPortableExportPayload(conflictingRutPayload);
    expect(validatePortableExportPackageRaw(JSON.stringify(conflictingRutSealed))).toMatchObject({
      ok: false,
      code: 'MIXED_ENTITY_BUNDLE',
    });

    // 3. Forbidden non-portable keys or secret token values (never echoes secret)
    const withCreds = JSON.parse(JSON.stringify(sealPortableExportPayload(buildValidPayload()))) as Record<
      string,
      unknown
    >;
    withCreds.credentials = { vaultSecret: 'ctk_super_secret_canary_value_123456' };
    const credRes = validatePortableExportPackageRaw(JSON.stringify(withCreds));
    expect(credRes).toMatchObject({ ok: false, code: 'FORBIDDEN_NON_PORTABLE_DATA' });
    if (!credRes.ok) {
      expect(credRes.message).not.toContain('ctk_super_secret_canary_value_123456');
    }

    const withEmbeddedToken = buildValidPayload();
    withEmbeddedToken.sections.decisions[0]!.rationale = 'Bearer eyJhbGciOiJIUzI1NiJ9.secret.token';
    const tokenSealed = sealPortableExportPayload(withEmbeddedToken);
    expect(validatePortableExportPackageRaw(JSON.stringify(tokenSealed))).toMatchObject({
      ok: false,
      code: 'FORBIDDEN_NON_PORTABLE_DATA',
    });

    // 4. Dangling internal reference (decision pointing to non-existent assessment)
    const danglingPayload = buildValidPayload();
    danglingPayload.sections.decisions[0]!.assessmentId = '99999999-9999-4999-8999-999999999999';
    const danglingSealed = sealPortableExportPayload(danglingPayload);
    expect(validatePortableExportPackageRaw(JSON.stringify(danglingSealed))).toMatchObject({
      ok: false,
      code: 'DANGLING_REFERENCE',
    });

    // 5. Hard Invariant 1 (No False clean): clean assessment with null cleanValidUntil rejected
    const falseCleanRaw = JSON.parse(
      JSON.stringify(sealPortableExportPayload(buildValidPayload())),
    ) as ReturnType<typeof sealPortableExportPayload>;
    falseCleanRaw.payload.sections.assessments[0]!.cleanValidUntil = null;
    expect(validatePortableExportPackageRaw(JSON.stringify(falseCleanRaw))).toMatchObject({
      ok: false,
      code: 'INVALID_SCHEMA',
    });

    // 6. Codex P1 regression: forged clean cession assessment with empty sourceSnapshots & assessmentEvidence
    //    MUST be rejected even when counts and SHA-256 are recomputed!
    const forgedCleanPayload = buildValidPayload();
    forgedCleanPayload.sections.assessments[0]!.controlKey = 'cl.sii.rpetc_cession';
    forgedCleanPayload.sections.sourceSnapshots = [];
    forgedCleanPayload.sections.assessmentEvidence = [];
    forgedCleanPayload.manifest.counts.sourceSnapshots = 0;
    forgedCleanPayload.manifest.counts.assessmentEvidence = 0;
    const forgedCleanBundle = sealPortableExportPayload(forgedCleanPayload);
    expect(validatePortableExportPackageRaw(JSON.stringify(forgedCleanBundle))).toMatchObject({
      ok: false,
      code: 'INVALID_SCHEMA',
    });

    // 6b. Clean cession assessment backed only by a partial snapshot or with cleanValidUntil > snap.validUntil
    const partialBackedPayload = buildValidPayload();
    partialBackedPayload.sections.assessments[0]!.controlKey = 'cl.sii.rpetc_cession';
    partialBackedPayload.sections.sourceSnapshots[0]!.status = 'partial';
    expect(
      validatePortableExportPackageRaw(JSON.stringify(sealPortableExportPayload(partialBackedPayload))),
    ).toMatchObject({ ok: false, code: 'INVALID_SCHEMA' });

    const exceededTtlPayload = buildValidPayload();
    exceededTtlPayload.sections.assessments[0]!.controlKey = 'cl.sii.rpetc_cession';
    exceededTtlPayload.sections.assessments[0]!.cleanValidUntil = '2027-01-15T00:00:00.000Z';
    expect(
      validatePortableExportPackageRaw(JSON.stringify(sealPortableExportPayload(exceededTtlPayload))),
    ).toMatchObject({ ok: false, code: 'INVALID_SCHEMA' });

    // 6c. Codex P1 regression: complete unexpired RPETC snapshot with NULL windowStart/windowEnd
    //     or period not covering obligation.issuedAt MUST be rejected via resolveRpetcCoverage!
    const nullWindowPayload = buildValidPayload();
    nullWindowPayload.sections.assessments[0]!.controlKey = 'cl.sii.rpetc_cession';
    nullWindowPayload.sections.sourceSnapshots[0]!.windowStart = null;
    nullWindowPayload.sections.sourceSnapshots[0]!.windowEnd = null;
    expect(
      validatePortableExportPackageRaw(JSON.stringify(sealPortableExportPayload(nullWindowPayload))),
    ).toMatchObject({ ok: false, code: 'INVALID_SCHEMA' });

    const uncoveredWindowPayload = buildValidPayload();
    uncoveredWindowPayload.sections.assessments[0]!.controlKey = 'cl.sii.rpetc_cession';
    uncoveredWindowPayload.sections.sourceSnapshots[0]!.windowStart = '2026-12-15T00:00:00.000Z';
    uncoveredWindowPayload.sections.sourceSnapshots[0]!.windowEnd = '2026-12-28T23:59:59.000Z';
    expect(
      validatePortableExportPackageRaw(JSON.stringify(sealPortableExportPayload(uncoveredWindowPayload))),
    ).toMatchObject({ ok: false, code: 'INVALID_SCHEMA' });

    // 6d. Codex P1 regression: an older complete RPETC snapshot linked in assessmentEvidence MUST NOT
    //     mask a newer overlapping partial RPETC snapshot also recorded before the clean assessment!
    const invalidatedByNewerPartial = buildValidPayload();
    invalidatedByNewerPartial.sections.assessments[0]!.controlKey = 'cl.sii.rpetc_cession';
    invalidatedByNewerPartial.sections.sourceSnapshots.push({
      sourceTenantId: TENANT_A,
      sourceLegalEntityId: ENTITY_A,
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      source: 'sii_rpetc',
      status: 'partial',
      effectiveAt: '2026-12-28T09:01:30.000Z',
      recordedAt: '2026-12-28T09:01:30.000Z',
      validUntil: '2026-12-29T09:01:30.000Z',
      payloadSha256: 'c'.repeat(64),
      windowStart: '2026-12-01T00:00:00.000Z',
      windowEnd: '2026-12-28T23:59:59.000Z',
      accountKey: null,
      recordedByRef: anonymizeHistoricalActorRef('upload:owner-a'),
    });
    invalidatedByNewerPartial.manifest.counts.sourceSnapshots = 2;
    expect(
      validatePortableExportPackageRaw(
        JSON.stringify(sealPortableExportPayload(invalidatedByNewerPartial)),
      ),
    ).toMatchObject({ ok: false, code: 'INVALID_SCHEMA' });

    // 7. Codex P2 regression: PORTABLE_EXPORT_MAX_BYTES is aligned with HTTP 8 MiB bodyLimit
    expect(PORTABLE_EXPORT_MAX_BYTES).toBe(8 * 1024 * 1024);
  });

  it('derives deterministic collision-free destination UUIDs and compares cross-installation snapshots independently of IDs', () => {
    const targetTenant = '99999999-1111-4111-8111-111111111111';
    const targetEntity = '99999999-2222-4222-8222-222222222222';
    const mapped1 = deriveRestoredUuid(targetTenant, targetEntity, OBL_1);
    const mapped2 = deriveRestoredUuid(targetTenant, targetEntity, OBL_1);
    expect(mapped1).toBe(mapped2);
    expect(mapped1).not.toBe(OBL_1);
    expect(mapped1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const snapA: InstallationDomainSnapshot = {
      legalName: 'Taller del Lago Sintetico SpA',
      countryCode: 'CL',
      taxIdentifiers: ['CL_RUT:77410001-6'],
      rules: [
        {
          ruleKey: 'hold_gt_5m',
          version: 1,
          mode: 'enforce',
          shadowMatches: 4,
          shadowConflicts: 0,
          definitionDigestSha256: 'a'.repeat(64),
          eventTypes: ['created', 'promoted'],
          recordedAt: '2026-12-28T09:05:00.000Z',
        },
      ],
      sourcesAndCuts: [
        {
          source: 'sii_rpetc',
          status: 'complete',
          payloadSha256: 'b'.repeat(64),
          effectiveAt: '2026-12-28T09:00:00.000Z',
          validUntil: '2026-12-29T09:00:00.000Z',
          windowStart: '2026-12-01T00:00:00.000Z',
          windowEnd: '2026-12-28T23:59:59.000Z',
          accountKey: null,
        },
      ],
      obligations: [
        {
          businessKey: '76555444-6|dte_33|8001',
          amountClp: 1_250_000,
          issuedAt: '2026-12-10T00:00:00.000Z',
          effectiveAt: '2026-12-10T00:00:00.000Z',
          siiReceivedAt: '2026-12-10T12:00:00.000Z',
          latestAssessmentsByControl: {
            cession_control: {
              result: 'clean',
              reasonCode: 'NO_CESSION_FOUND',
              cleanValidUntil: '2026-12-29T09:00:00.000Z',
            },
          },
          decisions: [
            {
              idempotencyKey: 'dec-key-8001',
              action: 'approve_for_payment',
              rationale: 'Aprobada',
              recordedAt: '2026-12-28T09:10:00.000Z',
              statuses: ['active', 'revoked'],
            },
          ],
        },
      ],
      paymentBatches: [],
      activePermissionsCount: 2,
      activeMcpKeysCount: 1,
    };

    // Destination has 0 transferred permissions and 0 transferred MCP keys — domain parity MUST pass!
    const snapB: InstallationDomainSnapshot = {
      ...snapA,
      activePermissionsCount: 0,
      activeMcpKeysCount: 0,
    };
    expect(compareInstallationSnapshots(snapA, snapB).parityPassed).toBe(true);

    // Diverging decision status (e.g. if revoked decision were wrongly reactivated) MUST fail parity
    const drifted: InstallationDomainSnapshot = {
      ...snapB,
      obligations: [
        {
          ...snapB.obligations[0]!,
          decisions: [
            {
              ...snapB.obligations[0]!.decisions[0]!,
              statuses: ['active'],
            },
          ],
        },
      ],
    };
    const driftRes = compareInstallationSnapshots(snapA, drifted);
    expect(driftRes.parityPassed).toBe(false);
    expect(driftRes.differences.length).toBeGreaterThan(0);
  });
});
