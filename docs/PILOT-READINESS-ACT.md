# Acta pública de habilitación previa al piloto

> Este documento contiene exclusivamente **versión, huella de candidata, alcance, resultado agregado y decisión de habilitación** (Issues #16 y #80). Cualquier observación crítica de seguridad se gestiona y registra únicamente por el canal privado indicado en [SECURITY.md](../SECURITY.md). Los agentes y la automatización jamás firman, inventan validaciones ni sustituyen la revisión humana independiente.

## Identificación de versión y candidata

| Campo | Valor |
| --- | --- |
| Versión candidata | `0.1.0-pilot-rc6` |
| SHA candidato evaluado | `8e91b426cae975feed268eacbfa30413ebbb201c` |
| Huella del artefacto (`bundleSha256`) | `2743baad4e39d06f7c442924679dfd09247720b46296abd43365cefcd7f231e0` |
| Fecha de evaluación (UTC) | `2026-12-31T14:25:00.000Z` |
| Contrato de compuerta | `evaluatePilotReadinessGate` (`schemaVersion: 1`) |
| Huella del acta (`actSha256`) | `7e7cdb30f68e95b669e216941e532c390b7a461fbaedd8176a9325225230846b` |
| Procedimiento reproducible | [INCIDENT-RECOVERY-RUNBOOK.md](INCIDENT-RECOVERY-RUNBOOK.md) · `pnpm verify:autonomous-exit` · `pnpm verify:drills --offline` |

## Estado de prerrequisitos en la candidata evaluada

- **Prerrequisitos técnicos integrados y verificados en `main` (`8e91b42`, 0 bloqueos técnicos pendientes):**
  - `#78` (`7637dec`) — Documentación veraz del estado de demo y piloto (`scripts/verify-docs-truth.mjs`).
  - `#74` (`5947e5a`) — Recibo verificable de revisión (`cotejo.review_receipt.v1`) y corte por lote.
  - `#75` (`afe9efe`) — Continuidad entre ciclos, conciliación de nóminas y devoluciones bancarias.
  - `#81` (`e0bfdd8`) — Contrato offline independiente Open Sync v1 (`scripts/verify-open-sync-contract.mjs`).
  - `#76` (`d69738a`) — Aislamiento multiempresa y distinción entre reautenticación y aprobación vinculada a revisión.
  - `#77` (`fc7c58a`) — Aceptación en navegador autenticado de ciclos `34 -> 31 -> 30` y protocolo de usabilidad sintética.
  - `#80` (`8f3f59c`) — Endurecimiento de compuerta de revisión humana y verificador offline del acta (`scripts/verify-pilot-readiness-act.mjs`).
  - `#97` (`5a99162`) y `#88` (`581296c`) — Refinamientos de accesibilidad y selector de entidad en `@ui-sdk/react`.
  - `#87` (`4b05461`) — Unificación de revisión de pagos bancarios, lectura mensual de RCV y exportación portátil v1.2.
  - `#79` (`cd4e113`) — Vigencia acreditada por fuente, no-renovación sin evidencia fresca y matriz única de formatos (`scripts/verify-file-format-matrix.mjs`).
  - `#98` (`752da4b`) — Endurecimiento de servidor en rol de borrador MCP, CSRF/límites de cuerpo y verificación de invitación.
  - `#100` (`f126ec4`) — Endurecimiento de identidad FITID bancaria, retenciones de disponibilidad, ventanas RCV/banco, exportación CSV y rol por defecto de borrador MCP.
  - `#102` (`70a9ac0`) — Emparejamiento por límite de palabra en descripciones bancarias, reclamo inmutable 1-a-1 `default` -> cuenta nombrada (`bank_movement_account_claims`) y exclusión documentada en exportación portátil v1.2.
  - `#104` (`87c5712`) — Eliminación de colisión aleatoria UUID en canarios de folio de 4 dígitos en pruebas de integración.
  - `#105` (`8e91b42`) — Bloqueo fail-closed de revivificación de aprobaciones vencidas (`A1 -> A2`), invalidación de aprobaciones al vincular nota de crédito, no-revivificación de aprobaciones en exportación/restauración portátil v1.2, cobertura `LEDGER_TABLES` en migraciones, bloqueo de borrador `/api/copilot/ask` para rol `viewer` y verificación de `COTEJO_EGRESS_LOG_FILE` en ensayo portátil.
- **Compuertas humanas externas pendientes (mantienen el piloto cerrado):**
  - Revisión humana independiente de las 6 fronteras críticas: `0/6` firmadas fuera de automatización.
  - `#15` — Usabilidad guiada con participantes humanos reales: `0/5` sesiones humanas completadas (solo protocolo sintético ejecutado).

## Alcance evaluado

- Operación autónoma por archivos en distribución `self-hosted` verificada, sin cuenta alojada, sin llave de proveedor, sin modelo externo y con salida de red externa bloqueada.
- Suite integral del repositorio sobre la candidata `8e91b42`: modelos formales (`tla-ts`, 7/7), pruebas unitarias y de propiedades (`fast-check`), PostgreSQL 17 `FORCE RLS` como `app_runtime`, CSRF, API, MCP, navegador real (Playwright), verificadores offline (`pnpm verify:drills --offline`, 9/9), portabilidad/restauración v1.2 (`pnpm verify:portability`), caducidad, revocación y caída durante revisión.
- Ensayo reproducible de incidentes (`pnpm verify:autonomous-exit`): pérdida de equipo, restauración en base limpia, retiro de versión con rollback firmado, revocación de emergencia y pausa segura con vuelta al proceso manual.
- **Separación estricta:** la verificación técnica automatizada (`8/8` suites, `4/4` fases de ensayo) no equivale a revisión humana independiente de seguridad. Las 6 fronteras sujetas a revisión humana independiente fuera de automatización son:
  - `autonomous_offline_distribution`
  - `bitemporal_rls_and_immutability`
  - `csrf_auth_and_scoped_permissions`
  - `mcp_readonly_and_draft_boundary`
  - `fail_closed_export_and_revalidation`
  - `incident_recovery_and_manual_fallback`

## Resultado agregado

| Indicador | Resultado |
| --- | --- |
| Suites técnicas automatizadas | `PASS (8/8)` |
| Fases del ensayo de incidentes y recuperación | `PASS (4/4)` |
| Salida de red externa bloqueada verificada | `Sí (0 intentos salientes)` |
| Dependencias alojadas / proveedor / modelo requeridas | `0` |
| Lotes habilitados con evidencia obligatoria ausente | `0` |
| Autorizaciones obsoletas revividas tras caída o restauración | `0` |
| Revisión independiente de fronteras críticas | `Pendiente (0/6 firmadas fuera de automatización)` |
| Validación de usabilidad con personas reales (`#15`) | `Pendiente (0/5 participantes reales)` |

## Qué invalida esta acta y obliga a repetir la evaluación

Esta acta queda invalidada de inmediato y exige volver a ejecutar la suite integral y las revisiones humanas independientes afectadas si ocurre cualquiera de los siguientes eventos:
- Cambia el commit candidato (`commitSha`), la versión (`releaseVersion`) o la huella del artefacto compilado (`bundleSha256`) en `dist-server/`.
- Caduca cualquiera de las 6 revisiones humanas independientes (`validUntil <= evaluatedAt`) o se presenta una revisión emitida para otra versión, commit SHA o artefacto.
- Aparece un hallazgo crítico abierto en el canal privado ([SECURITY.md](../SECURITY.md)) o falla cualquier suite automatizada o ensayo de recuperación.
- Se retira la versión en `revocations.json` o se amplía el alcance fuera del perfil autónomo por archivos `self-hosted`.

## Decisión de habilitación

- **Decisión actual:** `HOLD_CLOSED` (salida a piloto cerrada).
- **Motivos de bloqueo vigentes:** `MISSING_INDEPENDENT_BOUNDARY_REVIEW` (`0/6` revisiones humanas independientes firmadas) y validación humana `#15` en `0/5` (sin bloqueos técnicos pendientes en la candidata `8e91b42`).
- **Condición de apertura:** completar la revisión humana independiente vigente de las 6 fronteras requeridas sobre esta candidata (o una candidata re-sellada con su SHA y `bundleSha256` definitivos), completar la validación humana `#15` y resolver cualquier hallazgo crítico por canal privado ([SECURITY.md](../SECURITY.md)) antes de emitir una versión con decisión `GO_PILOT`.
