# Deuda Técnica y Limitaciones Conocidas — Etapa 1 de D'Monster

Registro transparente de limitaciones técnicas residuales, supuestos operativos y mejoras postergadas fuera del alcance de la Etapa 1. Ninguno de estos puntos se oculta ni se considera resuelto implícitamente.

---

## 1. Reconciliación de solo lectura y verificación criptográfica de `firma_operacion`

- **Limitación actual:** en `_verificarCorrespondenciaVentaReconciliada` (`ventas.js`), la consulta `SELECT` de solo lectura verifica formato y presencia de `firma_operacion` (MD5 de 32 caracteres hexadecimales), pertenencia de entorno y usuario, `clave_idempotencia`, `origen`, `forma_pago`, consistencia monetaria exacta en centavos enteros entre cabecera y detalles y correspondencia multiconjunto 1-a-1 de `(producto_id, variante, cantidad)`. Sin embargo, el navegador **no puede recalcular con garantía 100 % idéntica** el `md5(jsonb_build_object(...)::TEXT)` de PostgreSQL, por lo que `SELECT` no equivale a una comprobación criptográfica de igualdad de firma.
- **Mitigación actual:** el botón manual «Reintentar con misma clave» (`#btn-pos-reintentar`) invoca `fn_registrar_venta_pos` con el payload inmutable guardado, donde PostgreSQL sí compara `v_venta_existente.firma_operacion = v_firma_operacion` (con efecto secundario de inserción si la fila no existiera).
- **Mejora postergada (propuesta opcional para iteración futura autorizada):** incorporar una RPC dedicada de solo lectura `public.fn_reconciliar_venta_pos(p_clave_idempotencia TEXT, p_origen TEXT, p_forma_pago TEXT, p_items JSONB) RETURNS JSONB` (`SECURITY DEFINER`, `SET search_path = ''`, sin `INSERT`) que calcule `v_firma_operacion` con el mismo motor PostgreSQL y devuelva `{ encontrada, firma_coincide, venta_id, total, forma_pago }`.

## 2. Almacenamiento textual de variantes en `detalle_ventas`

- **Limitación actual:** `public.detalle_ventas` almacena el nombre textual `variante` y no `variante_id` (UUID). Si un administrador renombra una variante en el catálogo exactamente entre el registro de una venta cuya respuesta se perdió y la reconciliación posterior por `SELECT`, la comparación textual por nombre puede detectar una discrepancia y retener la operación para revisión manual.
- **Mejora postergada:** agregar `variante_id UUID` opcional en `detalle_ventas` o apoyarse en `fn_reconciliar_venta_pos` en una etapa posterior.

## 3. Seguridad de permisos y RLS en `pedidos` y `detalle_pedidos` (fuera de alcance Etapa 1)

- **Hallazgo documentado en Fase 2:** durante la verificación SQL de seguridad se observó que `DELETE` directo sobre `public.pedidos` y `PATCH`/`DELETE` directo sobre `public.detalle_pedidos` como `admin` devuelven HTTP `200 []` (sin afectar filas por ausencia de política permisiva, pero sin `REVOKE` explícito equivalente al de `ventas`), mientras `PATCH` en `pedidos` devuelve `403`.
- **Mejora postergada:** auditar y endurecer explícitamente privilegios `REVOKE`/`GRANT` y políticas RLS sobre `pedidos` y `detalle_pedidos` en una etapa posterior autorizada.

## 4. Alcance de Web Locks API y disciplina de origen único (`http://127.0.0.1:5500`)

- **Limitación inherente de navegador:** Web Locks API coordina pestañas/ventanas que comparten el mismo origen y el mismo perfil de navegador. No provee exclusión mutua entre dos computadoras o dos perfiles distintos del navegador (donde la protección definitiva recae en `UNIQUE(clave_idempotencia)` y `firma_operacion` en PostgreSQL).
- **Restricción operativa:** abrir el proyecto en `http://localhost:5500` y `http://127.0.0.1:5500` crea dos orígenes separados con `localStorage` y Web Locks independientes; abrir por `file:///` o IP LAN (`http://192.168.x.x:5500`) desactiva `window.isSecureContext` y dispara el bloqueo fail-closed.

## 5. Caché HTTP estática sin versionado de assets

- **Limitación actual:** al no existir bundler ni paso de compilación, los archivos HTML enlazan `js/env.js`, `js/supabase-client.js`, `js/auth.js`, `js/ventas-service.js` y `ventas.js` sin hash en el nombre de archivo.
- **Mitigación operativa:** cerrar todas las pestañas de `http://127.0.0.1:5500` antes de cambiar `js/env.js` o actualizar archivos, recargar con `Ctrl+Shift+R`, comprobar el indicador visual (`#dm-indicador-entorno`) y **nunca** borrar «Cookies y otros datos de sitios» ni `localStorage`.

## 6. Limitaciones de portabilidad en pruebas locales

- **Symlinks de archivo en Windows sin privilegios elevados:** en Windows 10 Home sin Modo Desarrollador ni privilegio `SeCreateSymbolicLinkPrivilege`, la subprueba `10b` de `tests/seguridad/prepare-supabase-workdir-21.test.mjs` devuelve `EPERM` al crear el fixture y se reporta honestamente como `NO EJECUTADA` (la lógica `lstat.isSymbolicLink()` queda cubierta por directory junctions NTFS `#08`/`#09` y archivos enlazados por hard links NTFS `#10`; en Linux/macOS se ejecuta completa).
- **Dependencias del entorno para baterías de navegador y SQL:**
  - Las pruebas de navegador requieren Google Chrome o Chromium con Chrome DevTools Protocol (autodetectado en rutas estándar de Windows/Linux/macOS o configurable mediante `CHROME_PATH`).
  - Las pruebas que consultan PostgreSQL local usan `docker exec` sobre el contenedor `supabase_db_dmonster-local` (nativo en Linux/macOS/Docker Desktop o mediante WSL2 configurable con `WSL_DISTRO`, por defecto autodetectado/`Ubuntu-24.04` en Windows cuando `docker` nativo no está en `PATH`).
- **Flag `--local` en Supabase CLI:** aceptado en Supabase CLI `3.4.0` con aviso informativo de retiro futuro en CLI v4 (donde local es el destino por defecto). Revisar cuando se actualice a Supabase CLI v4.

---

## 7. Hallazgos de consolidación, selector de entorno y control de versiones (registrados en Fase 5B)

1. **Metadatos remotos preexistentes rastreados en Git (`supabase/.temp/`):**
   - Los archivos `supabase/.temp/linked-project.json`, `supabase/.temp/pooler-url` y `supabase/.temp/project-ref` ya se encontraban rastreados en el índice de Git desde un commit previo a la Etapa 1 (contienen el `project_ref` público y la URL de pooler, sin contraseña). Aunque `.gitignore` ya excluye `supabase/.temp/`, Git no des-rastrea archivos previamente versionados.
   - **Acción diferida:** su retirada del índice mediante `git rm --cached -r supabase/.temp/` se ejecutará **únicamente cuando el usuario autorice preparar el commit**, sin modificar el índice de Git antes de ese momento.
2. **Garantía de recuperación en `scripts/switch-env.mjs` ante fallos posteriores a `renameSync`:**
   - El selector valida el perfil y verifica el archivo temporal por SHA-256 antes de sustituir `js/env.js` con `renameSync`, conservando intacto el `js/env.js` anterior ante cualquier fallo previo o durante el reemplazo. Sin embargo, si ocurre un fallo de E/S o verificación **posterior a `renameSync`** (por ejemplo, falla al releer el archivo ya promovido), el script informa del error pero **no garantiza restaurar automáticamente** la configuración previa de `js/env.js`.
3. **Alcance de la validación sintáctica de `SUPABASE_PUBLISHABLE_KEY`:**
   - Tanto `scripts/switch-env.mjs` como `js/supabase-client.js` rechazan claves vacías, marcadores `REEMPLAZAR`, claves `sb_secret_*` y JWTs `service_role`. No obstante, la validación sintáctica local (sin llamadas de red) **no garantiza que la clave pública sea válida, esté activa o pertenezca realmente al proyecto de Supabase configurado**; ello solo se confirma al interactuar con la API del entorno correspondiente.
4. **Revisión manual obligatoria del carrito conservado tras confirmar una venta previa:**
   - Tras el endurecimiento de identidad del carrito (`carritoPOSId`, `carritoPOSRevision` y comprobación 1-a-1 de ítems), si se confirma una venta anterior mientras el carrito actual fue modificado o contiene ítems distintos, `ventas.js` conserva intacto el carrito actual y muestra un aviso. El cajero debe **revisar manualmente los productos del carrito conservado antes de ejecutar un nuevo cobro** para evitar duplicaciones comerciales involuntarias.
5. **Reejecución íntegra pendiente desde las nuevas rutas consolidadas en `tests/`:**
   - Las pruebas SQL (`tests/sql/pos-rpc-y-rls-40.test.mjs`) y de navegador (`tests/navegador/*.test.mjs`) consolidadas en el repositorio preservan intactos los criterios y los resultados funcionales históricos obtenidos en las Fases 2–5A, y fueron verificadas estáticamente (`node --check` 8/8 y bloqueo pre-flight de URLs remotas 5/5) junto con la reejecución completa de las baterías offline de seguridad (`prepare-supabase-workdir-21` y `switch-env-14`). Sin embargo, **todavía no se han reejecutado íntegramente las suites SQL y de navegador contra Supabase local desde sus nuevas rutas en `tests/`** (pendiente cuando se vuelva a iniciar el entorno local).
