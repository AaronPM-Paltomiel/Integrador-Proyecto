# Auditoría Final Pre-Commit — Etapa 1 de D'Monster

> **Estado oficial:** Auditoría final pre-commit concluida en modo estrictamente de solo lectura sobre Git y el árbol de trabajo (sin `git add`, `git commit`, `git push`, `git rm` ni modificación de código funcional).
> **Etapa 1:** **NO CERRADA** (primera venta comercial real en producción pendiente de observación orgánica; commit y push pendientes de autorización expresa).

---

## 1. Distinción entre comprobaciones directas y resultados reportados por el usuario

| Fuente | Evidencias registradas |
| :--- | :--- |
| **Comprobaciones realizadas directamente (repositorio, disco y CLI local)** | - Rama `main`, `HEAD` `35eb57b`, remotos `origin` e `Integrador`, `git status`, `git diff --stat`, `git diff --check` (`0` incidencias).<br>- `node scripts/switch-env.mjs status` confirmado en **`PRODUCCION`** (`Valido: SI`, `Proyecto ID: xzlqxfzapwhwmzbxjtsa`, `Supabase URL: https://xzlqxfzapwhwmzbxjtsa.supabase.co`).<br>- Confirmado que `js/env.js`, `js/env.local.js` y `js/env.prod.js` están ignorados por `.gitignore` y no rastreados.<br>- Confirmado que `js/env.local.example.js` y `js/env.prod.example.js` son versionables y solo contienen marcadores `REEMPLAZAR_*`.<br>- Escaneo de seguridad sobre 15 archivos modificados, 18 nuevos versionables, 96 rastreados en `HEAD` y `diff-final-etapa01.diff`.<br>- Verificación forense SHA-256 de `20261201_08_fix_fn_registrar_venta_pos_select_into.sql` frente a `HEAD` y copias de respaldo locales.<br>- Inventario exacto de los 9 archivos rastreados dentro de `supabase/.temp/`. |
| **Resultados reportados por el usuario (operación real en Supabase Cloud y navegador)** | - Aplicación manual exitosa de Migración 08 en Supabase Cloud y verificación SQL posterior conforme (MD5 `d2bf677201648ad62c9e3b5e29b982dc` → `e4fd3c0eae563b9a6890bff2f9bd1d74`; 16 ventas, 19 detalles, S/ 259.00, 0 anomalías contables; 5 efectivo S/ 83.00, 1 Yape S/ 25.00, 10 históricas sin método de pago S/ 151.00).<br>- Activación de producción vía `node scripts/switch-env.mjs produccion --confirmar-produccion` y detención de Supabase local, Docker y WSL2.<br>- Verificación operativa manual **12/12 satisfactoria** en `http://127.0.0.1:5500`: (1) indicador verde `PRODUCCIÓN`, (2) inicio de sesión, (3) dashboard, (4) productos y variantes, (5) 4 métodos de pago, (6) historial, (7) filtros por método de pago, (8) gestión de carta, (9) gestión de personal, (10) pedidos, (11) menú público con imágenes, (12) ausencia de operaciones pendientes en el perfil comprobado.<br>- **Pendiente (no validada aún):** primera venta comercial real en producción (sin ventas ficticias). |

---

## 2. Auditoría del repositorio Git

### 2.1 Identificación de rama, `HEAD` y remotos

- **Rama actual:** `main` (rastreando `origin/main` según `git status -sb`: `## main...origin/main`).
- **Commit `HEAD` actual:** `35eb57bec07832b751d6b624398d9752947de662` (`35eb57b`, `2026-12-01 04:20:51 -0500`, *"Correciones en los metodos de pago"*).
- **Remotos configurados (ambos apuntan al mismo repositorio remoto HTTPS sin credenciales embebidas):**
  - `origin`: `https://github.com/AaronPM-Paltomiel/Integrador-Proyecto.git` (fetch / push)
  - `Integrador`: `https://github.com/AaronPM-Paltomiel/Integrador-Proyecto.git` (fetch / push)
- **Verificación de formato (`git diff --check`):** **CLEAN** (`exit code = 0`, `0` errores de espacios en blanco al final de línea ni marcadores de conflicto).
- **Nota sobre finales de línea (CRLF/LF):** Git reporta avisos informativos de `LF will be replaced by CRLF` en Windows (`core.autocrlf=true`). No constituye error, pero es crítico tenerlo en cuenta al restaurar la Migración 08 (ver Sección 4).

### 2.2 Resumen cuantitativo del árbol de trabajo

- **Archivos rastreados modificados (`git diff --stat`):** `15` archivos (`4,141` inserciones, `972` eliminaciones), de los cuales:
  - **`14`** corresponden legítimamente a la Etapa 1.
  - **`1`** corresponde a un cambio accidental de comentarios en `supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql` (6 líneas eliminadas, ver Sección 4).
- **Archivos eliminados en árbol de trabajo:** `0`.
- **Archivos nuevos no rastreados (versión final tras generar los entregables de `docs/etapa-01/`):** `19` archivos (`18` versionables propuestos para commit + `1` entregable de revisión `docs/etapa-01/diff-final-etapa01.diff` que se recomienda NO versionar).
- **Archivos ignorados presentes en el árbol (`git status --ignored --short`):** exactamente `3` (`js/env.js`, `js/env.local.js`, `js/env.prod.js`).
- **Archivos rastreados en `HEAD` dentro de `supabase/.temp/` (añadidos en commit histórico `9ded597`):** `9` archivos candidatos a retirada controlada del índice con `git rm --cached`.

### 2.3 Clasificación completa de cambios y archivos relevantes

| Categoría | Estado Git actual | Archivo | Propósito / observación |
| :--- | :---: | :--- | :--- |
| **Funcionalidad + Seguridad (POS / Frontend)** | `M` | `ventas.js` | Web Locks API, persistencia v2 firmada SHA-256, reconciliación solo lectura, aritmética en centavos enteros, validación estricta HTTP 200, bloqueo de edición del carrito + `carritoPOSRevision` + guarda local-only en hook de pruebas. |
| **Funcionalidad + Seguridad (Cliente / Aislamiento)** | `M` | `js/supabase-client.js` | Eliminación de URL/clave hardcodeadas, política fail-closed, `envId` Base64URL, clave de sesión particionada e indicador visual `#dm-indicador-entorno` (3 estados). |
| **Funcionalidad + Seguridad (Auth)** | `M` | `js/auth.js` | Caché de perfil particionada por `envId` (`dm_perfil_<envId>`) y manejo null-safe fail-closed. |
| **Funcionalidad + Seguridad (Servicio Ventas)** | `M` | `js/ventas-service.js` | Preservación de `httpStatus`/`pgCode`/`fuente`/`esTimeoutOAbort`, eliminación de fallback `PGRST202` y validación exacta en centavos. |
| **Funcionalidad + Seguridad (Vistas HTML)** | `M` | `login.html`, `dashboard.html`, `historial.html`, `gestionar-carta.html`, `personal.html`, `menu.html`, `pedidos.html` | Carga de `<script src="js/env.js"></script>` previa a `js/supabase-client.js` (7 páginas conectadas; `Index.html`, `Nosotros.html`, `contacto.html` permanecen estáticas). |
| **Seguridad + Herramientas** | `M` | `scripts/prepare-supabase-workdir.mjs` | Endurecimiento Fase 4 (realpath, anti-symlink/junction/hardlink, marcador SHA-256, `--audit-only`, `--adopt`, staging + journal, detección remota). |
| **Seguridad + Herramientas** | `??` | `scripts/switch-env.mjs` | Selector portable de entorno (`local`, `produccion --confirmar-produccion`, `status`), analizador léxico de solo datos sin `eval`/`Function`/`import()`, escritura atómica con SHA-256. |
| **Configuración** | `M` | `.gitignore` | Exclusión de `js/env.js`, `js/env.local.js`, `js/env.prod.js`, `.env*`, `supabase/.temp/`, `supabase/.branches/`, respaldos, logs y resultados temporales de pruebas. |
| **Configuración (Plantillas públicas)** | `??` | `js/env.local.example.js`, `js/env.prod.example.js` | Plantillas públicas versionables únicamente con marcadores `REEMPLAZAR_*`. |
| **Migraciones** | `M` *(ACCIDENTAL)* | `supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql` | **Ya existe en `HEAD` (`35eb57b`) con el SHA-256 exacto auditado.** Cambio local accidental de 6 líneas de comentarios. **Restaurar antes del commit** (ver Sección 4). *(Las 10 migraciones `00..08` ya están rastreadas en `HEAD`).* |
| **Pruebas reproducibles** | `??` | `tests/README.md`, `tests/_lib/entorno-pruebas.mjs`, `tests/sql/pos-rpc-y-rls-40.test.mjs`, `tests/navegador/pos-e2e-49-escenarios.test.mjs`, `tests/navegador/pos-fase4-precios-coherencia-legacy-18.test.mjs`, `tests/navegador/entorno-indicador-aislamiento.test.mjs`, `tests/navegador/carrito-asincrono-y-hooks-6.test.mjs`, `tests/seguridad/prepare-supabase-workdir-21.test.mjs`, `tests/seguridad/switch-env-14.test.mjs` | Suite saneada y portable (0 credenciales reales, bloqueo remoto pre-flight verificado). |
| **Documentación** | `M` | `docs/entorno-local.md` | Guía operativa local/WSL2/PowerShell y referencia cruzada a Etapa 1 y pruebas. |
| **Documentación** | `??` | `docs/etapa-01/informe-final.md`, `docs/etapa-01/plan-despliegue.md`, `docs/etapa-01/deuda-tecnica.md`, `docs/etapa-01/auditoria_pre_migracion_08.sql`, `docs/etapa-01/auditoria-final-pre-commit.md`, `docs/etapa-01/plan-commit-push.md` | Documentación definitiva, auditoría SQL de solo lectura, deuda técnica, auditoría pre-commit y plan de commit/push. |
| **Entregable de revisión (NO versionar)** | `??` | `docs/etapa-01/diff-final-etapa01.diff` | Diff consolidado para revisión. **Recomendado mantener fuera del commit** (archivar fuera de Git tras revisión). |
| **Metadatos remotos a des-rastrear** | Rastreado en `HEAD` | `supabase/.temp/` (9 archivos: `cli-latest`, `gotrue-version`, `linked-project.json`, `pooler-url`, `postgres-version`, `project-ref`, `rest-version`, `storage-migration`, `storage-version`) | Añadidos históricamente en commit `9ded597`. Retirar del índice con `git rm --cached` conservando los archivos físicos. |
| **Perfiles privados (EXCLUIDOS)** | `!!` | `js/env.js`, `js/env.local.js`, `js/env.prod.js` | Ignorados por `.gitignore`, no rastreados, nunca deben incluirse en Git. |

### 2.4 Detección de cambios accidentales o ajenos a la Etapa 1

- **Cambio accidental detectado (1):** `supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql` presenta 6 líneas de comentarios eliminadas después de `BEGIN;` (ver Sección 4).
- **Cambios ajenos a la Etapa 1:** **Ninguno.** Todos los demás archivos modificados y nuevos pertenecen estrictamente al alcance verificado de la Etapa 1.

---

## 3. Auditoría de seguridad

### 3.1 Resultado sobre archivos propuestos para el commit (cambios actuales)

Escaneo automatizado línea por línea sobre todos los archivos modificados (`15`), todos los archivos nuevos versionables (`18`) y todas las líneas agregadas (`+`) del diff:

| Vector de riesgo analizado | Hallazgos reales en cambios propuestos | Detalle / verificación |
| :--- | :---: | :--- |
| Contraseñas reales | **0** | Solo existe la contraseña por defecto de fixtures efímeros locales `@dmonster.local` en `tests/` (`LOCAL_TEST_PASSWORD`). |
| Secret Keys (`sb_secret_*`) | **0** | Las pruebas de rechazo construyen valores ficticios sintéticamente (`'sb_' + 'secret_...'`). |
| Claves `service_role` / JWT reales | **0** | `docs/entorno-local.md:175` contiene únicamente expansión shell `${SERVICE_ROLE_KEY:-$SECRET_KEY}`; `switch-env-14.test.mjs` construye un JWT ficticio con firma `fakesignatureonlyfortest`. |
| Tokens de sesión (`access_token` / `refresh_token`) | **0** | Única coincidencia sintáctica en `tests/navegador/entorno-indicador-aislamiento.test.mjs:408`: `'fictitious_refresh_token_only_for_test'` (fixture de prueba). |
| Credenciales de PostgreSQL (cadenas con contraseña embebida) | **0** | Sin coincidencias en ningún archivo propuesto. |
| Archivos de configuración privada (`js/env*.js`, `.env*`) | **0** | `js/env.js`, `js/env.local.js` y `js/env.prod.js` confirmados ignorados (`.gitignore:2..4`) y `tracked=False`. |
| Datos personales innecesarios (PII) | **0** | Correos detectados corresponden exclusivamente a fixtures ficticios (`*@dmonster.local`) y placeholders HTML (`admin@dmonster.com`, `trabajador@dmonster.pe`). |
| Rutas internas de Antigravity / evidencias sensibles | **0** | Cero referencias a directorios internos de Antigravity ni evidencias masivas dentro del repositorio. |
| Plantillas públicas (`env.local.example.js`, `env.prod.example.js`) | **CONFORME** | Ambas son versionables (`NOT IGNORED`), sin claves reales y con marcadores `REEMPLAZAR_*`. |

### 3.2 Diferenciación explícita: riesgos en cambios actuales vs. riesgos preexistentes en el historial de Git

1. **Riesgos en los cambios propuestos para el nuevo commit (`HEAD` → nuevo commit):**
   - **Ningún secreto, clave privada, token ni perfil privado se introduce** en los archivos propuestos.
   - Al des-rastrear los 9 archivos de `supabase/.temp/` en el nuevo commit, dejarán de aparecer en el árbol versionado a partir de ese commit (conservándose físicamente en disco).
   - `js/supabase-client.js` **elimina** la antigua URL y clave pública `sb_publishable_*` que estaban hardcodeadas en `HEAD`. *(Nota: en `docs/etapa-01/diff-final-etapa01.diff`, esas dos líneas públicas aparecen únicamente como líneas eliminadas `-` propias de `git diff`, sin ninguna clave privada; por ello y para evitar autorreferencia se recomienda NO versionar `diff-final-etapa01.diff`).*
2. **Riesgos preexistentes en el historial de Git (anteriores a este commit — NO reescritos):**
   - Escaneo completo sobre los 96 blobs de `HEAD`: **0** claves `sb_secret_*`, **0** JWTs reales, **0** contraseñas PostgreSQL.
   - En commits previos (`9ded597` y `35eb57b`) permanecen en el historial:
     - `js/supabase-client.js` (commit `35eb57b`): antigua URL pública y clave pública `sb_publishable_*` (no es clave secreta, pero queda en el historial antiguo).
     - `supabase/.temp/linked-project.json`, `supabase/.temp/pooler-url` y `supabase/.temp/project-ref` (commit `9ded597`): metadatos públicos del `project_ref` y host del pooler (sin contraseña).
   - **Mitigación sin reescribir historial:** respetar la prohibición actual de no alterar el historial de Git; basta con des-rastrear `supabase/.temp/` en el próximo commit y mantener la política RLS/RBAC vigente (la clave `publishable` es pública por diseño y nunca otorga bypass de RLS).

---

## 4. Auditoría forense de integridad de la Migración 08

Archivo auditado: `supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql`

- **SHA-256 actual en árbol de trabajo:** `F2B2AFC85EC06B188314DCD364D0B3FDE7313DE40369E638185034967A149A1A` (`10,188` bytes, finales de línea LF).
- **SHA-256 exacto auditado previo a Supabase Cloud:** `BBCEABB16616FE2FB7F3987004F1C198C14FC55EEFEB35CC86BDBE2212091CBD` (`10,584` bytes, finales de línea LF).
- **Coincidencia exacta:** **NO** (diferencia de exactamente `396` bytes = 6 líneas de encabezado).
- **Copias exactas localizadas que coinciden al 100 % con el SHA-256 auditado (`BBCEABB1...CBD`):**
  1. **Blob `HEAD` de Git (`35eb57b`):** `HEAD:supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql` (`10,584` bytes, LF, SHA-256 = `BBCEABB16616FE2FB7F3987004F1C198C14FC55EEFEB35CC86BDBE2212091CBD`).
  2. **Copia física en workdir adoptado:** `E:\Desarrollo\supabase-workdir\supabase\migrations\2026120108_fix_fn_registrar_venta_pos_select_into.sql` (`10,584` bytes, LF, SHA-256 = `BBCEABB16616FE2FB7F3987004F1C198C14FC55EEFEB35CC86BDBE2212091CBD`).

### 4.1 Diferencias completas (100 % del diff respecto a la versión auditada)

```diff
diff --git a/supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql b/supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql
index 813a235..958003b 100644
--- a/supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql
+++ b/supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql
@@ -1,11 +1,5 @@
 BEGIN;
 
--- D'MONSTER - ETAPA 1 (CORRECCION): DEFECTO SELECT INTO EN fn_registrar_venta_pos
--- Parte de la definicion exacta de 20261130_07_metodos_pago_pos.sql (produccion).
--- Utiliza un RECORD dedicado (v_venta_existente) para las consultas de idempotencia
--- (busqueda inicial y manejador unique_violation), evitando sobrescribir v_total y
--- v_forma_pago con NULL cuando no existe una venta previa.
-
 CREATE OR REPLACE FUNCTION public.fn_registrar_venta_pos(
     p_origen TEXT,
     p_items JSONB,
```

### 4.2 Conclusión funcional y recomendación de recuperación

- **¿Existen diferencias funcionales además de los comentarios?** **NO.** Desde `CREATE OR REPLACE FUNCTION public.fn_registrar_venta_pos(` hasta `COMMIT;` todos los bytes son 100 % idénticos.
- **¿Corresponde recuperar la versión exacta auditada antes del commit?** **SÍ.** Como la versión auditada ya reside en `HEAD` (`35eb57b`) y coincide byte a byte con `E:\Desarrollo\supabase-workdir\supabase\migrations\2026120108_fix_fn_registrar_venta_pos_select_into.sql`, restaurar esa copia exacta:
  1. Restituye el SHA-256 exacto `BBCEABB16616FE2FB7F3987004F1C198C14FC55EEFEB35CC86BDBE2212091CBD` preservando finales de línea **LF** *(importante: en Windows con `core.autocrlf=true`, usar `git checkout -- ...` convertiría a CRLF dando SHA-256 `FC10F5C2...`, mientras que copiar el archivo desde el workdir mantiene exactamente el SHA-256 `BBCEABB1...`)*.
  2. Elimina el cambio accidental de `git status` para que el commit de Etapa 1 no toque innecesariamente la Migración 08.
- *(El archivo NO ha sido restaurado ni modificado todavía; el comando exacto figura en [`plan-commit-push.md`](./plan-commit-push.md)).*

---

## 5. Conclusiones, riesgos residuales y bloqueadores

- **Bloqueador previo al commit (menor, 1 paso antes del staging):**
  - Restaurar la copia exacta auditada (`BBCEABB1...CBD`) de `supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql` (o, en su defecto, excluirla del staging; se recomienda restaurarla para limpiar el árbol de trabajo).
- **Bloqueadores de seguridad:** **NINGUNO** (cero secretos/tokens/credenciales en cambios propuestos; perfiles privados `js/env*.js` ignorados y no rastreados; plan listo para retirar `supabase/.temp/` del índice con `git rm --cached`).
- **Pendiente para cierre formal de la Etapa 1 (no impide el commit de respaldo/código tras su autorización):**
  - Observación y validación orgánica de la **primera venta comercial real** en producción (sin ventas ficticias).
- **Riesgos residuales ya documentados en [`deuda-tecnica.md`](./deuda-tecnica.md):**
  - Reejecución íntegra pendiente de las suites SQL y de navegador desde sus nuevas rutas consolidadas en `tests/` cuando se reactive el entorno local.
  - Revisión manual del carrito conservado tras una confirmación tardía, ausencia de rollback automático post-`renameSync` en `switch-env.mjs`, validación puramente sintáctica de claves públicas y metadatos históricos en commits previos (`9ded597`/`35eb57b`).
