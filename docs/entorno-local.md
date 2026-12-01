# Entorno Local Aislado y Operación Dual — D'Monster

Guía técnica para operar el frontend local de **D'Monster** en `http://127.0.0.1:5500/Index.html` con dos entornos independientes de Supabase (**Desarrollo/pruebas local sobre Docker + WSL2** y **Producción en Supabase Cloud**), tanto en la computadora actual como de forma portable en cualquier otro equipo.

---

## 1. Requisitos previos y arquitectura

- **Frontend local:** servido en `http://127.0.0.1:5500/Index.html` (contexto seguro W3C `window.isSecureContext === true`, compatible con Web Locks API y Web Crypto API).
  - Usar siempre `http://127.0.0.1:5500` (no alternar con `http://localhost:5500` para no dividir `localStorage` ni Web Locks; nunca usar `file:///` ni IP LAN `http://192.168.x.x:5500`).
- **Para entorno local de desarrollo/pruebas:**
  - **Docker Engine** o **Docker Desktop** operativo sin `sudo`.
  - **Supabase CLI v3.x** (validado en `3.4.0`).
  - **Node.js** (v22+ recomendado; validado en `v26.13.0`, sin dependencias npm externas).
- **Para operación únicamente contra producción (Supabase Cloud):** no requiere Docker ni WSL2; solo un servidor HTTP estático en `127.0.0.1:5500` y `js/env.js` configurado con los datos públicos de producción.

---

## 2. Perfil mínimo de contenedores (Etapa 1)

Para equipos con memoria ajustada (WSL limitado a 2 GB RAM, 2 procesadores y 2 GB swap), se utiliza el perfil mínimo de **5 contenedores**:
- `postgres` (PostgreSQL 17)
- `kong` (API Gateway en `http://127.0.0.1:54321`)
- `gotrue` (Auth)
- `postgrest` (REST y RPC)
- `storage-api` (Storage para bucket `productos`)

Contenedores excluidos en Etapa 1:
`studio,postgres-meta,logflare,vector,edge-runtime,imgproxy,mailpit,supavisor,realtime`

> **Importante:** Nunca utilizar `--ignore-health-check` ni detener con `--no-backup`.

---

## 3. Aislamiento del workdir y mapeo determinista de migraciones

- `supabase/.temp/` está excluido en `.gitignore` y nunca debe copiarse al entorno local ni usarse con comandos remotos.
- El script portable y endurecido **`scripts/prepare-supabase-workdir.mjs`**:
  - Resuelve rutas físicas reales con `fs.realpathSync` e inspecciona ancestros (rechaza symlinks, directory junctions y redirecciones).
  - Exige separación física frente al repositorio (ni igual, ni dentro, ni ancestro, ni raíz) y rechaza archivos enlazados (symlinks o hard links `nlink > 1` / mismo `dev:ino`).
  - Valida el marcador de propiedad `.dmonster-workdir-marker.json` (con autohash SHA-256) antes de escribir o eliminar; rechaza directorios no vacíos sin marcador (ofrece `--audit-only` y `--adopt` sin borrar datos existentes).
  - Planifica todos los cambios antes de tocar el disco, protege archivos `.sql` ajenos a `migrations-mapping.json`, bloquea metadatos/configuraciones remotas (`.temp/*`, `.env*`, `*.supabase.co` en `config.toml`) y usa staging + SHA-256 + journal de recuperación ante interrupciones.
  - Normaliza de forma determinista `YYYYMMDD_NN_nombre.sql` $\rightarrow$ `YYYYMMDDNN_nombre.sql` sin alterar los archivos originales del repositorio.

| Archivo original (repositorio intacto) | Versión local CLI | Archivo en `--workdir` |
| :--- | :---: | :--- |
| `20261029_00_baseline_esquema_inicial.sql` | `2026102900` | `2026102900_baseline_esquema_inicial.sql` |
| `20261030_00_respaldo_seguro.sql` | `2026103000` | `2026103000_respaldo_seguro.sql` |
| `20261030_01_roles_laborales.sql` | `2026103001` | `2026103001_roles_laborales.sql` |
| `20261030_02_politicas_rls.sql` | `2026103002` | `2026103002_politicas_rls.sql` |
| `20261030_03_gestion_usuarios.sql` | `2026103003` | `2026103003_gestion_usuarios.sql` |
| `20261030_04_verificacion.sql` | `2026103004` | `2026103004_verificacion.sql` |
| `20261030_05_estados_preparacion_cocina.sql` | `2026103005` | `2026103005_estados_preparacion_cocina.sql` |
| `20261030_06_storage_y_gestion_carta.sql` | `2026103006` | `2026103006_storage_y_gestion_carta.sql` |
| `20261130_07_metodos_pago_pos.sql` | `2026113007` | `2026113007_metodos_pago_pos.sql` |
| `20261201_08_fix_fn_registrar_venta_pos_select_into.sql` | `2026120108` | `2026120108_fix_fn_registrar_venta_pos_select_into.sql` |

> **Nota sobre producción:** `20261029_00_baseline_esquema_inicial.sql` es exclusivo para reconstrucción local desde cero y **nunca** debe aplicarse en Supabase Cloud.

---

## 4. Comandos exactos para la computadora actual

Rutas vigentes en este equipo:
- Proyecto: `E:\OneDrive\Escritorio\Taller de Programacion Web`
- Workdir aislado de Supabase local (ya adoptado): `E:\Desarrollo\supabase-workdir` (en WSL2: `/mnt/e/Desarrollo/supabase-workdir`)

### 4.1 PowerShell (Windows — computadora actual)

```powershell
# Ubicarse en el proyecto
Set-Location "E:\OneDrive\Escritorio\Taller de Programacion Web"

# 1. Sincronizar workdir aislado (verifica marcador y SHA-256)
node scripts/prepare-supabase-workdir.mjs --workdir "E:\Desarrollo\supabase-workdir"

# 1b. Verificar si Docker Engine esta activo en WSL2 e iniciarlo si esta detenido
#     (en esta computadora el inicio automatico de docker, docker.socket y containerd esta deshabilitado;
#      se mantienen los limites vigentes de WSL: 2 GB RAM, 2 procesadores y 2 GB swap)
wsl -d Ubuntu-24.04 -- bash -lc "docker info >/dev/null 2>&1 || sudo service docker start"

# 2. Iniciar stack minimo local (5 contenedores) via WSL2
wsl -d Ubuntu-24.04 -- bash -lc "supabase start --workdir /mnt/e/Desarrollo/supabase-workdir --exclude studio,postgres-meta,logflare,vector,edge-runtime,imgproxy,mailpit,supavisor,realtime"

# 3. Ver estado de servicios locales (debe mostrar http://127.0.0.1:54321)
wsl -d Ubuntu-24.04 -- bash -lc "supabase status --workdir /mnt/e/Desarrollo/supabase-workdir"

# 4. Reconstruir base de datos local desde cero (solo cuando se necesite estado limpio)
wsl -d Ubuntu-24.04 -- bash -lc "supabase db reset --local --workdir /mnt/e/Desarrollo/supabase-workdir"

# 5. Sembrar/verificar los 6 usuarios locales sin usar eval (service_role solo en este script local)
$envLines = wsl -d Ubuntu-24.04 -- bash -lc "supabase status --workdir /mnt/e/Desarrollo/supabase-workdir -o env"
$envMap = @{}
foreach ($line in $envLines) {
    if ($line -match '^([A-Z0-9_]+)=(.*)$') { $envMap[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'") }
}
$env:SUPABASE_URL = $envMap['API_URL']
$env:SUPABASE_ANON_KEY = if ($envMap['PUBLISHABLE_KEY']) { $envMap['PUBLISHABLE_KEY'] } else { $envMap['ANON_KEY'] }
$env:SUPABASE_SERVICE_ROLE_KEY = if ($envMap['SECRET_KEY']) { $envMap['SECRET_KEY'] } else { $envMap['SERVICE_ROLE_KEY'] }
node scripts/seed-auth-local.mjs

# 6. Activar entorno local en el frontend y consultar estado sin exponer claves
node scripts/switch-env.mjs local
node scripts/switch-env.mjs status

# 7. Detener Supabase local conservando volumenes y datos
wsl -d Ubuntu-24.04 -- bash -lc "supabase stop --workdir /mnt/e/Desarrollo/supabase-workdir"
```

### 4.2 Ubuntu / WSL2 (computadora actual)

```bash
# Iniciar Docker si el servicio esta detenido (autoinicio deshabilitado)
sudo service docker start

# Iniciar stack minimo local (5 contenedores)
supabase start --workdir /mnt/e/Desarrollo/supabase-workdir \
  --exclude studio,postgres-meta,logflare,vector,edge-runtime,imgproxy,mailpit,supavisor,realtime

# Consultar estado y verificar contenedores activos
supabase status --workdir /mnt/e/Desarrollo/supabase-workdir
docker ps --format 'table {{.Names}}\t{{.Status}}'

# Aplicar migraciones incrementales o reconstruir desde cero
supabase migration up --workdir /mnt/e/Desarrollo/supabase-workdir
supabase db reset --local --workdir /mnt/e/Desarrollo/supabase-workdir

# Detener stack conservando volumenes (NUNCA usar --no-backup)
supabase stop --workdir /mnt/e/Desarrollo/supabase-workdir
```

---

## 5. Procedimiento portable en otras computadoras

Sin rutas dependientes de `E:`, `C:` ni nombres de usuario.

### 5.1 Modo A — Desarrollo y pruebas (con Docker + Supabase local)

En Supabase CLI 3.4.0, `supabase db reset --local` opera sobre el stack local y muestra un aviso informativo indicando que local es el destino por defecto en v3 y que `--local` será retirado en v4; se conserva explícito por seguridad defensiva. **Nunca ejecutar `supabase link`, `supabase db push` ni `--remote`.**

```bash
# 1. Definir una ruta aislada fuera del repositorio
export SUPABASE_WORKDIR="/ruta/local/dmonster-supabase-workdir"

# 2. Preparar y sincronizar el workdir aislado (con marcador verificable, staging y SHA-256)
#    Si reutiliza un workdir previo sin marcador, audite primero con --audit-only y adopte con --adopt.
node scripts/prepare-supabase-workdir.mjs --workdir "$SUPABASE_WORKDIR"

# 3. Iniciar stack minimo local (5 contenedores, sin --ignore-health-check)
supabase start --workdir "$SUPABASE_WORKDIR" \
  --exclude studio,postgres-meta,logflare,vector,edge-runtime,imgproxy,mailpit,supavisor,realtime

# 4. Reconstruir la base de datos local completa desde cero (baseline + 00..08 + seed.sql)
supabase db reset --local --workdir "$SUPABASE_WORKDIR"

# 5. Crear/verificar los 6 usuarios locales via Auth Admin API (lectura segura sin eval)
#    SERVICE_ROLE_KEY/SECRET_KEY se usa UNICAMENTE en este script local, nunca en el navegador.
API_URL=""; ANON_KEY=""; PUBLISHABLE_KEY=""; SERVICE_ROLE_KEY=""; SECRET_KEY=""
while IFS='=' read -r clave valor; do
  valor="${valor%$'\r'}"
  valor="${valor#\"}"; valor="${valor%\"}"
  valor="${valor#\'}"; valor="${valor%\'}"
  case "$clave" in
    API_URL) API_URL="$valor" ;;
    ANON_KEY) ANON_KEY="$valor" ;;
    PUBLISHABLE_KEY) PUBLISHABLE_KEY="$valor" ;;
    SERVICE_ROLE_KEY) SERVICE_ROLE_KEY="$valor" ;;
    SECRET_KEY) SECRET_KEY="$valor" ;;
  esac
done < <(supabase status --workdir "$SUPABASE_WORKDIR" -o env)

SUPABASE_URL="$API_URL" \
SUPABASE_ANON_KEY="${ANON_KEY:-$PUBLISHABLE_KEY}" \
SUPABASE_SERVICE_ROLE_KEY="${SERVICE_ROLE_KEY:-$SECRET_KEY}" \
node scripts/seed-auth-local.mjs

# 6. Preparar js/env.local.js (desde js/env.local.example.js) y activarlo
node scripts/switch-env.mjs local

# 7. Servir la raiz del proyecto en http://127.0.0.1:5500 y detener Supabase al terminar
supabase stop --workdir "$SUPABASE_WORKDIR"
```

### 5.2 Modo B — Operación solo contra Producción (Supabase Cloud, sin Docker ni WSL2)

1. Clonar o actualizar el repositorio en la rama autorizada.
2. Copiar `js/env.prod.example.js` hacia `js/env.prod.js` (ignorado por Git) y completar únicamente los 3 valores públicos del proyecto Supabase Cloud (`PROYECTO_ID`, `SUPABASE_URL: 'https://<ref>.supabase.co'`, `SUPABASE_PUBLISHABLE_KEY` pública).
3. Activar con confirmación expresa: `node scripts/switch-env.mjs produccion --confirmar-produccion`.
4. Servir el proyecto localmente en `http://127.0.0.1:5500` y abrir `http://127.0.0.1:5500/Index.html`.

---

## 6. Cambio seguro de entorno (`scripts/switch-env.mjs`) e indicador visual

### 6.1 Perfiles excluidos en `.gitignore` y plantillas versionadas

- **Versionados en Git (sin credenciales reales):** `js/env.local.example.js`, `js/env.prod.example.js`.
- **Ignorados por `.gitignore` (locales por equipo):** `js/env.js` (activo), `js/env.local.js` (perfil local), `js/env.prod.js` (perfil producción).

### 6.2 Comandos de `scripts/switch-env.mjs`

Funciona desde cualquier directorio de trabajo (resuelve la raíz del proyecto desde la ubicación del script), no usa `eval`/`Function`/`import()` dinámico, no imprime credenciales, no hace peticiones de red y no modifica Docker ni `localStorage`:

```bash
# Consultar entorno activo sin exponer claves
node scripts/switch-env.mjs status

# Activar entorno de desarrollo/pruebas local (desde js/env.local.js)
node scripts/switch-env.mjs local

# Activar entorno de produccion (desde js/env.prod.js; exige confirmacion expresa)
node scripts/switch-env.mjs produccion --confirmar-produccion
```

> **Limitación operativa importante:** `scripts/switch-env.mjs` opera únicamente sobre archivos en disco. **No puede cerrar pestañas abiertas del navegador ni inspeccionar operaciones pendientes en `localStorage`.**

### 6.3 Protocolo obligatorio al cambiar de entorno

1. Verificar en todos los perfiles/navegadores usados para el POS que no existan operaciones pendientes sin resolver en el entorno actual.
2. Cerrar **todas** las pestañas abiertas de `http://127.0.0.1:5500`.
3. Ejecutar `node scripts/switch-env.mjs local` o `node scripts/switch-env.mjs produccion --confirmar-produccion`.
4. Abrir `http://127.0.0.1:5500/login.html` con recarga sin caché (`Ctrl+Shift+R`).
5. Comprobar el **indicador visual** generado por `js/supabase-client.js` (presente en las 7 páginas conectadas a Supabase: `login.html`, `dashboard.html`, `historial.html`, `gestionar-carta.html`, `personal.html`, `menu.html`, `pedidos.html`):
   - **Ámbar (`MODO LOCAL · dmonster-local`):** configuración local válida (no confirma por sí sola conectividad de red activa).
   - **Verde (`PRODUCCIÓN · <proyectoId>`):** configuración de producción válida (no confirma conectividad de red activa).
   - **Rojo (`CONFIGURACIÓN INVÁLIDA`):** cliente bloqueado (*fail-closed*, `window.dm.supabase = null`).

---

## 7. Conservación de operaciones pendientes y caché del navegador

- Todas las sesiones (`dm_auth_session_<envId>`), cachés de perfil (`dm_perfil_<envId>`), operaciones POS pendientes (`dm_pos_op_v2::<envId>::<uid>`) y bloqueos Web Locks (`dm_pos_lock::<envId>::<uid>`) están particionados por `envId`, por lo que local y producción no se mezclan aunque compartan `http://127.0.0.1:5500`.
- **Al actualizar archivos o cambiar de entorno:**
  - Usar siempre `Ctrl+Shift+R` (o borrar **exclusivamente** «Archivos e imágenes en caché»).
  - **NUNCA** borrar «Cookies y otros datos de sitios» ni ejecutar `localStorage.clear()`, porque se perderían las operaciones pendientes retenidas de los cajeros.
  - Comprobar todos los perfiles de navegador donde opere el POS antes de actualizar o revertir.

---

## 8. Recuperación ante errores de configuración

Si el navegador muestra el indicador rojo **`CONFIGURACIÓN INVÁLIDA`** (política *fail-closed*, cero fallback automático a producción):

1. Ejecutar `node scripts/switch-env.mjs status` para leer el diagnóstico exacto sin exponer claves.
2. Revisar causas frecuentes:
   - `js/env.js` ausente o corrupto → activar nuevamente un perfil válido (`node scripts/switch-env.mjs local`).
   - Marcador `REEMPLAZAR` en `js/env.local.js` o `js/env.prod.js` → sustituir con valores reales del entorno correspondiente.
   - Clave privada (`sb_secret_*` o JWT `service_role`) detectada → reemplazar por la clave pública `Publishable`/`anon`.
   - Incoherencia entre `ENTORNO`, `PROYECTO_ID` y `SUPABASE_URL` → corregir el perfil; el script siempre conserva intacto el `js/env.js` previo cuando falla una validación.
   - Acceso por `file:///` o IP de red LAN (`http://192.168.x.x:5500`) → abrir exclusivamente en `http://127.0.0.1:5500`.
3. Tras corregir, cerrar pestañas previas y recargar `http://127.0.0.1:5500/login.html` con `Ctrl+Shift+R`.

---

## 9. Usuarios de prueba locales

Creados de forma idempotente por `scripts/seed-auth-local.mjs`:
- `admin@dmonster.local` (`admin`, turno `manana`)
- `supervisor@dmonster.local` (`supervisor`, turno `manana`)
- `cajero1@dmonster.local` (`cajero`, turno `manana`)
- `cajero2@dmonster.local` (`cajero`, turno `tarde`)
- `cocina@dmonster.local` (`cocina`, turno `manana`)
- `cliente@dmonster.local` (`cliente`, turno `manana`)

---

## 10. Documentación consolidada y pruebas reproducibles

- Informe consolidado de Etapa 1: [`docs/etapa-01/informe-final.md`](./etapa-01/informe-final.md)
- Plan de despliegue controlado a Supabase Cloud: [`docs/etapa-01/plan-despliegue.md`](./etapa-01/plan-despliegue.md)
- Deuda técnica y limitaciones conocidas: [`docs/etapa-01/deuda-tecnica.md`](./etapa-01/deuda-tecnica.md)
- Guía y baterías reproducibles de pruebas locales: [`tests/README.md`](../tests/README.md)
