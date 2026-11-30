BEGIN;

-- 1. CREAR ESQUEMA DE RESPALDO

CREATE SCHEMA IF NOT EXISTS backup_fase1;

-- 2. PROTEGER RESPALDOS EXISTENTES

DO $$
BEGIN
    -- Detener la ejecucion si existe cualquier tabla
    -- dentro del esquema de respaldo.

    IF EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'backup_fase1'
    ) THEN

        RAISE EXCEPTION
            'backup_fase1 ya contiene tablas. Se cancela para proteger respaldos existentes';

    END IF;
END;
$$;

-- 3. RESPALDAR CATEGORIAS

CREATE TABLE backup_fase1.categorias_bak AS
SELECT *
FROM public.categorias;

-- 4. RESPALDAR PRODUCTOS

CREATE TABLE backup_fase1.productos_bak AS
SELECT *
FROM public.productos;

-- 5. RESPALDAR VARIANTES

CREATE TABLE backup_fase1.variantes_producto_bak AS
SELECT *
FROM public.variantes_producto;

-- 6. RESPALDAR PEDIDOS

CREATE TABLE backup_fase1.pedidos_bak AS
SELECT *
FROM public.pedidos;

-- 7. RESPALDAR DETALLE DE PEDIDOS

CREATE TABLE backup_fase1.detalle_pedidos_bak AS
SELECT *
FROM public.detalle_pedidos;

-- 8. RESPALDAR VENTAS

CREATE TABLE backup_fase1.ventas_bak AS
SELECT *
FROM public.ventas;

-- 9. RESPALDAR DETALLE DE VENTAS

CREATE TABLE backup_fase1.detalle_ventas_bak AS
SELECT *
FROM public.detalle_ventas;

-- 10. RESPALDAR PERFILES DE USUARIOS

CREATE TABLE backup_fase1.perfiles_usuarios_bak AS
SELECT *
FROM public.perfiles_usuarios;

COMMIT;

-- 11. VERIFICACION DE RESPALDOS

SELECT
    'categorias' AS nombre_tabla,
    (SELECT COUNT(*) FROM public.categorias)
        AS filas_originales,
    (SELECT COUNT(*) FROM backup_fase1.categorias_bak)
        AS filas_respaldadas

UNION ALL

SELECT
    'productos',
    (SELECT COUNT(*) FROM public.productos),
    (SELECT COUNT(*) FROM backup_fase1.productos_bak)

UNION ALL

SELECT
    'variantes_producto',
    (SELECT COUNT(*) FROM public.variantes_producto),
    (SELECT COUNT(*) FROM backup_fase1.variantes_producto_bak)

UNION ALL

SELECT
    'pedidos',
    (SELECT COUNT(*) FROM public.pedidos),
    (SELECT COUNT(*) FROM backup_fase1.pedidos_bak)

UNION ALL

SELECT
    'detalle_pedidos',
    (SELECT COUNT(*) FROM public.detalle_pedidos),
    (SELECT COUNT(*) FROM backup_fase1.detalle_pedidos_bak)

UNION ALL

SELECT
    'ventas',
    (SELECT COUNT(*) FROM public.ventas),
    (SELECT COUNT(*) FROM backup_fase1.ventas_bak)

UNION ALL

SELECT
    'detalle_ventas',
    (SELECT COUNT(*) FROM public.detalle_ventas),
    (SELECT COUNT(*) FROM backup_fase1.detalle_ventas_bak)

UNION ALL

SELECT
    'perfiles_usuarios',
    (SELECT COUNT(*) FROM public.perfiles_usuarios),
    (SELECT COUNT(*) FROM backup_fase1.perfiles_usuarios_bak);

