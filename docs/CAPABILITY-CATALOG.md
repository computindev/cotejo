# Catálogo de capacidades (descubrimiento local sin cuenta ni credenciales)

- **Esquema:** `cotejo.capability_catalog.v1`
- **Versión del catálogo:** `1.0.0`
- **Fuente fechada:** `2026-12-28`
- **Implementación:** [packages/adapters/src/catalog/](../packages/adapters/src/catalog/) · **CLI:** `pnpm cli catalog` · **Verificador offline:** `pnpm verify:catalog`

Cotejo publica un catálogo tipado y versionado que permite a cualquier desarrollador o agente descubrir qué fuentes y controles puede verificar, con qué cobertura, vencimiento, permisos, destinos y límites — **sin abrir cuenta, sin credenciales, sin red y sin ejecutar acciones de negocio**.

---

## 1. Separación estricta de modalidades y disponibilidad

El esquema (`CapabilityOperationManifestSchema`) aplica invariantes fail-closed que impiden confundir una simulación o un adaptador de prueba con una conexión real en producción:

| `accessMode` | `availabilityStatus` | `availableInProduction` | `liveConnectionVerified` | `coverage.canYieldClean` | Uso real hoy |
| --- | --- | --- | --- | --- | --- |
| `file` | `available_file` | `true` | `false` | `true` (con validación/atestación local) | Importación local de **RCV**, **RPETC rol deudor** y **cartolas bancarias** (CSV/Excel/XML/OFX). |
| `simulation` | `simulation_only` | `false` | `false` | `false` | `sii.rcv.pull_adapter` (`fixture_only`), `bank.banco_chile.pull_adapter` (`fixture_only`) y `sii.rpetc.debtor.contract_simulator` (sin red, reloj inyectado). |
| `authorized_evaluation` | `authorized_evaluation` | `false` | `false` | `false` | `sii.rpetc.debtor.api_evaluation` (`cotejo.sii_rpetc_debtor_contract.v1`), desactivado (`automaticChannelEnabled=false`) hasta cerrar #10, #13 y #18. |
| `verified_live` | `verified_production` | `true` | `true` | según prueba | **0 operaciones** actualmente; exige homologación previa y revisión explícita. |

Un adaptador `simulation` o `authorized_evaluation` que declare `availableInProduction: true`, `canYieldClean: true` o `externalTrafficEnabled: true` es rechazado en validación (`INVALID_CATALOG_MANIFEST`) y **nunca se activa**.

---

## 2. Consulta local por CLI (100% offline)

El comando `catalog` corre completamente en local, antes de inicializar cualquier cliente HTTP, y nunca lee `COTEJO_API_KEY`, `COTEJO_COOKIE` ni variables de entorno de red:

```bash
# Salida JSON versionada completa (con ejemplos sintéticos y fuente fechada)
pnpm cli catalog

# Resumen legible en tabla
pnpm cli catalog --pretty

# Filtros por dominio, modalidad, disponibilidad u operación puntual
pnpm cli catalog --domain sii_rpetc_debtor
pnpm cli catalog --access-mode file --no-examples
pnpm cli catalog --availability simulation_only
pnpm cli catalog --operation bank.cartola.file_import

# Validar un manifiesto candidato contra el esquema y la línea base de gobernanza (exit 2 si requiere revisión o falla)
pnpm cli catalog --verify-manifest ./candidate-catalog.json
```

---

## 3. Gobernanza, revisión obligatoria y distribución OSS

Cada manifiesto incluye dos huellas SHA-256 canónicas:
- `governance.reviewRequiredDigest`: cubre únicamente los campos de gobernanza (`permissions`, `officialSource`, `destinations`, `availabilityStatus`, `accessMode`, `effects`).
- `governance.catalogDigest`: cubre el catálogo completo ordenado canónicamente.

**Controles fail-closed:**
1. **Versión desconocida o manifiesto inválido:** `activateCapabilityCatalog()` rechaza con `UNKNOWN_CATALOG_VERSION`, `INVALID_CATALOG_MANIFEST`, `CATALOG_DIGEST_MISMATCH` o `FORBIDDEN_CATALOG_CONTENT` y devuelve `activated: false`.
2. **Cambios administrables:** cualquier modificación en permisos, procedencia/fuente oficial, destinos (`allowedHosts`), disponibilidad, modalidad de acceso o efectos rompe el digest fijado en pruebas (`catalog.test.ts`), dispara `GOVERNANCE_REVIEW_REQUIRED` con el diff por operación y campo (`diffCapabilityCatalogGovernance`), y requiere aprobación de mantenedor vía [.github/CODEOWNERS](../.github/CODEOWNERS).
3. **Distribución pública y prueba sin red:** tras `pnpm build:server`, ejecutar:
   ```bash
   pnpm verify:oss-package && pnpm verify:catalog
   ```
   `pnpm verify:catalog` valida `dist-server/` contra la lista positiva OSS (`scripts/oss-provenance-lib.mjs`) y ejecuta un subproceso Node limpio con entorno vacío y primitivas de red bloqueadas (`fetch`, `http`, `https`, `net`, `tls`, `dns`), verificando la reproducción del inventario, la detección de cambios administrables y **cero llamadas de red o de negocio** durante el descubrimiento.
