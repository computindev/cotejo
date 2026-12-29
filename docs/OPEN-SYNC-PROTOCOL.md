# Open Sync Protocol v1 (`cotejo.open_sync.v1`)

> **Aviso de alcance y no autorización:** Pasar la suite de conformidad y los vectores sintéticos de este protocolo **NO autoriza** operar un servicio en vivo ni una nube con datos reales de contribuyentes o empresas. La conformidad verifica exclusivamente el contrato criptográfico, el aislamiento por entidad y los límites de confianza en un receptor simulado sin red.

Este documento especifica el protocolo abierto de sincronización mínima y retiro de dispositivos de Cotejo (`cotejo.open_sync.v1`), su contrato de divulgación previa, los límites de confianza, el ciclo de vida de dispositivos sin resurrección de permisos, el acceso temporal limitado de soporte, el mecanismo de pausa de emergencia y los vectores de conformidad publicados.

Implementación de referencia y receptor simulado (sin red, reloj inyectado):
- `packages/adapters/src/open-sync/protocol.ts`
- `packages/adapters/src/open-sync/open-sync.test.ts`
- `docs/vectors/open-sync-v1/*.synthetic.json`

---

## 1. Límites de confianza (Trust Boundaries)

| Principio | Garantía técnica verificada |
|---|---|
| **Aprobación vinculante estrictamente local** | Toda proyección aceptada fija `bindingApprovalRemainsLocal: true`, `authorizesPayment: false` y `cloudControlGranted: false`. Ningún mensaje sincronizado autoriza pagos ni sustituye el sello local del titular. |
| **La nube nunca elige destinos** | El esquema estricto rechaza cualquier campo de cuenta bancaria, RUT, destino de pago o monto (`UNDECLARED_FIELD_REJECTED`). |
| **La nube nunca firma por el usuario** | Cada sobre es firmado localmente por la clave privada Ed25519 del dispositivo vinculado y verificado con su clave pública registrada (`verifyOpenSyncEnvelopeSignature`). |
| **La nube nunca ordena ejecución arbitraria** | Cualquier campo de directiva o comando remoto (`directive`, `command`, `execute`, `action`) y toda directiva en `OPEN_SYNC_FORBIDDEN_CLOUD_DIRECTIVES` se rechaza con `CLOUD_COMMAND_FORBIDDEN`. |
| **Aislamiento estricto por entidad y dispositivo** | Cada `deviceId` y cada `keyThumbprint` (RFC 7638) pertenece exactamente a un `(tenantId, legalEntityId)`. Se rechazan mensajes cruzados entre empresas (`CROSS_ENTITY_DEVICE_MISMATCH`) o firmados con la clave de otro equipo (`DEVICE_KEY_MISMATCH`). |
| **Retorno autónomo intacto** | Desconectar, pausar, revocar, retirar un dispositivo o borrar proyecciones remotas **nunca** destruye expedientes locales (`localDossiersIntact: true`, `localDossiersAffected: false`). |

---

## 2. Vinculación de dispositivo con confirmación fuerte y alcance visible

Antes de emitir o recibir cualquier mensaje de sincronización, el dispositivo debe registrarse mediante un `DeviceBinding` validado por `DeviceBindingSchema`:

1. **Divulgación previa obligatoria (`disclosureAcknowledgement`)**: El titular debe aceptar explícitamente el contrato `cotejo.open_sync_disclosure.v1` identificado por su digest SHA-256 (`OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256`) antes del instante `boundAt`.
2. **Confirmación fuerte vinculada criptográficamente (`strongConfirmation`)**: Prueba de confirmación (`passkey_webauthn`, `hardware_key` o `local_step_up_challenge`) cuyo `confirmationDigest` ata `(action='bind_device', tenantId, legalEntityId, deviceId, keyThumbprint:validFrom:validUntil, method, challengeHash, confirmedByActorId, confirmedAt)` y tiene una antigüedad máxima de 10 minutos respecto de `boundAt`. De forma simétrica, las concesiones temporales de soporte atan `(grantId:scopes:validFrom:validUntil)` para impedir extender ventanas de vigencia al restaurar un respaldo.
3. **Alcance visible (`visibleScope`)**:
   - `allowedFields`: exactamente `['version', 'caseId', 'state', 'revision', 'validUntil']`.
   - `operations`: exactamente `['sync_status_publish']`.
   - `bindingApprovalRemainsLocal: true`, `cloudCanChooseDestination: false`, `cloudCanSignForUser: false`, `cloudCanOrderExecution: false`.
   - Ventana acotada `[validFrom, validUntil)`.
4. **Identidad criptográfica única**: `publicKeyJwk` Ed25519 cuyo thumbprint RFC 7638 coincide exactamente con `keyThumbprint`, sin reutilización en otro dispositivo ni otra entidad y sin tombstone previo de revocación/retiro/borrado.

---

## 3. Contrato de divulgación previa a sincronizar

La vista previa (`buildPreSyncDisclosureView`) presenta antes de vincular o sincronizar:

### Qué campos se sincronizan

| Ubicación | Campo(s) | Formato | Finalidad |
|---|---|---|---|
| `payload` | `version` | Literal `1` | Versionado del esquema mínimo `SyncStatus`. |
| `payload` | `caseId` | UUID v4 aleatorio en minúsculas | Correlacionar el estado sin exponer folios ni RUTs. |
| `payload` | `state` | `"held"` \| `"ready"` | Indicar si el expediente sigue retenido o listo para revisión local. |
| `payload` | `revision` | Entero positivo monotónico | Rechazar revisiones antiguas o entregas fuera de orden. |
| `payload` | `validUntil` | ISO-8601 UTC con milisegundos | Evitar mostrar un estado `"ready"` vencido como vigente. |
| `envelope` | `deviceId`, `keyThumbprint`, `sequence`, `sentAt`, `expiresAt`, `signature` | Metadatos opacos + firma Ed25519 | Verificar autenticidad del equipo, secuencia monotónica y caducidad del mensaje. |

### Qué datos NUNCA se sincronizan
- Archivos originales del SII (RCV, RPETC) y cartolas bancarias.
- RUTs de emisores, deudores, cesionarios o personas.
- Folios de DTE, montos, glosas, razones sociales y correos.
- Destinos de pago, cuentas bancarias, nóminas y aprobaciones vinculantes.
- Claves, certificados privados, cookies, tokens de sesión y secretos.

### Retención
- **Proyecciones de estado sincronizado**: máximo **7 días**, eliminables a solicitud del titular.
- **Metadatos técnicos de auditoría**: máximo **30 días**, sin contenido comercial ni secretos.
- **Constancias de revocación/retiro (tombstones)**: conservadas de forma permanente por seguridad para impedir restaurar permisos retirados al recuperar un respaldo.

---

## 4. Formato de sobre y reglas de aceptación/rechazo

Todo mensaje se valida sobre el JSON crudo (`ingestRawEnvelope`) en orden fail-closed:

1. Tamaño máximo `4096` bytes (`MESSAGE_TOO_LARGE`).
2. Sin BOM UTF-8 ni byte NUL (`BOM_OR_NUL_REJECTED`), UTF-8 estricto (`INVALID_JSON`).
3. Sin claves JSON duplicadas (`DUPLICATE_JSON_KEY`, escáner lineal `hasDuplicateJsonKeys`).
4. Sin directivas/comandos remotos (`CLOUD_COMMAND_FORBIDDEN`).
5. Sin secretos ni canarios sintéticos en claves o valores (`SECRET_OR_SENSITIVE_MATERIAL_REJECTED`), sin reflejar el valor rechazado en respuestas ni auditoría.
6. Sin campos no declarados en sobre ni en `payload` (`UNDECLARED_FIELD_REJECTED`).
7. Validación estricta Zod (`OpenSyncEnvelopeSchema` + `SyncStatusSchema`).
8. Verificación de pausa activa global o por entidad (`PROTOCOL_PAUSED`).
9. Verificación de vínculo `(tenantId, legalEntityId, deviceId, keyThumbprint)` (`UNKNOWN_DEVICE`, `CROSS_ENTITY_DEVICE_MISMATCH`, `DEVICE_KEY_MISMATCH`).
10. Estado de ciclo de vida y tombstones (`DEVICE_REVOKED`, `DEVICE_RETIRED`, `DEVICE_WIPED`, `DEVICE_DISCONNECTED`).
11. Divulgación reconocida y ventana vigente del vínculo (`DISCLOSURE_NOT_ACKNOWLEDGED`, `BINDING_NOT_YET_VALID`, `BINDING_EXPIRED`).
12. Verificación criptográfica Ed25519 sobre el input canónico `cotejo.open_sync.v1\n<header>\n<canonicalSyncStatus>` **antes** de mutar cualquier estado de replay/secuencia (`INVALID_SIGNATURE`).
13. Ventana temporal del sobre: `sentAt <= now + 60s` (`FUTURE_MESSAGE_TIMESTAMP`), `0 < expiresAt - sentAt <= 15m` (`MESSAGE_TTL_EXCEEDED`), `now < expiresAt` (`MESSAGE_EXPIRED`), y para `state === 'ready'`, `validUntil > now` (`STATUS_ALREADY_EXPIRED`).
14. Protección anti-replay por `messageId` (`REPLAY_MESSAGE_ID`), secuencia estrictamente monotónica por dispositivo (`NON_MONOTONIC_SEQUENCE`) y revisión estrictamente monotónica por `(tenantId, legalEntityId, caseId)` entre todos los dispositivos de la entidad (`STALE_REVISION_REJECTED`).

---

## 5. Ciclo de vida, recuperación sin resurrección y soporte temporal

| Operación | Efecto garantizado |
|---|---|
| **Revocación en cola** | `outbox.cancelAllOnRevocation()` cancela los sobres pendientes en el equipo y `receiver.revokeDevice()` registra un tombstone inmutable; cualquier copia en vuelo ya firmada es rechazada con `DEVICE_REVOKED`. |
| **Desconexión** | `disconnectDevice()` suspende entregas (`DEVICE_DISCONNECTED`) manteniendo expedientes locales intactos; puede reconectarse explícitamente mientras no exista tombstone terminal. |
| **Retiro de equipo** | `retireDevice()` marca estado terminal `retired` y prepara el retorno autónomo local (`autonomousReturnReady: true`); el equipo y su clave no pueden reactivarse (`RETIRED_DEVICE_CANNOT_BE_REVIVED`). |
| **Borrado de dispositivo (`wipe`)** | `wipeDevice()` registra tombstone `wiped`, elimina las proyecciones originadas por ese equipo y revoca los permisos activos de soporte de la entidad. |
| **Borrado permitido de proyecciones** | `deleteSyncedProjections()` elimina proyecciones remotas conservando tombstones y watermarks de secuencia/revisión (`tombstonesPreserved: true`, `revokedPermissionsRestored: false`, `localDossiersAffected: false`). |
| **Recuperación desde respaldo** | `recoverFromBackupSnapshot()` preserva expedientes locales y restaura únicamente vínculos válidos sin tombstone ni revocación previa (`revokedPermissionsRestored: 0`). Nunca revive dispositivos revocados/retirados/borrados ni permisos de soporte revocados. |
| **Acceso temporal limitado de soporte** | `grantSupportAccess()` exige confirmación fuerte del titular, duración acotada `<= 4 horas` (`SUPPORT_TTL_EXCEEDS_LIMIT`), alcance estrictamente de diagnóstico técnico de solo lectura (`read_sync_audit_metadata` o `read_device_health`, bloqueando expedientes y aprobaciones con `FORBIDDEN_SUPPORT_SCOPE`), aislamiento por entidad, revocación inmediata y no resurrección tras recuperación. |

---

## 6. Mecanismo de pausa de emergencia

- **Activación inmediata**: `pauseProtocol({ scope: 'global' | 'entity', ... })` bloquea al instante toda ingesta de sincronización y todo acceso/otorgamiento de soporte con `PROTOCOL_PAUSED` (en alcance global o limitado a una entidad sin afectar a otras).
- **Reanudación controlada**: `resumeProtocol(...)` exige confirmación fuerte (`action: 'resume_protocol'`) vinculada explícitamente al `pauseId` activo, al alcance y al actor responsable.

---

## 7. Vectores de conformidad y ensayo sintético

Los vectores sintéticos verificados se encuentran en `docs/vectors/open-sync-v1/` (contienen **únicamente claves públicas Ed25519**; ninguna clave privada se almacena en el repositorio):

- `trust-bindings.synthetic.json`: 2 empresas sintéticas (`entity-alpha`, `entity-beta`) × 2 dispositivos vinculados por empresa (`dev-alpha-01`, `dev-alpha-02`, `dev-beta-01`, `dev-beta-02`).
- Casos válidos: `valid-status-held.synthetic.json`, `valid-status-ready.synthetic.json`.
- Casos de rechazo obligatorio:
  - `rejected-stale-revision.synthetic.json` (`STALE_REVISION_REJECTED`)
  - `rejected-replay-sequence.synthetic.json` (`NON_MONOTONIC_SEQUENCE`)
  - `rejected-replay-message-id.synthetic.json` (`REPLAY_MESSAGE_ID`)
  - `rejected-expired-message.synthetic.json` (`MESSAGE_EXPIRED`)
  - `rejected-expired-ready-status.synthetic.json` (`STATUS_ALREADY_EXPIRED`)
  - `rejected-cross-entity.synthetic.json` (`CROSS_ENTITY_DEVICE_MISMATCH`)
  - `rejected-cross-device-key.synthetic.json` (`DEVICE_KEY_MISMATCH`)
  - `rejected-undeclared-field.synthetic.json` (`UNDECLARED_FIELD_REJECTED`)
  - `rejected-secret-payload.synthetic.json` (`SECRET_OR_SENSITIVE_MATERIAL_REJECTED`)
  - `rejected-cloud-directive.synthetic.json` (`CLOUD_COMMAND_FORBIDDEN`)
  - `rejected-duplicate-json-key.synthetic.json` (`DUPLICATE_JSON_KEY`)
  - `rejected-revoked-device.synthetic.json` (`DEVICE_REVOKED`)
  - `rejected-tampered-signature.synthetic.json` (`INVALID_SIGNATURE`)
  - `rejected-protocol-paused.synthetic.json` (`PROTOCOL_PAUSED`)

### Ensayo de cierre (2 dispositivos × 2 empresas)
Cubierto de forma determinista y sin red en `packages/adapters/src/open-sync/open-sync.test.ts`:
- 2 empresas sintéticas con 2 dispositivos Ed25519 independientes cada una.
- Reintentos fuera de orden (entrega de secuencia 2 antes que secuencia 1, revisión antigua entre dispositivos de la misma empresa).
- Revocación concurrente de un dispositivo mientras tiene un mensaje en cola y en vuelo, continuando el segundo dispositivo de la misma empresa sin interrupción.
- Bloqueo de ataques entre empresas y recuperación desde respaldo previo a la revocación verificando `revokedPermissionsRestored === 0`.
