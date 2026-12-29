# Aislamiento de bandeja multiempresa y resumen móvil por RUT (Issue #22)

Este documento describe los contratos puros, el esquema PostgreSQL 17 con `FORCE ROW LEVEL SECURITY`, las defensas contra confusión de empresa activa en API/UI/MCP y la demostración reproducible en navegador que implementan el Issue #22.

## 1. Separación estricta de roles e invitaciones por empresa (RUT)

Cada empresa (RUT) se invita de manera independiente mediante `entity_invitations` y eventos append-only `entity_invitation_events` (migración `020_multicompany_firm_isolation.sql`), vinculando cada concesión a `(tenant_id, legal_entity_id)` y al RUT autoritativo resuelto desde `tax_identifiers` (`CL_RUT`). Nunca se confía en el RUT declarado por el cliente (`CLIENT_RUT_UNTRUSTED_MISMATCH`).

| Rol | Capacidades permitidas | Qué bloquea el servidor |
| --- | --- | --- |
| `viewer` (Lectura) | `read` dentro de `allowedMobileFields` | Subida de documentos (`403`), borradores de revisión (`403`), aprobaciones y exportación (`403`) |
| `document_contributor` (Aporte de documentos) | `read`, `contribute_documents` (`/api/uploads/*`, `/api/ingest/*`) | Borradores de revisión (`403`), aprobaciones (`403`), exportación de nóminas (`403`) |
| `analyst` (Revisión) | `read`, `review` (`/api/drafts`, plantillas declarativas, avisos externos) | Subida de documentos (`403`), aprobaciones (`403`), exportación de nóminas (`403`) |
| `owner` / `admin` / `cfo` / `controller` (Aprobación) | `read`, `contribute_documents`, `review`, `approve` | Toda confirmación vinculante exige el circuito local de validación de versión exacta (`#12`: `POST /api/approvals/step-up` + `POST /api/approvals/confirm`) |

## 2. Replicación de plantillas sin datos

`cloneRoutineTemplateDefinition` (`@cotejo/core`) y `replicateRoutineTemplateToEntity` (`@cotejo/db`) copian **únicamente** la definición declarativa (`templateKey`, `name`, `description`, `scheduleCadence`, `requiredSources`, `ruleSpecs` sin `issuerRut` fijo).

- Cualquier intento de incrustar RUTs, correos, credenciales, permisos, expedientes, folios o montos se rechaza antes de persistir (`TEMPLATE_CONTAINS_ENTITY_DATA`).
- La replicación exige autorización vigente en el RUT destino (`403 FORBIDDEN_TARGET_ENTITY_SCOPE` en caso contrario) y garantiza `copiedDossiers: 0`, `copiedCredentials: 0` y `copiedPermissions: 0`.

## 3. Ordenamiento, vigencia, equipo apagado y resumen móvil acotado

`GET /api/multicompany/mobile-summary` opera estrictamente sobre un único RUT activo:

- **Orden determinístico (`sort`):** `urgency` (por defecto), `responsible` o `validity`.
- **Estado operativo visible:** hora de última sincronización (`lastSyncAt`), cobertura por fuente (`sii_rcv`, `sii_rpetc`, `bank_feed`), condición de equipo local apagado (`device_offline`), estado obsoleto (`isStale`) y diferencia respecto a la última revisión (`changesSinceLastReview`).
- **Detalle móvil autorizado (`allowedMobileFields`):** si la invitación omite `amounts`, `supplier_name` o `folio`, los montos, proveedores y folios se entregan como `null` (`amountsRedacted: true`).
- **Circuito de confirmación (`#12`):** si el rol no tiene `approve`, o si la evidencia está obsoleta o el equipo local aparece apagado, `confirmationCircuit.canConfirm` es `false` y el monto verificado cae a `$0`.

## 4. Aviso externo con cero fugas

`buildExternalNoticeProjection` (`@cotejo/core`) produce el contrato estricto `cotejo.external_notice.v1`:

- `authenticatedEntryUrl` apunta únicamente a la entrada autenticada (`/?view=multicompany`), sin parámetros secretos, sin tokens HMAC ni enlaces reutilizables con autoridad (`containsAuthorityToken: false`, `requiresAuthentication: true`).
- Verificado con `verifyExternalNoticeZeroLeakage` (`checkCanaryLeakage`) contra montos, RUTs, razones sociales, proveedores, folios, cuentas y tokens.

## 5. Protección contra confusión de empresa activa (UI, API y MCP)

- **UI (`AppShell` + `api.ts` + `cockpit-api.ts` + `multicompany-api.ts`):** adjunta `X-Cotejo-Expected-Entity` (`<tenantId>:<legalEntityId>`) y `X-Cotejo-Expected-Rut` en las solicitudes de dominio, muestra permanentemente razón social, RUT y rol activo, y limpia toda la caché de TanStack Query al cambiar de RUT.
- **API (`/api/*`) y MCP (`/mcp`):** si `X-Cotejo-Expected-Entity` o `X-Cotejo-Expected-Rut` difieren de la sesión autenticada, el servidor rechaza la operación fail-closed con `409 ACTIVE_ENTITY_MISMATCH`. En MCP, las herramientas `get_exception_queue`, `get_semaforo` y `propose_decision_draft` aceptan `expectedEntityRut` y devuelven `ACTIVE_ENTITY_RUT_MISMATCH` con cero registros si existe confusión de RUT.

## 6. Revocación en curso y retiro de empresa

Al revocar una invitación (`POST /api/multicompany/invitations/:id/revoke`) o quitar una empresa (`POST /api/multicompany/entities/remove`):

1. Se registra un evento inmutable `revoked` o `removed` en `entity_invitation_events` dentro de una transacción serializada (`pg_advisory_xact_lock`, tomando `clock_timestamp()` después del bloqueo).
2. Se retira la membresía en `tenant_memberships` exclusivamente para ese `(tenant_id, legal_entity_id)`.
3. El usuario revocado deja de ver la empresa en `/api/session`, `/api/multicompany/portfolio`, consultas, resúmenes, colas y auditoría (`403 FORBIDDEN_ENTITY_SCOPE` / `403 INVITATION_REVOKED`) de forma inmediata, sin afectar otras entidades ni a otros estudios.
4. La auditoría completa de la entidad (incluidos los eventos de revocación/retiro) permanece intacta y reservada para los responsables de esa empresa bajo `FORCE RLS`.

## 7. Verificación automatizada

- Motor puro y propiedades: `packages/core/src/multicompany-isolation.test.ts`
- PG17 `FORCE RLS` e inmutabilidad append-only: `packages/db/test/multicompany-rls.integration.test.ts`
- Integración servidor + MCP (2 estudios, 3 RUTs, 4 roles, revocación en curso): `apps/server/test/multicompany-rut-isolation-e2e.integration.test.ts`
- Demostración autónoma en navegador (Playwright Chromium): `tests/e2e/multicompany-rut-isolation.spec.ts`
