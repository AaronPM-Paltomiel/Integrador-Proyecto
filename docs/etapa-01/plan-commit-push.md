# Plan de Commit y Push Controlado — Etapa 1 de D'Monster

> **Estado:** Propuesta preparada para revisión y autorización expresa del usuario.
> **NO se ha ejecutado todavía** ningún comando de restauración, `git add`, `git rm --cached`, `git commit` ni `git push`.
> **Estrategia:** staging explícito archivo por archivo (**prohibido `git add .`**).

---

## 1. Paso previo recomendado (antes del staging): restaurar versión exacta auditada de Migración 08

La única diferencia local en `supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql` son 6 líneas de comentarios eliminadas accidentalmente tras `BEGIN;`. Para restituir el SHA-256 exacto auditado (`BBCEABB16616FE2FB7F3987004F1C198C14FC55EEFEB35CC86BDBE2212091CBD`) conservando finales de línea **LF** (evitando conversión CRLF de `git checkout` en Windows):

```powershell
Set-Location "E:\OneDrive\Escritorio\Taller de Programacion Web"

Copy-Item -LiteralPath "E:\Desarrollo\supabase-workdir\supabase\migrations\2026120108_fix_fn_registrar_venta_pos_select_into.sql" `
          -Destination "E:\OneDrive\Escritorio\Taller de Programacion Web\supabase\migrations\20261201_08_fix_fn_registrar_venta_pos_select_into.sql" `
          -Force

# Confirmar SHA-256 exacto auditado:
# Esperado: BBCEABB16616FE2FB7F3987004F1C198C14FC55EEFEB35CC86BDBE2212091CBD
(Get-FileHash -LiteralPath "supabase\migrations\20261201_08_fix_fn_registrar_venta_pos_select_into.sql" -Algorithm SHA256).Hash
```

---

## 2. Lista exacta de archivos a INCLUIR en el commit

### 2.1 Archivos rastreados modificados (`14` archivos)

1. `.gitignore`
2. `dashboard.html`
3. `docs/entorno-local.md`
4. `gestionar-carta.html`
5. `historial.html`
6. `js/auth.js`
7. `js/supabase-client.js`
8. `js/ventas-service.js`
9. `login.html`
10. `menu.html`
11. `pedidos.html`
12. `personal.html`
13. `scripts/prepare-supabase-workdir.mjs`
14. `ventas.js`

*(Nota: tras el Paso 1, `supabase/migrations/20261201_08_fix_fn_registrar_venta_pos_select_into.sql` queda idéntica a `HEAD` y no necesita incluirse en el diff del commit).*

### 2.2 Archivos nuevos versionables (`18` archivos)

15. `docs/etapa-01/auditoria-final-pre-commit.md`
16. `docs/etapa-01/auditoria_pre_migracion_08.sql`
17. `docs/etapa-01/deuda-tecnica.md`
18. `docs/etapa-01/informe-final.md`
19. `docs/etapa-01/plan-commit-push.md`
20. `docs/etapa-01/plan-despliegue.md`
21. `js/env.local.example.js`
22. `js/env.prod.example.js`
23. `scripts/switch-env.mjs`
24. `tests/README.md`
25. `tests/_lib/entorno-pruebas.mjs`
26. `tests/navegador/carrito-asincrono-y-hooks-6.test.mjs`
27. `tests/navegador/entorno-indicador-aislamiento.test.mjs`
28. `tests/navegador/pos-e2e-49-escenarios.test.mjs`
29. `tests/navegador/pos-fase4-precios-coherencia-legacy-18.test.mjs`
30. `tests/seguridad/prepare-supabase-workdir-21.test.mjs`
31. `tests/seguridad/switch-env-14.test.mjs`
32. `tests/sql/pos-rpc-y-rls-40.test.mjs`

### 2.3 Retirada controlada del índice Git (`9` archivos de `supabase/.temp/`, conservando archivos físicos)

33. `supabase/.temp/cli-latest`
34. `supabase/.temp/gotrue-version`
35. `supabase/.temp/linked-project.json`
36. `supabase/.temp/pooler-url`
37. `supabase/.temp/postgres-version`
38. `supabase/.temp/project-ref`
39. `supabase/.temp/rest-version`
40. `supabase/.temp/storage-migration`
41. `supabase/.temp/storage-version`

---

## 3. Lista exacta de archivos que DEBEN PERMANECER EXCLUIDOS

- **`js/env.js`** — configuración activa actual de producción (ignorado por `.gitignore:2`).
- **`js/env.local.js`** — perfil de configuración local (ignorado por `.gitignore:3`).
- **`js/env.prod.js`** — perfil de configuración de producción (ignorado por `.gitignore:4`).
- **`docs/etapa-01/diff-final-etapa01.diff`** — entregable de revisión previa; **NO versionar en Git** para evitar autorreferencia, redundancia de tamaño (>700 KB) y duplicar las líneas `-` removidas de `js/supabase-client.js` dentro del árbol versionado. Tras su revisión, mover o archivar una copia en `E:\Desarrollo\evidencias\dmonster\etapa-01\`.
- **Archivos locales fuera del repositorio:** `E:\Desarrollo\supabase-workdir`, `E:\Desarrollo\backups`, `E:\Desarrollo\evidencias`, `E:\Desarrollo\WSL` y originales de Antigravity.

---

## 4. Comandos PowerShell de staging explícito y retirada de `supabase/.temp/`

> **No ejecutar hasta contar con autorización expresa.** No utilizar `git add .`.

```powershell
Set-Location "E:\OneDrive\Escritorio\Taller de Programacion Web"

# A. Staging explicito de los 14 archivos rastreados modificados
git add -- `
  ".gitignore" `
  "dashboard.html" `
  "docs/entorno-local.md" `
  "gestionar-carta.html" `
  "historial.html" `
  "js/auth.js" `
  "js/supabase-client.js" `
  "js/ventas-service.js" `
  "login.html" `
  "menu.html" `
  "pedidos.html" `
  "personal.html" `
  "scripts/prepare-supabase-workdir.mjs" `
  "ventas.js"

# B. Staging explicito de los 18 archivos nuevos versionables
git add -- `
  "docs/etapa-01/auditoria-final-pre-commit.md" `
  "docs/etapa-01/auditoria_pre_migracion_08.sql" `
  "docs/etapa-01/deuda-tecnica.md" `
  "docs/etapa-01/informe-final.md" `
  "docs/etapa-01/plan-commit-push.md" `
  "docs/etapa-01/plan-despliegue.md" `
  "js/env.local.example.js" `
  "js/env.prod.example.js" `
  "scripts/switch-env.mjs" `
  "tests/README.md" `
  "tests/_lib/entorno-pruebas.mjs" `
  "tests/navegador/carrito-asincrono-y-hooks-6.test.mjs" `
  "tests/navegador/entorno-indicador-aislamiento.test.mjs" `
  "tests/navegador/pos-e2e-49-escenarios.test.mjs" `
  "tests/navegador/pos-fase4-precios-coherencia-legacy-18.test.mjs" `
  "tests/seguridad/prepare-supabase-workdir-21.test.mjs" `
  "tests/seguridad/switch-env-14.test.mjs" `
  "tests/sql/pos-rpc-y-rls-40.test.mjs"

# C. Retirada controlada del indice de los 9 archivos rastreados en supabase/.temp/
#    (--cached conserva intactos todos los archivos fisicos en disco)
git rm --cached -- `
  "supabase/.temp/cli-latest" `
  "supabase/.temp/gotrue-version" `
  "supabase/.temp/linked-project.json" `
  "supabase/.temp/pooler-url" `
  "supabase/.temp/postgres-version" `
  "supabase/.temp/project-ref" `
  "supabase/.temp/rest-version" `
  "supabase/.temp/storage-migration" `
  "supabase/.temp/storage-version"
```

---

## 5. Comandos de comprobación previa al commit

```powershell
# 1. Revisar exactamente que entra en el commit y que queda fuera
git status --short -uall

# 2. Verificar que NINGUN archivo privado ni diff-final-etapa01.diff este en el indice
git diff --cached --name-only | Select-String -Pattern '^js/env\.(local\.|prod\.)?js$|diff-final-etapa01\.diff'
# Esperado: SIN SALIDA (vacio)

# 3. Verificar resumen y formato de lineas/espacios del staging
git diff --cached --stat
git -c core.safecrlf=false diff --cached --check

# 4. Confirmar que los archivos fisicos de supabase/.temp/ siguen existiendo en disco
Get-ChildItem -Path "supabase\.temp" -File | Select-Object Name, Length

# 5. Confirmar que el entorno activo en produccion sigue intacto
node scripts/switch-env.mjs status
```

---

## 6. Mensaje de commit recomendado

```powershell
git commit -m "Etapa 1: aislamiento fail-closed, idempotencia POS endurecida, pruebas portables y documentacion" -m "Cambios consolidados de Etapa 1 (Fases 1-5B, pendiente validacion organica de primera venta real):
- Aislamiento frontend fail-closed por entorno (js/supabase-client.js, js/auth.js, js/ventas-service.js, 7 HTML) con indicador visual de 3 estados y plantillas publicas js/env.*.example.js.
- Endurecimiento POS en ventas.js: Web Locks API, persistencia v2 firmada SHA-256, reconciliacion de solo lectura, aritmetica exacta en centavos, validacion estricta HTTP 200 y proteccion de identidad del carrito durante envios asincronos.
- Herramientas operativas portables: endurecimiento de scripts/prepare-supabase-workdir.mjs y nuevo selector scripts/switch-env.mjs.
- Suite de pruebas saneada y portable en tests/ (SQL, navegador y seguridad) + documentacion definitiva y auditoria SQL de solo lectura en docs/etapa-01/.
- Actualizacion de .gitignore y retirada controlada del indice de metadatos temporales en supabase/.temp/ (conservando archivos fisicos)."
```

---

## 7. Comandos de comprobación posterior al commit

```powershell
# 1. Confirmar estado limpio (solo deberia quedar sin rastrear docs/etapa-01/diff-final-etapa01.diff si no se movio antes)
git status --short -uall

# 2. Revisar el commit recien creado
git show --stat HEAD
git log -n 2 --oneline

# 3. Confirmar que el entorno activo en produccion no se altero
node scripts/switch-env.mjs status

# 4. Confirmar que js/env.js, js/env.local.js y js/env.prod.js siguen sin rastrearse
git ls-files js/env.js js/env.local.js js/env.prod.js
# Esperado: SIN SALIDA (vacio)
```

---

## 8. Comando de push correspondiente a la rama y remoto verificados

- **Rama verificada:** `main` (upstream `origin/main`).
- **Remoto verificado:** `origin` → `https://github.com/AaronPM-Paltomiel/Integrador-Proyecto.git`.
  *(Nota: el remoto secundario `Integrador` apunta a la misma URL `https://github.com/AaronPM-Paltomiel/Integrador-Proyecto.git`, por lo que basta con empujar a `origin`).*

```powershell
# Ejecutar UNICAMENTE tras revisar git show --stat HEAD
git push origin main
```

Comprobación posterior al push:

```powershell
git status -sb
git log -n 2 --oneline --decorate
# Esperado: HEAD -> main, origin/main alineados
```
