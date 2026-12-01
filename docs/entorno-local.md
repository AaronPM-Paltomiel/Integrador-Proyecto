# Entorno Local Aislado de Supabase — D'Monster

Guía técnica portable para levantar, reconstruir y probar el backend local de **D'Monster** en cualquier computadora y unidad de almacenamiento, sin rutas absolutas ni conexión a Supabase de producción.

## 1. Requisitos previos
- **Docker Engine** o **Docker Desktop** operativo sin `sudo`.
- **Supabase CLI v3.x** (validado en `3.4.0`).
- **Node.js** (v18+ recomendado, con `fetch` nativo y módulos ES).

## 2. Perfil mínimo de contenedores (Etapa 1)
Para equipos con memoria ajustada (por ejemplo, WSL limitado a 2 GB de RAM), se utiliza el perfil mínimo de **5 contenedores**:
- `postgres` (PostgreSQL 17)
- `kong` (API Gateway en `http://127.0.0.1:54321`)
- `gotrue` (Auth)
- `postgrest` (REST y RPC)
- `storage-api` (Storage para bucket `productos`)

Contenedores excluidos en Etapa 1:
`studio,postgres-meta,logflare,vector,edge-runtime,imgproxy,mailpit,supavisor,realtime`

> **Importante:** Nunca utilizar `--ignore-health-check`. Si un servicio imprescindible falla su verificación de salud, debe diagnosticarse y corregirse.

## 3. Aislamiento frente a producción y resolución de colisión de versiones
- `supabase/.temp/` está excluido en `.gitignore` y nunca debe copiarse al entorno local ni utilizarse con comandos remotos.
- En Supabase CLI 3.4.0, las migraciones históricas `20261030_00_...` a `20261030_06_...` comparten el prefijo `20261030` antes del primer guion bajo (`_`), lo que provocaría colisión en `supabase_migrations.schema_migrations(version)` si se aplican directamente con sus nombres originales.
- Para preservar intacto el historial de migraciones del repositorio **y** aislar la ejecución respecto a cualquier enlace previo, se utiliza el script portable **`scripts/prepare-supabase-workdir.mjs`**, el cual:
  - Acepta cualquier ruta externa mediante `--workdir <ruta_aislada>` o la variable `SUPABASE_WORKDIR`.
  - Bloquea la ejecución si `--workdir` apunta dentro del repositorio o contiene metadatos de enlace remoto (`linked-project.json`, `project-ref`, `pooler-url`).
  - Copia `config.toml`, `seed.sql` y todas las migraciones (incluida la migración `08`) sin alterar su contenido SQL.
  - Genera prefijos numéricos deterministas únicos (`YYYYMMDD_NN_nombre.sql` $\rightarrow$ `YYYYMMDDNN_nombre.sql`), detecta colisiones, valida el orden cronológico y verifica la integridad de cada copia con **SHA-256**.
  - Registra el mapeo exacto en `<workdir>/supabase/migrations-mapping.json`.

### Mapeo determinista de migraciones (repositorio $\rightarrow$ workdir local)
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

> **Nota sobre producción:** `20261029_00_baseline_esquema_inicial.sql` es exclusivo para reconstrucción local desde cero y **no** debe aplicarse en producción. Tampoco se debe alterar el historial de migraciones de producción por la normalización local de nombres.

## 4. Procedimiento reproducible en cualquier computadora

En Supabase CLI 3.4.0, `supabase start`, `supabase status`, `supabase stop`, `supabase migration up` y `supabase db reset` operan **localmente por defecto** (el acceso remoto exige explícitamente `--remote`). **Nunca ejecutar `supabase link`, `supabase db push` ni `--remote`.**

```bash
# 1. Definir una ruta aislada fuera del repositorio (en cualquier unidad/carpeta disponible)
export SUPABASE_WORKDIR="/ruta/local/dmonster-supabase-workdir"

# 2. Preparar y sincronizar el workdir aislado (con verificacion SHA-256 y sin .temp remoto)
node scripts/prepare-supabase-workdir.mjs --workdir "$SUPABASE_WORKDIR"

# 3. Iniciar stack minimo local (5 contenedores, sin --ignore-health-check)
supabase start --workdir "$SUPABASE_WORKDIR" \
  --exclude studio,postgres-meta,logflare,vector,edge-runtime,imgproxy,mailpit,supavisor,realtime

# 4. Verificar URLs locales (debe responder http://127.0.0.1:54321)
supabase status --workdir "$SUPABASE_WORKDIR"

# 5a. Aplicar migraciones nuevas de forma incremental sobre el estado existente
supabase migration up --workdir "$SUPABASE_WORKDIR"

# 5b. O reconstruir la base de datos local completa desde cero (baseline + 00..08 + seed.sql)
supabase db reset --workdir "$SUPABASE_WORKDIR"

# 6. Crear/verificar los 6 usuarios locales via Supabase Auth Admin API (nunca INSERT en auth.users)
eval "$(supabase status --workdir "$SUPABASE_WORKDIR" -o env)"
SUPABASE_URL="$API_URL" \
SUPABASE_ANON_KEY="$ANON_KEY" \
SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" \
node scripts/seed-auth-local.mjs

# 7. Detener el stack al terminar (conserva volumenes y datos locales)
supabase stop --workdir "$SUPABASE_WORKDIR"
```

## 5. Usuarios de prueba locales
Creados de forma idempotente por `scripts/seed-auth-local.mjs`:
- `admin@dmonster.local` (`admin`, turno `manana`)
- `supervisor@dmonster.local` (`supervisor`, turno `manana`)
- `cajero1@dmonster.local` (`cajero`, turno `manana`)
- `cajero2@dmonster.local` (`cajero`, turno `tarde`)
- `cocina@dmonster.local` (`cocina`, turno `manana`)
- `cliente@dmonster.local` (`cliente`, turno `manana`)
