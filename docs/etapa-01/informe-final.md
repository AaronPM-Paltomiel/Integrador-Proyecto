# Informe Final Consolidado — Etapa 1 de D'Monster (Métodos de Pago POS, Idempotencia y Aislamiento)

> **Estado oficial de la Etapa 1:**
> - **Desarrollo, correcciones y verificación en entorno local aislado:** **CONCLUIDO** (Fases 1, 2, 3, 4, 5A y ajustes finales verificados).
> - **Instalación SQL de Migración 08 en producción (Supabase Cloud):** **APLICADA MANUALMENTE Y VERIFICADA CONFORME** (auditoría previa aprobada, Migración 08 ejecutada y verificación posterior reportada con `0` anomalías contables).
> - **Activación del frontend en producción y verificación operativa sin ventas ficticias:** **ACTIVADO Y VERIFICADO 12/12** (`js/env.js` verificado directamente en estado `PRODUCCION` hacia `xzlqxfzapwhwmzbxjtsa`; verificación operativa manual 12/12 reportada por el usuario).
> - **Primera venta comercial real en producción:** **PENDIENTE DE VALIDACIÓN ORGÁNICA** (no se han realizado ni deben realizarse ventas ficticias; no se declara validada).
> - **Control de versiones (commit y push):** **PENDIENTES DE AUTORIZACIÓN EXPRESA** (auditoría final pre-commit y plan preparados en `docs/etapa-01/`).
> - **Cierre de Etapa 1:** **NO CERRADA.**

---

## 1. Arquitectura consolidada y portabilidad

- **Frontend:** servido localmente en `http://127.0.0.1:5500/Index.html` (contexto seguro W3C `window.isSecureContext === true`, sin hosting público ni pipeline CI/CD).
- **Dos entornos independientes de Supabase:**
  - **Desarrollo y pruebas:** Supabase local sobre Docker Engine + WSL2 (`http://127.0.0.1:54321`, `PROYECTO_ID: 'dmonster-local'`), perfil mínimo de 5 contenedores (`postgres` 17, `kong`, `gotrue`, `postgrest`, `storage-api`), excluyendo `studio,postgres-meta,logflare,vector,edge-runtime,imgproxy,mailpit,supavisor,realtime`.
  - **Producción:** proyecto remoto existente de Supabase Cloud (`https://<project_ref>.supabase.co`, `PROYECTO_ID: '<project_ref>'`).
- **Portabilidad garantizada:** ningún archivo funcional ni script del repositorio contiene rutas absolutas dependientes de `E:`, `C:` ni nombres de usuario. Todas las herramientas resuelven rutas desde la raíz del proyecto o variables/parámetros (`--workdir`, `SUPABASE_WORKDIR`).

---

## 2. Resumen técnico por fases ejecutadas en entorno local

### Fase 1 — Entorno local aislado y reconstrucción desde cero
- Creación de `supabase/config.toml` (`project_id = "dmonster-local"`, PostgreSQL 17, `[local_smtp]`), `supabase/migrations/20261029_00_baseline_esquema_inicial.sql` (exclusivo local), `supabase/seed.sql` (bucket `productos`, 4 categorías, 32 productos, 12 variantes) y `scripts/seed-auth-local.mjs` (creación idempotente de 6 usuarios de prueba vía Auth Admin API con guardia estricta loopback).
- Creación de `scripts/prepare-supabase-workdir.mjs` para resolver de forma determinista la colisión de prefijos `20261030_00..06` en Supabase CLI `3.4.0` sin renombrar las migraciones originales del repositorio.

### Fase 2 — Corrección SQL de `fn_registrar_venta_pos` (Migración 08)
- Creación de `supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql`, partiendo de la definición exacta de producción (Migración 07) y corrigiendo exclusivamente el defecto `SELECT INTO` mediante un `RECORD` dedicado (`v_venta_existente`) en el paso 7 y en `WHEN unique_violation`, evitando sobrescribir `v_total` y `v_forma_pago` con `NULL` cuando no existe una venta previa.
- Validada con **40/40 pruebas SQL** y **15 rondas concurrentes** sobre PostgreSQL 17 real (0 claves duplicadas, 0 ventas parciales, 0 detalles huérfanos, 0 descuadres monetarios).

### Fase 3 — Aislamiento frontend fail-closed, idempotencia y recuperación
- `js/supabase-client.js`: política **fail-closed** (`window.dm.supabase = null` ante configuración ausente, inválida, con marcadores `REEMPLAZAR`, incoherente entre `ENTORNO`/`PROYECTO_ID`/`SUPABASE_URL`, o ante claves `sb_secret_*` / JWT `service_role`), identificador canónico `envId` en Base64URL sin colisiones y aislamiento de sesión (`dm_auth_session_<envId>`).
- `js/auth.js`: caché de perfil en `sessionStorage` particionada por `envId` (`dm_perfil_<envId>`) y protección null-safe.
- `js/ventas-service.js`: preservación de metadatos reales (`httpStatus`, `pgCode`, `fuente`, `esTimeoutOAbort`) y eliminación del fallback `PGRST202`.
- `ventas.js`: exclusión mutua determinista con Web Locks API (`ifAvailable: true`, fail-closed), persistencia v2 (`dm_pos_op_v2::<envId>::<uid>`) con firma local SHA-256 y verificación *readback* previa a la RPC, migración segura en 2 pasos desde claves legacy, clasificación consciente del historial de intentos, reconciliación de solo lectura sobre `ventas` + `detalle_ventas` y manejo de `confirmada_pendiente_limpieza`.
- Inclusión de `<script src="js/env.js"></script>` en las 7 páginas conectadas a Supabase (`dashboard.html`, `gestionar-carta.html`, `historial.html`, `login.html`, `menu.html`, `pedidos.html`, `personal.html`) y plantillas versionadas `js/env.local.example.js` y `js/env.prod.example.js`.
- Validada con **49/49 escenarios en Chrome real (CDP)** y **0 solicitudes a `*.supabase.co`**.

### Fase 4 — Endurecimiento de infraestructura, auditoría de reconciliación y correcciones confirmadas
- **Endurecimiento de `scripts/prepare-supabase-workdir.mjs`:** resolución física `fs.realpathSync` + validación de ancestros, rechazo de symlinks/junctions/redirecciones y hard links (`nlink > 1` / `dev:ino`), separación física estricta respecto al repositorio, marcador verificable `.dmonster-workdir-marker.json` con autohash SHA-256, modos explícitos `--audit-only` y `--adopt`, planificación completa previa, protección contra borrado de `.sql` ajenos al manifiesto, detección ampliada de metadatos/URLs remotas y staging temporal + journal de recuperación. Validado con **20/21 `PASS`, 0 `FAIL`, 1 `NO EJECUTADA`** (symlink de archivo en Windows sin privilegios elevados `EPERM`, documentado en [`deuda-tecnica.md`](./deuda-tecnica.md)).
- **Corrección de cambios de precio y precisión monetaria (`ventas.js` y `js/ventas-service.js`):** aritmética exacta en centavos enteros (`parsearMontoACentavos`/`centavosAMonto`), eliminación del falso conflicto cuando el precio cambia en PostgreSQL antes del commit, detección exacta de discrepancias de 1 centavo (`0` centavos de tolerancia entre cabecera y suma de subtotales y en cada línea `precio_unitario * cantidad === subtotal`).
- **Corrección de validación de respuestas HTTP 200 (`ventas.js`):** `clasificarRespuestaVenta` valida lista blanca de claves, `exito === true`, UUID válido, `total` monetario válido, coincidencia exacta de `forma_pago === formaPagoEsperada` y unicidad en sesión; `_verificarRespuestaExitosaContraServidor` comprueba por consulta de solo lectura en `public.ventas` que `venta_id` pertenezca a `op.clave_idempotencia`, `usuarioId`, `op.origen`, `op.forma_pago` y `total` (dado que la RPC no devuelve `clave_idempotencia` ni `origen`).
- **Compatibilidad legacy endurecida:** bloqueo sin eliminación ante JSON no-objeto en claves legacy exactas o `default`.
- **Seguridad documental:** eliminación de `eval` en `docs/entorno-local.md` y uso explícito de `supabase db reset --local`.
- Validada con **18/18 pruebas específicas de Fase 4**, **49/49 regresión Fase 3** y **40/40 regresión SQL**.

### Fase 5A (Preparación local) y Ajustes Finales
- **Adopción segura de `E:\Desarrollo\supabase-workdir`:** auditoría `--audit-only` aprobada y `--adopt` ejecutado creando únicamente `.dmonster-workdir-marker.json` con **15/15 archivos previos verificados por SHA-256 sin alteraciones ni eliminaciones**.
- **Selector portable `scripts/switch-env.mjs`:** comandos `local`, `produccion --confirmar-produccion` y `status`, analizador léxico estricto de solo datos (sin `eval`, `Function` ni `import()` dinámico), escritura atómica con verificación readback/SHA-256, conservación del archivo previo ante error y cero exposición de credenciales. Validado con **14/14 pruebas de seguridad**.
- **Indicador visual discreto en `js/supabase-client.js`:** `#dm-indicador-entorno` con 3 estados (`MODO LOCAL` ámbar, `PRODUCCIÓN` verde, `CONFIGURACIÓN INVÁLIDA` rojo), presente automáticamente en las 7 páginas conectadas a Supabase (2 públicas + 5 internas) y ausente en las 3 páginas estáticas (`Index.html`, `Nosotros.html`, `contacto.html`), sin botón de cambio ni credenciales. Validado con **7/7 pruebas de navegador** (incluyendo bloqueo preventivo de tráfico remoto en etapa `Request`).
- **Ajustes finales previos a Supabase Cloud (`6/6 PASS`):**
  1. Consulta de permisos `PUBLIC` corregida con `aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner)))` (`grantee = 0`, `EXECUTE`) y validada en PostgreSQL 17 local.
  2. Protección dual de identidad del carrito durante operaciones asíncronas en `ventas.js`: bloqueo de edición durante `registrandoVentaPOS` + contador incremental `carritoPOSRevision` + comprobación 1-a-1 de ítems en `_finalizarVentaConfirmadaInterna` (evita pérdida de productos añadidos/modificados en respuesta demorada o tras respuesta perdida).
  3. Guarda estricta en `window.__dmPosAntesDeRpc` (único hook de pruebas del frontend) para que solo pueda ejecutarse cuando `entorno === 'local'`.
  4. Inicio previo condicional de Docker Engine incorporado al procedimiento de PowerShell en `docs/entorno-local.md`.

---

## 3. Matriz consolidada de verificación local

| Batería | Tipo predominante | Resultado histórico verificado | Script consolidado en repositorio |
| :--- | :--- | :---: | :--- |
| Pruebas SQL + 15 rondas concurrentes | `SQL` | **40/40 `PASS`** | `tests/sql/pos-rpc-y-rls-40.test.mjs` |
| Escenarios navegador Fase 3 | `INTEGRACION_NAVEGADOR` / `FALLO_INDUCIDO` | **49/49 `PASS`** | `tests/navegador/pos-e2e-49-escenarios.test.mjs` |
| Pruebas específicas Fase 4 (precios, HTTP 200, legacy, UI) | `E2E_UI` / `FALLO_INDUCIDO` / `INTEGRACION_NAVEGADOR` | **18/18 `PASS`** | `tests/navegador/pos-fase4-precios-coherencia-legacy-18.test.mjs` |
| Seguridad `prepare-supabase-workdir.mjs` | `SEGURIDAD_SCRIPT` | **20/21 `PASS`, 1 `NO EJECUTADA`** | `tests/seguridad/prepare-supabase-workdir-21.test.mjs` |
| Seguridad `switch-env.mjs` | `SEGURIDAD_SCRIPT` | **14/14 `PASS`** | `tests/seguridad/switch-env-14.test.mjs` |
| Indicador visual 3 estados, aislamiento y regresión dirigida | `E2E_UI` / `INTEGRACION_NAVEGADOR` / `SQL` | **7/7 `PASS`** | `tests/navegador/entorno-indicador-aislamiento.test.mjs` |
| Ajustes finales (aclexplode, carrito asíncrono, hook prod) | `SQL` / `FALLO_INDUCIDO` / `E2E_UI` | **6/6 `PASS`** | `tests/navegador/carrito-asincrono-y-hooks-6.test.mjs` |

- **Integridad contable local verificada:** `0` claves duplicadas, `0` detalles huérfanos, `0` ventas sin detalle, `0` valores `NULL` anómalos, `0` descuadres cabecera-detalle y línea por línea.
- **Aislamiento de red verificado:** `0` respuestas o solicitudes efectivas a producción (`*.supabase.co`).

---

## 4. Fase 5B — Despliegue SQL verificado en Supabase Cloud y preparación del frontend

### 4.1 Instalación SQL en Supabase Cloud (VERIFICADA CONFORME)
- La auditoría previa de solo lectura sobre Supabase Cloud (`docs/etapa-01/auditoria_pre_migracion_08.sql`) fue ejecutada manualmente y **aprobada**.
- La Migración 08 (`supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql`) fue **aplicada manualmente** desde el SQL Editor de Supabase Cloud con resultado exitoso.
- La verificación de solo lectura posterior confirmó:
  - Una única firma `public.fn_registrar_venta_pos(text,jsonb,text,text)` (sin sobrecargas).
  - `SECURITY DEFINER` habilitado y `search_path` vacío (`""`).
  - Dos consultas `INTO v_venta_existente` y defecto `SELECT INTO` corregido.
  - `PUBLIC` (verificado mediante `aclexplode`, `grantee = 0`) y `anon` sin permiso `EXECUTE`; `authenticated` y `service_role` con `EXECUTE`.
  - Cambio de hash verificado: MD5 anterior `d2bf677201648ad62c9e3b5e29b982dc` → MD5 posterior `e4fd3c0eae563b9a6890bff2f9bd1d74`.
  - Las 9 funciones adicionales auditadas preservadas sin alteraciones; columnas, restricciones e índices de `ventas` y `detalle_ventas` sin cambios detectados.
  - Estado contable íntegro con **0 anomalías**: `16` ventas, `19` detalles de ventas e importe histórico total de **S/ 259.00** (`5` ventas en efectivo por **S/ 83.00**, `1` venta Yape por **S/ 25.00** y `10` ventas históricas sin método de pago por **S/ 151.00**).

### 4.2 Activación del frontend en producción y verificación operativa manual (12/12)
- **Comprobación realizada directamente en repositorio/entorno local:**
  - `node scripts/switch-env.mjs status` confirma `js/env.js` activo en **`PRODUCCION`** (`Valido: SI`, `Proyecto ID: xzlqxfzapwhwmzbxjtsa`, `Supabase URL: https://xzlqxfzapwhwmzbxjtsa.supabase.co`), mientras `js/env.js`, `js/env.local.js` y `js/env.prod.js` permanecen excluidos de Git (`.gitignore`) y no rastreados.
  - Supabase local, Docker y WSL2 permanecen detenidos.
- **Verificación operativa manual en producción reportada por el usuario (`12/12` satisfactorias en `http://127.0.0.1:5500`):**
  1. Indicador verde de `PRODUCCIÓN`.
  2. Inicio de sesión exitoso.
  3. Dashboard disponible.
  4. Productos y variantes cargados.
  5. Cuatro métodos de pago disponibles: Efectivo, Tarjeta, Yape y Plin.
  6. Historial de ventas operativo.
  7. Filtros por método de pago operativos.
  8. Gestión de carta operativa.
  9. Gestión de personal operativa.
  10. Módulo de pedidos operativo.
  11. Menú público con productos e imágenes operativos.
  12. Ausencia de operaciones pendientes en el perfil comprobado.
- **Pendiente de validación real:** la **primera venta comercial real en producción** continúa pendiente de observación orgánica (prohibido realizar ventas ficticias; no se declara validada).

---

## 5. Próximos pasos requeridos para cerrar la Etapa 1

1. Revisar la auditoría final pre-commit ([`auditoria-final-pre-commit.md`](./auditoria-final-pre-commit.md)) y el plan de commit/push ([`plan-commit-push.md`](./plan-commit-push.md)).
2. Tras autorización expresa del usuario: restaurar la versión exacta auditada de `20261201_08_fix_fn_registrar_venta_pos_select_into.sql` (6 líneas de comentarios eliminadas accidentalmente), retirar del índice los 9 archivos rastreados de `supabase/.temp/` (`git rm --cached`), ejecutar el staging explícito, commit y `git push origin main`.
3. Observar y validar orgánicamente la **primera venta comercial real** en producción (registro íntegro en `ventas`/`detalle_ventas` y limpieza de `localStorage`).
4. Solo tras completar los puntos anteriores y recibir aprobación del usuario se podrá declarar formalmente cerrada la Etapa 1.
