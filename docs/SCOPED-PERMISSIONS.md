# Permisos acotados por empresa, RUT, finalidad y plazo

Esta entrega hace exigible el alcance de delegación en motor puro (`@cotejo/core`), persistencia bitemporal con `FORCE ROW LEVEL SECURITY` (`@cotejo/db`, migración `014_scoped_permissions.sql`) y API HTTP (`@cotejo/server`).

## 1. Diez dimensiones separadas

Cada concesión (`scoped_permissions`) y cada revalidación (`evaluateScopedPermission`) separan explícitamente:

1. **Organización (`tenantId`)**
2. **Entidad legal (`legalEntityId`)**
3. **RUT autoritativo (`entityRut`)** — resuelto en servidor desde `tax_identifiers` (`scheme = 'CL_RUT'`); jamás se confía en el RUT enviado por el cliente (`CLIENT_RUT_UNTRUSTED_MISMATCH`).
4. **Persona (`subjectPersonId`)**
5. **Aplicación (`applicationId`)**
6. **Dispositivo (`deviceId`)**
7. **Operación (`operations`)** — únicamente `start_review`, `resume_review`, `share_evidence`, `export_batch`, `deliver_results`. Delegar revisión **jamás** concede `approve_for_payment`, `execute_payment`, `sign_bank_transfer` ni `manage_vault` (`APPROVAL_DELEGATION_FORBIDDEN`).
8. **Finalidad (`purpose`)** — `review_obligations`, `share_evidence`, `export_batch`, `background_sync`, `deliver_results`.
9. **Campos permitidos (`allowedFields`)** — lista explícita verificada en cada punto de control.
10. **Ambiente (`environment`: `local` | `certification` | `production`) y vigencia (`validFrom` .. `validUntil`)**.

## 2. Revalidación en cinco puntos y revocación en curso

`revalidateScopedPermission` revalida contra el estado vigente y `clock_timestamp()` de PostgreSQL en cinco puntos:
- `start` (`start_review`)
- `resume` (`resume_review`)
- `share_evidence` (`share_evidence`)
- `export` (`export_batch`)
- `deliver_result` (`deliver_results`)

Al revocar (`revokeScopedPermission`), dentro de la misma transacción serializada por entidad (`pg_advisory_xact_lock`, tomando `clock_timestamp()` después del bloqueo):
- Se inserta un evento terminal `revoked` en `scoped_permission_events` (sin `UPDATE` ni `DELETE`).
- Cada entrega pendiente en `permission_deliveries` recibe inmediatamente un evento `cancelled_on_revocation` en `permission_delivery_events` con constancia mínima (`reason_code`, `actor_id`, `recorded_at`).
- El trabajador en segundo plano (`processPendingPermissionDeliveries`) ejecuta bajo `withTenantTx` como `app_runtime`, revalida cada entrega en `deliver_result` y garantiza **cero filas de otra entidad** y **cero entregas posteriores a revocación o vencimiento**.

## 3. Migración idempotente y aislamiento

- Archivo: `packages/db/sql/014_scoped_permissions.sql` (los números `008`–`013` se mantienen reservados).
- Todas las tablas (`scoped_permissions`, `scoped_permission_events`, `permission_deliveries`, `permission_delivery_events`) tienen `ENABLE` + `FORCE ROW LEVEL SECURITY` por `(app_current_tenant_id(), app_current_legal_entity_id())` y privilegios `SELECT, INSERT` exclusivamente para `app_runtime`.
