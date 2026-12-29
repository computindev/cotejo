import crypto from 'node:crypto';
import { z } from 'zod';

export const TYPED_TEMPLATE_SCHEMA_VERSION = 'cotejo.typed_template.v1' as const;

export const ALLOWED_TEMPLATE_PERMISSIONS = Object.freeze([
  'read_observed_bank_balance',
  'read_projected_receivables',
  'read_scheduled_payables',
  'emit_advisory_alert',
  'propose_review_draft',
] as const);
export type AllowedTemplatePermission = (typeof ALLOWED_TEMPLATE_PERMISSIONS)[number];

export const FORBIDDEN_TEMPLATE_PERMISSIONS = Object.freeze([
  'approve_for_payment',
  'execute_transfer',
  'change_bank_account',
  'export_payment_batch',
  'execute_arbitrary_code',
  'read_raw_credentials',
] as const);

export const TemplateAudienceSchema = z.enum([
  'treasury_viewer',
  'finance_operator',
  'auditor',
  'external_erp_reader',
]);
export type TemplateAudience = z.infer<typeof TemplateAudienceSchema>;

export const TemplatePermissionSchema = z.enum([
  'read_observed_bank_balance',
  'read_projected_receivables',
  'read_scheduled_payables',
  'emit_advisory_alert',
  'propose_review_draft',
]);

export const TemplateTriggerSchema = z
  .object({
    kind: z.enum(['manual_review', 'scheduled_daily_cut', 'on_snapshot_recorded']),
    scheduleExpression: z.string().regex(/^[0-9*,/\-\s]{5,40}$/).nullable(),
    readOnly: z.literal(true),
  })
  .strict();
export type TemplateTrigger = z.infer<typeof TemplateTriggerSchema>;

export const TemplateRequiredInputSchema = z
  .object({
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{1,47}$/),
    kind: z.enum([
      'observed_balance_clp',
      'projected_inflow_clp',
      'scheduled_outflow_clp',
      'delay_days',
      'iso_date',
    ]),
    provenance: z.enum(['observed', 'projected', 'committed', 'parameter']),
    description: z.string().trim().min(3).max(200),
  })
  .strict()
  .refine(
    (inp) => {
      if (inp.kind === 'observed_balance_clp') return inp.provenance === 'observed';
      if (inp.kind === 'projected_inflow_clp') return inp.provenance === 'projected';
      if (inp.kind === 'scheduled_outflow_clp') return inp.provenance === 'committed';
      return inp.provenance === 'parameter';
    },
    { message: 'Input kind must match its declared observed/projected/committed provenance' },
  );
export type TemplateRequiredInput = z.infer<typeof TemplateRequiredInputSchema>;

// Strictly declarative, bounded expression AST (zero JS evaluation, zero arbitrary code)
export type DeclarativeFormulaExpr =
  | { readonly op: 'input_ref'; readonly name: string }
  | { readonly op: 'literal_clp'; readonly value: number }
  | { readonly op: 'add'; readonly operands: readonly DeclarativeFormulaExpr[] }
  | {
      readonly op: 'subtract';
      readonly left: DeclarativeFormulaExpr;
      readonly right: DeclarativeFormulaExpr;
    }
  | {
      readonly op: 'if_delay_exceeds_zero';
      readonly delayInputName: string;
      readonly whenDelayed: DeclarativeFormulaExpr;
      readonly whenOnTime: DeclarativeFormulaExpr;
    };

const DeclarativeFormulaExprSchema: z.ZodType<DeclarativeFormulaExpr> = z.lazy(() =>
  z.discriminatedUnion('op', [
    z
      .object({
        op: z.literal('input_ref'),
        name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{1,47}$/),
      })
      .strict(),
    z
      .object({
        op: z.literal('literal_clp'),
        value: z.number().int().safe(),
      })
      .strict(),
    z
      .object({
        op: z.literal('add'),
        operands: z.array(DeclarativeFormulaExprSchema).min(2).max(8),
      })
      .strict(),
    z
      .object({
        op: z.literal('subtract'),
        left: DeclarativeFormulaExprSchema,
        right: DeclarativeFormulaExprSchema,
      })
      .strict(),
    z
      .object({
        op: z.literal('if_delay_exceeds_zero'),
        delayInputName: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{1,47}$/),
        whenDelayed: DeclarativeFormulaExprSchema,
        whenOnTime: DeclarativeFormulaExprSchema,
      })
      .strict(),
  ]),
);

export const SemVerSchema = z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/, 'Expected SemVer X.Y.Z');

export const DeclarativeTemplateSchema = z
  .object({
    schemaVersion: z.literal(TYPED_TEMPLATE_SCHEMA_VERSION),
    templateId: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
    templateVersion: SemVerSchema,
    title: z.string().trim().min(3).max(120),
    description: z.string().trim().min(5).max(400),
    audience: TemplateAudienceSchema,
    trigger: TemplateTriggerSchema,
    permissions: z.array(TemplatePermissionSchema).min(1),
    requiredInputs: z.array(TemplateRequiredInputSchema).min(1),
    formulas: z
      .object({
        observedAfterOutflowsClp: DeclarativeFormulaExprSchema,
        scenarioOnTimeNetClp: DeclarativeFormulaExprSchema,
        scenarioDelayedNetClp: DeclarativeFormulaExprSchema,
      })
      .strict(),
    sandboxPolicy: z
      .object({
        mustActivateOnSyntheticDataFirst: z.literal(true),
        forbidsArbitraryCodeInConnector: z.literal(true),
      })
      .strict(),
  })
  .strict();
export type DeclarativeTemplate = z.infer<typeof DeclarativeTemplateSchema>;

const ARBITRARY_CODE_PATTERNS: readonly RegExp[] = [
  /\beval\s*\(/i,
  /\bnew\s+Function\b/i,
  /\bFunction\s*\(/i,
  /=>/,
  /\bimport\s*\(/i,
  /\brequire\s*\(/i,
  /\bprocess\s*\./i,
  /\bchild_process\b/i,
  /\bglobalThis\b/i,
  /__proto__/i,
  /\bconstructor\b/i,
  /\$\{/,
  /;\s*(?:return|const|let|var|while|for)\b/i,
];

function containsArbitraryCode(value: unknown, depth = 0): boolean {
  if (depth > 24) return true;
  if (typeof value === 'function') return true;
  if (typeof value === 'string') {
    return ARBITRARY_CODE_PATTERNS.some((p) => p.test(value));
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsArbitraryCode(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        k === 'script' ||
        k === 'code' ||
        k === 'js' ||
        k === 'eval' ||
        k === 'handler' ||
        k === 'functionBody' ||
        containsArbitraryCode(k, depth + 1) ||
        containsArbitraryCode(v, depth + 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

export const CANONICAL_CASHFLOW_INPUT_SPECS = Object.freeze({
  observedBankBalanceClp: Object.freeze({
    kind: 'observed_balance_clp' as const,
    provenance: 'observed' as const,
  }),
  projectedInflowClp: Object.freeze({
    kind: 'projected_inflow_clp' as const,
    provenance: 'projected' as const,
  }),
  scheduledOutflowClp: Object.freeze({
    kind: 'scheduled_outflow_clp' as const,
    provenance: 'committed' as const,
  }),
  delayDays: Object.freeze({
    kind: 'delay_days' as const,
    provenance: 'parameter' as const,
  }),
});

export type TemplateValidationCode =
  | 'VALID_TEMPLATE'
  | 'ARBITRARY_CODE_FORBIDDEN'
  | 'FORBIDDEN_TEMPLATE_PERMISSION'
  | 'INVALID_TEMPLATE_SCHEMA'
  | 'DUPLICATE_TEMPLATE_INPUT'
  | 'INPUT_PROVENANCE_MISMATCH'
  | 'UNDECLARED_FORMULA_INPUT'
  | 'PROJECTED_INPUT_FORBIDDEN_IN_OBSERVED_FORMULA';

function collectFormulaRefs(expr: DeclarativeFormulaExpr, out: Set<string>, depth = 0): void {
  if (depth > 16) throw new Error('FORMULA_DEPTH_EXCEEDED');
  switch (expr.op) {
    case 'input_ref':
      out.add(expr.name);
      return;
    case 'literal_clp':
      return;
    case 'add':
      for (const op of expr.operands) collectFormulaRefs(op, out, depth + 1);
      return;
    case 'subtract':
      collectFormulaRefs(expr.left, out, depth + 1);
      collectFormulaRefs(expr.right, out, depth + 1);
      return;
    case 'if_delay_exceeds_zero':
      out.add(expr.delayInputName);
      collectFormulaRefs(expr.whenDelayed, out, depth + 1);
      collectFormulaRefs(expr.whenOnTime, out, depth + 1);
      return;
  }
}

export function computeTemplateDigestSha256(template: DeclarativeTemplate): string {
  const parsed = DeclarativeTemplateSchema.parse(template);
  const canonical = JSON.stringify({
    schemaVersion: parsed.schemaVersion,
    templateId: parsed.templateId,
    templateVersion: parsed.templateVersion,
    audience: parsed.audience,
    trigger: parsed.trigger,
    permissions: [...new Set(parsed.permissions)].sort(),
    requiredInputs: [...parsed.requiredInputs].sort((a, b) => a.name.localeCompare(b.name)),
    formulas: parsed.formulas,
    sandboxPolicy: parsed.sandboxPolicy,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function validateDeclarativeTemplate(rawTemplate: unknown):
  | { readonly ok: true; readonly template: DeclarativeTemplate; readonly templateDigestSha256: string }
  | { readonly ok: false; readonly code: TemplateValidationCode; readonly message: string } {
  if (containsArbitraryCode(rawTemplate)) {
    return {
      ok: false,
      code: 'ARBITRARY_CODE_FORBIDDEN',
      message: 'Arbitrary code or dynamic script expressions are strictly forbidden in connector templates',
    };
  }
  if (
    rawTemplate &&
    typeof rawTemplate === 'object' &&
    Array.isArray((rawTemplate as Record<string, unknown>).permissions)
  ) {
    const rawPerms = (rawTemplate as Record<string, unknown>).permissions as unknown[];
    const allowed = new Set<string>(ALLOWED_TEMPLATE_PERMISSIONS);
    if (rawPerms.some((p) => typeof p !== 'string' || !allowed.has(p))) {
      return {
        ok: false,
        code: 'FORBIDDEN_TEMPLATE_PERMISSION',
        message: 'Template requested a forbidden or undeclared permission outside the read/draft boundary',
      };
    }
  }

  const parsed = DeclarativeTemplateSchema.safeParse(rawTemplate);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_SCHEMA',
      message: 'Declarative template failed strict schema validation',
    };
  }
  const tpl = parsed.data;
  const declaredInputsByName = new Map<string, TemplateRequiredInput>();
  for (const inp of tpl.requiredInputs) {
    if (declaredInputsByName.has(inp.name)) {
      return {
        ok: false,
        code: 'DUPLICATE_TEMPLATE_INPUT',
        message: `Duplicate required input name "${inp.name}"`,
      };
    }
    if (Object.prototype.hasOwnProperty.call(CANONICAL_CASHFLOW_INPUT_SPECS, inp.name)) {
      const canonical =
        CANONICAL_CASHFLOW_INPUT_SPECS[inp.name as keyof typeof CANONICAL_CASHFLOW_INPUT_SPECS];
      if (inp.kind !== canonical.kind || inp.provenance !== canonical.provenance) {
        return {
          ok: false,
          code: 'INPUT_PROVENANCE_MISMATCH',
          message: `Input "${inp.name}" must declare kind="${canonical.kind}" and provenance="${canonical.provenance}"`,
        };
      }
    }
    declaredInputsByName.set(inp.name, inp);
  }
  const observedRefs = new Set<string>();
  const allReferenced = new Set<string>();
  try {
    collectFormulaRefs(tpl.formulas.observedAfterOutflowsClp, observedRefs);
    for (const r of observedRefs) allReferenced.add(r);
    collectFormulaRefs(tpl.formulas.scenarioOnTimeNetClp, allReferenced);
    collectFormulaRefs(tpl.formulas.scenarioDelayedNetClp, allReferenced);
  } catch {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_SCHEMA',
      message: 'Formula AST exceeded safe depth limit',
    };
  }
  for (const ref of allReferenced) {
    if (!declaredInputsByName.has(ref)) {
      return {
        ok: false,
        code: 'UNDECLARED_FORMULA_INPUT',
        message: `Formula references undeclared input "${ref}"`,
      };
    }
  }
  for (const obsRef of observedRefs) {
    const spec = declaredInputsByName.get(obsRef);
    const canonical = Object.prototype.hasOwnProperty.call(CANONICAL_CASHFLOW_INPUT_SPECS, obsRef)
      ? CANONICAL_CASHFLOW_INPUT_SPECS[obsRef as keyof typeof CANONICAL_CASHFLOW_INPUT_SPECS]
      : null;
    if (spec?.provenance === 'projected' || canonical?.provenance === 'projected') {
      return {
        ok: false,
        code: 'PROJECTED_INPUT_FORBIDDEN_IN_OBSERVED_FORMULA',
        message: 'Observed cash balance formula cannot reference projected inflows',
      };
    }
  }

  return {
    ok: true,
    template: structuredClone(tpl),
    templateDigestSha256: computeTemplateDigestSha256(tpl),
  };
}

// ---------------------------------------------------------------------------
// Permission Diff on Template Version Upgrade
// ---------------------------------------------------------------------------

function compareSemVer(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!;
  }
  return 0;
}

export interface TemplatePermissionDiff {
  readonly templateId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly addedPermissions: readonly AllowedTemplatePermission[];
  readonly removedPermissions: readonly AllowedTemplatePermission[];
  readonly unchangedPermissions: readonly AllowedTemplatePermission[];
  readonly audienceChanged: boolean;
  readonly triggerChanged: boolean;
  readonly formulaChanged: boolean;
  readonly requiredInputsAdded: readonly string[];
  readonly requiredInputsRemoved: readonly string[];
  readonly requiresExplicitReauthorization: boolean;
}

export function diffTemplatePermissions(
  previousRaw: unknown,
  nextRaw: unknown,
):
  | { readonly ok: true; readonly diff: TemplatePermissionDiff }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  const prevVal = validateDeclarativeTemplate(previousRaw);
  if (!prevVal.ok) return prevVal;
  const nextVal = validateDeclarativeTemplate(nextRaw);
  if (!nextVal.ok) return nextVal;

  const prev = prevVal.template;
  const next = nextVal.template;
  if (prev.templateId !== next.templateId) {
    return {
      ok: false,
      code: 'TEMPLATE_ID_MISMATCH',
      message: 'Cannot diff permissions across different template identifiers',
    };
  }
  if (compareSemVer(next.templateVersion, prev.templateVersion) <= 0) {
    return {
      ok: false,
      code: 'NON_INCREASING_TEMPLATE_VERSION',
      message: 'Upgrade templateVersion must be strictly greater than previous version',
    };
  }

  const prevPerms = new Set(prev.permissions);
  const nextPerms = new Set(next.permissions);
  const addedPermissions = [...nextPerms].filter((p) => !prevPerms.has(p)).sort();
  const removedPermissions = [...prevPerms].filter((p) => !nextPerms.has(p)).sort();
  const unchangedPermissions = [...nextPerms].filter((p) => prevPerms.has(p)).sort();

  const prevInputs = new Set(prev.requiredInputs.map((i) => i.name));
  const nextInputs = new Set(next.requiredInputs.map((i) => i.name));
  const requiredInputsAdded = [...nextInputs].filter((n) => !prevInputs.has(n)).sort();
  const requiredInputsRemoved = [...prevInputs].filter((n) => !nextInputs.has(n)).sort();

  const audienceChanged = prev.audience !== next.audience;
  const triggerChanged = JSON.stringify(prev.trigger) !== JSON.stringify(next.trigger);
  const formulaChanged = JSON.stringify(prev.formulas) !== JSON.stringify(next.formulas);

  return {
    ok: true,
    diff: {
      templateId: next.templateId,
      fromVersion: prev.templateVersion,
      toVersion: next.templateVersion,
      addedPermissions,
      removedPermissions,
      unchangedPermissions,
      audienceChanged,
      triggerChanged,
      formulaChanged,
      requiredInputsAdded,
      requiredInputsRemoved,
      requiresExplicitReauthorization:
        addedPermissions.length > 0 || audienceChanged || triggerChanged || formulaChanged,
    },
  };
}

// ---------------------------------------------------------------------------
// Safe Declarative Evaluator & Synthetic-First Activation Gate
// ---------------------------------------------------------------------------

export const CashflowDelayEvaluationInputSchema = z
  .object({
    datasetKind: z.enum(['synthetic', 'production']),
    asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    observedSnapshotId: z.string().uuid(),
    observedAt: z.string().datetime({ offset: true }),
    observedBankBalanceClp: z.number().int().safe(),
    projectedInflowClp: z.number().int().nonnegative().safe(),
    scheduledOutflowClp: z.number().int().nonnegative().safe(),
    delayDays: z.number().int().min(1).max(90),
  })
  .strict();
export type CashflowDelayEvaluationInput = z.infer<typeof CashflowDelayEvaluationInputSchema>;

export interface CashflowDelayScenarioResult {
  readonly netBalanceClp: number;
  readonly status: 'surplus' | 'balanced' | 'deficit';
  readonly deficitClp: number;
  readonly reliesOnUnobservedProjectedInflow: boolean;
}

export interface CashflowDelayEvaluationResult {
  readonly templateId: string;
  readonly templateVersion: string;
  readonly templateDigestSha256: string;
  readonly datasetKind: 'synthetic' | 'production';
  readonly asOfDate: string;
  /** Strictly separated observed bank balance (NEVER mixed with projected inflows). */
  readonly observed: {
    readonly snapshotId: string;
    readonly observedAt: string;
    readonly openingBalanceClp: number;
    readonly afterCommittedOutflowsClp: number;
    readonly includesProjectedInflow: false;
  };
  /** Strictly separated projected inflow (NEVER labeled as observed cash). */
  readonly projected: {
    readonly expectedInflowClp: number;
    readonly delayDays: number;
    readonly isObserved: false;
  };
  readonly committed: {
    readonly scheduledOutflowClp: number;
  };
  readonly scenarios: {
    readonly onTime: CashflowDelayScenarioResult;
    readonly delayed: CashflowDelayScenarioResult;
  };
  readonly canonicalOutputSha256: string;
}

function evalFormulaExpr(
  expr: DeclarativeFormulaExpr,
  env: Readonly<Record<string, number>>,
  usedInputs: Set<string>,
  depth = 0,
): number {
  if (depth > 16) throw new Error('FORMULA_DEPTH_EXCEEDED');
  switch (expr.op) {
    case 'input_ref': {
      const val = env[expr.name];
      if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
        throw new Error(`MISSING_NUMERIC_INPUT:${expr.name}`);
      }
      usedInputs.add(expr.name);
      return val;
    }
    case 'literal_clp':
      return expr.value;
    case 'add': {
      let sum = 0;
      for (const item of expr.operands) {
        sum += evalFormulaExpr(item, env, usedInputs, depth + 1);
        if (!Number.isSafeInteger(sum)) throw new Error('ARITHMETIC_OVERFLOW');
      }
      return sum;
    }
    case 'subtract': {
      const diff =
        evalFormulaExpr(expr.left, env, usedInputs, depth + 1) -
        evalFormulaExpr(expr.right, env, usedInputs, depth + 1);
      if (!Number.isSafeInteger(diff)) throw new Error('ARITHMETIC_OVERFLOW');
      return diff;
    }
    case 'if_delay_exceeds_zero': {
      const delayVal = env[expr.delayInputName] ?? 0;
      usedInputs.add(expr.delayInputName);
      return delayVal > 0
        ? evalFormulaExpr(expr.whenDelayed, env, usedInputs, depth + 1)
        : evalFormulaExpr(expr.whenOnTime, env, usedInputs, depth + 1);
    }
  }
}

function toScenario(
  netBalanceClp: number,
  reliesOnUnobservedProjectedInflow: boolean,
): CashflowDelayScenarioResult {
  const status = netBalanceClp > 0 ? 'surplus' : netBalanceClp < 0 ? 'deficit' : 'balanced';
  return {
    netBalanceClp,
    status,
    deficitClp: netBalanceClp < 0 ? Math.abs(netBalanceClp) : 0,
    reliesOnUnobservedProjectedInflow,
  };
}

export interface SyntheticDryRunReceipt {
  readonly templateId: string;
  readonly templateVersion: string;
  readonly templateDigestSha256: string;
  readonly executedAt: string;
  readonly datasetKind: 'synthetic';
  readonly passed: true;
  readonly canonicalOutputSha256: string;
  readonly activationSignature: string;
}

/** Module-private ephemeral key so callers cannot forge plain synthetic activation receipts. */
const EPHEMERAL_ACTIVATION_KEY = crypto.randomBytes(32);

function resolveActivationKey(customSecret?: string): Buffer {
  if (customSecret !== undefined) {
    if (customSecret.length < 16) {
      throw new Error('INVALID_ACTIVATION_SECRET: expected secret of at least 16 characters');
    }
    return Buffer.from(
      crypto.hkdfSync('sha256', customSecret, '', 'cotejo:template-synthetic-activation:v1', 32),
    );
  }
  return EPHEMERAL_ACTIVATION_KEY;
}

function computeSyntheticActivationSignature(
  receipt: Omit<SyntheticDryRunReceipt, 'activationSignature'>,
  key: Buffer,
): string {
  const canonical = [
    'cotejo:template-synthetic-activation:v1',
    receipt.templateId,
    receipt.templateVersion,
    receipt.templateDigestSha256,
    receipt.executedAt,
    receipt.datasetKind,
    String(receipt.passed),
    receipt.canonicalOutputSha256,
  ].join('|');
  return crypto.createHmac('sha256', key).update(canonical, 'utf8').digest('base64url');
}

function isValidSyntheticActivationReceipt(
  receipt: SyntheticDryRunReceipt | null | undefined,
  expected: {
    readonly templateId: string;
    readonly templateVersion: string;
    readonly templateDigestSha256: string;
  },
  customSecret?: string,
): boolean {
  if (
    !receipt ||
    receipt.passed !== true ||
    receipt.datasetKind !== 'synthetic' ||
    receipt.templateId !== expected.templateId ||
    receipt.templateVersion !== expected.templateVersion ||
    receipt.templateDigestSha256 !== expected.templateDigestSha256 ||
    typeof receipt.executedAt !== 'string' ||
    typeof receipt.canonicalOutputSha256 !== 'string' ||
    typeof receipt.activationSignature !== 'string' ||
    receipt.activationSignature.length === 0
  ) {
    return false;
  }
  let key: Buffer;
  try {
    key = resolveActivationKey(customSecret);
  } catch {
    return false;
  }
  const expectedSig = computeSyntheticActivationSignature(
    {
      templateId: receipt.templateId,
      templateVersion: receipt.templateVersion,
      templateDigestSha256: receipt.templateDigestSha256,
      executedAt: receipt.executedAt,
      datasetKind: receipt.datasetKind,
      passed: receipt.passed,
      canonicalOutputSha256: receipt.canonicalOutputSha256,
    },
    key,
  );
  const a = Buffer.from(expectedSig, 'utf8');
  const b = Buffer.from(receipt.activationSignature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function evaluateDeclarativeCashflowTemplate(
  rawTemplate: unknown,
  rawInput: unknown,
  options?: {
    readonly syntheticDryRunReceipt?: SyntheticDryRunReceipt | null;
    readonly activationSecret?: string;
  },
):
  | { readonly ok: true; readonly result: CashflowDelayEvaluationResult }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  const validatedTpl = validateDeclarativeTemplate(rawTemplate);
  if (!validatedTpl.ok) return validatedTpl;

  const parsedInput = CashflowDelayEvaluationInputSchema.safeParse(rawInput);
  if (!parsedInput.success) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      message: 'Template runtime input failed strict schema validation',
    };
  }
  const tpl = validatedTpl.template;
  const input = parsedInput.data;

  // Enforce synthetic-first activation rule with unforgeable HMAC-verified receipt
  if (input.datasetKind === 'production') {
    const validReceipt = isValidSyntheticActivationReceipt(
      options?.syntheticDryRunReceipt,
      {
        templateId: tpl.templateId,
        templateVersion: tpl.templateVersion,
        templateDigestSha256: validatedTpl.templateDigestSha256,
      },
      options?.activationSecret,
    );
    if (!validReceipt) {
      return {
        ok: false,
        code: 'SYNTHETIC_ACTIVATION_REQUIRED',
        message: 'Template must be activated and verified on synthetic data with an authentic receipt before running on production data',
      };
    }
  }

  // Construct evaluation environment strictly from verified, provenance-bound requiredInputs
  const runtimeValuesByName: Readonly<Record<keyof typeof CANONICAL_CASHFLOW_INPUT_SPECS, number>> = {
    observedBankBalanceClp: input.observedBankBalanceClp,
    projectedInflowClp: input.projectedInflowClp,
    scheduledOutflowClp: input.scheduledOutflowClp,
    delayDays: input.delayDays,
  };
  const numericEnv: Record<string, number> = {};
  for (const reqInp of tpl.requiredInputs) {
    if (!Object.prototype.hasOwnProperty.call(CANONICAL_CASHFLOW_INPUT_SPECS, reqInp.name)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_RUNTIME_INPUT',
        message: `Runtime evaluator does not support unmapped input "${reqInp.name}"`,
      };
    }
    const key = reqInp.name as keyof typeof CANONICAL_CASHFLOW_INPUT_SPECS;
    const canonical = CANONICAL_CASHFLOW_INPUT_SPECS[key];
    if (reqInp.kind !== canonical.kind || reqInp.provenance !== canonical.provenance) {
      return {
        ok: false,
        code: 'INPUT_PROVENANCE_MISMATCH',
        message: `Input "${reqInp.name}" kind/provenance does not match runtime binding`,
      };
    }
    numericEnv[key] = runtimeValuesByName[key];
  }

  const usedObservedInputs = new Set<string>();
  const usedOnTimeInputs = new Set<string>();
  const usedDelayedInputs = new Set<string>();
  let observedAfterOutflowsClp: number;
  let onTimeNetClp: number;
  let delayedNetClp: number;
  try {
    observedAfterOutflowsClp = evalFormulaExpr(
      tpl.formulas.observedAfterOutflowsClp,
      numericEnv,
      usedObservedInputs,
    );
    onTimeNetClp = evalFormulaExpr(tpl.formulas.scenarioOnTimeNetClp, numericEnv, usedOnTimeInputs);
    delayedNetClp = evalFormulaExpr(
      tpl.formulas.scenarioDelayedNetClp,
      numericEnv,
      usedDelayedInputs,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'FORMULA_EVALUATION_ERROR';
    return {
      ok: false,
      code: reason === 'ARITHMETIC_OVERFLOW' ? 'ARITHMETIC_OVERFLOW' : 'FORMULA_EVALUATION_ERROR',
      message: 'Declarative formula evaluation failed safely',
    };
  }

  const reliesOnProjectedInflow = (usedInputs: ReadonlySet<string>): boolean => {
    for (const name of usedInputs) {
      const canonical = Object.prototype.hasOwnProperty.call(CANONICAL_CASHFLOW_INPUT_SPECS, name)
        ? CANONICAL_CASHFLOW_INPUT_SPECS[name as keyof typeof CANONICAL_CASHFLOW_INPUT_SPECS]
        : null;
      if (canonical?.provenance === 'projected' && (numericEnv[name] ?? 0) !== 0) {
        return true;
      }
    }
    return false;
  };

  const body = {
    templateId: tpl.templateId,
    templateVersion: tpl.templateVersion,
    templateDigestSha256: validatedTpl.templateDigestSha256,
    datasetKind: input.datasetKind,
    asOfDate: input.asOfDate,
    observed: {
      snapshotId: input.observedSnapshotId,
      observedAt: input.observedAt,
      openingBalanceClp: input.observedBankBalanceClp,
      afterCommittedOutflowsClp: observedAfterOutflowsClp,
      includesProjectedInflow: false as const,
    },
    projected: {
      expectedInflowClp: input.projectedInflowClp,
      delayDays: input.delayDays,
      isObserved: false as const,
    },
    committed: {
      scheduledOutflowClp: input.scheduledOutflowClp,
    },
    scenarios: {
      onTime: toScenario(onTimeNetClp, reliesOnProjectedInflow(usedOnTimeInputs)),
      delayed: toScenario(delayedNetClp, reliesOnProjectedInflow(usedDelayedInputs)),
    },
  };

  const canonicalOutputSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(body), 'utf8')
    .digest('hex');

  return {
    ok: true,
    result: {
      ...body,
      canonicalOutputSha256,
    },
  };
}

export function activateTemplateOnSyntheticData(
  rawTemplate: unknown,
  rawSyntheticInput: unknown,
  executedAt: string,
  options?: { readonly activationSecret?: string },
):
  | {
      readonly ok: true;
      readonly receipt: SyntheticDryRunReceipt;
      readonly evaluation: CashflowDelayEvaluationResult;
    }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!z.string().datetime({ offset: true }).safeParse(executedAt).success) {
    return {
      ok: false,
      code: 'INVALID_TIMESTAMP',
      message: 'executedAt must be a valid ISO-8601 timestamp with offset',
    };
  }
  const parsedInput = CashflowDelayEvaluationInputSchema.safeParse(rawSyntheticInput);
  if (!parsedInput.success || parsedInput.data.datasetKind !== 'synthetic') {
    return {
      ok: false,
      code: 'SYNTHETIC_DATASET_REQUIRED',
      message: 'Initial template activation requires datasetKind="synthetic"',
    };
  }
  const res = evaluateDeclarativeCashflowTemplate(rawTemplate, parsedInput.data);
  if (!res.ok) return res;

  const unsignedReceipt: Omit<SyntheticDryRunReceipt, 'activationSignature'> = {
    templateId: res.result.templateId,
    templateVersion: res.result.templateVersion,
    templateDigestSha256: res.result.templateDigestSha256,
    executedAt,
    datasetKind: 'synthetic',
    passed: true,
    canonicalOutputSha256: res.result.canonicalOutputSha256,
  };
  const key = resolveActivationKey(options?.activationSecret);
  const receipt: SyntheticDryRunReceipt = {
    ...unsignedReceipt,
    activationSignature: computeSyntheticActivationSignature(unsignedReceipt, key),
  };

  return {
    ok: true,
    receipt: structuredClone(receipt),
    evaluation: structuredClone(res.result),
  };
}

// ---------------------------------------------------------------------------
// Published Versioned 7-Day Cash-Flow Delay Templates (v1.0.0 & v2.0.0)
// ---------------------------------------------------------------------------

/**
 * Reference declarative template for Issue #28:
 * Evaluates cash balance with a 7-day projected inflow delay, strictly separating
 * observed bank balance from projected receivable inflows.
 * Example numbers:
 *   observedBankBalanceClp = 4_000_000
 *   scheduledOutflowClp    = 7_000_000
 *   projectedInflowClp     = 5_000_000 (delayDays = 7)
 *   -> On time:  +$2.000.000 surplus (reliesOnUnobservedProjectedInflow = true)
 *   -> Delayed:  -$3.000.000 deficit (deficitClp = 3_000_000)
 */
export const CASHFLOW_DELAY_7D_TEMPLATE_V1: DeclarativeTemplate = DeclarativeTemplateSchema.parse({
  schemaVersion: TYPED_TEMPLATE_SCHEMA_VERSION,
  templateId: 'treasury.cashflow_delay_7d',
  templateVersion: '1.0.0',
  title: 'Proyección de caja con atraso de 7 días',
  description:
    'Evalúa el saldo esperado si llega un ingreso proyectado versus el déficit si se atrasa 7 días, separando estrictamente saldo observado de ingreso proyectado.',
  audience: 'treasury_viewer',
  trigger: {
    kind: 'manual_review',
    scheduleExpression: null,
    readOnly: true,
  },
  permissions: [
    'read_observed_bank_balance',
    'read_projected_receivables',
    'read_scheduled_payables',
    'emit_advisory_alert',
  ],
  requiredInputs: [
    {
      name: 'observedBankBalanceClp',
      kind: 'observed_balance_clp',
      provenance: 'observed',
      description: 'Saldo bancario observado en cartola confirmada (CLP).',
    },
    {
      name: 'projectedInflowClp',
      kind: 'projected_inflow_clp',
      provenance: 'projected',
      description: 'Ingreso esperado aún no acreditado en banco (CLP).',
    },
    {
      name: 'scheduledOutflowClp',
      kind: 'scheduled_outflow_clp',
      provenance: 'committed',
      description: 'Egresos comprometidos antes del horizonte de atraso (CLP).',
    },
    {
      name: 'delayDays',
      kind: 'delay_days',
      provenance: 'parameter',
      description: 'Días de atraso modelados para el ingreso proyectado (ej. 7).',
    },
  ],
  formulas: {
    observedAfterOutflowsClp: {
      op: 'subtract',
      left: { op: 'input_ref', name: 'observedBankBalanceClp' },
      right: { op: 'input_ref', name: 'scheduledOutflowClp' },
    },
    scenarioOnTimeNetClp: {
      op: 'subtract',
      left: {
        op: 'add',
        operands: [
          { op: 'input_ref', name: 'observedBankBalanceClp' },
          { op: 'input_ref', name: 'projectedInflowClp' },
        ],
      },
      right: { op: 'input_ref', name: 'scheduledOutflowClp' },
    },
    scenarioDelayedNetClp: {
      op: 'if_delay_exceeds_zero',
      delayInputName: 'delayDays',
      whenDelayed: {
        op: 'subtract',
        left: { op: 'input_ref', name: 'observedBankBalanceClp' },
        right: { op: 'input_ref', name: 'scheduledOutflowClp' },
      },
      whenOnTime: {
        op: 'subtract',
        left: {
          op: 'add',
          operands: [
            { op: 'input_ref', name: 'observedBankBalanceClp' },
            { op: 'input_ref', name: 'projectedInflowClp' },
          ],
        },
        right: { op: 'input_ref', name: 'scheduledOutflowClp' },
      },
    },
  },
  sandboxPolicy: {
    mustActivateOnSyntheticDataFirst: true,
    forbidsArbitraryCodeInConnector: true,
  },
});

/**
 * Upgraded v2.0.0 version adding `propose_review_draft` permission and scheduled daily cut
 * so integrators can verify permission diffs and explicit reauthorization on upgrade.
 */
export const CASHFLOW_DELAY_7D_TEMPLATE_V2: DeclarativeTemplate = DeclarativeTemplateSchema.parse({
  ...CASHFLOW_DELAY_7D_TEMPLATE_V1,
  templateVersion: '2.0.0',
  audience: 'finance_operator',
  trigger: {
    kind: 'scheduled_daily_cut',
    scheduleExpression: '0 8 * * 1-5',
    readOnly: true,
  },
  permissions: [
    ...CASHFLOW_DELAY_7D_TEMPLATE_V1.permissions,
    'propose_review_draft',
  ],
});
