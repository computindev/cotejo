# Verificación independiente de paquetes OSS, SBOM y procedencia

Quien instala o actualiza Cotejo debe poder comprobar el contenido exacto, el commit de origen y la identidad autorizada de publicación **sin confiar en la interfaz web**.

## 1. Qué incluye cada distribución (lista positiva)

La distribución `self-hosted-oss` (`dist-server/`) admite únicamente archivos que coinciden con `DISTRIBUTION_ALLOWLIST_PATTERNS` en [scripts/oss-provenance-lib.mjs](../scripts/oss-provenance-lib.mjs):

- `package.json` y manifiestos `package.json` de cada workspace compilado.
- Módulos JavaScript compilados en `(packages|apps)/<pkg>/src/**/*.js`.
- Migraciones SQL numeradas en `packages/db/sql/<NNN>_<nombre>.sql`.
- Recursos compilados de la interfaz en `apps/web/dist/index.html` y `apps/web/dist/assets/*.{js,css,svg,png,woff,woff2}`.

**Exclusiones forzadas (falla cerrada):**
- Mapas de código (`*.map`), fuentes TypeScript (`*.ts`/`*.tsx`), archivos de pruebas (`*.test.*`, `*.spec.*`), `.env*`, claves privadas (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `-----BEGIN ... PRIVATE KEY-----`), `.git`, enlaces simbólicos inesperados, rutas locales de desarrollador (`/home/...`, `/Users/...`) y cookies o respuestas crudas de proveedores.

## 2. Separación entre validación de PR y publicación

- **CI de PR (`.github/workflows/ci.yml`):** permisos mínimos `contents: read`. Instala dependencias fijadas (`pnpm install --frozen-lockfile`), compila `dist-server/` y ejecuta `pnpm verify:oss-package` (inspección de lista positiva, SBOM CycloneDX y ensayo en registro local temporal con 1 compilación válida, 3 negativas, revocación y recuperación). **Nunca recibe secretos de publicación ni publica versiones reales.**
- **Publicación y atestación (`.github/workflows/release-provenance.yml`):** separada de PRs; solo se ejecuta en tags `v*` o `workflow_dispatch` manual con `id-token: write` y `attestations: write`. Genera `dist-release/checksums.sha256` (archivos reales en disco, 100% compatible con `sha256sum -c`), `dist-release/runtime-deps.sha256` (huellas de árboles de dependencias en ejecución), `dist-release/sbom.cdx.json` y `dist-release/provenance.json`, firma `dist-release/provenance.sig` (Ed25519; obligatorio con falla cerrada en tags `v*` mediante el secreto aislado `OSS_PROVENANCE_PRIVATE_KEY_PEM`), y emite atestación GitHub Build Provenance.
- **Revisión obligatoria:** `.github/CODEOWNERS` exige aprobación explícita del mantenedor para cualquier cambio en workflows, scripts de empaquetado/verificación, `Dockerfile` y esta guía.

## 3. Instrucciones independientes de verificación (sin confiar en la UI)

Con una copia local del paquete (`dist-server/`) y los manifiestos emitidos en `dist-release/` (`checksums.sha256`, `sbom.cdx.json`, `provenance.json` y, cuando se firma con Ed25519, `provenance.sig`), más la lista firmada de revocaciones (`revocations.json`, `revocations.sig`) y la clave pública Ed25519 del publicador autorizado:

1. **Verificar huellas de archivos directamente en disco:**
   ```sh
   (cd dist-server && sha256sum -c ../dist-release/checksums.sha256)
   ```
2. **Verificar firma Ed25519 (`provenance.sig`), lista positiva, SBOM, identidad del publicador y revocaciones sin red:**
   ```sh
   node -e '
     import fs from "node:fs";
     import { verifyReleaseBundle } from "./scripts/oss-provenance-lib.mjs";
     const result = verifyReleaseBundle({
       distDir: "./dist-server",
       manifestDir: "./dist-release",
       revocationsDir: "./revocations",
       trustedPublicKeys: { "release-key-2026": fs.readFileSync("./trusted-publisher.pub.pem", "utf8") },
       expectedRepository: "computindev/cotejo",
       expectedBuilderIdentity: "https://github.com/computindev/cotejo/.github/workflows/release-provenance.yml@refs/tags/v0.1.0",
     });
     if (!result.ok) { console.error(result.failures); process.exit(1); }
     console.log("VERIFIED", result.provenance.version, result.provenance.commitSha);
   '
   ```
3. **Verificar procedencia GitHub Actions (emitida siempre por `actions/attest-build-provenance`):**
   ```sh
   gh attestation verify dist-release/checksums.sha256 --repo computindev/cotejo
   gh attestation verify dist-release/runtime-deps.sha256 --repo computindev/cotejo
   gh attestation verify dist-release/sbom.cdx.json --repo computindev/cotejo
   gh attestation verify dist-release/provenance.json --repo computindev/cotejo
   gh attestation verify dist-release/provenance.sig --repo computindev/cotejo
   ```

## 4. Actualización, revocación y recuperación

- **Actualización:** verificar la versión candidata en un directorio separado antes de conmutar el enlace activo; si falla cualquier comprobación (`CHECKSUM_MISMATCH`, `UNTRUSTED_PUBLISHER`, `MISSING_SIGNATURE`, `FORBIDDEN_ARTIFACT_CONTENT`, `VERSION_REVOKED`), descartar el directorio candidato y conservar la versión previa intacta.
- **Revocación y recuperación:** publicar la versión o `bundleSha256` comprometido en `revocations.json` firmado con la clave autorizada y reactivar la última versión aprobada verificada contra la misma lista de revocaciones.
