# Portabilidad, restauración verificada y salida sin dependencia del operador (Issue #26)

> **Alcance:** Este documento especifica el formato portable por empresa y versión (`cotejo.portable_export.v1`), la separación estricta entre datos/reglas portables y credenciales/permisos que se reautorizan en destino, la matriz de compatibilidad y rechazos atómicos, y las pruebas reproducibles entre **dos instalaciones autónomas aisladas** sin cuenta alojada ni red externa. Todos los ejemplos y pruebas usan exclusivamente datos sintéticos.

---

## 1. Qué incluye la exportación portable por empresa y versión (`cotejo.portable_export.v1`)

Cada exportación portable corresponde a **una sola empresa (`tenantId`, `legalEntityId`)** sellada con `schemaId: "cotejo.portable_export.v1"`, `formatVersion: { major: 1, minor: 2 }` (con lectura compatible hacia atrás para paquetes `1.0` y `1.1`), conteos exactos en `manifest.counts` e integridad canónica `integrity.payloadSha256` (SHA-256 sobre JSON canónico).

### 1.1 Datos y reglas portables (incluidos)

| Categoría | Tablas incluidas | Comportamiento en la instalación destino |
| --- | --- | --- |
| **Identidad tributaria de la empresa** | `legal_entities`, `tax_identifiers` | Se preserva razón social, país y RUT de la empresa; se reasignan nuevos `tenant_id` y `legal_entity_id` y se remapean deterministamente todos los UUID internos (`deriveRestoredUuid`). |
| **Reglas, políticas y plantillas declarativas** | `rule_versions`, `rule_events`, `routine_templates` | Se restauran todas las versiones, modos (`shadow`, `propose`, `enforce`, `archived`), contadores (`shadowMatches`, `shadowConflicts`), historial de eventos y plantillas declarativas de rutina (sin datos de empresa) con actores históricos anonimizados (`historical-actor:<sha256_16>`). |
| **Fuentes, cortes y obligaciones** | `source_snapshots`, `obligations`, `obligation_ingestions`, `obligation_links`, `evidence`, `unmatched_cessions`, `unmatched_bank_outflows` | Se preservan fechas originales (`effective_at`, `recorded_at`, `valid_until`, `window_start/end`), moneda (`currency`) y lectura mensual de compras (`rcv_reading`). **Nunca** se refresca `valid_until`: los cortes vencidos siguen vencidos y los cortes en moneda extranjera nunca sobrescriben cobertura CLP. |
| **Evaluaciones y decisiones** | `assessments`, `assessment_evidence`, `decisions`, `decision_events` | Se preservan `clean_valid_until` originales y el ciclo completo de eventos (`active`, `superseded_by_recheck`, `revoked`). **Nunca** se reactivan decisiones superadas ni revocadas. |
| **Beneficiarios y comprobantes históricos de exportación** | `payees`, `payee_accounts`, `payee_account_events`, `payment_batches`, `payment_batch_items`, `payment_batch_receipts`, `payment_batch_lifecycle_events` | Se restauran beneficiarios (solo últimos 4 dígitos y huella SHA-256, cero números de cuenta en claro) y comprobantes históricos (`receipt_kind = 'export_file_generated'`, `is_bank_confirmation = false`). |
| **Conciliación bancaria inmutable y revisiones humanas (`019` + unificación)** | `bank_statement_movements`, `bank_payment_reviews`, `bank_payment_dismissals`, `reconciliation_allocations`, `reconciliation_runs` | Se restauran movimientos por cuenta/moneda (con `ruts`, `folios`, `invoice_folios`, `reversed`), revisiones humanas (`bank_payment_reviews`, remapeando `seq` de forma segura vía `RETURNING seq`), descartes (`bank_payment_dismissals`), asignaciones inmutables en orden topológico (`supersedes_allocation_id`, `review_seq`) y corridas (`payment_instructions_emitted = 0`) sin perder bloqueos de pago repetido. |

> **Exclusión conocida en `formatVersion` `1.2` (planificada para `1.3`):** La tabla auxiliar append-only `bank_movement_account_claims` (reclamos 1-a-1 de movimientos importados inicialmente bajo `default` al re-importarse bajo una cuenta nombrada) queda explícitamente excluida de los paquetes `v1.2` (`PORTABLE_EXPORT_SCOPE_MANIFEST` → `bank_statement_reconciliation_ledger.excludedTablesInCurrentMinor`) para preservar compatibilidad estricta del esquema `1.2`. Tras restaurar un paquete `1.2`, los movimientos originales en `bank_statement_movements` se preservan íntegros y el reclamo se vuelve a registrar automáticamente si se re-importa una cartola con cuenta nombrada en destino.

### 1.2 Credenciales, sesiones y permisos (explícitamente excluidos — reautorización obligatoria en destino)

| Categoría excluida | Tablas / artefactos excluidos | Regla de seguridad |
| --- | --- | --- |
| `vault_credentials_and_secrets` | `vault.credentials`, `vault.credential_secrets`, `vault.credential_lock_events`, `vault.credential_access_log`, KEK/DEK | Prohibido en exportación portable; el cliente mantiene conectores apagados o reautoriza en destino. |
| `auth_identities_and_sessions` | `"user"`, `"session"`, `"account"`, `"verification"`, `tenant_memberships`, `BETTER_AUTH_SECRET`, cookies | La instalación destino crea sus propias cuentas, sesiones y secretos; toda cookie del origen recibe `401`. |
| `mcp_api_keys` | `mcp_api_keys`, tokens `ctk_...` | Nunca se transfieren; las llaves MCP de solo lectura se emiten nuevamente en destino bajo las nuevas identidades. |
| `scoped_permissions_and_deliveries` | `scoped_permissions`, `scoped_permission_events`, `permission_deliveries`, `permission_delivery_events`, `entity_invitations`, `entity_invitation_events`, `external_notice_dispatches` | El destino arranca con `0` permisos acotados ni invitaciones de terceros heredadas; el titular vuelve a autorizar si corresponde. |
| `step_up_and_pending_review_drafts` | `approval_step_up_challenges`, `approval_bindings`, `approval_binding_events`, `payment_batch_proposals`, `payment_batch_proposal_events`, `payment_batch_alerts`, enlaces firmados `#draft=...`, `DRAFT_SIGNING_SECRET` | Ninguna revisión o propuesta pendiente o vencida ni desafío step-up del origen se reactiva en destino. |
| `open_sync_device_keys_and_bindings` | Claves privadas Ed25519 de dispositivo, vínculos `open_sync`, `entity_sync_heartbeats`, `sync_runs`, accesos temporales de soporte | Los dispositivos retirados o vinculados y sus latidos de sincronización en origen no se transfieren; la operación local sigue disponible sin sincronización. |

---

## 2. Matriz de compatibilidad y rechazos atómicos esperados

Toda restauración se valida fail-closed (`validatePortableExportPackageRaw`) y se ejecuta en **una sola transacción PostgreSQL 17** (`withTenantTx` bajo `app_runtime`, `FORCE RLS`, `SELECT`/`INSERT` únicamente, con bloqueo de escritura por entidad). Cualquier rechazo o fallo intermedio ejecuta `ROLLBACK` atómico y deja el estado previo **100 % recuperable e intacto**.

| Caso | `schemaId` / `formatVersion` | Estado | Código esperado | HTTP | Estado previo preservado |
| --- | --- | --- | --- | --- | --- |
| Exportación válida v1.2 de una sola empresa | `cotejo.portable_export.v1` / `1.2` | **Soportado** | `OK` | `200` | Sí |
| Exportación legada v1.1 de una sola empresa (compatible hacia atrás) | `cotejo.portable_export.v1` / `1.1` | **Soportado** | `OK` | `200` | Sí |
| Exportación legada v1.0 de una sola empresa (compatible hacia atrás) | `cotejo.portable_export.v1` / `1.0` | **Soportado** | `OK` | `200` | Sí |
| Versión menor no soportada (`1.3`) | `cotejo.portable_export.v1` / `1.3` | **Rechazado** | `INCOMPATIBLE_FORMAT_VERSION` | `422` | Sí (atómico) |
| Versión mayor incompatible (`2.0`) | `cotejo.portable_export.v1` / `2.0` | **Rechazado** | `INCOMPATIBLE_FORMAT_VERSION` | `422` | Sí (atómico) |
| Esquema distinto o legado (p. ej. `cotejo.audit_bundle.v1`) | `cotejo.audit_bundle.v1` / `1.0` | **Rechazado** | `UNSUPPORTED_SCHEMA_ID` | `422` | Sí (atómico) |
| Archivo truncado, vacío, con BOM/NUL o JSON inválido | `cotejo.portable_export.v1` / `1.0` | **Rechazado** | `INVALID_JSON_OR_TRUNCATED` | `400` | Sí (atómico) |
| Claves JSON duplicadas | `cotejo.portable_export.v1` / `1.0` | **Rechazado** | `DUPLICATE_JSON_KEY` | `400` | Sí (atómico) |
| Archivo incompleto (sección faltante o conteo inconsistente) | `cotejo.portable_export.v1` / `1.0` | **Rechazado** | `INCOMPLETE_BUNDLE` | `400` | Sí (atómico) |
| Integridad alterada (`integrity.payloadSha256`) | `cotejo.portable_export.v1` / `1.0` | **Rechazado** | `INTEGRITY_HASH_MISMATCH` | `400` | Sí (atómico) |
| Empresas o tenants mezclados / RUT en conflicto | `cotejo.portable_export.v1` / `1.0` | **Rechazado** | `MIXED_ENTITY_BUNDLE` | `422` | Sí (atómico) |
| Credenciales, sesiones, permisos, llaves o secretos incluidos | `cotejo.portable_export.v1` / `1.0` | **Rechazado** | `FORBIDDEN_NON_PORTABLE_DATA` | `422` | Sí (atómico) |
| Referencia interna rota o ciclo de cuentas | `cotejo.portable_export.v1` / `1.0` | **Rechazado** | `DANGLING_REFERENCE` | `422` | Sí (atómico) |
| Empresa destino ya poblada (`allowNonEmptyTarget: false`) | `cotejo.portable_export.v1` / `1.0` | **Rechazado** | `TARGET_ENTITY_NOT_EMPTY` | `409` | Sí (atómico) |
| Caída en medio de la transacción de escritura | `cotejo.portable_export.v1` / `1.0` | **Revertido** | `ROLLBACK` atómico | `422` | Sí (0 filas parciales) |

---

## 3. Salida, retiro de dispositivos y operación con sincronización desactivada

Cuando el cliente decide salir o desactivar la sincronización:

1. **Retiro y pausa de sincronización (`@cotejo/adapters/open-sync`):**
   - `retireDevice(...)` registra un tombstone permanente (`autonomousReturnReady: true`) que impide revivir el equipo incluso al recuperar un respaldo anterior.
   - `pauseProtocol({ scope: 'entity', ... })` suspende el canal de sincronización.
   - `deleteSyncedProjections(...)` elimina proyecciones remotas conservando tombstones (`tombstonesPreserved: true`, `revokedPermissionsRestored: false`, `localDossiersAffected: false`).
2. **Exportación portable y migración a instalación autónoma aislada:**
   - `GET /api/portability/export` (restringido a `FINANCIAL_MUTATION_ROLES`) genera el archivo `cotejo.portable_export.v1` sin credenciales ni permisos.
   - En la instalación destino (`COTEJO_PROFILE=self-hosted`, `vaultConfigured: false`, sin red externa) se crea una identidad nueva y se ejecuta `POST /api/portability/restore` (protegido con `jsonCsrfGuard` + `FINANCIAL_MUTATION_ROLES`).
3. **Continuidad local verificada sin sincronización ni operador:**
   - **Controles:** carga manual de archivos RCV/RPETC/cartola, `GET /api/semaforo` y MCP de solo lectura (`get_semaforo`) tras reautorizar una llave local propia.
   - **Revisión:** propuesta de borrador firmada (`propose_decision_draft`) y confirmación humana (`/api/drafts/decide`) bajo la identidad destino.
   - **Auditoría:** generación y verificación local de paquetes firmados (`GET /api/obligations/:id/audit-bundle` + `POST /api/audit-bundles/verify`).
   - **Exportación local:** emisión de nómina controlada (`POST /api/export/payment-batch`) con comprobante `export_file_generated` (`isBankConfirmation: false`).

---

## 4. Pruebas reproducibles (dos instalaciones aisladas)

| Suite | Comando | Qué demuestra |
| --- | --- | --- |
| Contrato puro y validador fail-closed | `pnpm --filter @cotejo/core test src/portable-export.test.ts` | Separación portable vs excluido, matriz de compatibilidad, rechazos, UUIDs deterministas y comparador de paridad. |
| PostgreSQL 17 `FORCE RLS` (`app_runtime`) | `pnpm --filter @cotejo/db exec vitest run test/portable-export-rls.integration.test.ts` | Exportación/restauración append-only entre tenants aislados, paridad de reglas/cortes/decisiones, no resurrección de vencidos/revocados/superados, y rollback atómico ante fallo mid-tx. |
| E2E HTTP/MCP/Open-Sync de dos instalaciones | `pnpm --filter @cotejo/server exec vitest run test/portable-restore-and-exit-e2e.integration.test.ts` | Dos apps con `Better-Auth`, secretos e identidades distintas; RBAC `403` para `viewer`; CSRF `403`; matriz completa de 11 rechazos HTTP con preservación exacta del estado previo; retiro de dispositivo + pausa `open_sync` + continuidad local completa. |
| Verificador autónomo de dos procesos y dos bases de datos | `pnpm build:self-hosted && pnpm verify:portability` | Levanta **2 procesos compilados** (`dist-server/`) contra **2 bases PostgreSQL 17 independientes**, ambos bajo `egress-guard-preload.mjs` (`0` intentos de salida externa), verifica `401` de sesiones y llaves MCP vivas del origen en el destino, matriz de rechazos, paridad completa y continuidad local sin sincronización. |
