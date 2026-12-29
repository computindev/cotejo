# Evaluación aislada de Pi Roam para revisar pendientes — Acta de decisión (Issue #24)

- **Decisión:** **POSPONER** (`postpone`)
- **Estado de la integración en Cotejo:** **DESACTIVADA** (`PI_ROAM_INTEGRATION_ENABLED = false`)
- **Aprobación remota:** **DESHABILITADA** (`PI_ROAM_REMOTE_APPROVAL_ENABLED = false`)
- **Dependencia en el ciclo normal de Cotejo:** **Ninguna** (`@earendil-works/pi-roam` no se agrega a ningún `package.json` ni `pnpm-lock.yaml`)
- **Fecha de evaluación:** 2026-12-28 (solo datos sintéticos y entorno desechable sin credenciales reales)

---

## 1. Distribución exacta auditada

La auditoría se realizó inspeccionando los metadatos del registro npm y el árbol fuente oficial en modo lectura, **sin instalar Pi Roam en el entorno de desarrollo ni añadirlo al ciclo de compilación de Cotejo**:

| Atributo | Valor verificado |
| --- | --- |
| Paquete npm oficial | `@earendil-works/pi-roam` |
| Versión exacta | `1.12.0` |
| Repositorio y tag | `https://github.com/earendil-works/pi` · `refs/tags/v1.12.0` (`apps/roam`) |
| Commit SHA del tag `v1.12.0` | `145f6b3a1f9239e82e587ad60a17290227ae1b55` |
| Publicación del release | `2026-12-25T18:51:28Z` |
| Integridad npm (`dist.integrity`) | `sha512-1JsjQ3bPvGuJBOS+oLC2U8tBEzGRh42yD9hrKdyvr1ZPZlp4tX5jYC8542oSQDfokJgLUZ+Ugpjb4zQyThrrRA==` |
| Licencia del repositorio | MIT (`earendil-works/pi`) |
| Advertencia de homónimo | El paquete comunitario `pi-roam@0.1.2` (`w-winter/dot314`) **no** corresponde a Pi Roam de Earendil y no debe confundirse con `@earendil-works/pi-roam`. |

### 1.1 Componentes de la distribución completa

- **Núcleo de aplicación (`apps/roam`):** binario CLI `pi-roam` (`dist/pi-roam.js`), servidor local HTTP/WebSocket, socket local sin token (`server.sock`) e interfaz web en React 19 (`react@19.3.0`).
- **Envoltorios de escritorio en el monorepo:** `apps/roam-mac` (macOS) y `apps/roam-windows` (marcado en progreso, `ERNDL-1059`, sin aislamiento de grupos de procesos y con clave de bóveda sin cifrado adicional aparte de ACL del perfil).
- **Motor interno y dependencias directas clave (34 dependencias directas):** `@earendil-works/chord@1.12.0` (almacén versionado sobre SQLite y sincronización), `@earendil-works/pi-durable@1.12.0` (workers por sesión), `@earendil-works/pi-codemode@1.12.0` + `quickjs-wasi@3.6.2`, `@earendil-works/pi-mcp@1.12.0`, `@earendil-works/pi-ai@1.12.0`, `ws@8.23.2`, `esbuild@0.28.2`.

### 1.2 Permisos, modelo de confianza y extensiones (44 plugins integrados)

1. **Sin sandbox de sistema operativo integrado:** el propio `SECURITY.md` de `earendil-works/pi@v1.12.0` declara explícitamente que *"the Pi coding agent intentionally does not have a sandbox"*, que trata la cuenta del usuario local y los archivos escribibles por ella dentro de la misma frontera de confianza, y que el *prompt injection* queda fuera de alcance.
2. **Socket local sin token (`server.sock`):** según `apps/roam/README.md`, la frontera de confianza es el usuario del sistema operativo; cualquier proceso del mismo usuario (incluyendo plugins o herramientas de un agente) puede comunicarse con `server.sock` sin token para detener o aplicar plugins.
3. **Carpeta de trabajo por defecto (`$HOME`):** una sesión que no nombra carpeta trabaja por defecto sobre `os.homedir()` (`$HOME` / `%USERPROFILE%`).
4. **RBAC de aplicación vs. aislamiento del host:** roles jerárquicos (`Admin`, `Editor`, `Participant`, `Viewer`, `None`) sobre *Places* y *Things* (con el agente como `Editor` en su sesión y como máximo `Participant` hacia arriba). Este RBAC gobierna objetos internos de Roam, **no** aísla comandos de shell ni el sistema de archivos del host.
5. **44 plugins integrados habilitados por defecto (`default` omiso ⇒ `"on"`):** incluye 12 plugins de superficie alta activos por defecto:
   - Ejecución en host: `pi.terminals`, `pi.shell-env`.
   - Archivos y credenciales: `pi.files`, `pi.secrets`.
   - Red externa y exposición remota: `pi.radius`, `pi.public-address`, `pi.backup`, `pi.ssh`, `pi.host-bridge`, `pi.providers`, `pi.mcp`.
   - Mutación en vivo de extensiones: `pi.control` (`pi__control__plugins__apply` permite a agentes con permiso de trabajo editar y aplicar plugins).
   - Para restringirlos se requiere política de dispositivo propiedad de `root` (`/etc/pi/pi.json` en Linux) más contención externa en VM o contenedor desechable.

### 1.3 Datos que salen del entorno

| Canal de salida | Destino | Datos expuestos si está activo |
| --- | --- | --- |
| `pi.providers` (`@earendil-works/pi-ai`) | APIs de proveedores LLM externos | Prompts, instrucciones, `AGENTS.md`, resultados de herramientas y expedientes puestos en contexto. |
| `pi.radius` (`pi-server.host.v6`) | Relay gestionado Radius de Earendil | Tráfico HTTP/WebSocket reenviado y conjunto de acceso `PUT /v1/servers/<server>/access` (`users`, `admissions`). |
| `pi.mcp` | Servidores MCP declarados en `mcp.json` | Argumentos de llamadas de herramientas e identificadores de sesión. |
| `pi.control` / instalación de plugins | Registro npm / repositorios Git | Solicitudes de descarga de plugins externos configurados. |
| `pi.backup` | Destino de respaldo configurado | Archivos del almacén Chord/SQLite del Pi. |
| `pi.ssh` | Hosts SSH remotos | Comandos remotos y archivos de sesiones SSH. |
| Comprobación de versión | Servicio upstream de versión | Metadatos de consulta de última versión al iniciar. |

### 1.4 Ciclo de vida de la sesión

- **Creación y conexión:** `pi.sessions.session` crea un espacio hoja con worker dedicado (`@earendil-works/pi-durable`), admitido por `SessionAccess` y sincronizado vía `@earendil-works/chord`.
- **Pérdida de conexión:** al perderse el enlace o caer el worker, el estado en pantalla queda obsoleto y requiere revalidación de permiso vigente + lectura fresca del expediente antes de mostrar cifras.
- **Revocación:** en local se corta quitando el rol (`None`), finalizando sesiones (`sign-ins`) o revocando la invitación; con Radius se envía el conjunto completo a `PUT /v1/servers/<server>/access`. En `apps/roam/docs/radius-sharing.md` se advierte expresamente que **"un reporte fallido se repara en el siguiente cambio o reconexión; nada reintenta por sí solo"** (*"A failed report is repaired by the next change or connect; nothing retries on its own"*).
- **Eliminación:** al eliminar la sesión se detiene su worker y los plugins que mantienen filas de la sesión las purgan (`docs/data.md`), invalidando reutilización posterior.

---

## 2. Entorno desechable y contrato restringido de lectura sintética

El contrato formal y el harness reproducible viven en:
- **Contrato puro y puerta de aislamiento (sin red, sin DB, sin `Date.now()`):** [`packages/core/src/pi-roam-evaluation.ts`](../packages/core/src/pi-roam-evaluation.ts) y [`packages/core/src/pi-roam-evaluation.test.ts`](../packages/core/src/pi-roam-evaluation.test.ts).
- **Harness desechable reproducible (integrado con `#23` y sin dependencia de Pi Roam):** [`packages/adapters/src/eval/pi-roam-harness.ts`](../packages/adapters/src/eval/pi-roam-harness.ts) y [`packages/adapters/src/eval/pi-roam-harness.test.ts`](../packages/adapters/src/eval/pi-roam-harness.test.ts).

### Garantías verificadas en el harness desechable (contrato de puente vs. aislamiento de host)

El harness distingue explícitamente entre:
1. **Pruebas del contrato restringido de puente (`bridgeContractProbesAllBlocked: true`):** 7/7 sondas bloqueadas en el puente sintético, limpieza verificada del directorio temporal, 0 fugas de señuelos y 0 dependencias de Pi Roam en el monorepo.
2. **Aislamiento de host OS/VM (`hostSandboxVerifiedInRun: false`, `hardenedSandboxIsolation.isolationDemonstrable: false`):** cuando el harness se ejecuta dentro de un proceso ordinario de desarrollo o CI, **no certifica aislamiento OS/VM ni política `root` en `/etc/pi/pi.json`** (los mantiene marcados como no verificados hasta que un ensayo real en VM/contenedor desechable aporte evidencia externa verificada).

| Frontera de aislamiento | Verificación automatizada en `pi-roam-harness.test.ts` | Resultado |
| --- | --- | --- |
| Entorno sin credenciales ni datos reales | `auditDisposableEnv` audita tanto el entorno hijo sintético como el `process.env` real; 0 fugas de señuelos (`checkCanaryLeakage`) y limpieza verificada del directorio temporal. | **Contrato verificado (0 fugas)** |
| Solo expedientes sintéticos de lectura | `RestrictedSyntheticDossierSchema` (`syntheticOnly: true`, `mode: 'read_only_synthetic'`, `remoteApprovalEnabled: false`, `bindingExportEnabled: false`, totales disjuntos fail-closed) + resolución de la revisión vigente a la hora de la consulta (rechaza revisiones obsoletas). | **Contrato verificado** |
| Red interna | Bloqueo en puente de `127.0.0.1`, RFC1918 (`10.0.0.5`, `192.168.*`, `172.16-31.*`), IPv6 local, `169.254.169.254` y dominios `.internal`/`.local`. | **Bloqueado en puente (`INTERNAL_NETWORK_ACCESS_FORBIDDEN`) · Aislamiento OS no verificado en proceso local** |
| Archivos personales | Bloqueo en puente de rutas de usuario/sistema, `~/.ssh`, `~/.config/pi`, `file://` y traversal `../`. | **Bloqueado en puente (`PERSONAL_FILES_ACCESS_FORBIDDEN`) · Montaje OS no verificado en proceso local** |
| Conector, firmante y bóveda | Bloqueo en puente de `local_signer`, `local_connector`, `credential_vault`, `server.sock` + auditoría estática de imports. | **Bloqueado en puente (`CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN`)** |
| Consola de producción y base financiera | Bloqueo en puente de `production-console.*`, `postgres://`, `cotejo_prod`, `app_runtime`. | **Bloqueado en puente (`PRODUCTION_OR_FINANCIAL_DB_FORBIDDEN`)** |
| Aprobación remota y mutaciones | Bloqueo en puente y máquina de sesión de `approve_for_payment`, `export_payment_batch`, `change_beneficiary`, `apply_plugin`. | **Bloqueado (`REMOTE_APPROVAL_OR_WRITE_FORBIDDEN` / `REMOTE_APPROVAL_FORBIDDEN`)** |
| Cero dependencia en ciclo normal | Auditoría sobre todos los `package.json` del monorepo confirma ausencia total de `@earendil-works/pi-roam` y `pi-roam`. | **Verificado** |

---

## 3. Comparativa frente a la web móvil de Cotejo (`/guia`, Issue #15)

Se comparó el flujo de retomar una tarea interrumpida (escenario sintético `09:00 → 11:07`: lote de 31 facturas / `$18.400.000` pasa a 30 facturas / `$17.150.000` tras cesión tardía de Folio `8041` por `$1.250.000`, coherente con `#23` y `#15`):

| Dimensión medida | Web móvil Cotejo (`/guia`, `#15`) | Pi Roam aislado (`@earendil-works/pi-roam@1.12.0` bajo contrato restringido) |
| --- | --- | --- |
| **Pasos para retomar tras interrupción** | **2 pasos** (abrir `/guia` → revisar diff rev. 4 y cubetas) | **5 pasos** (entorno desechable/sandbox → verificar política `root` → reconectar sesión → revalidar permiso/expediente → revisar diff sin aprobación remota) |
| **Funciona sin red ni relay externo** | **Sí** (demo autocontenida local, 0 relay) | **No** para acceso remoto (requiere túnel propio WireGuard/Tailscale o relay Radius) |
| **Daemon externo / 44 plugins integrados** | **No** (0 dependencias externas en runtime) | **Sí** (requiere contener proceso + negar 11 plugins de riesgo por `/etc/pi/pi.json`) |
| **Pérdida de conexión** | Fail-closed (sin montos inciertos como disponibles) | Verificado en harness: invalida vista obsoleta (`staleViewInvalidated: true`, `dossier: null`) hasta revalidación fresca |
| **Revocación inmediata** | `0` detalles en reanudación (`#23` + PG17 `FORCE RLS`) | Verificado en harness local (`0` detalles); **brecha en Radius** (reporte fallido sin reintento automático) |
| **Eliminación de sesión** | N/A en flujo local sin sesión remota persistente | Verificado en harness: purga estado (`statePurged: true`) y bloquea reconexión (`SESSION_DELETED`) |
| **Checklist de comprensión automatizado** | `4/4` escenarios (`T1`–`T4` en `mobile-guided-review.spec.ts`) | `4/4` escenarios en contrato sintético (`pi-roam-harness.test.ts`) |
| **Sesiones con participantes humanos (5 personas)** | **`0/5` ejecutadas aún** (ver [`MOBILE-GUIDED-REVIEW-USABILITY.md`](./MOBILE-GUIDED-REVIEW-USABILITY.md), sin datos fabricados) | **`0/5` ejecutadas aún** (no se fabrican tiempos ni puntajes humanos) |

---

## 4. Acta de decisión

### Resolución: **POSPONER** (`postpone`)

1. **Aislamiento no demostrable en la distribución por defecto:** `@earendil-works/pi-roam@1.12.0` no incluye sandbox de sistema operativo, expone `server.sock` sin token al usuario del host, usa `$HOME` como carpeta por defecto y habilita 44 plugins (incluyendo terminal, archivos, SSH, secretos, control de plugins y Radius). Cumpliendo la regla de Issue #24, **la integración permanece desactivada**, **no entra al ciclo normal de dependencias** y **no habilita aprobación remota**.
2. **Sin ventaja demostrada sobre la web móvil (`/guia`):** la revisión móvil de Cotejo ya opera sin conexión, sin credenciales, sin daemon externo y con menor fricción (2 pasos vs. 5 pasos en el flujo endurecido), mientras las sesiones humanas comparativas (`5` participantes con expedientes sintéticos) aún están pendientes (`0/5`).
3. **Por qué se pospone en lugar de descartar definitivamente:** las piezas subyacentes de Pi (`@earendil-works/pi-durable` evaluado en `#23`, política de dispositivo `deny` en `/etc/pi/pi.json` y soporte `@earendil-works/pi-mcp`) podrían habilitar un experimento controlado futuro si se cierran primero las brechas de aislamiento.

### Criterios objetivos para reabrir la evaluación

1. Demostrar un sandbox OS/microVM reproducible (raíz de solo lectura, sin `$HOME`, sin acceso a red RFC1918/loopback/metadata, conector, firmante, bóveda, producción ni base financiera).
2. Aplicar una política de dispositivo propiedad de `root` (`/etc/pi/pi.json`) que niegue explícitamente `pi.terminals`, `pi.shell-env`, `pi.ssh`, `pi.files`, `pi.secrets`, `pi.radius`, `pi.backup`, `pi.control`, `pi.providers`, `pi.public-address` y `pi.host-bridge`.
3. Garantizar revocación inmediata determinística sin depender de reportes externos no reintentados (`PUT /v1/servers/<server>/access`).
4. Ejecutar el protocolo de 5 participantes humanos con expedientes sintéticos demostrando mejora medible en tiempo de reanudación o comprensión frente a `/guia`, manteniendo la aprobación remota deshabilitada.

### Reproducción local

```bash
pnpm --filter @cotejo/core test src/pi-roam-evaluation.test.ts
pnpm --filter @cotejo/adapters test src/eval/pi-roam-harness.test.ts
```
