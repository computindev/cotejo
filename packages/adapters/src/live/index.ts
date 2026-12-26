import {
  BANCO_CHILE_MANIFEST,
  createBancoChileProvider,
  type BancoChileProviderConfig,
} from './banco-chile-provider.js';
import {
  SII_PULL_MANIFEST,
  createSiiPullAdapter,
  type SiiPullAdapterConfig,
} from './sii-pull-adapter.js';
import {
  PullAdapterManifestSchema,
  type PullAdapter,
  type PullAdapterManifest,
} from './types.js';

export * from './types.js';
export * from './banco-chile-provider.js';
export * from './sii-pull-adapter.js';

export interface PullAdapterRegistration<TConfig = unknown, TRow = unknown> {
  readonly manifest: PullAdapterManifest;
  create(config: TConfig): PullAdapter<TRow>;
}

/**
 * Registry of live pull adapters keyed by code-pinned provider identifier.
 * Both `banco_chile` and `sii_rcv_pull` are registered as `readiness: 'fixture_only'` by default.
 */
export class PullAdapterRegistry {
  private readonly entries = new Map<string, PullAdapterRegistration<any, any>>();

  register<TConfig, TRow>(
    entry: PullAdapterRegistration<TConfig, TRow>,
  ): this {
    PullAdapterManifestSchema.parse(entry.manifest);
    this.entries.set(entry.manifest.provider, entry);
    return this;
  }

  has(provider: string): boolean {
    return this.entries.has(provider);
  }

  get(provider: string): PullAdapterRegistration<unknown, unknown> | undefined {
    return this.entries.get(provider);
  }

  getManifest(provider: string): PullAdapterManifest | undefined {
    return this.entries.get(provider)?.manifest;
  }

  listManifests(): readonly PullAdapterManifest[] {
    return Array.from(this.entries.values(), (e) => e.manifest);
  }

  create<TRow = unknown, TConfig = unknown>(
    provider: string,
    config: TConfig,
  ): PullAdapter<TRow> {
    const entry = this.entries.get(provider);
    if (!entry) {
      throw new Error(`Unknown pull adapter provider: '${provider}'`);
    }
    return entry.create(config) as PullAdapter<TRow>;
  }
}

export function createDefaultPullAdapterRegistry(): PullAdapterRegistry {
  return new PullAdapterRegistry()
    .register<BancoChileProviderConfig, ReturnType<typeof createBancoChileProvider> extends PullAdapter<infer R> ? R : never>({
      manifest: BANCO_CHILE_MANIFEST,
      create: (config) => createBancoChileProvider(config),
    })
    .register<SiiPullAdapterConfig, ReturnType<typeof createSiiPullAdapter> extends PullAdapter<infer R> ? R : never>({
      manifest: SII_PULL_MANIFEST,
      create: (config) => createSiiPullAdapter(config),
    });
}

export const defaultPullAdapterRegistry = createDefaultPullAdapterRegistry();
