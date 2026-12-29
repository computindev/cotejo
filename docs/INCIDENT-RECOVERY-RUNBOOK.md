# Procedimiento reproducible de operación autónoma, respuesta a incidentes y recuperación

Este documento fija el procedimiento reproducible previo al piloto (Issue #16) para verificar la operación autónoma por archivos sin servicios externos, ensayar incidentes reales con tiempos y responsables, y mantener cerrada la salida a piloto mientras falte revisión independiente de las fronteras críticas.

## 1. Instalación verificada en entorno limpio sin servicios externos

La distribución `self-hosted` (`dist-server/`) opera localmente con PostgreSQL 17, **sin cuenta alojada, sin llave de proveedor, sin bóveda configurada y sin modelo externo**:

```sh
pnpm build:self-hosted
pnpm verify:oss-package
pnpm verify:autonomous-exit
```

`scripts/verify-autonomous-exit.mjs` ejecuta automáticamente:

1. **Verificación previa del artefacto:** firma Ed25519 (`provenance.sig`), `checksums.sha256`, SBOM CycloneDX, lista positiva de archivos y lista firmada de revocaciones (`revocations.json`) mediante [oss-provenance-lib.mjs](../scripts/oss-provenance-lib.mjs).
2. **Instalación limpia y aislamiento de red:** copia el paquete verificado a un directorio temporal limpio, enlaza únicamente dependencias de producción (cero `devDependencies`), elimina variables de proveedor/modelo/bóveda y arranca `dist-server/apps/server/src/index.js` con [egress-guard-preload.mjs](../scripts/egress-guard-preload.mjs), bloqueando toda conexión `net`, `dns` o `fetch` fuera de `127.0.0.1`/`::1`.
3. **Ciclo autónomo completo con datos sintéticos:**
   - Salud local (`vaultConfigured === false`) y alta/sesión local en Better-Auth (PostgreSQL 17 `auth_runtime`).
   - Rechazo CSRF `403` ante `Origin` ausente en `POST` JSON.
   - Carga por archivos (`/api/uploads/preview` + `/api/uploads/commit`) de RCV y RPETC sintéticos.
   - Análisis consistente entre `GET /api/semaforo` y MCP de solo lectura (`get_semaforo` con clave acotada `mcp:read`, `mcp:draft`).
   - Propuesta de borrador firmada vía MCP (`propose_decision_draft` → enlace con `#draft=...`), consumo y aprobación humana (`/api/drafts/decide`).
   - Exportación de control (`/api/export/payment-batch`) con comprobante de versión exportada (`receiptKind: export_file_generated`, `isBankConfirmation: false`).
   - Control negativo: obligación sin cobertura RPETC obligatoria falla cerrada (`409 PAYMENT_BATCH_BLOCKED`, **0 bytes CSV**, **0 lotes habilitados**).
4. **Caída durante una revisión (`SIGKILL`):** detiene abruptamente el proceso tras emitir borradores, reinicia contra la misma base y verifica historial intacto, rechazo de reenvío del borrador consumido (`409`) y validez del borrador pendiente (`200`).

## 2. Suite integral del repositorio (verificación reproducible por candidata)

Ejecutar sobre el SHA candidato integrado antes de emitir o actualizar el acta ([PILOT-READINESS-ACT.md](PILOT-READINESS-ACT.md)):

```sh
pnpm verify:boundaries
pnpm test:tla
pnpm typecheck
pnpm test
pnpm build:self-hosted
pnpm verify:drills --offline   # incluye verify-oss-package, verify-docs-truth, verify-open-sync-contract, verify-pilot-readiness-act y demás verificadores offline
pnpm build:limited-sync && pnpm verify:profiles
pnpm db:migrate && pnpm db:migrate
pnpm test:db
pnpm test:e2e
pnpm test:browser
pnpm verify:autonomous-exit
pnpm verify:portability
```

Cobertura obligatoria incluida:
- **Modelos formales:** 7 modelos `tla-ts` (`pnpm test:tla`).
- **Propiedades y unidades:** `fast-check` + pruebas unitarias incluyendo `pilot-readiness-gate.test.ts` (que prueba que revisiones ausentes, caducadas, de otra versión/SHA/artefacto o firmadas por agente/CI jamás abren el piloto).
- **RLS como `app_runtime` no superusuario:** `pnpm test:db` (`rolsuper = false`, `rolbypassrls = false`, `FORCE RLS`).
- **CSRF, API, MCP, caducidad, revocación y caída durante revisión:** `pnpm test:e2e` (incluyendo `autonomous-exit-and-incident-drill.integration.test.ts` y `portable-restore-and-exit-e2e.integration.test.ts`).
- **Navegador real:** Playwright Chromium single-origin (`pnpm test:browser`).
- **Ciclo autónomo desconectado y portabilidad:** `pnpm verify:autonomous-exit` y `pnpm verify:portability` (restauración entre instalaciones, aislamiento por RUT y corte con 0 bytes CSV ante evidencia insuficiente).
- **Correspondencia del acta pública:** `scripts/verify-pilot-readiness-act.mjs` (descubierto automáticamente por `pnpm verify:drills --offline`) valida la huella `actSha256`, los metadatos de la candidata (`commitSha`, `bundleSha256`) y ejecuta pruebas negativas fail-closed de la compuerta.

## 3. Ensayo reproducible de incidentes y recuperación

Prioridad operativa absoluta: **interrupción segura antes que continuidad riesgosa**. Si existe duda sobre evidencia, identidad o integridad de una versión, detener exportación y volver al proceso manual.

### 3.1 Pérdida de equipo y restauración

**Responsable:** Operaciones / TI del cliente (`ops-ti-cliente`).

1. **Respaldo lógico verificado (en operación normal, cifrado fuera del equipo):**
   ```sh
   pg_dump --data-only --disable-triggers --exclude-table=public.schema_migrations \
     -f backup.sql "$DATABASE_ADMIN_URL"
   sha256sum backup.sql > backup.sql.sha256
   ```
2. **Aprovisionamiento en equipo limpio:**
   - Verificar firma y huellas de la distribución aprobada (`verifyReleaseBundle`).
   - Crear base PostgreSQL 17 nueva, aplicar migraciones (`DATABASE_ADMIN_URL=... pnpm db:migrate`) y restaurar:
   ```sh
   sha256sum -c backup.sql.sha256
   psql -X -v ON_ERROR_STOP=1 -f backup.sql "$RESTORED_DATABASE_ADMIN_URL"
   ```
3. **Verificación obligatoria post-restauración:**
   - Comparar `bundleSha256` del expediente (`GET /api/obligations/:id/audit-bundle`) y `receiptSha256` (`GET /api/payment-batches/:id/receipt`) + validar con `POST /api/audit-bundles/verify`.
   - Comprobar que **ninguna autorización obsoleta revive**: borradores consumidos responden `409`, decisiones retenidas/revocadas/superadas siguen bloqueando exportación (`409`, 0 bytes CSV) y permisos acotados revocados devuelven `allowed !== true` al revalidar.

### 3.2 Retiro de una versión y rollback

**Responsable:** Mantenedor de lanzamiento / TI del cliente (`mantenedor-lanzamiento`).

1. Publicar `revocations.json` firmado con la clave autorizada incluyendo la versión o `bundleSha256` retirado (`writeSignedRevocations`).
2. Verificar en directorio candidato que la versión retirada se rechaza con `VERSION_REVOKED`.
3. Reinstalar y verificar la última versión aprobada anterior (`verifyReleaseBundle` → `ok: true`) sin modificar ni reactivar autorizaciones obsoletas en el ledger.

### 3.3 Revocación de emergencia (credenciales, claves MCP, sesiones y permisos)

**Responsable:** Finanzas / Owner (`finanzas-owner`).

1. Revocar claves MCP (`POST /api/auth/api-keys/:id/revoke`) → efecto inmediato `401` en `/mcp`.
2. Revocar permisos acotados (`POST /api/permissions/:id/revoke` con `reasonCode: 'MANUAL_REVOCATION'`) → efecto inmediato en `revalidate` y cancelación de entregas pendientes.
3. Cerrar sesiones activas (`POST /api/auth/sign-out`) y rotar `BETTER_AUTH_SECRET` y `DRAFT_SIGNING_SECRET` al reiniciar.

### 3.4 Pausa segura y vuelta al proceso manual

**Responsable:** Tesorería / Finanzas (`tesoreria-finanzas`).

1. Descargar localmente los expedientes (`audit-bundle`), comprobantes de versión exportada (`payment-batches/:id/receipt`, recordando que `isBankConfirmation: false`) y nóminas CSV ya emitidas.
2. Detener limpiamente el proceso (`SIGTERM`) y bloquear nuevas exportaciones.
3. Operar manualmente en el portal bancario usando los archivos originales del SII (RCV y RPETC) y los respaldos locales, sin dependencia de Cotejo ni servicios externos.

### 3.5 Registro de tiempos y responsables del último ensayo automatizado

| Fase del ensayo | Responsable | Objetivo RTO | Resultado verificado | Autorizaciones obsoletas revividas |
| --- | --- | --- | --- | --- |
| Ciclo autónomo limpio sin salida externa | `ops-ti-cliente` | < 5 min | Automatizado (`pnpm verify:autonomous-exit`, ~1.3 s) | `0` |
| Caída durante revisión (`SIGKILL` + reinicio) | `ops-ti-cliente` | < 2 min | Automatizado (~0.5 s) | `0` |
| Pérdida de equipo y restauración en BD limpia | `ops-ti-cliente` | < 30 min | Automatizado (`pg_dump` + `migrate` + `psql`, ~1.3 s) | `0` |
| Retiro de versión y rollback firmado | `mantenedor-lanzamiento` | < 15 min | Automatizado (`revocations.json`, ~0.14 s) | `0` |
| Revocación de claves MCP, sesiones y permisos | `finanzas-owner` | < 5 min | Automatizado (~0.02 s) | `0` |
| Pausa segura y vuelta al proceso manual | `tesoreria-finanzas` | < 10 min | Automatizado (~0.02 s) | `0` |

## 4. Revisión independiente de fronteras, invalidación del acta y canal privado

La compuerta pura `evaluatePilotReadinessGate` en [pilot-readiness-gate.ts](../packages/core/src/pilot-readiness-gate.ts) mantiene la salida **cerrada (`HOLD_CLOSED`)** salvo que **todas** las fronteras cuenten con revisión humana independiente aprobada (`reviewerKind === 'independent_human'`, `independentOfAuthor === true`, `openCriticalFindings === 0`), **vigente** (`validUntil > evaluatedAt`) y **vinculada exactamente** a la versión (`reviewedReleaseVersion`), commit (`reviewedCommitSha`) y huella del artefacto (`reviewedBundleSha256`) evaluados. Toda observación crítica se registra y resuelve exclusivamente por el canal privado definido en [SECURITY.md](../SECURITY.md) (`criticalFindingsChannel === 'private_security_channel'`). **Los agentes y la automatización jamás firman, inventan validaciones ni sustituyen la decisión humana.**

1. `autonomous_offline_distribution` — empaquetado verificado, entorno limpio, cero cuenta/llave/modelo, salida externa bloqueada.
2. `bitemporal_rls_and_immutability` — `app_runtime` sin superusuario, `FORCE RLS`, inmutabilidad append-only.
3. `csrf_auth_and_scoped_permissions` — guardia JSON CSRF, sesiones Better-Auth locales, RBAC, permisos acotados.
4. `mcp_readonly_and_draft_boundary` — MCP estrictamente de solo lectura y borradores HMAC no vinculantes.
5. `fail_closed_export_and_revalidation` — revalidación post-bloqueo, 0 bytes ante falta de evidencia, comprobante distinto de confirmación bancaria.
6. `incident_recovery_and_manual_fallback` — pérdida de equipo, restauración, retiro de versión, revocación y vuelta manual sin revivir autorizaciones obsoletas.

### Qué invalida un acta y obliga a repetir la evaluación

Cualquiera de las siguientes condiciones invalida de inmediato el acta vigente y obliga a volver a ejecutar la suite integral y las revisiones humanas independientes afectadas antes de emitir una nueva versión:
- Cambio de **commit SHA** (`commitSha`) o de **versión candidata** (`releaseVersion`).
- Cambio de la **huella del artefacto (`bundleSha256`)** compilado en `dist-server/`.
- **Caducidad** de cualquiera de las 6 revisiones independientes (`validUntil <= evaluatedAt`).
- Aparición de un **hallazgo crítico** en canal privado ([SECURITY.md](../SECURITY.md)) o falla de cualquier suite / ensayo de recuperación.
- **Retiro o revocación** de la versión en `revocations.json` o ampliación de alcance (por ejemplo, conexión automática al SII o sincronización alojada, que requieren habilitación separada).

El acta pública ([PILOT-READINESS-ACT.md](PILOT-READINESS-ACT.md)) publica **exclusivamente** versión, SHA/huella de la candidata, alcance, resultado agregado y decisión de habilitación (`HOLD_CLOSED` mientras persista cualquier condición pendiente). Nunca incluye hallazgos privados, datos de clientes, identificadores tributarios ni credenciales.
