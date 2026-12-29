# Seguridad del firmante y conector local RPETC (Issue #10)

Este documento define las garantías de aislamiento, separación criptográfica, rotación, recuperación, pérdida y retiro del dispositivo para el conector local restringido implementado en [`packages/adapters/src/connector/local-connector.ts`](../packages/adapters/src/connector/local-connector.ts).

## Catálogo cerrado y límite de salida

- El conector solo inicia comunicación saliente (`outbound_only`) hacia los hosts fijos oficiales de `RPETC_ENVIRONMENTS` (`certification` y `production`) y únicamente para las 5 operaciones del catálogo cerrado:
  1. `rpetc_auth_seed`
  2. `rpetc_auth_exchange_token` (única operación que invoca al firmante)
  3. `create_debtor_report`
  4. `get_report_status`
  5. `download_report`
- En cada cruce del límite de salida se revalida la solicitud contra el permiso original inmutable y la política vigente: operación, ambiente, emisor, serie del certificado, empresa (`debtorRut`), actor (`actorRut`), propósito (`rpetc_debtor_cessions_check`), intervalo permitido y vencimiento (`validUntil`).
- Se rechazan redirecciones HTTP (`301`/`302`/`303`/`307`/`308`), destinos libres, cabeceras arbitrarias, código inyectado, mensajes libres a firmar y cualquier **ampliación de permisos** respecto de la concesión original (`PERMISSION_WIDENING_BLOCKED`).

## Firmante restringido y tokens efímeros

- El modo automático exige clave **no exportable** (`keyExportable: false`), interfaz confiable (`os_keychain`, `pkcs11_hsm` o `tpm2`) y biblioteca mantenida registrada. Si cualquier condición falla, bloquea el modo automático y ofrece explícitamente el canal por archivos (`fallbackChannel: 'manual_file_upload'`).
- El firmante solo acepta desafíos numéricos oficiales de semilla SII (`OfficialSiiSeedChallengeSchema`) y rechaza firma libre (`ARBITRARY_SIGNING_FORBIDDEN`).
- Los tokens de sesión y descarga permanecen únicamente en memoria local del conector, nunca se exponen en resultados ni auditoría, se limpian en revocación/reinicio y **nunca se retienen tokens de renovación** (`refreshTokenCount: 0`).

## Separación criptográfica de 3 dominios y almacenamiento local

1. **`device_identity`** (Ed25519): atestación local del dispositivo; nunca firma semillas SII ni cifra archivos.
2. **`auth_signing`** (interfaz local no exportable): firma exclusiva de semillas SII; nunca opera como identidad de dispositivo ni cifra almacenamiento.
3. **`local_storage_encryption`** (AES-256-GCM versionado `v1`, `v2`, …): cifra solo metadatos locales indispensables (vinculación de permisos sin secretos) con AAD contextual (`schemaVersion`, `protectionMode`, `keyVersion`, `deviceId`, `legalEntityId`, `actorRut`, `environment`, `recordKind`). Cualquier alteración o traslado a otro contexto falla la autenticación AEAD (`CONTEXTUAL_AEAD_AUTH_FAILED`).

## Rotación, recuperación, pérdida y retiro del dispositivo

- **Rotación de claves (`rotateStorageKey`):** genera una nueva versión `v(N+1)` en el dominio `local_storage_encryption`, vuelve a sellar los metadatos locales indispensables con la nueva versión y permite retirar (`zeroize`) las claves anteriores una vez reenvuelto el estado. La rotación del certificado SII requiere emitir un nuevo permiso vinculado al nuevo `certificateSerialHash` y revocar el anterior.
- **Recuperación tras reinicio:** el conector recarga los metadatos no secretos desde el almacén cifrado local (verificando contexto AEAD) con la caché de tokens en memoria vacía (`sessionCount = 0`, `downloadTokenCount = 0`). Toda nueva consulta vuelve a revalidar el permiso vigente y negocia una sesión efímera sin depender de tokens de renovación.
- **Pérdida del dispositivo:** el titular revoca el permiso del `deviceId` afectado en el almacén de políticas (y, si corresponde, revoca el certificado o usuario autorizado en el portal del SII). El dispositivo perdido queda bloqueado en su siguiente intento de salida (`PERMISSION_REVOKED`) y los metadatos cifrados locales no contienen tokens ni claves exportables.
- **Retiro controlado del dispositivo (`retireDevice`):** borra todos los tokens en memoria, pone a cero en memoria las claves simétricas locales (`fill(0)`), marca el anillo de claves como retirado (`DEVICE_RETIRED`) e impide cualquier firma o salida posterior. Para continuar en otro equipo, el titular registra un nuevo `deviceId` y otorga un nuevo permiso acotado, o continúa mediante carga manual de archivos.
