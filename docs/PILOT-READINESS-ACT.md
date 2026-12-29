# Acta pública de habilitación previa al piloto

> Este documento contiene exclusivamente **versión, huella de candidata, alcance, resultado agregado y decisión de habilitación** (Issues #16 y #80). Cualquier observación crítica de seguridad se gestiona y registra únicamente por el canal privado indicado en [SECURITY.md](../SECURITY.md). Los agentes y la automatización jamás firman, inventan validaciones ni sustituyen la revisión humana independiente.

## Identificación de versión y candidata

| Campo | Valor |
| --- | --- |
| Versión candidata | `0.1.0-pilot-rc2` |
| SHA candidato evaluado | `fc7c58a8b24bfe309a0d1255c74745a254102e03` |
| Huella del artefacto (`bundleSha256`) | `af25596477340a326cb8c7bc8ca0928dfbe5de3a9d4a69906c64d86d3e9330d5` |
| Fecha de evaluación (UTC) | `2026-12-29T17:00:00.000Z` |
| Contrato de compuerta | `evaluatePilotReadinessGate` (`schemaVersion: 1`) |
| Huella del acta (`actSha256`) | `abf12f717b706bebe05ea176171e208860f11edf917a00329ed183c3e1e2cf11` |
| Procedimiento reproducible | [INCIDENT-RECOVERY-RUNBOOK.md](INCIDENT-RECOVERY-RUNBOOK.md) · `pnpm verify:autonomous-exit` · `pnpm verify:drills --offline` |

## Estado de prerrequisitos en la candidata evaluada

- **Integrados en `main` (`fc7c58a`):**
  - `#78` (`7637dec`) — Documentación veraz del estado de demo y piloto (`scripts/verify-docs-truth.mjs`).
  - `#74` (`5947e5a`) — Recibo verificable de revisión (`cotejo.review_receipt.v1`) y corte por lote.
  - `#75` (`afe9efe`) — Continuidad entre ciclos, conciliación de nóminas y devoluciones bancarias.
  - `#81` (`e0bfdd8`) — Contrato offline independiente Open Sync v1 (`scripts/verify-open-sync-contract.mjs`).
  - `#76` (`d69738a`) — Aislamiento multiempresa y distinción entre reautenticación y aprobación vinculada a revisión.
  - `#77` (`fc7c58a`) — Aceptación en navegador autenticado de ciclos `34 -> 31 -> 30` y protocolo de usabilidad sintética.
- **Pendientes fuera de esta candidata (mantienen el piloto cerrado):**
  - `#79` — Vigencia por fuente y matriz única de formatos: PR #93 abierta (escalada a revisión humana `NEEDS_HUMAN`); al fusionarse requerirá re-emisión y re-huella del acta.
  - `#15` — Usabilidad guiada con participantes humanos reales: `0/5` sesiones humanas completadas (solo protocolo sintético ejecutado).
  - Revisión humana independiente de las 6 fronteras críticas: `0/6` firmadas fuera de automatización.

## Alcance evaluado

- Operación autónoma por archivos en distribución `self-hosted` verificada, sin cuenta alojada, sin llave de proveedor, sin modelo externo y con salida de red externa bloqueada.
- Suite integral del repositorio sobre la candidata `fc7c58a`: modelos formales (`tla-ts`), pruebas unitarias y de propiedades (`fast-check`), PostgreSQL 17 `FORCE RLS` como `app_runtime`, CSRF, API, MCP, navegador real (Playwright), verificadores offline (`pnpm verify:drills --offline`), portabilidad/restauración (`pnpm verify:portability`), caducidad, revocación y caída durante revisión.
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
- Cambia el commit candidato (`commitSha`), la versión (`releaseVersion`) o la huella del artefacto compilado (`bundleSha256`) en `dist-server/` (por ejemplo, tras fusionar `#79`).
- Caduca cualquiera de las 6 revisiones humanas independientes (`validUntil <= evaluatedAt`) o se presenta una revisión emitida para otra versión, commit SHA o artefacto.
- Aparece un hallazgo crítico abierto en el canal privado ([SECURITY.md](../SECURITY.md)) o falla cualquier suite automatizada o ensayo de recuperación.
- Se retira la versión en `revocations.json` o se amplía el alcance fuera del perfil autónomo por archivos `self-hosted`.

## Decisión de habilitación

- **Decisión actual:** `HOLD_CLOSED` (salida a piloto cerrada).
- **Motivos de bloqueo vigentes:** `MISSING_INDEPENDENT_BOUNDARY_REVIEW` (`0/6` revisiones humanas independientes firmadas), prerrequisito `#79` aún abierto y validación humana `#15` en `0/5`.
- **Condición de apertura:** integrar todos los prerrequisitos pendientes, emitir una nueva acta vinculada al SHA y `bundleSha256` definitivos, completar la revisión humana independiente vigente de las 6 fronteras requeridas y resolver cualquier hallazgo crítico por canal privado ([SECURITY.md](../SECURITY.md)) antes de emitir una versión con decisión `GO_PILOT`.
