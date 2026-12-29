# Cotejo 2027–2029

**Chile · 28 de diciembre de 2026 · Propuesta abierta**

[Plan de trabajo](https://github.com/computindev/cotejo/issues/2) · [Contribuir en paralelo](./trabajo-en-paralelo.md) · [Arquitectura de seguridad](./seguridad.md) · [Contrato del SII](./sii-rpetc.md)

Este documento describe el producto que queremos construir. Los plazos son orientativos. Los ejemplos son ficticios. Las garantías de seguridad requieren pruebas de la versión distribuida y de su operación.

## ¿Todavía corresponde pagar esta factura?

Una empresa chilena debería poder responder en segundos, explicar por qué y enterarse si algo cambia antes de la firma. Sin entregarnos su Clave Tributaria ni su contraseña bancaria.

### Controlar una nómina

El dueño ve qué revisar, quién debe resolverlo y hasta cuándo vale la evidencia. La firma ocurre en el banco.

### Seguir cada obligación

El mismo expediente acompaña la orden de compra, la recepción, la factura, el pago y la conciliación.

### Permitir que otros construyan

Un estudio contable o un ERP puede aplicar controles abiertos y reproducibles con sus propios datos y permisos.

**Una empresa debe poder reproducir la misma decisión con los mismos datos, reglas y fecha de corte en una instalación autónoma.**

## El viernes, antes de firmar

*Experiencia propuesta · Ejemplo ficticio*

La jefa de administración ya revisó 34 facturas. El dueño abre el resumen desde su teléfono. Las decisiones pendientes aparecen primero y cada cifra tiene respaldo.

**Taller del Lago · Viernes, 09:00 · Ejemplo ficticio en CLP**

34 facturas por $22.320.000. Hay 3 en revisión por $3.920.000.

- **Factura cedida · $2.400.000**
  Revisar quién puede cobrar antes de incluirla.

- **Posible pago repetido · $980.000**
  Comparar el egreso anterior con la factura.

- **Cartola incompleta · $540.000**
  Falta el miércoles. Pedir el archivo a tesorería.

31 aprobadas por $18.400.000. Datos al corte de las 08:55. Se vuelve a revisar antes de exportar.

### 11:07 · Una cesión cambia el resultado

Llega una cesión de $1.250.000 entre las 31 aprobadas. Cotejo bloquea toda la versión anterior y propone una nueva de 30 por $17.150.000. Conserva la revisión anterior, explica el cambio y solicita confirmar la nueva versión.

> **El límite de una alerta**
> Si el archivo anterior ya salió, Cotejo no puede retirarlo del banco. Marca la versión como superada, avisa a quien firma y pide confirmar el estado antes de continuar.

## Qué incluye la edición abierta

El objetivo es que una instalación autónoma permita importar documentos, comprobar su cobertura, explicar una excepción, revisar una propuesta y exportar un expediente sin contratar un servicio. El motor, los conectores del proyecto, los controles de acceso, la interfaz, la API, MCP, el SDK y sus pruebas se desarrollan en abierto bajo [Apache 2.0](../../LICENSE).

Un operador puede ofrecer alojamiento y asistencia. La verificación local, el acceso al historial y la posibilidad de cambiar de operador siguen siendo parte del producto abierto. Cualquier integración se puede desarrollar y probar con datos sintéticos.

## Una condición para el servicio gestionado

*Seguridad · Decisión de arquitectura*

El objetivo es que el servicio gestionado nunca pida ni reciba claves bancarias o tributarias, certificados de cliente, claves privadas, cookies de sesión ni tokens de acceso o renovación de los proveedores del cliente.

> **Cambio necesario antes de ofrecer esta garantía**
> El servidor actual admite material secreto cuando se configura la bóveda. Cifrarlo después de recibirlo sigue siendo custodia. En la edición gestionada hay que excluir las rutas, las pantallas de alta y los permisos de bóveda desde la compilación y el despliegue.

**1   Archivo autorizado**

El usuario obtiene el archivo en el sistema de origen. La aplicación local valida formato, RUT, periodo y cobertura. Permite operar sin una credencial del proveedor. La actualización depende de una nueva carga.

**2   Acceso delegado**

Cuando exista un canal autorizado, el cliente se identifica ante el proveedor. El conector conserva los tokens o certificados en el entorno del cliente. El permiso se limita a una fuente, empresa, finalidad y duración.

**3   Envío desde origen**

Un proveedor habilitado puede remitir eventos firmados o informes autorizados. Validar origen, vigencia, secuencia y cobertura. Que no llegue un aviso de cesión jamás basta para concluir que no existe.

**4   Fuente sin acceso**

Mantener importación guiada. Si el computador está apagado o una fuente falla, mostrar el último corte y suspender los controles afectados al vencer la evidencia. Sin copiar cookies ni automatizar el inicio de sesión.

> **La oportunidad inmediata en Chile**
> El SII anunció una segunda versión de su API del Registro de Cesiones y reiteró que la Clave Tributaria es personal. Verificar en terreno el acceso como deudor, la delegación, el historial y los límites antes de prometer continuidad. No extrapolar esa API al libro de compras.

## Qué puede salir de la empresa

*Seguridad · Requisitos para operar*

Evitar la custodia de contraseñas reduce una exposición. Las facturas, montos, identidades, sesiones propias y aprobaciones siguen necesitando protección. Cada modo debe explicarlo antes de activarse.

**Local**

El cliente conserva originales, credenciales y resultados. La aplicación funciona sin enviar documentos a Cotejo ni a un modelo externo.

**Híbrido**

El conector local inicia la comunicación. Comparte el identificador del caso, estado, vigencia y campos autorizados. La nube no puede enviarle código o destinos arbitrarios.

**Gestionado**

La empresa elige qué registros procesar en la nube. La interfaz muestra datos, ubicación, proveedores, finalidad, retención y cómo exportar o eliminar lo permitido. El modo inicial sincroniza estados mínimos. Cualquier tratamiento de originales en la nube exige otra decisión explícita.

### Cada autorización tiene un alcance y una fecha de término

Separar empresa, RUT, persona, aplicación y operación. Usar passkeys o un segundo factor robusto para aprobar. Vincular la decisión al monto, destinatario, cuenta, versión y evidencia. Revalidar justo antes de exportar. Una corrección relevante obliga a revisar otra vez.

### La operación también debe ser auditable

Mantener datos personales fuera del registro inmutable cuando sea posible. Separar el original sujeto a retención de su referencia de auditoría. Proteger copias, probar restauraciones y limitar el soporte a acceso temporal autorizado. Excluir secretos y documentos de trazas, avisos y memoria general.

> **Condición para salir a producción**
> Probar aislamiento por RUT, revocación durante un proceso, rechazo de lotes obsoletos, recuperación sin duplicar y borrado conforme a la política. Exigir revisión independiente y un ensayo de incidentes. Ante una falla crítica, pausar el flujo y volver a revisión manual.

## Un agente que puede retomar el trabajo

Cotejo es la fuente de hechos financieros, reglas y decisiones. El agente se limita a explicar excepciones, solicitar antecedentes y preparar borradores. Los controles, la revisión humana y la exportación funcionan con el agente desconectado.

- **Permisos**. Un intermediario local comprueba la operación y el destino. El agente recibe un resultado limitado y jamás un secreto ni una herramienta genérica de firma.
- **Memoria**. Guardar referencias autorizadas, revisión, motivos y la próxima tarea. Al retomar, consultar el estado actual. Si falta una restricción indispensable, suspender la acción. Una conversación pasada no autoriza un cambio de beneficiario.
- **Continuidad**. Evaluar Pi Durable como coordinador opcional. Persistir intención, estado y resultado de cada operación fuera del contexto del modelo. Conciliar lo incierto antes de repetir.
- **Movilidad**. Evaluar Pi Roam en un entorno desechable, con ejemplos ficticios, aislado del conector, de certificados y de bases reales. La revisión móvil del producto no debe depender de instalarlo.

> **Ejemplo de recuperación**
> Si el agente se interrumpe a las 09:00 y vuelve al mediodía, muestra el lote corregido de $17.150.000. Si perdió permiso, ya no recibe los detalles. Si se desconoce el resultado de una operación anterior, queda pendiente de conciliación.

## Un comprobante por decisión

*Plataforma abierta · Contrato de producto*

La unidad que otros productos deberían poder integrar es una respuesta comprobable a una pregunta financiera. La misma respuesta debe poder leerse en el teléfono o verificarse desde un ERP.

> **Folio 8041 · $1.250.000 · Revisión 04 · Retenida**
> Registro de Cesiones, corte 11:07. Apareció una cesión después de la aprobación. Reemplaza la revisión 03. Confirmar beneficiario y volver a aprobar.

### Qué debería poder verificar un tercero

Identidad de la empresa y el documento, importe y beneficiario autorizados, fuentes requeridas, periodo, cobertura, hora de corte, vencimiento, versión de la regla, decisión y correcciones. El acceso a los originales exige permiso propio. La firma del comprobante acredita su origen e integridad dentro de su esquema de confianza. La vigencia se consulta aparte.

### Cómo tomar la mejor idea de Executor

Permitir que un agente construya una vista, una alerta o una rutina con un SDK tipado. Cada extensión declara qué lee, qué propone y qué eventos la activan. Se simula sobre datos ficticios y luego en paralelo con el proceso real, sin efectos. El cliente puede revisar y autorizar el cambio de permisos antes de instalar una versión nueva. El SDK propone operaciones declarativas y nunca ejecuta código arbitrario en el conector.

> **La ventaja que puede crecer con la comunidad**
> Abrir el formato del comprobante, el verificador y una batería de casos chilenos sintéticos. Los ERP y estudios aportan reglas y pruebas reproducibles. Cada empresa conserva sus expedientes. El MCP mantiene lectura y borradores. Las decisiones vinculantes pasan por Cotejo.

## Una rutina hecha por el dueño

*Aplicación posible · Ejemplo ficticio*

Una productora ya gestiona conciertos en su sistema habitual. Su gerente escribe una sola vez lo que necesita. Cotejo convierte esa instrucción en una propuesta que puede revisar antes de activarla.

> «Cada martes, dime qué shows se quedarían sin caja antes del montaje si la ticketera se atrasa una semana. Muéstrame qué anticipo cambió y avísame si falta una liquidación».

**Qué necesita leer**

Fechas de montaje, pagos comprometidos con proveedores, anticipos ya conciliados y liquidaciones esperadas. El cliente conecta solo el proyecto elegido y define quién puede ver los montos.

**Qué propone**

Una vista por show, una fórmula, un escenario de siete días de atraso y una revisión cada martes. El usuario puede inspeccionar la lógica y probarla sobre una semana pasada antes de aceptar.

**Qué recibe**

Para el viernes hay $8 millones disponibles y $11 millones comprometidos. Con los $5 millones de la ticketera a tiempo sobran $2 millones. Si llegan después del montaje faltan $3 millones. La diferencia se puede rastrear hasta cada respaldo.

**Qué queda fuera**

La rutina no gira dinero, cambia cuentas ni escribe a proveedores. Si la liquidación falta, se muestra la brecha con los datos disponibles y se etiqueta el ingreso como pendiente de confirmar.

> **Cómo se replica sin traspasar datos**
> Un software de producción podría ofrecer la misma plantilla. Cada equipo la activa con fuentes, cortes y permisos propios. Si el agente deja de estar disponible, el cálculo programado sigue funcionando mientras haya datos vigentes.

## Que el próximo viernes funcione

*Corto plazo · 0 a 90 días*

La primera meta es poder repetir una revisión completa por archivos con datos ficticios. El registro de cesiones por API sigue un proceso de habilitación independiente.

### Definir qué significa «lista»

La [base revisada](https://github.com/computindev/cotejo/tree/53bf57d6a0d726920c790e51e0d1235287ee0b73) ya tiene controles financieros, semáforo, aprobación y exportación. El [PR de archivos](https://github.com/computindev/cotejo/pull/1) propone ampliar la cobertura mensual. Los adaptadores automáticos registrados para RCV y Banco de Chile usan datos de prueba. La consulta oficial de cesiones requiere su propio adaptador.

> **Separar tres preguntas en el producto**
> ¿El control de cesiones está vigente? ¿Se pudo comprobar si ya se pagó? ¿Quién aprobó esta versión exacta? Para una nómina verificada exigiría evidencia completa y vigente en todos los controles obligatorios. Ante un vacío, indicar el documento preciso que falta.

### Ensayar cuatro ciclos por archivos

En el primer ciclo se importa el registro de compras, la evidencia de cesiones y las cartolas. En el segundo falta un periodo. En el tercero llega una cesión después de aprobar y, en el cuarto, se corrige el expediente. Cada ciclo debe mostrar la fuente, el corte y el siguiente paso. Un archivo antiguo no debe recuperar vigencia al volver a cargarlo. Es un requisito pendiente: `POST /api/ingest/rpetc` todavía calcula el vencimiento desde la solicitud, no desde la descarga acreditada.

Vincular cada factura al beneficiario y al maestro de cuentas verificado. Comprobar un cambio de destinatario por un canal independiente. Detener toda la nómina si falta evidencia obligatoria o si cambia una condición material de la revisión.

> **Prueba de aceptación**  
> Un tercero puede reproducir los cuatro ciclos sin cuenta alojada ni conexión a un proveedor. Ningún lote con evidencia obligatoria ausente se exporta. La prueba no instruye pagos.

## Del pago al cierre mensual

*Mediano plazo · 3 a 12 meses*

Abril a diciembre de 2027. El estudio contable opera su cartera desde una bandeja. Cada cliente ve sus decisiones en su propia empresa. Una alerta nombra el dato que falta, al responsable y el plazo.

**1   Conectar**

Publicar una matriz por fuente con cobertura real, forma de autorización, último éxito y dependencia del dispositivo. Distinguir claramente archivos, simuladores y operaciones autorizadas por cada proveedor.

**2   Cerrar el ciclo**

Cruzar la nómina aprobada con los egresos observados. Separar pagado, parcialmente pagado, rechazado, desconocido y sin evidencia. Si se desconoce el resultado, bloquear la repetición y pedir conciliación.

**3   Simplificar**

Una vez por semana, mostrar al dueño qué cambió, qué sigue pendiente y qué puede resolver en un toque tras autenticarse. Permitir delegar la búsqueda de documentos sin conceder aprobación. Los avisos externos omiten datos sensibles.

**4   Automatizar**

Programar controles determinísticos sin depender de un modelo. Evaluar Pi Durable en un entorno aislado para investigar una diferencia o preparar un borrador. Reanudar en otro dispositivo con la última revisión y permisos vigentes.

### Compartir una plantilla sin compartir los datos

Replicar una plantilla de revisión entre empresas con autorización independiente para cada RUT. Probar que el historial, los documentos y las invitaciones de una entidad permanezcan fuera del alcance de las demás. Un permiso retirado deja de funcionar incluso en tareas pendientes.

## Que otros construyan con Cotejo

*Largo plazo · 12 a 36 meses*

2028 y 2029. Aspirar a que un proveedor de software chileno pueda incorporar una revisión financiera como hoy incorpora una firma o una pasarela de pago. El cliente decide qué información comparte.

### Un comprobante que viaja entre sistemas

El ERP recibe una revisión con su evidencia mínima. Un estudio puede revisarla sin recibir toda la cartola. Antes de usarla, consulta estado y vigencia con permiso actual. Para terceros, diseñar una verificación independiente. El HMAC del paquete de auditoría actual requiere un secreto compartido y por sí solo no ofrece esa verificación pública.

### Revisar ingresos omitidos

En producción de eventos, detectar un extra de escenario aprobado y entregado que falta en la prefactura. En servicios a la salmonicultura, identificar una visita ejecutada pendiente de recepción. Separar expedientes, permisos y evidencia por empresa. Una alerta de omisión exige revisión humana antes de cobrar.

### Una biblioteca de aplicaciones financieras

Ofrecer plantillas abiertas para caja a 13 semanas, pagos, cobros y cierre. Permitir que un equipo publique su propia extensión con pruebas de conformidad. Cada instalación conserva la capacidad de exportar y cambiar de operador.

### Una decisión separada para mover dinero

Mantener la firma bancaria fuera de Cotejo durante la validación. Antes de consultar directamente el Sistema de Finanzas Abiertas o instruir pagos, evaluar los roles PSBI y PSIP con asesoría chilena. Revisar el alcance y la normativa vigente con cada cambio de finalidad, incluyendo la [Ley Fintec](https://www.bcn.cl/leychile/Navegar?idNorma=1187323) y la [protección de datos personales](https://www.bcn.cl/leychile/Navegar?idNorma=1209272). Diseñar la privacidad desde el inicio.

> **Prueba de plataforma**
> Dos equipos externos completan una integración usando solo documentación pública. Una empresa cambia de operador y reproduce el mismo resultado con los mismos datos y reglas. Si falla la portabilidad, corregirla antes de abrir un catálogo.
