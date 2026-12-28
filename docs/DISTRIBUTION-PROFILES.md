# Perfiles de distribución

**`limited-sync` solo muestra el estado del servicio. Todavía no sincroniza ni envía mensajes.** Es un artefacto local con una comprobación de formato por entrada estándar, no un receptor ni una edición alojada. Para trabajar con archivos use `self-hosted`.

## Compilar e instalar

Con Node 22.12 o posterior, pnpm 10.34.10 y las dependencias de `pnpm install --frozen-lockfile`:

| Perfil | Compilación | Instalación y capacidades |
| --- | --- | --- |
| `self-hosted` (predeterminado) | `pnpm build:self-hosted` | Servidor de `dist-server/`, dependencias de producción del workspace y UI completa. El Dockerfile existente corresponde **solo** a este perfil. Conserva autenticación, archivos, decisiones, MCP y bóveda local opcional. |
| `limited-sync` | `pnpm build:limited-sync` | Copiar **solo** `dist/limited-sync/` a un directorio vacío y de solo lectura para el proceso. Contiene `server.cjs`, `index.html` estático y `preflight.cjs`, con dependencias incluidas. No copiar fuentes, `node_modules`, migraciones, datos ni configuración de la instalación autónoma. |

`COTEJO_PROFILE` es una comprobación opcional del perfil esperado, no un selector de capacidades. Un valor distinto del artefacto impide el arranque. No ejecutar el servidor autónomo con una opción de interfaz como sustituto del artefacto limitado.

### Operación autónoma por archivos

Después de instalar dependencias y preparar PostgreSQL 17 local, iniciar `node dist-server/apps/server/src/index.js` con su configuración local. No configurar bóveda ni modelo externo para este recorrido. Sin conexión externa, con una sesión local y sin suscripción: importar compras, cesiones y cartolas ya obtenidas del proveedor; inspeccionar cobertura y excepciones; aprobar localmente la revisión correcta y volver a verificar al exportar. Los archivos caducados exigen nueva evidencia. El banco recibe instrucciones fuera de Cotejo. El perfil limitado no sustituye este recorrido.

### Arranque limitado

Usar un proceso aislado con un entorno nuevo. Pasar únicamente `DATABASE_URL` para una base PostgreSQL 17 dedicada, `PORT` opcional (por defecto 4100) y, si se desea, `COTEJO_PROFILE=limited-sync`. No pasar variables de autenticación, administración, asistentes o bóveda, ni siquiera vacías. No reutilizar la base o las claves del perfil autónomo. No incluir valores de configuración en registros de diagnóstico.

El administrador prepara el rol `app_runtime` sin superusuario, `BYPASSRLS`, creación de roles o bases, replicación ni membresías. No necesita tablas financieras ni esquema `vault`. Si la base de prueba dedicada se preparó con las migraciones existentes, la 004 deja `EXECUTE` a `PUBLIC` sobre una función de disparador. El proceso **rechaza** ese permiso incluso sin `USAGE`. Solo en esa base aislada, el administrador debe quitarlo antes de arrancar:

```sql
REVOKE EXECUTE ON FUNCTION vault.enforce_credential_lock_event() FROM PUBLIC;
```

No se modifica ninguna migración ni se corrigen permisos desde la aplicación. `node dist/limited-sync/server.cjs` comprueba la identidad de sesión y actual y los permisos efectivos del catálogo (incluidos los públicos, los de columna y las funciones), cierra la conexión y recién entonces escucha en la interfaz de bucle local. Si no puede comprobarlos, no escucha. Solo ofrece `GET /` y `GET /api/health`. No hay sesiones, carga de archivos, escritura, túnel, agente, destino configurable ni API de sincronización.

## Datos, credenciales y límites

| Límite | Flujo permitido | Material reservado |
| --- | --- | --- |
| Cliente autónomo | Archivos → validación local → expediente → revisión humana → exportación local | Originales, datos financieros, identificadores tributarios, respaldos, secretos de sesión y firma de revisión |
| Conector local opcional | Solo operaciones autorizadas con el proveedor desde el entorno del titular | Claves bancarias y tributarias; certificados y claves privadas; cookies, tokens de acceso y renovación; referencias y material cifrado, incluidas las llaves de envoltura |
| Proveedor | Entrega archivos por su canal oficial; la autorización ocurre allí | Credenciales del proveedor y su sesión no se comparten con el agente o la nube |
| Agente | En el perfil autónomo: lectura según alcance y borrador para revisión humana | Claves MCP propias, sin facultad de aprobar, mover dinero, elegir destinos o resolver credenciales de terceros |
| Nube | Sin transporte ni recepción en esta entrega. Solo se define la forma de un posible estado mínimo. | Las identidades de infraestructura y servicio son distintas de las de los proveedores. No transferir claves de terceros, ni siquiera cifradas, bases, archivos, sesiones o expedientes. |

### Contrato opcional v1

`SyncStatusSchema` acepta exclusivamente una referencia aleatoria UUID v4 en minúsculas (no el identificador de la factura), estado `held` o `ready`, revisión entera segura positiva, vigencia UTC con milisegundos y versión `1`. La referencia también puede ser vinculable: no publicarla. `ready` no es una orden ni acredita una aprobación. El comprobador local lee un único mensaje UTF-8 de hasta 1024 bytes antes de validar; no almacena, no reenvía ni reproduce el contenido rechazado.

```sh
printf '%s' '{"version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":"held","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}' | node dist/limited-sync/preflight.cjs
```

Cualquier campo adicional, incluso `destination`, devuelve `INVALID_STATUS` y código 1. No acredita vigencia real, dispositivo, secuencia ni consentimiento: la prueba del protocolo está en #19. No se habilita un envío real ni se garantiza que un usuario no introduzca material reservado en texto libre de otras aplicaciones.

### Cambio de perfil y evidencia

Detener el proceso, conservar localmente expediente y respaldos, retirar accesos no necesarios y usar el otro artefacto en un entorno limpio con identidad y base independientes. No convertir una base autónoma en una base compartida. Para volver, detener el perfil limitado y arrancar la instalación autónoma con su propia base, verificando permisos y vigencia. No hay estado remoto que importar.

Tras ambas compilaciones, `pnpm verify:profiles` compara rutas, módulos, dependencias y marcadores en los archivos emitidos, exige controles positivos del perfil completo y prueba el rechazo de configuración y mensajes. CI además compara privilegios efectivos con PostgreSQL 17 desechable y prueba el arranque de ambos servidores y el rechazo de privilegios incompatibles. Es evidencia sobre estos artefactos, no una auditoría de operadores, sistemas auxiliares o despliegues.
