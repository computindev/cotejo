# Nómina verificada · política 1

`evaluateVerifiedBatch(input, evaluatedAt)` en `@cotejo/core` decide sobre **una obligación** en un corte explícito. No registra decisiones, no ordena pagos ni genera archivos. `ready` requiere además el visto bueno de `evaluatePaymentReadiness` en ese corte: todos sus vetos (incluida una exportación previa sin nueva aprobación) siguen vigentes. Ni una cesión `clean` ni el verde del semáforo bastan.

## Tabla de decisión

| Clase | Controles exigibles | Resultado posible |
| --- | --- | --- |
| Factura DTE 33 | Todas las filas siguientes | `ready` o `held` |
| Factura exenta DTE 34 | Todas salvo plazo de reclamo (`not_applicable`) | `ready` o `held` |
| Nota de crédito DTE 61 | No es una obligación pagable por sí misma | `held` |
| DTE 39, DTE 56, `other` | Sin política de pago habilitada | `held` |
| Clase, versión, motivo o estructura desconocidos | No se infiere una política | `held` |

| Control | Para quedar `satisfied` | Ejemplos que retienen la revisión |
| --- | --- | --- |
| `cession` | C1 limpio, con plazo y cobertura oficial `sii_rpetc` completa para la obligación, período y evaluación correspondientes | Cesión tardía o pendiente de evaluar, origen no acreditado, período incompleto, snapshot parcial o vencido |
| `payments` | C2 acredita `PAYMENT_NOT_FOUND_IN_STATEMENT`, cero egresos confirmados y conciliación sin ambigüedad en **cada** cuenta exigida | Pago parcial o total, conciliación de otra evaluación, cuentas desconocidas, cartola ausente, incompleta, vencida o con días sin cubrir |
| `duplicates` | C3 limpio: ausencia de duplicados, reingesta idéntica o reemisión tras anulación previa | Diferencia documental o candidato económico |
| `notes` | Compras `sii_rcv` completas y sin notas que afecten a la factura | Mes faltante, nota vinculada incluso parcial o nota sin asignar |
| `claimWindow` | C4 limpio en ventana segura o aceptación irrevocable sin conflicto | Falta recepción, reclamo, urgencia o nota inoponible. Un reclamo oportuno protege el plazo, no habilita pagar. |
| `payee` | Destinatario y cuenta del emisor (`issuerId`) con verificación independiente vigente | Verificación ausente o vencida |
| `permission` | Permiso activo y vigente del firmante, mismo identificador que en la decisión | Revocación o firmante distinto |
| `approval` | Decisión humana `approve_for_payment` activa, vigente y estrictamente posterior a la evidencia (un empate no basta), misma obligación, revisión, C1, política, monto CLP, destinatario y cuenta | Cambio de destinatario o versión, decisión sustituida, borrador o ausencia de aprobación |

C2 comprueba **liquidación**. Su `clean` indica pago, no autorización para repetirlo. La excepción de C2 por no encontrar un pago es la observación esperada antes de pagar (BDD 6.6); no prueba cobertura por sí sola. Una excepción de revisión, por ejemplo una transferencia ambigua, nunca dispensa un requisito ni borra un conflicto.

C1 a C4 deben corresponder al `obligationId` de la factura. Tras una nómina anterior, además de otra aprobación se exige una descarga (`effectiveAt`) por cada cuenta y una conciliación (`recordedAt`) estrictamente posteriores a esa nómina. La nueva aprobación conserva el aviso `REAPPROVED_AFTER_BATCH` del semáforo en `caveats`.

Cada control incluye `status`, `causes` (con `accountId` o `month` cuando corresponde) y su plazo conocido. Si concurren causas, se conservan todas y prevalece `conflict` sobre `exception`, `expired` y `missing`. `not_applicable` depende de la clase, no de la falta de datos. El resultado `held` reúne los códigos en `blockers` y no ofrece vigencia (`validUntil: null`).

Para `ready`, el vencimiento es el mínimo de C1, C3, C4 cuando aplica, RPETC, todas las cartolas, compras, verificación de destinatario, permiso y aprobación. Cada cobertura se limita también a 24 h desde su descarga (`effectiveAt`), no desde su carga. A `validUntil − 1 ms` puede seguir lista; en `validUntil` queda retenida. Un hecho futuro no se toma como evidencia presente.

## Contrato de integración

- La entrada es una proyección confiable, **no** un formulario ni una afirmación del cliente. El ensamblador debe leer una sola entidad y revisión consistente. `revisionId` identifica el contenido inmutable completo, incluidas las cuentas exigidas, las evaluaciones, los documentos y las evidencias. Un cambio material requiere nueva revisión y aprobación; nunca reutilizar el identificador. Los identificadores son opacos, sin datos bancarios en claro.
- #9 y #13 acreditan procedencia, identidad, rol y continuidad de los tramos. `rpetc`, `purchases` y cada elemento de `statements` representan cobertura consolidada (una por cuenta, plazo mínimo de los tramos); `periodCovered` exige todo el intervalo, `missingMonths` enumera meses `YYYYMM`. No deducir las cuentas requeridas de las cartolas disponibles. No convertir una carga parcial en un resumen completo.
- #5 aporta el permiso por entidad y finalidad; #12 aporta el maestro de beneficiarios verificados y la decisión sobre la versión exacta. Mientras falte una fuente, indicar `null` o ausencia, nunca inventar una verificación. Solo las pruebas usan dobles positivos.
- #14 debe revalidar el lote completo al exportar. Esta política no sustituye ni modifica la protección actual del CSV. Un resultado `ready` de una fila no autoriza exportar el conjunto.

## Comprobación reproducible

`pnpm test:tla` incluye `packages/core/models/verified_batch.tla.ts`. El modelo finito parte de una revisión lista, con dos cuentas y ambas clases de factura posibles. Retira pruebas en cualquier orden, vuelve a evaluar y verifica que retirar una prueba obligatoria nunca habilita exportar. También modela cesión tardía, pago parcial, nota, cambio de destinatario, vencimiento y permiso revocado. La prueba es sobre esa abstracción, no sobre el exportador ni sobre fuentes externas. `pnpm --filter @cotejo/core test` contrasta el contrato ejecutable mediante ejemplos sintéticos, bordes y propiedades `fast-check` en `src/verified-batch.test.ts`.
