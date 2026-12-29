# Seguridad de Cotejo como software abierto

[Visión](./README.md) · [API del SII](./sii-rpetc.md) · [Plan de trabajo](https://github.com/computindev/cotejo/issues/2) · [Política de seguridad](../../SECURITY.md)

**Propuesta de arquitectura · 28 de diciembre de 2026.** El repositorio y los binarios se consideran públicos. Un tercero debe poder inspeccionar cada regla, compilar el producto y comprobar sus decisiones. La instalación de ese tercero carece de autoridad sobre los clientes de otra instalación. La confianza deriva de permisos limitados, identidades verificadas, aislamiento, control de versiones y evidencia.

Este diseño reduce la exposición. Ninguna de las decisiones siguientes garantiza riesgo cero. No afirmar ausencia de custodia hasta demostrarla sobre el binario, el despliegue, la operación y los sistemas auxiliares.

## Dónde está la autoridad

| Componente | Puede hacer | Se excluye |
| --- | --- | --- |
| Instalación autónoma | Importar archivos, evaluar, aprobar y exportar con identidad y datos propios | Dependencia de una cuenta de pago, IA o proveedor de Cotejo |
| Conector en entorno del cliente | Consultar operaciones permitidas y validar evidencia en origen | Firma arbitraria, ejecución de código descargado, navegación general y servidor remoto de comandos |
| Servicio gestionado | Coordinar revisiones y avisos con los campos mínimos consentidos | Clave Tributaria, claves bancarias, certificados de cliente, claves privadas, sesiones y tokens de proveedores, incluso cifrados |
| Aplicación o agente | Descubrir operaciones, leer la proyección permitida y proponer un borrador | Resolver una credencial, aceptar un beneficiario, aprobar, exportar por su cuenta o mover dinero |
| Responsable autorizado | Revisar importe, cuenta, destinatario, evidencia y versión exacta | Reutilizar una confirmación para un lote distinto |

El [servidor actual](../../apps/server/src/index.ts) admite una [bóveda opcional](../../apps/server/src/pg-vault-port.ts). Para la edición gestionada proponemos un artefacto que excluya esas [rutas](../../apps/server/src/vault-routes.ts), formularios, adaptadores, claves y permisos SQL. Una variable apagada por defecto no basta. Comparar el inventario real de cada artefacto. La modalidad autónoma conserva la posibilidad de usar exclusivamente archivos.

La nube sí necesita proteger sus propias identidades de servicio, sesiones de usuarios, claves de infraestructura y datos que procesa. Tampoco se puede garantizar que alguien nunca escriba un secreto en un canal libre. Minimizar esos canales, rechazar datos inesperados antes de persistir, impedir su captura en telemetría y establecer una respuesta de eliminación y notificación ante envíos accidentales.

## Flujo de una consulta

```mermaid
sequenceDiagram
    participant H as Titular
    participant L as Conector local
    participant S as SII
    participant C as Cotejo Cloud
    H->>L: Autoriza empresa, operación y plazo
    L->>L: Valida política y firma localmente
    L->>S: Solicita acceso y consulta permitida
    S-->>L: Estado y evidencia del registro
    L->>L: Comprueba cobertura, fecha y vigencia
    opt Sincronización aprobada
        L->>C: Resultado mínimo y revisión
        C-->>H: Aviso sin documentos ni claves
    end
    H->>L: Confirma la versión verificada
    L->>L: Revalida antes de exportar
```

La ruta por archivos funciona sin los pasos de red. En modo híbrido el cliente inicia la conexión. Si la nube se equivoca, pierde el permiso o deja de estar disponible, el conector conserva la política local y el cliente puede operar por archivos. La aprobación móvil vinculante exige que el usuario pueda contrastar el detalle con el expediente autorizado y que el componente local valide la confirmación de esa misma versión. Si esto no se puede demostrar, el teléfono solo sirve para revisar.

## Qué aprendemos de los proyectos públicos

Revisión de fuentes fijadas a un commit. Son observaciones sobre los módulos citados. No permiten afirmar cómo se opera una instalación comercial ni constituyen una auditoría. Se reutilizan principios de diseño, sin copiar implementación ni asumir compatibilidad de licencias.

### Kody

El [módulo de secretos](https://github.com/kody-hq/kody/blob/4bb208263e6c6011a0fac5ff361ea6806d255132/packages/worker/src/secrets/crypto.ts) usa AES-GCM con un vector aleatorio nuevo, versión del formato y separación por propósito. Los datos autenticados adicionales incluyen propósito y contexto de identidad. El [módulo de integraciones](https://github.com/kody-hq/kody/blob/4bb208263e6c6011a0fac5ff361ea6806d255132/packages/worker/src/integrations/credentials.ts) distingue los datos de cada conexión. El [procedimiento de rotación](https://github.com/kody-hq/kody/blob/4bb208263e6c6011a0fac5ff361ea6806d255132/docs/contributing/secret-rotation.md) exige migrar y comprobar los registros antes de retirar la llave anterior. Revisar su [licencia específica](https://github.com/kody-hq/kody/blob/4bb208263e6c6011a0fac5ff361ea6806d255132/LICENSE) antes de reutilizar código.

**Aplicación a Cotejo.** Para almacenamiento local inevitable, vincular cada registro a la empresa, dispositivo, entorno, proveedor, propósito, identificador estable y versión de formato. Conservar separadas las claves de cifrado, sesión y firma. Renovar la protección al cambiar un contexto autorizado. El proceso capaz de descifrar sigue teniendo custodia. Por eso esa responsabilidad no se traslada a Cotejo Cloud.

### Executor

La [implementación de credenciales](https://github.com/UsefulSoftwareCo/executor/blob/d13a5a44af7586d47a037b44c46d0fac6ba52f8f/packages/sdk/src/implementation/credentials.ts) y la [guía de seguridad](https://executor.sh/docs/security/credentials) describen AES-256-GCM con un valor aleatorio de 12 bytes por escritura y la cuenta como contexto autenticado. Su [contrato de referencias](https://github.com/UsefulSoftwareCo/executor/blob/d13a5a44af7586d47a037b44c46d0fac6ba52f8f/apps/docs/content/security/credentials.md) permite, en versiones y campos compatibles, configurar credenciales fuera del chat y usar referencias opacas con vencimiento. El intermediario verifica aplicación, destino y ubicación del secreto al construir la petición. La cobertura depende de la declaración del proveedor y de la versión desplegada.

**Aplicación a Cotejo.** Exponer al agente una operación tipada. La referencia opaca permanece dentro del proceso local autorizado y se trata como material sensible. Aplicar la intersección de la autorización original y de la política actual en cada uso. Si falta alguna restricción, detener. Una extensión jamás recibe una alternativa en texto claro, un cliente HTTP arbitrario o una URL para completar.

### Descubrimiento sin credenciales

Un catálogo local versionado debe identificar fuente, operación, permisos, límites y disponibilidad antes de pedir acceso. Se puede inspeccionar por CLI sin iniciar una sesión. La consulta del catálogo no ejecuta operaciones ni contacta al proveedor. Verificar con un ejemplo enteramente sintético y una prueba sin red.

## Decisiones que deben probarse

### 1. Reducir el poder del conector

- El titular configura el acceso en una interfaz local de confianza, separada de páginas servidas por la nube, chats y complementos. Una página web actualizable desde el servidor no debe poder leer claves del equipo.
- Solo se admiten flujos oficiales y autorizados. Para RPETC, el módulo confiable construye internamente la aserción de autenticación. El firmante no acepta contenido arbitrario ni firma documentos tributarios o instrucciones de pago. Preferir claves no exportables en el almacén del sistema o hardware compatible. Si falta este aislamiento, seguir por archivos.
- Fijar operación, empresa, actor, ambiente, identidad del dispositivo, destino HTTPS exacto, método, ruta, parámetros, tamaño, vigencia y finalidad. Denegar cambios de origen, redirecciones y datos inesperados. Aislar el proceso de agentes y de extensiones. Restringir también la salida de red desde el sistema operativo.
- Mantener la credencial de acceso en memoria local durante la tarea. No sincronizarla, incluirla en una cola ni restaurarla desde un historial de agente. Al revocar, detener nuevas peticiones y entregas, liberar referencias y reconciliar únicamente con permiso vigente.
- Si es indispensable persistir otros secretos locales, usar un almacén nativo o cifrado autenticado por envoltura mediante bibliotecas mantenidas. La clave que protege las llaves de datos queda separada de los registros. Versionar claves, realizar la rotación con verificación y ensayar pérdida de dispositivo y recuperación. Nunca incluir una clave compartida en el código, paquete, instalador o configuración de ejemplo.

### 2. Tratar los datos financieros como privados

- Autorizar por organización y entidad legal, incluso dentro de un mismo estudio contable. Exigir RLS con rol sin privilegios y transacción por entidad. Volver a comprobar identidad y permiso al reanudar tareas, leer memoria, entregar resultados y exportar.
- Inicio híbrido con un esquema mínimo de referencia aleatoria por caso, estado, revisión y vigencia. Exigir autorización adicional para mostrar detalle. Vincular cada resultado al dispositivo registrado y su secuencia. Rechazar repeticiones y revisiones anteriores. Una firma del dispositivo acredita procedencia, no veracidad del archivo original.
- En cada canal documentar campos, finalidad, encargado, residencia, plazo de conservación, respaldo y eliminación. Incluir colas fallidas, analítica, tickets, auditoría, capturas, métricas y mensajes externos. Mantener fuera del registro inmutable los datos personales prescindibles. Identificadores y huellas vinculables también pueden identificar personas.
- Soporte sin acceso permanente a expedientes. Toda excepción es específica, acotada, autorizada y auditable. Requerir autenticación robusta para altas sensibles, revocaciones y aprobaciones. La recuperación de cuenta no debe ampliar permisos.

### 3. Asegurar la decisión y la continuidad

El [motor](../../packages/core/src/payment-readiness.ts) conserva reglas determinísticas. MCP se limita a lectura y borradores. Cualquier contenido de un proveedor es dato sin autoridad para cambiar políticas. Releer el expediente al retomar, aun con memoria persistente. Usar control de versión y registro inmutable. Un cambio material exige confirmación nueva. Bloquear el lote entero si falla una fila.

Separar una evidencia limpia de cesión, la aprobación del usuario, la exportación de un archivo y la liquidación observada. Una firma válida de un comprobante antiguo no demuestra su vigencia. El [paquete de auditoría actual](../../packages/db/src/audit-bundle.ts) usa un secreto compartido. Para verificadores independientes, diseñar un comprobante mínimo con firma asimétrica estándar, versión, emisor confiable, revocación y consulta autorizada de vigencia.

### 4. Distribuir sin entregar autoridad

| Superficie pública | Condición para publicar |
| --- | --- |
| Motor, contratos, conectores y permisos | Pruebas independientes y ejecución por archivos sin servicios de pago. Sin secretos precargados ni destinos aportados por agentes. |
| Ejemplos, CI y soporte comunitario | Datos sintéticos generados desde cero. Sin volcados crudos de Swagger, chats, manuales, sesiones ni documentos de clientes. |
| Paquetes, instalador y actualizaciones | Dependencias fijadas, contenidos permitidos explícitos, revisión separada de cambios de publicación, SBOM, procedencia y firma vinculadas al commit. Verificación independiente y retiro ensayado. |
| Plantillas y extensiones | Manifiesto declarativo, simulación, permisos mínimos y confirmación al ampliarlos. Aislar la ejecución de red, datos privados y firmante. |
| Portabilidad | Verificar permisos, restauración y salida sin depender del operador ni transferir sus credenciales. |

### 5. Definir cuándo detenerse

Un dispositivo comprometido puede usar una sesión autorizada mientras siga vigente. Un archivo manipulado puede ser coherente en apariencia. Un operador de nube puede ver los datos que recibe. Un instalador firmado también puede contener errores. Reducir los datos compartidos, limitar autorizaciones, contrastar fuentes independientes y ensayar la revocación de dispositivos y versiones.

Antes de un piloto con información real, exigir aislamiento comprobado, revisión independiente, ejecución local desconectada, restauración sin revivir permisos, pausa por conector o empresa y procedimiento de incidentes. Un solo caso que apruebe sin evidencia obligatoria, cruce empresas o exponga material reservado detiene la expansión. No publicar hallazgos sensibles en issues, PR ni comentarios; consultar [SECURITY.md](../../SECURITY.md) y, si el canal privado no está disponible, esperar a que se habilite antes de enviar detalles. Las pruebas de aceptación en el repositorio usan únicamente datos sintéticos.

**Referencias de ingeniería** · [OWASP sobre gestión de secretos](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html) · [RFC 9700 sobre OAuth](https://www.rfc-editor.org/rfc/rfc9700.html) · [SLSA sobre procedencia](https://slsa.dev/spec/v1.2/provenance) · [Invariantes de Cotejo](../../AGENTS.md)
