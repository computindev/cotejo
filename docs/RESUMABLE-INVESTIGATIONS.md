# Investigaciones reanudables con memoria mínima y permisos vigentes (Issue #23)

Este documento describe la arquitectura fail-closed para reanudar investigaciones financieras tras una caída o cambio de dispositivo, garantizando **memoria mínima sin datos sensibles**, **revalidación en vivo de permisos**, **aislamiento del firmante/conector** y **equivalencia verificada con y sin Pi Durable**.

---

## 1. Separación estricta de capas

| Capa | Ubicación | Responsabilidad | Dependencias prohibidas |
| --- | --- | --- | --- |
| **Motor determinístico y esquema de memoria mínima** | [`packages/core/src/resumable-investigation.ts`](../packages/core/src/resumable-investigation.ts) | Esquema `cotejo.investigation_memory.v1`, revalidación (`evaluateInvestigationResume`), cálculos programados sin modelo (`runScheduledDeterministicCheck`) y guardia de frontera MCP/firmante (`assertAgentToolBoundary`). | Cero DB, cero HTTP, cero `node:fs`, cero reloj del sistema (`Date.now()` / `new Date()`), cero LLM, cero Pi Durable. |
| **Ejecutor determinístico local (sin Pi Durable)** | [`packages/adapters/src/durable/runner.ts`](../packages/adapters/src/durable/runner.ts) | Almacén atómico de puntos de recuperación (`fsync` + `rename` + CAS), deduplicación por `dedupKey`/`idempotencyKey`, presupuesto de reintentos y conciliación de pasos inciertos. | Cero acceso a `connector`, `live`, `broker` o `vault`. |
| **Adaptador opcional de Pi Durable** | [`packages/adapters/src/durable/pi-durable-adapter.ts`](../packages/adapters/src/durable/pi-durable-adapter.ts) | Coordina journal y recuperación durable mediante `PiDurableRuntimePort`, delegando **toda** decisión, verdad financiera y permiso al motor determinístico de Cotejo. | Nunca recibe documentos, conversaciones, secretos, datos bancarios ni credenciales. |

---

## 2. Memoria mínima permitida (lista positiva)

`InvestigationMemoryCheckpointSchema` (`.strict()`) persiste **únicamente**:
- `schemaVersion` (`cotejo.investigation_memory.v1`), `intentId`, `dedupKey`, `revision` (CAS)
- `caseRef` (`caseRefId`, `caseRefHash`, `dossierRevision`) — referencias opacas sin montos ni documentos
- `scopeRef` (`tenantId`, `legalEntityId`, `subjectPersonId`, `applicationId`, `deviceId`, `environment`, `purpose`, `permissionId`)
- `status`, `blocker`, `nextStep`, `inFlightStep`, `retryBudget` (`maxAttempts`, `attemptsUsed`), `stepHistory` (recibos opacos sin texto libre)
- `recordedAt` y `validUntil`

**Exclusiones forzadas (`validateMinimalMemoryCheckpoint`):**
- Cualquier campo no declarado (`messages`, `conversation`, `rawDocument`, `bankAccount`, `accessToken`, `amountClp`, etc.) falla cerrado (`INVALID_CHECKPOINT`).
- Cualquier patrón sensible embebido (RUT, correo, JWT, cabecera `Bearer`/`Basic`, llave privada PEM, cookie de sesión, cuenta/IBAN o fragmento XML/HTML) falla cerrado (`FORBIDDEN_MEMORY_CONTENT`), verificado además con pruebas señuelo (`checkCanaryLeakage`).

---

## 3. Revalidación en vivo, recuperación de caídas y límites de agente

1. **Al retomar (`evaluateInvestigationResume`):**
   - Comprueba vigencia de la memoria (`MEMORY_EXPIRED`), continuidad de organización y entidad (`TENANT_MISMATCH` / `ENTITY_MISMATCH`), persona y finalidad.
   - Revalida el permiso vigente en Cotejo (`evaluateScopedPermission` / `revalidateScopedPermission` en PostgreSQL 17 `FORCE RLS` como `app_runtime`, punto de control `resume`, operación `resume_review`).
   - **Invalida siempre el contexto anterior** (`priorContextInvalidated: true`) y relee hechos vigentes desde Cotejo.
   - Si el permiso fue revocado, venció o cambió la empresa, **no consulta ni devuelve detalles** (`details: null`).
2. **Caídas antes, durante y después de un paso:**
   - **Antes del paso:** el punto de recuperación queda en `planned` (0 ejecuciones); al retomar ejecuta una sola vez.
   - **Durante el paso:** queda en `step_in_flight`; al retomar exige conciliación (`reconcileUncertainStep`). Si `already_applied`, registra `completed` sin repetir; si `confirmed_not_applied`, reintenta dentro de `retryBudget`; si `still_uncertain`, detiene en `awaiting_reconciliation`.
   - **Después del paso:** la clave `idempotencyKey` ya registrada en `stepHistory` deduplica el paso (`deduplicatedStep: true`) evitando repetición.
3. **Cálculos programados sin modelo:** `runScheduledDeterministicCheck` ejecuta con `modelUsed: false` y revalida permisos antes de leer hechos.
4. **Frontera MCP y rechazo de instrucciones históricas:** solo las 12 herramientas MCP de lectura + `propose_decision_draft` son permitidas (`assertAgentToolBoundary`). El agente jamás accede al firmante local, conector o bóveda (`CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN`), y cualquier reclamo histórico de chat o documento que intente alterar política, beneficiario o decisión queda descartado (`ignoredHistoricalOverrides`).

---

## 4. Comparativa de evidencia (caso 09:00 → 11:07)

Verificada en [`packages/adapters/src/durable/durable-investigation.test.ts`](../packages/adapters/src/durable/durable-investigation.test.ts) y con PostgreSQL 17 `FORCE RLS` real en [`apps/server/test/resumable-investigation-rls.integration.test.ts`](../apps/server/test/resumable-investigation-rls.integration.test.ts):

| Escenario | Sin Pi Durable (`direct_deterministic`) | Con Pi Durable (`pi_durable`) |
| --- | --- | --- |
| 09:00 (rev. 3: 31 aprobadas / $18.400.000) → 11:07 cesión Folio 8041 ($1.250.000) → retomar autorizado en otro dispositivo | **30 documentos por $17.150.000** (rev. 4), reclamos históricos ignorados | **30 documentos por $17.150.000** (rev. 4), reclamos históricos ignorados |
| Retomar tras revocar permiso (`revokeScopedPermission` en PG17) | `blocked_permission` (`PERMISSION_REVOKED`), **`details: null` (0 detalles)** | `blocked_permission` (`PERMISSION_REVOKED`), **`details: null` (0 detalles)** |
| Retomar bajo otra empresa / RUT | `blocked_entity_changed` (`ENTITY_MISMATCH`), **`details: null` (0 detalles)** | `blocked_entity_changed` (`ENTITY_MISMATCH`), **`details: null` (0 detalles)** |
| Interrupción antes / durante / después de un paso | Deduplicación + conciliación + `retryBudget` | Deduplicación + conciliación + `retryBudget` + journal mínimo |
| Cálculo programado sin modelo | `modelUsed: false`, revalidación en vivo | `modelUsed: false`, revalidación en vivo |
| Fuga de señuelos en memoria persistida / journal | **0 fugas** (`checkCanaryLeakage`) | **0 fugas** (`checkCanaryLeakage`) |
