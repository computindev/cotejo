import type pg from 'pg';
import { registerApprovalRoutes } from './approval-routes.js';
import type { StepUpAuthVerifier } from './auth.js';
import { registerBatchReconciliationRoutes } from './batch-reconciliation-routes.js';
import { registerBatchRoutes } from './batch-routes.js';
import { registerCopilotRoutes, type AssistantLlmConfig } from './copilot-routes.js';
import { requireRoles, type CotejoHono } from './http.js';
import { registerMulticompanyRoutes } from './multicompany-routes.js';
import { registerPermissionRoutes } from './permission-routes.js';
import { registerPortabilityRoutes } from './portability-routes.js';
import {
  registerReviewReceiptRoutes,
  type ReceiptKeyringResolver,
} from './review-receipt-routes.js';
import { registerReviewRoutes } from './review-routes.js';
import { registerSemaforoRoutes } from './semaforo-routes.js';
import { registerUploadRoutes } from './upload-routes.js';
import { registerVaultRoutes, type VaultServicePort } from './vault-routes.js';

export type FeatureRouteGroup = 'core_domain' | 'governance_and_exit';

export type FeatureRouteModuleId =
  | 'upload'
  | 'semaforo'
  | 'batch'
  | 'batch_reconciliation'
  | 'permissions'
  | 'multicompany'
  | 'review_receipts'
  | 'approvals'
  | 'reviews'
  | 'copilot'
  | 'portability'
  | 'vault';

export interface FeatureRouteDeps {
  readonly pool: pg.Pool;
  readonly webBaseUrl: string;
  readonly draftSigningSecret: string;
  readonly draftLinkSecret: string;
  readonly authPool?: pg.Pool;
  readonly assistantLlm?: AssistantLlmConfig;
  readonly receiptKeyring?: ReceiptKeyringResolver;
  readonly verifyStepUpAuth?: StepUpAuthVerifier;
  readonly vault?: VaultServicePort;
}

export interface FeatureRouteModule {
  readonly id: FeatureRouteModuleId;
  readonly group: FeatureRouteGroup;
  readonly description: string;
  readonly register: (app: CotejoHono, deps: FeatureRouteDeps) => void;
}

/**
 * Declarative, ordered registry of server feature-route modules.
 *
 * Registration order is part of the public HTTP contract (and verified against
 * route inventories for both `self-hosted` and `limited-sync` build profiles).
 * Add new feature route modules here rather than scattering imports and wiring
 * calls inside `apps/server/src/app.ts`.
 */
export const FEATURE_ROUTE_MODULES: readonly FeatureRouteModule[] = Object.freeze([
  {
    id: 'upload',
    group: 'core_domain',
    description: 'File sniffing and guided upload ingestion routes',
    register: (app, { pool }) => {
      registerUploadRoutes(app, { pool });
    },
  },
  {
    id: 'semaforo',
    group: 'core_domain',
    description: 'Traffic-light readiness summary routes',
    register: (app, { pool }) => {
      registerSemaforoRoutes(app, { pool });
    },
  },
  {
    id: 'batch',
    group: 'core_domain',
    description: 'Payment batch verification and export routes',
    register: (app, { pool }) => {
      registerBatchRoutes(app, { pool });
    },
  },
  {
    id: 'batch_reconciliation',
    group: 'core_domain',
    description: 'Exported batch reconciliation against bank statements',
    register: (app, { pool }) => {
      registerBatchReconciliationRoutes(app, { pool });
    },
  },
  {
    id: 'permissions',
    group: 'core_domain',
    description: 'Scoped entity permission grant and revocation routes',
    register: (app, { pool }) => {
      registerPermissionRoutes(app, { pool });
    },
  },
  {
    id: 'multicompany',
    group: 'core_domain',
    description: 'Multi-company inbox, invitations, and mobile summary isolation routes',
    register: (app, { pool, authPool, webBaseUrl }) => {
      registerMulticompanyRoutes(app, {
        pool,
        ...(authPool ? { authPool } : {}),
        webBaseUrl,
      });
    },
  },
  {
    id: 'review_receipts',
    group: 'core_domain',
    description: 'Portable verifiable review receipt and issuer key routes',
    register: (app, { pool, webBaseUrl, draftSigningSecret, receiptKeyring }) => {
      registerReviewReceiptRoutes(app, {
        pool,
        webBaseUrl,
        draftSigningSecret,
        ...(receiptKeyring ? { receiptKeyring } : {}),
      });
    },
  },
  {
    id: 'approvals',
    group: 'core_domain',
    description: 'Exact-version approval binding and step-up verification routes',
    register: (app, { pool, draftLinkSecret, verifyStepUpAuth }) => {
      registerApprovalRoutes(app, {
        pool,
        draftSigningSecret: draftLinkSecret,
        ...(verifyStepUpAuth ? { verifyStepUpAuth } : {}),
      });
    },
  },
  {
    id: 'reviews',
    group: 'core_domain',
    description: 'Draft review proposal link and confirmation routes',
    register: (app, { pool, webBaseUrl, draftLinkSecret, authPool }) => {
      registerReviewRoutes(app, {
        pool,
        webBaseUrl,
        draftSigningSecret: draftLinkSecret,
        ...(authPool ? { authPool } : {}),
      });
    },
  },
  {
    id: 'copilot',
    group: 'core_domain',
    description: 'Intent-only Ayuda copilot routes',
    register: (app, { pool, webBaseUrl, draftLinkSecret, assistantLlm }) => {
      registerCopilotRoutes(app, {
        pool,
        webBaseUrl,
        draftSigningSecret: draftLinkSecret,
        ...(assistantLlm ? { assistantLlm } : {}),
      });
    },
  },
  {
    id: 'portability',
    group: 'governance_and_exit',
    description: 'Single-entity portable export and atomic restore routes',
    register: (app, { pool }) => {
      registerPortabilityRoutes(app, { pool });
    },
  },
  {
    id: 'vault',
    group: 'governance_and_exit',
    description: 'Credential Vault metadata and monotonic lock policy routes (fail-closed 503 if unconfigured)',
    register: (app, { vault }) => {
      registerVaultRoutes(app, {
        ...(vault ? { vault } : {}),
        requireRoles,
      });
    },
  },
]);

export interface RegisterFeatureRoutesOptions {
  /** Optional group filter to preserve exact interleave order with inline routes. */
  readonly group?: FeatureRouteGroup;
}

/**
 * Registers declared feature route modules on `app` in exact declaration order.
 * Returns the ordered list of module IDs registered during this call.
 */
export function registerFeatureRoutes(
  app: CotejoHono,
  deps: FeatureRouteDeps,
  options?: RegisterFeatureRoutesOptions,
): readonly FeatureRouteModuleId[] {
  const registered: FeatureRouteModuleId[] = [];
  for (const mod of FEATURE_ROUTE_MODULES) {
    if (options?.group && mod.group !== options.group) {
      continue;
    }
    mod.register(app, deps);
    registered.push(mod.id);
  }
  return registered;
}
