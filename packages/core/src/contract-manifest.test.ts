import { describe, expect, it } from 'vitest';
import {
  buildOssContractManifest,
  computeContractDigestSha256,
  diffOssContractManifests,
  OSS_CONTRACT_KEYS,
  OSS_CONTRACT_MANIFEST_SCHEMA_VERSION,
  OSS_CONTRACT_MANIFEST_VERSION,
  serializeOssContractManifest,
  verifyOssContractManifest,
  type AdapterContractsInput,
} from './contract-manifest.js';

function makeSyntheticAdapterContracts(
  overrides?: Partial<AdapterContractsInput>,
): AdapterContractsInput {
  const base: AdapterContractsInput = {
    capabilityCatalog: {
      schemaVersion: 'cotejo.capability_catalog.v1',
      catalogVersion: '1.0.0',
      publishedOn: '2026-12-28',
      governanceReviewFields: ['destinations', 'permissions'],
      operationIds: ['sii.rcv.upload', 'bank.statement.upload'],
      totalOperations: 2,
      reviewRequiredDigest: 'a'.repeat(64),
      catalogDigest: 'b'.repeat(64),
    },
    openSync: {
      protocolVersion: 'cotejo.open_sync.v1',
      disclosureVersion: 'cotejo.open_sync_disclosure.v1',
      maxMessageBytes: 4096,
      maxMessageTtlMs: 900_000,
      maxClockSkewMs: 60_000,
      maxConfirmationAgeMs: 600_000,
      maxSupportTtlMs: 14_400_000,
    },
    openErpSdk: {
      schemaVersion: 'cotejo.open_erp_sdk.v1',
      draftProposalVersion: 'cotejo.open_draft_proposal.v1',
      operatorAuthVersion: 'cotejo.operator_authorization.v1',
      capabilityBoundaries: {
        schemaVersion: 'cotejo.open_erp_sdk.v1',
        allowsReadControls: true,
        allowsDraftProposals: true,
        allowsReceiptVerification: true,
        allowsDeclarativeTemplates: true,
        allowsBindingDecisions: false,
        allowsTransfers: false,
        allowsBankAccountChanges: false,
        requiresThirdPartyCredentials: false,
      },
    },
    typedTemplate: {
      schemaVersion: 'cotejo.typed_template.v1',
      allowedPermissions: ['propose_review_draft', 'emit_advisory_alert'],
      forbiddenPermissions: ['execute_transfer', 'approve_for_payment'],
    },
    rpetcDebtorContract: {
      schemaId: 'cotejo.sii_rpetc_debtor_contract.v1',
      contractVersion: '1.0.0',
      updatedOn: '2026-12-28',
      maxReportWindowDays: 31,
      recoverySchemaVersion: 'cotejo.rpetc_async_recovery.v1',
      evidenceParitySchemaId: 'cotejo.rpetc_evidence_parity.v1',
      homologationSchemaId: 'cotejo.rpetc_homologation_matrix.v1',
    },
  };
  return { ...base, ...overrides };
}

describe('OSS versioned contract manifest', () => {
  it('produces byte-for-byte deterministic manifests independent of array input order', () => {
    const first = buildOssContractManifest(makeSyntheticAdapterContracts());
    const reordered = buildOssContractManifest(
      makeSyntheticAdapterContracts({
        capabilityCatalog: {
          ...makeSyntheticAdapterContracts().capabilityCatalog,
          governanceReviewFields: ['permissions', 'destinations'],
          operationIds: ['bank.statement.upload', 'sii.rcv.upload'],
        },
        typedTemplate: {
          ...makeSyntheticAdapterContracts().typedTemplate,
          allowedPermissions: ['emit_advisory_alert', 'propose_review_draft'],
          forbiddenPermissions: ['approve_for_payment', 'execute_transfer'],
        },
      }),
    );

    expect(first.schemaVersion).toBe(OSS_CONTRACT_MANIFEST_SCHEMA_VERSION);
    expect(first.manifestVersion).toBe(OSS_CONTRACT_MANIFEST_VERSION);
    expect(first.syntheticOnly).toBe(true);
    expect(Object.keys(first.contracts).sort()).toEqual([...OSS_CONTRACT_KEYS].sort());
    expect(first.manifestSha256).toBe(reordered.manifestSha256);
    expect(serializeOssContractManifest(first)).toBe(serializeOssContractManifest(reordered));
    expect(verifyOssContractManifest(first).ok).toBe(true);
  });

  it('preserves key safety boundary flags in core contract descriptors', () => {
    const manifest = buildOssContractManifest(makeSyntheticAdapterContracts());

    expect(manifest.contracts['piRoamEvaluation']?.descriptor['integrationEnabled']).toBe(false);
    expect(manifest.contracts['piRoamEvaluation']?.descriptor['remoteApprovalEnabled']).toBe(false);
    expect(manifest.contracts['reviewReceipt']?.descriptor['purpose']).toBe('verification_only');
    expect(manifest.contracts['portableExport']?.descriptor['excludedCategories']).toContain(
      'vault_credentials_and_secrets',
    );
    expect(manifest.contracts['syncStatus']?.descriptor['allowedStates']).toEqual(['held', 'ready']);
  });

  it('detects drift when any contract version changes', () => {
    const baseline = buildOssContractManifest(makeSyntheticAdapterContracts());
    const drifted = buildOssContractManifest(
      makeSyntheticAdapterContracts({
        openSync: {
          ...makeSyntheticAdapterContracts().openSync,
          protocolVersion: 'cotejo.open_sync.v2',
        },
      }),
    );

    const diff = diffOssContractManifests(baseline, drifted);
    expect(diff.identical).toBe(false);
    expect(diff.changedContracts).toEqual(['openSync']);
    expect(diff.addedContracts).toEqual([]);
    expect(diff.removedContracts).toEqual([]);
    expect(drifted.manifestSha256).not.toBe(baseline.manifestSha256);
  });

  it('fails closed on tampered contract digests, digest index mismatch, manifest digest mismatch, and invalid schema', () => {
    const valid = buildOssContractManifest(makeSyntheticAdapterContracts());

    // Tampered contract descriptor without updating digest
    const tamperedDescriptor = structuredClone(valid);
    tamperedDescriptor.contracts['syncStatus']!.descriptor['schemaVersion'] = 99;
    expect(verifyOssContractManifest(tamperedDescriptor)).toMatchObject({
      ok: false,
      code: 'CONTRACT_DIGEST_MISMATCH',
    });

    // Updated contract digest without updating contractDigests index
    const tamperedIndex = structuredClone(valid);
    const updatedDescriptor = {
      ...tamperedIndex.contracts['syncStatus']!.descriptor,
      schemaVersion: 2,
    };
    tamperedIndex.contracts['syncStatus']!.descriptor = updatedDescriptor;
    tamperedIndex.contracts['syncStatus']!.digestSha256 =
      computeContractDigestSha256(updatedDescriptor);
    expect(verifyOssContractManifest(tamperedIndex)).toMatchObject({
      ok: false,
      code: 'CONTRACT_DIGEST_INDEX_MISMATCH',
    });

    // Tampered top-level manifestSha256
    const tamperedRoot = structuredClone(valid);
    tamperedRoot.manifestSha256 = '0'.repeat(64);
    expect(verifyOssContractManifest(tamperedRoot)).toMatchObject({
      ok: false,
      code: 'MANIFEST_DIGEST_MISMATCH',
    });

    // Unknown schema version and non-synthetic flag rejected by strict schema
    expect(
      verifyOssContractManifest({
        ...structuredClone(valid),
        schemaVersion: 'cotejo.oss_contract_manifest.v99',
      }),
    ).toMatchObject({
      ok: false,
      code: 'INVALID_MANIFEST_SCHEMA',
    });

    expect(
      verifyOssContractManifest({
        ...structuredClone(valid),
        syntheticOnly: false,
      }),
    ).toMatchObject({
      ok: false,
      code: 'INVALID_MANIFEST_SCHEMA',
    });

    expect(
      verifyOssContractManifest({
        ...structuredClone(valid),
        unexpectedExtraField: 'nope',
      }),
    ).toMatchObject({
      ok: false,
      code: 'INVALID_MANIFEST_SCHEMA',
    });
  });
});
