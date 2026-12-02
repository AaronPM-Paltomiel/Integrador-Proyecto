# D'Monster — Sistema Web de Restaurante y Gestión Operativa

Sistema web integral para la gestión comercial y operativa del restaurante **D'Monster** (Ica, Perú), construido con HTML5, CSS3, JavaScript modular (`window.dm`), Supabase (PostgreSQL, Auth, Storage, Edge Functions), Nginx y un servicio complementario de salud en Java/Maven.

## Funcionalidades Principales
- **Web pública:** Carta digital (`menu.html`), pedidos delivery (`pedidos.html`) con validación de datos personales y prefijo peruano `+51`, y formulario de contacto (`contacto.html`) con enlaces dinámicos a redes sociales oficiales.
- **Punto de venta y mesas:** POS rápido (`pos.html`), gestión de mesas y comandas multi-ronda (`mesas.html`), cola unificada de cocina (`cocina.html`) y pedidos web (`pedidos-web.html`).
- **Pagos digitales Yape / Plin:** Configuración administrativa de QR, bandeja de validación por supervisor (`pagos.html`), firma comercial estable para Para Llevar y token criptográfico SHA-256 para pedidos web anónimos.
- **Administración:** Resumen e historial de ventas (`dashboard.html`, `historial.html`), gestión de carta (`gestionar-carta.html`), gestión de personal (`personal.html`) con archivado/eliminación segura por dependencias, y bandeja de mensajes de contacto y redes sociales (`mensajes.html`).

## Estructura del Proyecto
- `*.html`: Páginas públicas (`Index.html`, `Nosotros.html`, `menu.html`, `pedidos.html`, `contacto.html`) y módulos administrativos (`dashboard.html`, `pos.html`, `mesas.html`, `cocina.html`, `pagos.html`, `pedidos-web.html`, `historial.html`, `gestionar-carta.html`, `personal.html`, `mensajes.html`, `login.html`).
- `CSS/`: Hojas de estilo públicas y layout administrativo compartido (`admin-layout.css`).
- `js/`: Módulos cliente (`env.js`, `auth.js`, `logger.js`, `admin-layout.js`, `validaciones-service.js`, `ventas-service.js`, `mesas-comandas-*.js`, `pagos-digitales-*.js`, `pedidos-*.js`, `contacto-*.js`, `personal-service.js`, `productos-service.js`).
- `supabase/migrations/`: Migraciones SQL atómicas (`M00`–`M20`) con RLS, RPC `SECURITY DEFINER` y triggers de integridad.
- `supabase/functions/`: Edge Functions (`crear-trabajador`, `eliminar-trabajador`).
- `services/dmonster-health-java/`: Servicio complementario de salud en Java/Maven (`pom.xml`, JUnit).
- `scripts/automatizacion/`: Scripts de backup, verificación, health-check, auditoría y cron.
- `tests/`: Suites automatizadas SQL (`ROLLBACK`) y de navegador (Chrome CDP).

## Configuración y Ejecución
1. Copiar `js/env.local.example.js` → `js/env.local.js` (desarrollo) o `js/env.prod.example.js` → `js/env.prod.js` (producción) con las credenciales públicas del proyecto Supabase correspondiente. **Nunca versionar secretos ni `service_role`.**
2. Levantar Supabase Local y servir el frontend en `http://127.0.0.1:5500` (desarrollo) o desplegar en Nginx `http://127.0.0.1:8080` (producción).
3. Ejecutar pruebas SQL con `psql` (`tests/sql/*.test.sql`, todas con `ROLLBACK`) y pruebas de navegador con `node tests/navegador/*.test.mjs`.
4. Servicio Java: `cd services/dmonster-health-java && mvn test package`.
