# Integración del Registro de Cesiones del SII

[Visión](./README.md) · [Límites de seguridad](./seguridad.md) · [Contrato RPETC](../RPETC-CONTRACT.md) · [Compuerta de homologación](../RPETC-HOMOLOGATION-GATE.md) · [Matriz de archivos](../FILE-COVERAGE-COMPATIBILITY.md) · [Acta de habilitación (`HOLD_CLOSED`)](../PILOT-READINESS-ACT.md)

**Revisión documental trazada al estado vigente.** El objetivo es acreditar la cobertura del deudor antes de incluir una factura en una propuesta de pago. No se han ejecutado operaciones autenticadas contra el SII. La integración automática permanece **deshabilitada (`automaticChannelEnabled: false`, todas las celdas API en estado `pendiente` en [RPETC-HOMOLOGATION-GATE.md](../RPETC-HOMOLOGATION-GATE.md))**; el repositorio contiene únicamente un simulador sin red con datos sintéticos (`pnpm verify:rpetc-homologation`) y la ruta manual por archivos (`uncorroborated_disabled` para piloto real en [FILE-COVERAGE-COMPATIBILITY.md](../FILE-COVERAGE-COMPATIBILITY.md)). La habilitación de piloto sigue en **`HOLD_CLOSED`** ([PILOT-READINESS-ACT.md](../PILOT-READINESS-ACT.md)).

## Qué documenta el SII

El [anuncio del SII](https://www.sii.cl/noticias/2026/121126noti02aav.htm) habla de una segunda versión disponible para contribuyentes. El [índice oficial](https://www.sii.cl/factura_electronica/form_ele.htm) enlaza al [Swagger RPETC](https://api.sii.cl/app/api-rpetc/swagger-ui/index.html#/Cesiones/generarArchivoCesionesPorDeudor). En la revisión, OpenAPI 3.0 indica `info.version = 1.0.24`, el servidor de producción figura como `https://api.sii.cl/api/api-rpetc` y las rutas usan `/recurso/v1`. Son tres referencias distintas. No deducir una ruta v2 a partir de un anuncio.

De las diez operaciones visibles, tres generan listados por rol (deudor, cedente, cesionario), tres solicitan certificados PDF y cuatro gestionan tareas. El primer conector necesita **solo tres operaciones**. No presupone acceso al Registro de Compras y Ventas (RCV), a una cartola bancaria, a eventos en tiempo real ni a una respuesta instantánea por folio.

## Autenticación y potestad de actuar

El [manual de autenticación con certificado digital, revisión 004](https://api.sii.cl/app/api-rpetc/swagger-ui/API-4.0.pdf) describe el flujo OAuth 2.0 específico del SII con `cert_credentials`. La obtención del token es una operación distinta de las tres consultas de negocio.

1. La persona habilita en su equipo el uso de un certificado tributario válido de un emisor admitido. El conector verifica que el titular corresponda al actor. Verificar además que pueda consultar al deudor solicitado. Identidad, representación y autorización de Cotejo son comprobaciones independientes.
2. Un firmante local restringido construye la aserción del SII con una biblioteca mantenida. El manual indica RS256, certificado público `x5c` en DER y Base64 estándar, `aio` del titular sin dígito verificador, `aud` igual al destino exacto del token para el ambiente y `exp` a diez minutos. El firmante no acepta mensajes libres. No registrar el certificado público, que identifica a una persona.
3. El intercambio ocurre directamente entre el conector y el SII. Tratar los parámetros de autorización del cliente según las instrucciones oficiales vigentes. Aclarar con el SII su aprovisionamiento y distribución antes de habilitar el adaptador. Nunca incluir valores de ejemplo del Swagger o del manual en paquetes, tickets, fixtures ni código web.
4. Mantener el token de acceso solo en memoria local y por el tiempo imprescindible. El límite de diez minutos de la aserción no establece la duración del token de acceso. Confirmar la semántica real de vencimiento y los permisos otorgados. Descartar otros tokens que no se usen. No asumir renovación automática ni conservar material de renovación.
5. Al vencer o revocarse el permiso, interrumpir el trabajo. Revocar en origen cuando exista un mecanismo confirmado. Si se necesita una nueva autorización, presentarla al titular en su entorno. No solicitar Clave Tributaria, copiar cookies ni ofrecer inicio de sesión remoto.

El manual menciona certificación y producción para autenticación. Esto por sí solo no acredita que exista un entorno RPETC de certificación disponible para esta empresa. Fijar audiencia, origen y permisos por ambiente sin conmutación automática. No probar destinos alternativos.

## Contrato mínimo de negocio

Rutas relativas al servidor publicado, bajo `/recurso/v1`. La política del conector fija método, ruta, rol, parámetros y destino. La persona o agente escoge una operación del catálogo.

| Operación | GET y alcance documentado | Comprobación exigida |
| --- | --- | --- |
| Solicitar cesiones del deudor | `/tarea/{rutDeudor}-{dvDeudor}/cesiones.deudor` · `RTC_TAR` | `desde` y `hasta` en DDMMYYYY, como máximo un mes, y `formato` TXT, XML o JSON. Guardar localmente el UUID `idTarea`. |
| Consultar estado | `/estado/{rutAutenticado}-{dvAutenticado}/{idTarea}` · `RTC_PRO_EST` | Usar el mismo actor que creó la tarea. Comprobar que coincidan operación, empresa, intervalo e identificador. |
| Descargar resultado | `/resultado/{rutAutenticado}-{dvAutenticado}/{idTarea}` · `RTC_PRO_RES` | Flujo binario `application/octet-stream` solo tras término satisfactorio. No interpretar bytes recibidos como cobertura acreditada. |

- El deudor y el actor autenticado pueden tener funciones distintas. No sustituir uno por el otro. Exigir evidencia de representación cuando corresponda.
- `RTC_TAR` aparece también en solicitudes de certificados. Permitir solo la operación de listado del deudor, incluso si el proveedor entrega un permiso más amplio. Los POST de certificados y los otros roles quedan excluidos.
- Sin filtros opcionales de cedente o cesionario para acreditar cobertura general. Una consulta restringida puede aportar evidencia positiva de una cesión. Nunca demuestra ausencia de otras.
- Dividir el intervalo por meses calendario, registrar límites y probar meses cortos, años bisiestos, cambio de año y corte horario. Confirmar inclusividad, zona horaria y qué fecha selecciona el SII antes de declarar continuidad.

## Una solicitud GET puede dejar trabajo pendiente

La [guía de procesos asíncronos](https://api.sii.cl/app/api-rpetc/swagger-ui/asincronico.html) describe tareas persistentes. La creación devuelve un identificador. Un HTTP 200 solo confirma la respuesta de ese paso. Desactivar reintentos automáticos, precarga y caché en la creación, incluyendo intermediarios.

```mermaid
flowchart TD
    I["Intención guardada en el cliente"] --> T["Solicitar una tarea"]
    T -->|Identificador recibido| P["Consultar estado"]
    T -->|Respuesta perdida| U["Conciliar antes de repetir"]
    U -->|Identidad confirmada| P
    U -->|Sin coincidencia única| B["Revisión manual"]
    P -->|Creada o en proceso| E["Esperar con límite"]
    E --> P
    P -->|Terminada y OK| D["Validar el archivo"]
    P -->|Error o plazo agotado| B
    D -->|Cobertura demostrada| V["Publicar evidencia con vencimiento"]
    D -->|Inconsistencia| B
```

Persistir la intención antes del envío. Vincular ambiente, organización, entidad, actor, autorización, operación, intervalo, formato y ciclo de actualización. Un solo trabajador puede iniciar esa intención. Reanudar por identificador tras una caída. Una consulta nueva de otro corte sí necesita una intención nueva. No asumir que el SII deduplica ni prometer ejecución exactamente una vez.

**Recuperación opcional.** El OpenAPI 1.0.24 del SII no es consistente sobre los permisos. Para `/estados/{rut}-{dv}`, la descripción indica `RTC_PRO_TOD` y `security` (`OAUTH2` y `TOKEN`) indica `RTC_PRO_RES`; para `/estados/{rut}-{dv}/periodo/{periodo}`, la descripción indica `RTC_PRO_PER` y `security` (`OAUTH2` y `TOKEN`) indica `RTC_PRO_TOD`. Confirmar con el SII el permiso de cada listado antes de habilitarlo. El primero admite `fechaHora` con formato YYYY-MM-DD HH:MM:SS y filtro por nombre; el segundo usa YYYYMM según la creación de tareas. Confirmar la coincidencia de `CESIONES_POR_DEUDOR` y de todos los parámetros pertinentes. Si no hay permiso confirmado o no se distingue la tarea, pedir revisión humana. No ampliar permisos en segundo plano.

| Observación | Conducta del adaptador |
| --- | --- |
| `CREADO` o `EN PROCESO`, incluso con resultado favorable | Espera progresiva con variación, plazo y número máximo de consultas. |
| `TERMINADO` con `resultado = OK` | Revisar también errores y coherencia de metadatos. Solo entonces descargar. |
| Estado nuevo, error funcional o respuesta contradictoria | Detener y guardar un código seguro. No propagar descripciones libres del proveedor. |
| 400, 401 o 403 | Corregir solicitud o autorización. Nunca aumentar permisos ni cambiar de identidad. |
| 404 o caducidad de la tarea | Sin evidencia. Volver a obtenerla de forma explícita. |
| 429, errores de red o 5xx | Respetar la espera indicada si existe. Reintentos acotados para estado y descarga. Resultado ambiguo al crear implica conciliación. |

La guía describe eliminación de tareas al mes y resultados actualmente sin compresión. No usar ese plazo como vigencia de la evidencia. Los ejemplos de la guía y el servidor del Swagger presentan prefijos distintos. Confirmar el contrato del ambiente antes de conectar.

## Cuándo sirve un archivo

1. **Transporte**. Acotar bytes, tiempo y filas. Revisar `fileSize`, `cantidadDeLineas` y `comprimido` cuando correspondan. Rechazar compresión y formatos no homologados, archivos truncados y resultados con errores parciales. Una extensión de nombre no prueba el formato real.
2. **Contenido**. Validar estructura, rol, RUT, fecha, identificadores del DTE, cobertura y procedencia. Confirmar el significado de un resultado sin filas con la fuente oficial. Hasta entonces, queda pendiente. Habilitar cada formato por separado. Los parsers de archivos manuales no certifican el formato de la API.
3. **Tiempo**. Cubrir desde la emisión de la factura hasta un corte acreditado, sin vacíos. Conservar por separado fecha de inscripción, corte de los datos, generación, descarga e ingestión. Reimportar bytes antiguos no renueva la vigencia: tanto `POST /api/ingest/rpetc` como `POST /api/uploads/commit` (para `sii_rpetc`) ya exigen `downloadedAt` atestiguado (`RPETC_DOWNLOAD_TIME_REQUIRED` / `RPETC_DOWNLOAD_TIME_IN_FUTURE`), anclan `effective_at` y `valid_until` (máx. 24h) a esa fecha de descarga y degradan reimportaciones de bytes idénticos (`RPETC_REIMPORTED_PAYLOAD`). En contraste, las cargas manuales de las demás fuentes (`sii_rcv` y `bank_feed`) registran actualmente la fecha de carga/ingesta del servidor (`effective_at = now`). Mientras no exista corroboración privada con el SII (`uncorroborated_disabled` en [FILE-COVERAGE-COMPATIBILITY.md](../FILE-COVERAGE-COMPATIBILITY.md)) ni homologación del canal automático ([RPETC-HOMOLOGATION-GATE.md](../RPETC-HOMOLOGATION-GATE.md)), mantener incierto todo lo que no se pueda probar.
4. **Decisión**. Registrar evidencia inmutable y su procedencia. Solo una instantánea visible, completa y vigente de `sii_rpetc` puede habilitar un resultado limpio del control de cesiones. Cualquier cesión pertinente obliga a revisar al beneficiario. Verificar además todos los otros controles y la aprobación antes de exportar.

## Prueba de salida

Contrastar un informe autorizado del portal con el resultado de la API para el mismo deudor, intervalo y corte. Incluir cesión, ausencia acreditada, rectificación, inscripción tardía y un cruce de mes. Confirmar formato, tiempos, límites, representación y tratamiento de revocación. Registrar discrepancias por categoría sin publicar datos. El canal automático opera primero en paralelo, sin afectar decisiones. Una discrepancia material, permiso dudoso o falta de confirmación conserva el modo por archivos.

[Contrato RPETC v1](../RPETC-CONTRACT.md) · [Paridad de evidencia](../RPETC-EVIDENCE-PARITY.md) · [Compuerta de homologación](../RPETC-HOMOLOGATION-GATE.md) · [Matriz de cobertura por archivos](../FILE-COVERAGE-COMPATIBILITY.md) · [PR #1 (fusionado)](https://github.com/computindev/cotejo/pull/1)
