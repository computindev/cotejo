# Acta pública de habilitación previa al piloto

> Este documento contiene exclusivamente **versión, alcance, resultado agregado y decisión de habilitación** (Issue #16). Cualquier observación crítica de seguridad se gestiona y registra únicamente por el canal privado indicado en [SECURITY.md](../SECURITY.md).

## Identificación de versión

| Campo | Valor |
| --- | --- |
| Versión candidata | `0.1.0-pilot-rc1` |
| Contrato de compuerta | `evaluatePilotReadinessGate` (`schemaVersion: 1`) |
| Procedimiento reproducible | [INCIDENT-RECOVERY-RUNBOOK.md](INCIDENT-RECOVERY-RUNBOOK.md) · `pnpm verify:autonomous-exit` |

## Alcance evaluado

- Operación autónoma por archivos en distribución `self-hosted` verificada, sin cuenta alojada, sin llave de proveedor, sin modelo externo y con salida de red externa bloqueada.
- Suite integral del repositorio: modelos formales (`tla-ts`), pruebas unitarias y de propiedades (`fast-check`), PostgreSQL 17 `FORCE RLS` como `app_runtime`, CSRF, API, MCP, navegador real (Playwright), caducidad, revocación y caída durante revisión.
- Ensayo reproducible de incidentes: pérdida de equipo, restauración en base limpia, retiro de versión con rollback firmado, revocación de emergencia y pausa segura con vuelta al proceso manual.
- Fronteras sujetas a revisión independiente: `autonomous_offline_distribution`, `bitemporal_rls_and_immutability`, `csrf_auth_and_scoped_permissions`, `mcp_readonly_and_draft_boundary`, `fail_closed_export_and_revalidation`, `incident_recovery_and_manual_fallback`.

## Resultado agregado

| Indicador | Resultado |
| --- | --- |
| Suites técnicas automatizadas | `PASS` (8/8) |
| Fases del ensayo de incidentes y recuperación | `PASS` (4/4) |
| Salida de red externa bloqueada verificada | `Sí (0 intentos salientes)` |
| Dependencias alojadas / proveedor / modelo requeridas | `0` |
| Lotes habilitados con evidencia obligatoria ausente | `0` |
| Autorizaciones obsoletas revividas tras caída o restauración | `0` |
| Revisión independiente de fronteras críticas | `Pendiente (0/6 firmadas fuera de automatización)` |

## Decisión de habilitación

- **Decisión actual:** `HOLD_CLOSED` (salida a piloto cerrada).
- **Motivo de bloqueo agregado:** `MISSING_INDEPENDENT_BOUNDARY_REVIEW`.
- **Condición de apertura:** completar la revisión independiente de las 6 fronteras requeridas y resolver cualquier hallazgo crítico por canal privado (`SECURITY.md`) antes de emitir una versión con decisión `GO_PILOT`.
