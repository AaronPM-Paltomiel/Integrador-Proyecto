# Plan de Despliegue Controlado a Producción — Etapa 1 (Supabase Cloud + Frontend Local)

**Arquitectura aprobada:**
- **Frontend:** servido localmente en `http://127.0.0.1:5500/Index.html` (sin hosting público ni pipeline CI/CD).
- **Desarrollo y pruebas:** Supabase local sobre Docker Engine + WSL2 (`http://127.0.0.1:54321`, `PROYECTO_ID: 'dmonster-local'`, perfil mínimo de 5 contenedores).
- **Producción:** proyecto remoto existente de **Supabase Cloud** (`https://<project_ref>.supabase.co`, `PROYECTO_ID: '<project_ref>'`).
- **Selector de entorno y visibilidad:** `scripts/switch-env.mjs` (Node.js puro, analizador estricto de solo datos) + indicador visual discreto de 3 estados (`MODO LOCAL`, `PRODUCCIÓN`, `CONFIGURACIÓN INVÁLIDA`) generado desde `js/supabase-client.js` en las 7 páginas conectadas a Supabase (`login.html`, `dashboard.html`, `historial.html`, `gestionar-carta.html`, `personal.html`, `menu.html`, `pedidos.html`).

> **Estado actual:**
> - **Pasos 1–4 (Respaldo SQL, Auditoría previa, Aplicación manual de Migración 08 y Verificación SQL post-migración en Supabase Cloud):** **COMPLETADOS Y CONFORMES** (reportado por el usuario: `fn_registrar_venta_pos` actualizada de MD5 `d2bf677201648ad62c9e3b5e29b982dc` a `e4fd3c0eae563b9a6890bff2f9bd1d74`; `16` ventas, `19` detalles, S/ 259.00, `0` anomalías contables).
> - **Pasos 5–9 (Perfil `js/env.prod.js`, activación de `js/env.js` en producción y verificación operativa sin ventas ficticias):** **COMPLETADOS** (`node scripts/switch-env.mjs status` verificado directamente en `PRODUCCION` hacia `xzlqxfzapwhwmzbxjtsa`; verificación operativa manual `12/12` reportada satisfactoria por el usuario en `http://127.0.0.1:5500`; Supabase local, Docker y WSL2 detenidos).
> - **Paso 12 (Primera venta comercial real orgánica en producción):** **PENDIENTE DE VALIDACIÓN** (prohibido realizar ventas ficticias; no se declara validada).
> - **Control de versiones (commit y push de Etapa 1):** **PENDIENTES DE AUTORIZACIÓN EXPRESA** (ver [`auditoria-final-pre-commit.md`](./auditoria-final-pre-commit.md) y [`plan-commit-push.md`](./plan-commit-push.md)).
> - **Etapa 1:** **NO CERRADA.**

---

## 1. Condiciones obligatorias previas a la autorización de producción

1. **No asumir la versión previa de producción:** no asumir que el commit `35eb57b` corresponde exactamente a la versión utilizada anteriormente contra producción. Inspeccionar primero los archivos activos locales y las claves presentes en `localStorage` (`dm_pos_*`, `sb-*`) en **todos los navegadores y perfiles** utilizados para operar el POS.
2. **Preservación multi-usuario y multi-perfil sin exponer secretos:** revisar las operaciones pendientes de todos los usuarios relevantes en cada navegador/perfil antes de modificar archivos o `js/env.js`, inspeccionando únicamente nombres de claves y metadatos de operación, nunca imprimiendo ni copiando tokens de sesión (`access_token`/`refresh_token`).
3. **Cierre obligatorio de pestañas:** cerrar **todas** las pestañas abiertas de `http://127.0.0.1:5500` en todos los perfiles antes de sustituir `js/env.js` o archivos del frontend.
4. **Prohibición sobre almacenamiento del navegador:** **NUNCA** borrar `localStorage` ni «Cookies y otros datos de sitios». Invalidar caché HTTP únicamente con `Ctrl+Shift+R` o borrando exclusivamente «Archivos e imágenes en caché».
5. **Reversión del frontend condicionada a operaciones pendientes v2:** **NO** ejecutar una reversión del frontend que ignore operaciones pendientes en formato v2 (`dm_pos_op_v2::*`). Si existen pendientes v2 incompatibles con una versión anterior, **bloquear la operación del POS** hasta reconciliarlas o establecer un procedimiento seguro de resolución.
6. **Bloqueo preventivo de tráfico remoto en pruebas automatizadas:** las pruebas locales bloquean solicitudes a `*.supabase.co` **antes de su envío** (validación fail-closed al inicio + CDP `Fetch.enable` en etapa `Request` → `Fetch.failRequest`).
7. **Prohibición de reversión automática a Migración 07:** **NUNCA** revertir automáticamente a la definición de la Migración 07, dado que contiene el defecto confirmado `SELECT INTO`.

---

## 2. Procedimiento exacto de despliegue controlado (12 pasos)

### Paso 1 — Respaldo integral previo (SQL de producción + estado local)
- Desde el SQL Editor de Supabase Cloud, exportar y guardar localmente (fuera del repositorio Git) las definiciones vigentes de `public.fn_registrar_venta_pos`, `public.fn_mis_ventas_cajero`, `public.fn_es_cajero`, los índices de `public.ventas` y las políticas RLS de `public.ventas` y `public.detalle_ventas`.
- Crear respaldo local completo de los archivos del frontend antes de modificar `js/env.js`.
- Inventariar (sin exponer tokens ni credenciales) los archivos previos y cualquier clave `dm_pos_*` en todos los navegadores y perfiles del POS.

### Paso 2 — Auditoría SQL de precondiciones en Supabase Cloud (solo lectura)
Ejecutar manualmente en el SQL Editor de Supabase Cloud el script completo de auditoría de solo lectura organizado en 12 bloques numerados [`./auditoria_pre_migracion_08.sql`](./auditoria_pre_migracion_08.sql) (que amplía y estructura las 5 consultas base de la Sección 3) para verificar:
- Definición única y ausencia de sobrecargas de `public.fn_registrar_venta_pos`.
- Permisos efectivos de `PUBLIC` (mediante `aclexplode`, `grantee = 0`), `anon`, `authenticated` y `service_role`.
- Definición, unicidad y validez efectiva (`indisunique`, `indisvalid`, `indisready`) del índice único de `clave_idempotencia`.
- RLS habilitado (`relrowsecurity`) y políticas activas en `ventas` y `detalle_ventas`.
- Estado contable previo detectando explícitamente valores `NULL` e `IS DISTINCT FROM`.

### Paso 3 — Aplicación controlada de la Migración 08 en Supabase Cloud
- En ventana de baja actividad y tras validar el Paso 2, ejecutar en el SQL Editor de Supabase Cloud el bloque transaccional (`BEGIN; ... COMMIT;`) exacto de [`../../supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql`](../../supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql).
- **Nunca** aplicar `20261029_00_baseline_esquema_inicial.sql` en producción.

### Paso 4 — Verificación SQL de solo lectura post-migración en Supabase Cloud
- Reejecutar las 5 consultas de la Sección 3 confirmando:
  - Una sola firma `public.fn_registrar_venta_pos(text, jsonb, text, text)`, `es_security_definer = true`, `search_path = ''`, `usa_record_dedicado = true`.
  - `public_exec = false`, `anon_exec = false`, `auth_exec = true`, `service_exec = true`.
  - Índice único válido y listo (`indisunique = true`, `indisvalid = true`, `indisready = true`).
  - Políticas RLS intactas y 0 anomalías contables.
- **Prohibido insertar ventas ficticias o eliminar registros financieros como prueba en producción.**

### Paso 5 — Preparación del perfil `js/env.prod.js`
- Crear `js/env.prod.js` (excluido en `.gitignore`) a partir de `js/env.prod.example.js` con los 3 parámetros públicos de Supabase Cloud (`PROYECTO_ID`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` pública; cero claves `sb_secret_*` ni `service_role`).
- Confirmar que todas las pestañas de `http://127.0.0.1:5500` estén cerradas en todos los navegadores/perfiles.

### Paso 6 — Activación de `js/env.js` de producción y reinicio coherente del servidor local
- Ejecutar `node scripts/switch-env.mjs produccion --confirmar-produccion` (valida estrictamente el perfil y sustituye `js/env.js` mediante archivo temporal + SHA-256).
- Confirmar presencia simultánea de los 7 HTML actualizados, `js/env.js`, `js/supabase-client.js`, `js/auth.js`, `js/ventas-service.js` y `ventas.js`.
- Reiniciar el servidor HTTP local en `http://127.0.0.1:5500`.

### Paso 7 — Invalidación segura de caché HTTP y verificación de autenticación
- Abrir `http://127.0.0.1:5500/Index.html` → `login.html` con **`Ctrl+Shift+R`** (nunca borrar «Cookies y otros datos de sitios» ni `localStorage`).
- Verificar indicador visual **verde (`PRODUCCIÓN · <proyectoId>`)**, `window.isSecureContext === true`, `Boolean(navigator.locks) === true` y `window.dm.envError === null`.
- Iniciar sesión real con una cuenta de producción (se solicitará login una sola vez al usar la clave aislada `dm_auth_session_<envId_prod>`).

### Paso 8 — Verificación de disponibilidad del POS y preservación de pendientes
- En `http://127.0.0.1:5500/dashboard.html`, confirmar carga del catálogo real, variantes, 4 métodos de pago y cero errores en consola (sin ventas ficticias).
- Verificar que cualquier operación pendiente previa de cualquier usuario sea preservada/migrada bajo bloqueo y reconciliada en solo lectura sin duplicación ni borrado de registros ambiguos.

### Paso 9 — Comprobación del historial real
- Abrir `http://127.0.0.1:5500/historial.html` y la vista «Mis Ventas» en `dashboard.html`; comprobar filtros `America/Lima`, filtros por método de pago y badge «No especificado» en ventas históricas con `forma_pago IS NULL`.

### Paso 10 — Estrategia segura de reversión del frontend (protegiendo operaciones v2)
- Antes de considerar cualquier reversión, inspeccionar `localStorage` en **todos los navegadores y perfiles** buscando claves `dm_pos_op_v2::*`.
  - **Si existen operaciones pendientes v2:** **NO** revertir a un frontend anterior que ignore `dm_pos_op_v2::*`. **Bloquear la operación del POS** hasta reconciliarlas o establecer un procedimiento seguro.
  - **Solo con 0 pendientes v2 en todos los perfiles:** cerrar todas las pestañas de `http://127.0.0.1:5500`, detener el servidor local, restaurar íntegramente los archivos respaldados en el Paso 1 (HTML + JS juntos), reiniciar el servidor y recargar con `Ctrl+Shift+R` sin borrar `localStorage`.
- Mantener activa la Migración 08 en Supabase Cloud (retrocompatible).

### Paso 11 — Estrategia de contingencia SQL en Supabase Cloud
- **NUNCA revertir automáticamente a la Migración 07** (contiene el defecto `SELECT INTO`).
- Si falla la aplicación de Migración 08: la transacción `BEGIN; ... COMMIT;` revierte automáticamente sin modificar producción.
- Si surge una anomalía operativa posterior: contención temporal mediante `REVOKE EXECUTE ON FUNCTION public.fn_registrar_venta_pos(TEXT, JSONB, TEXT, TEXT) FROM authenticated;` (sin alterar ni borrar filas de `ventas`/`detalle_ventas`), diagnóstico local y corrección hacia adelante (*forward-fix*) validada con las 40 pruebas SQL locales.

### Paso 12 — Validación orgánica posterior
- Observar la primera venta real orgánica de operación para confirmar registro íntegro en `ventas`/`detalle_ventas` y limpieza verificada de `localStorage`.

---

## 3. Consultas SQL endurecidas de verificación de solo lectura (producción)

```sql
-- 1. Definicion unica de fn_registrar_venta_pos (sin sobrecargas), SECURITY DEFINER, search_path vacio y v_venta_existente
SELECT
    p.oid::regprocedure AS firma,
    p.prosecdef AS es_security_definer,
    p.proconfig AS configuracion,
    position('INTO v_venta_existente' IN pg_get_functiondef(p.oid)) > 0 AS usa_record_dedicado,
    md5(pg_get_functiondef(p.oid)) AS md5_definicion
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'fn_registrar_venta_pos';

-- 2. Permisos efectivos: PUBLIC mediante aclexplode (grantee = 0, EXECUTE) + has_function_privilege para roles
SELECT
    EXISTS (
        SELECT 1
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
        WHERE p.oid = 'public.fn_registrar_venta_pos(text, jsonb, text, text)'::regprocedure
          AND a.grantee = 0
          AND a.privilege_type = 'EXECUTE'
    ) AS public_exec,
    has_function_privilege('anon', 'public.fn_registrar_venta_pos(text, jsonb, text, text)', 'EXECUTE') AS anon_exec,
    has_function_privilege('authenticated', 'public.fn_registrar_venta_pos(text, jsonb, text, text)', 'EXECUTE') AS auth_exec,
    has_function_privilege('service_role', 'public.fn_registrar_venta_pos(text, jsonb, text, text)', 'EXECUTE') AS service_exec;

-- 3. Verificacion del indice unico de clave_idempotencia por definicion, unicidad y validez efectiva
SELECT
    c.relname AS nombre_indice,
    i.indisunique AS es_unico,
    i.indisvalid AS es_valido,
    i.indisready AS esta_listo,
    pg_get_indexdef(i.indexrelid) AS definicion_indice
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_class t ON t.oid = i.indrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = 'public'
  AND t.relname = 'ventas'
  AND pg_get_indexdef(i.indexrelid) ILIKE '%clave_idempotencia%';

-- 4. Verificacion de RLS habilitado y politicas efectivas en ventas y detalle_ventas
SELECT
    n.nspname AS esquema,
    c.relname AS tabla,
    c.relrowsecurity AS rls_habilitado,
    c.relforcerowsecurity AS rls_forzado
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('ventas', 'detalle_ventas')
ORDER BY c.relname;

SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('ventas', 'detalle_ventas')
ORDER BY tablename, policyname;

-- 5. Integridad contable de solo lectura con deteccion explicita de NULL e IS DISTINCT FROM
SELECT
    (SELECT COUNT(*) FROM public.ventas) AS total_ventas,
    (SELECT COUNT(*) FROM public.detalle_ventas) AS total_detalles,
    (SELECT COUNT(*) FROM public.ventas WHERE total IS NULL) AS ventas_total_null,
    (SELECT COUNT(*) FROM public.ventas WHERE registrado_por IS NULL) AS ventas_registrado_por_null,
    (SELECT COUNT(*) FROM public.ventas WHERE clave_idempotencia IS NOT NULL AND firma_operacion IS NULL) AS ventas_con_clave_sin_firma,
    (SELECT COUNT(*) FROM public.detalle_ventas WHERE venta_id IS NULL OR producto_id IS NULL OR cantidad IS NULL OR precio_unitario IS NULL OR subtotal IS NULL) AS detalles_con_campos_null,
    (SELECT COUNT(*) FROM (
        SELECT clave_idempotencia
        FROM public.ventas
        WHERE clave_idempotencia IS NOT NULL
        GROUP BY clave_idempotencia
        HAVING COUNT(*) > 1
    ) d) AS claves_duplicadas,
    (SELECT COUNT(*) FROM public.detalle_ventas dv LEFT JOIN public.ventas v ON v.id = dv.venta_id WHERE v.id IS NULL) AS detalles_huerfanos,
    (SELECT COUNT(*) FROM public.ventas v WHERE NOT EXISTS (SELECT 1 FROM public.detalle_ventas dv WHERE dv.venta_id = v.id)) AS ventas_sin_detalle,
    (SELECT COUNT(*) FROM public.ventas v WHERE v.total IS DISTINCT FROM COALESCE((SELECT SUM(dv.subtotal) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id), 0)) AS ventas_descuadre_cabecera_detalle,
    (SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.subtotal IS DISTINCT FROM ROUND(dv.precio_unitario * dv.cantidad, 2)) AS detalles_descuadre_linea;
```

---

## 4. Documentación operativa complementaria

- Configuración local, comandos de PowerShell / WSL2 / otras computadoras y cambio de entorno: [`../entorno-local.md`](../entorno-local.md).
- Baterías reproducibles de pruebas locales: [`../../tests/README.md`](../../tests/README.md).
