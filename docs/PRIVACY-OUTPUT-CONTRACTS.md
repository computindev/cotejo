# Contratos de privacidad por canal, retención y pruebas señuelo

Objetivo: permitir que un operador diagnostique cualquier fallo mediante **códigos estructurados, plantillas de ruta y `correlationId`**, sin leer documentos, datos tributarios, montos ni secretos del cliente.

## 1. Separación de dominios de datos

| Dominio | Qué contiene | Dónde puede residir | Regla de modificación / expiración |
| --- | --- | --- | --- |
| `case_dossier` (expediente autorizado) | Archivos originales (RCV, RPETC, cartolas), facturas y antecedentes financieros | Exclusivamente en la instalación / almacenamiento local autorizado de la entidad | Sujeto a ventana acordada (`retentionDays`); eliminable al expirar (`eligible_for_purge`). |
| `audit_ledger` (registro de auditoría inmutable) | Referencias opacas, digests `SHA-256`, decisiones, veredictos y marcas bitemporales | Base PostgreSQL append-only (`app_runtime`: `SELECT, INSERT` únicamente) | **Nunca se modifica ni borra** al purgar originales (`ledgerMutatedOnPurge: false`). |
| `technical_output` (eventos técnicos y salidas) | Códigos de causa, `outcome`, `stage`, `correlationId`, plantillas de ruta y métricas | Canales técnicos listados abajo | **Prohibido** cualquier dato privado, documento, RUT, razón social, monto, cuenta o secreto. |

## 2. Esquema por canal (lista positiva obligatoria)

Todos los esquemas están implementados con Zod `.strict()` en `packages/core/src/privacy-outputs.ts` (`OUTPUT_CHANNEL_CONTRACTS`). **Cualquier campo desconocido se rechaza antes de crear el evento (`UNKNOWN_FIELD_REJECTED`).**

| Canal (`channel`) | Finalidad | Audiencia | Ubicación | Retención | Responsable | Campos permitidos (además de `v`, `at`, `channel`, `correlationId`, `outcome`, `stage`, `reasonCode`) |
| --- | --- | --- | --- | --- | --- | --- |
| `provider_errors` | Diagnosticar fallos de proveedores por código | Operación técnica | Registro técnico local estructurado | 30 días | `platform_ops` | `providerCode`, `httpStatus`, `retryable`, `attempt` |
| `traces` | Correlacionar latencia y etapas por plantilla de ruta | Operación técnica | Trazas técnicas locales | 14 días | `platform_ops` | `spanCode`, `routeTemplate`, `durationMs` |
| `metrics` | Medir tasas de éxito, error, cancelación y reintento | Operación técnica | Serie temporal de métricas | 90 días | `platform_ops` | `metricName`, `routeTemplate`, `value`, `unit` |
| `analytics` | Medir uso agregado por código de evento | Producto / ingeniería | Registro de analítica agregada | 90 días | `product_eng` | `eventCode`, `routeTemplate`, `actorKind` |
| `dead_letter_queue` | Gestionar tareas fallidas por referencia opaca | Operación técnica | Cola de fallos local | 14 días | `platform_ops` | `jobKind`, `caseRefHash`, `attempt`, `retryable` |
| `operational_backups` | Acreditar integridad y clase de respaldo | Infraestructura | Manifiesto de respaldos locales | 180 días | `infra_admin` | `backupId`, `archiveSha256`, `retentionClass`, `sizeBytes` |
| `mcp_output` | Auditar invocaciones y bloqueos MCP | Operación y seguridad | Registro técnico MCP | 30 días | `security_ops` | `toolName`, `caseRefHash`, `scopeCode` |
| `assistant_prompts` | Auditar intención del asistente sin texto libre | Ingeniería de producto | Registro técnico asistente local | 14 días | `product_eng` | `intentCode`, `promptTemplateVersion`, `containsClientDocuments: false` |
| `external_alerts` | Notificar incidentes por severidad y runbook | Guardia operativa | Canal externo de alertas | 30 días | `platform_ops` | `severity`, `routeTemplate`, `runbookCode` |
| `support_views` | Diagnosticar casos por correlación y referencia opaca | Soporte técnico | Pantalla de diagnóstico | 30 días | `support_ops` | `caseRefHash`, `routeTemplate`, `httpStatus` |
| `ci_artifacts` | Publicar resultados sintéticos vinculados al commit | Colaboradores del repo público | Artefactos de CI | 30 días | `release_eng` | `jobCode`, `commitSha`, `artifactDigest`, `syntheticOnly: true` |

## 3. Expiración, restauración y tratamiento de copias sin modificar el ledger

1. **Separación de referencias:** el ledger inmutable conserva solo `auditReferenceHash` (digest verificable de la evidencia) y jamás almacena el archivo crudo eliminable ni copia de respaldo en texto plano.
2. **Expiración (`evaluateOriginalRetention`):** los originales en `entity_local_dossier` pasan a `eligible_for_purge` exactamente al cumplirse `storedAt + retentionDays`. La purga borra únicamente el objeto en el almacén de expediente local; las filas del ledger (`source_snapshots`, `assessments`, `decisions`, `evidence`) permanecen intactas.
3. **Restauración:** al restaurar un respaldo local cifrado en el dominio autorizado, se verifica `archiveSha256` contra el manifiesto `operational_backups` y se reaplica la evaluación de retención antes de reexponer archivos cuya ventana ya venció (evitando resucitar originales expirados).
4. **Tratamiento de copias:** las copias temporales de parseo/exportación se descartan en memoria o almacenamiento efímero local y nunca se copian a logs, colas de fallos, avisos externos, pantallas de soporte ni artefactos de CI.

## 4. Prueba transversal con valores señuelo

`packages/core/src/privacy-outputs.test.ts` y `apps/server/src/privacy-outputs.test.ts` inyectan valores señuelo ficticios (RUT, razón social, folio, monto, cuenta bancaria, clave SII, token de sesión, correo y fragmento XML) en los **11 canales × 4 resultados (`success`, `parse_error`, `cancelled`, `retry`)**, comprobando:
- Cero fugas en texto plano, minúsculas, `base64`, `base64url`, URL-encoded y JSON-escaped (`checkCanaryLeakage`).
- Rechazo previo a la emisión ante cualquier campo desconocido (`UNKNOWN_FIELD_REJECTED`).
- Trazabilidad operativa completa mediante `correlationId`, `reasonCode`, `stage` y `routeTemplate`.
