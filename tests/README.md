# Baterías Reproducibles de Pruebas Locales — D'Monster (Etapa 1)

Guía de ejecución, clasificación y reglas de seguridad para las pruebas automatizadas consolidadas dentro del repositorio. Todas las baterías operan **exclusivamente sobre entorno local** y bloquean conexiones remotas a Supabase Cloud antes de iniciar cualquier operación.

---

## 1. Estructura de pruebas

```text
tests/
├── README.md
├── _lib/
│   └── entorno-pruebas.mjs                                  # Guardias anti-remoto, rutas portables, Chrome y Docker/WSL
├── seguridad/
│   ├── prepare-supabase-workdir-21.test.mjs                 # 20+1 pruebas de seguridad del workdir aislado
│   └── switch-env-14.test.mjs                               # 14 pruebas de seguridad del selector de entorno
├── sql/
│   └── pos-rpc-y-rls-40.test.mjs                            # 40 pruebas SQL + 15 rondas concurrentes (Migración 08 y RLS)
└── navegador/
    ├── pos-e2e-49-escenarios.test.mjs                       # 49 escenarios completos de navegador (Fase 3)
    ├── pos-fase4-precios-coherencia-legacy-18.test.mjs      # 18 pruebas: precios, centavos, HTTP 200, legacy y UI (Fase 4)
    ├── entorno-indicador-aislamiento.test.mjs               # Indicador visual 3 estados, aislamiento sesiones/op y R-01..R-05
    └── carrito-asincrono-y-hooks-6.test.mjs                 # 6 ajustes finales: aclexplode PUBLIC, carrito asíncrono y hook local
```

> **Salidas generadas:** los archivos JSON de resultados se escriben por defecto en `tests/.results/` y las capturas PNG en `tests/capturas/` (ambas carpetas excluidas en `.gitignore`). Pueden redirigirse mediante `TEST_RESULTS_DIR` y `TEST_SCREENSHOTS_DIR`.

---

## 2. Clasificación rigurosa de tipos de prueba

1. **Pruebas E2E de interfaz (`E2E_UI`):** interacción real con formularios y botones DOM (`#form-login`, `#btn-agregar-carrito`, `#btn-vender-todo`, `#btn-pos-comprobar`, `#btn-pos-reintentar`, páginas públicas `menu.html` y `pedidos.html`, capturas del indicador `#dm-indicador-entorno`).
2. **Pruebas de integración en navegador (`INTEGRACION_NAVEGADOR`):** ejecución en Chrome real contra Supabase local validando Web Locks API, persistencia v2 en `localStorage`, firma SHA-256, aislamiento de sesiones por `envId`, migración legacy y bloqueo fail-closed.
3. **Pruebas con fallos inducidos (`FALLO_INDUCIDO`):** interceptación CDP (`Fetch.enable`) para simular pérdidas de respuesta tras commit, HTTP 504, HTTP 200 incoherentes, respuestas demoradas, `QuotaExceededError` y fallos de eliminación en `Storage`.
4. **Pruebas SQL (`SQL`):** llamadas reales HTTP/PostgREST y consultas `psql` sobre PostgreSQL 17 local validando `fn_registrar_venta_pos`, idempotencia concurrente, RLS, privilegios (`aclexplode` para `PUBLIC` y `has_function_privilege`), validez de índices e integridad contable.
5. **Pruebas de seguridad de scripts (`SEGURIDAD_SCRIPT`):** validación en directorios temporales (`os.tmpdir()`) con archivos ficticios contra symlinks, junctions, hard links, marcadores corruptos, metadatos remotos, inyección de código arbitrario y fallos de escritura.

---

## 3. Requisitos, dependencias y entorno permitido

- **Entorno permitido:** **ÚNICAMENTE Supabase local (`http://127.0.0.1:54321` o `http://localhost:54321`)** con `js/env.js` en `MODO LOCAL`.
  - Toda prueba de `tests/sql/` y `tests/navegador/` valida `assertLocalSupabaseUrl` y `assertLocalActiveEnvFile` antes de ejecutarse y rechaza cualquier URL `https://` o `*.supabase.co`.
  - Ninguna prueba de `tests/` utiliza `service_role` (solo `scripts/seed-auth-local.mjs` emplea `service_role` local para sembrar los 6 usuarios de prueba).
- **Dependencias mínimas verificadas (cero paquetes npm):**
  - Node.js `v22+` con `fetch` y `WebSocket` nativos (verificado en `v26.13.0`).
  - Para `tests/sql/` y `tests/navegador/`: Docker Engine + Supabase CLI `3.4.0` (stack mínimo de 5 contenedores) + usuarios sembrados con `scripts/seed-auth-local.mjs`.
  - Para `tests/navegador/`: Google Chrome o Chromium compatible con CDP (autodetectado o definido en `CHROME_PATH`).
  - Variables opcionales portables: `CHROME_PATH`, `WSL_DISTRO` (en Windows con Docker dentro de WSL2, por defecto `Ubuntu-24.04`), `PSQL_CONTAINER` (por defecto `supabase_db_dmonster-local`), `LOCAL_TEST_PASSWORD` (por defecto `DMonsterLocal2026!`), `TEST_RESULTS_DIR`, `TEST_SCREENSHOTS_DIR`.

---

## 4. Clasificación de impacto sobre la base de datos local

> **Regla obligatoria:** ningún script de `tests/` ejecuta automáticamente `supabase db reset`. Cuando una batería requiere base limpia, el operador debe decidir y ejecutar manualmente `supabase db reset --local --workdir "$SUPABASE_WORKDIR"` + `node scripts/seed-auth-local.mjs`.

| Script | ¿Requiere Supabase local? | Impacto en base local | ¿Requiere BD recién reseteada? |
| :--- | :---: | :--- | :---: |
| `tests/seguridad/prepare-supabase-workdir-21.test.mjs` | **NO** | **No destructiva** (solo `os.tmpdir()`) | No |
| `tests/seguridad/switch-env-14.test.mjs` | **NO** | **No destructiva** (solo `os.tmpdir()` + lectura de `status`) | No |
| `tests/navegador/entorno-indicador-aislamiento.test.mjs` | Sí (5 contenedores) | **No destructiva** (inserta 1 venta de regresión POS) | No |
| `tests/navegador/carrito-asincrono-y-hooks-6.test.mjs` | Sí (5 contenedores) | **No destructiva** (inserta 5 ventas controladas; usa deltas relativos) | No |
| `tests/navegador/pos-fase4-precios-coherencia-legacy-18.test.mjs` | Sí (5 contenedores) | **Modifica temporalmente y restaura precios** en `finally` + inserta ventas (deltas relativos) | No |
| `tests/navegador/pos-e2e-49-escenarios.test.mjs` | Sí (5 contenedores) | **Inserta ventas/pedido y revoca/restaura roles temporalmente** | **Sí** (`#13` y `#14` esperan 6 ventas iniciales exactas por S/ 127.00) |
| `tests/sql/pos-rpc-y-rls-40.test.mjs` | Sí (5 contenedores) | **Inserta ventas/pedido, prueba concurrencia y reejecuta Migración 08** | **Sí** (`#33` espera primer pedido `#0001`) |

---

## 5. Comandos exactos de ejecución

### 5.1 Pruebas de seguridad de scripts (offline, sin iniciar Docker ni Supabase)

```bash
node tests/seguridad/prepare-supabase-workdir-21.test.mjs
node tests/seguridad/switch-env-14.test.mjs
```

### 5.2 Pruebas SQL y de navegador (con stack mínimo local activo y `MODO LOCAL`)

Antes de ejecutar:
1. Iniciar el stack mínimo de 5 contenedores (`supabase start --workdir "$SUPABASE_WORKDIR" --exclude studio,postgres-meta,logflare,vector,edge-runtime,imgproxy,mailpit,supavisor,realtime`).
2. Asegurar `node scripts/switch-env.mjs local`.
3. Exportar `SUPABASE_URL` y `SUPABASE_ANON_KEY` locales sin usar `eval` (ver `docs/entorno-local.md`).
4. Si ejecutará las baterías que requieren base limpia (`pos-rpc-y-rls-40.test.mjs` o `pos-e2e-49-escenarios.test.mjs`), reconstruir previamente con `supabase db reset --local --workdir "$SUPABASE_WORKDIR"` y `node scripts/seed-auth-local.mjs`.

```bash
# 40 pruebas SQL + 15 rondas concurrentes (requiere BD local limpia)
SUPABASE_URL="http://127.0.0.1:54321" SUPABASE_ANON_KEY="<PUBLISHABLE_LOCAL>" \
node tests/sql/pos-rpc-y-rls-40.test.mjs

# 49 escenarios de navegador Fase 3 (requiere BD local limpia)
SUPABASE_URL="http://127.0.0.1:54321" SUPABASE_ANON_KEY="<PUBLISHABLE_LOCAL>" \
node tests/navegador/pos-e2e-49-escenarios.test.mjs

# 18 escenarios especificos Fase 4 (precios, centavos, HTTP 200, legacy, UI)
SUPABASE_URL="http://127.0.0.1:54321" SUPABASE_ANON_KEY="<PUBLISHABLE_LOCAL>" \
node tests/navegador/pos-fase4-precios-coherencia-legacy-18.test.mjs

# Indicador visual 3 estados, aislamiento y regresion dirigida Fase 5
node tests/navegador/entorno-indicador-aislamiento.test.mjs

# 6 ajustes finales (aclexplode PUBLIC, carrito asincrono, hook solo local)
node tests/navegador/carrito-asincrono-y-hooks-6.test.mjs
```

Al terminar, detener siempre Supabase local conservando volúmenes: `supabase stop --workdir "$SUPABASE_WORKDIR"`.

---

## 6. Resultados históricos verificados y limitaciones conocidas

- **Resultados históricos de Etapa 1 (entorno local):** `40/40 SQL`, `49/49 navegador Fase 3`, `18/18 Fase 4`, `20/21 PASS + 1 NO EJECUTADA workdir`, `14/14 switch-env`, `7/7 indicador/aislamiento Fase 5` y `6/6 ajustes finales` (`0 FAIL`, `0` solicitudes efectivas a producción).
- **Scripts previos NO incorporados a `tests/`:** los 5 scripts estáticos exploratorios iniciales previos a la metodología WSL/Docker (`test-etapa1.js`, `test-idempotencia-persistencia.js`, `test-integracion-etapa1.js`, `test-correcciones-finales-etapa1.js`, `test-sql-migration.js`) fueron superados por las baterías reales y se conservan únicamente en el archivo histórico de evidencias fuera del repositorio.
- **Limitaciones conocidas:** ver [`../docs/etapa-01/deuda-tecnica.md`](../docs/etapa-01/deuda-tecnica.md) (symlink de archivo `EPERM` en Windows 10 Home sin privilegios elevados, detección de Chrome/WSL y alcance de Web Locks).
