-- 1. COMPROBAR ROLES PERMITIDOS

SELECT
    conname,
    pg_get_constraintdef(oid) AS definicion
FROM pg_constraint
WHERE conrelid = 'public.perfiles_usuarios'::regclass
  AND conname = 'perfiles_usuarios_rol_check';

-- 2. COMPROBAR COLUMNAS NUEVAS

SELECT
    table_name,
    column_name,
    data_type,
    column_default,
    is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
      (
          table_name = 'perfiles_usuarios'
          AND column_name IN ('turno', 'activo')
      )
      OR
      (
          table_name = 'ventas'
          AND column_name = 'clave_idempotencia'
      )
  )
ORDER BY table_name, column_name;

-- 3. COMPROBAR RESTRICCIONES UNIQUE

SELECT
    conname,
    conrelid::regclass AS tabla,
    pg_get_constraintdef(oid) AS definicion
FROM pg_constraint
WHERE conrelid = 'public.ventas'::regclass
  AND contype = 'u'
ORDER BY conname;

-- 4. COMPROBAR FUNCIONES Y SEGURIDAD

SELECT
    p.oid::regprocedure AS firma,
    p.prosecdef AS security_definer,
    p.proconfig AS configuracion
FROM pg_proc p
JOIN pg_namespace n
    ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
      'fn_obtener_rol',
      'fn_es_admin',
      'fn_es_supervisor',
      'fn_es_cajero',
      'fn_es_cocina',
      'fn_es_personal_activo',
      'fn_proteger_cambio_rol',
      'fn_despachar_pedido',
      'fn_no_concretar_pedido',
      'fn_registrar_venta_pos',
      'fn_estadisticas_dashboard',
      'fn_pedidos_cocina',
      'fn_asignar_rol_usuario',
      'fn_desactivar_usuario',
      'fn_listar_personal',
      'fn_mi_perfil'
  )
ORDER BY p.proname, p.oid::regprocedure::text;

-- 5. COMPROBAR PERMISOS EXECUTE

SELECT
    p.oid::regprocedure AS firma,
    has_function_privilege(
        'anon', p.oid, 'EXECUTE'
    ) AS ejecutable_anon,
    has_function_privilege(
        'authenticated', p.oid, 'EXECUTE'
    ) AS ejecutable_authenticated
FROM pg_proc p
JOIN pg_namespace n
    ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
      'fn_obtener_rol',
      'fn_es_admin',
      'fn_es_supervisor',
      'fn_es_cajero',
      'fn_es_cocina',
      'fn_es_personal_activo',
      'fn_proteger_cambio_rol',
      'fn_despachar_pedido',
      'fn_no_concretar_pedido',
      'fn_registrar_venta_pos',
      'fn_estadisticas_dashboard',
      'fn_pedidos_cocina',
      'fn_asignar_rol_usuario',
      'fn_desactivar_usuario',
      'fn_listar_personal',
      'fn_mi_perfil'
  )
ORDER BY firma;


-- 6. COMPROBAR PERMISOS DIRECTOS SOBRE TABLAS

SELECT
    rol,
    tabla,
    has_table_privilege(
        rol, 'public.' || tabla, 'SELECT'
    ) AS puede_consultar,
    has_table_privilege(
        rol, 'public.' || tabla, 'INSERT'
    ) AS puede_insertar,
    has_table_privilege(
        rol, 'public.' || tabla, 'UPDATE'
    ) AS puede_actualizar,
    has_table_privilege(
        rol, 'public.' || tabla, 'DELETE'
    ) AS puede_eliminar
FROM (
    VALUES ('anon'), ('authenticated')
) AS roles(rol)
CROSS JOIN (
    VALUES
        ('ventas'),
        ('detalle_ventas'),
        ('perfiles_usuarios'),
        ('pedidos'),
        ('detalle_pedidos')
) AS tablas(tabla)
ORDER BY rol, tabla;

-- 7. LISTAR TODAS LAS POLITICAS RLS

SELECT
    tablename,
    policyname,
    permissive,
    roles,
    cmd,
    qual,
    with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 8. COMPROBAR QUE RLS ESTE HABILITADO

SELECT
    schemaname,
    tablename,
    rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN (
      'perfiles_usuarios',
      'ventas',
      'detalle_ventas',
      'pedidos',
      'detalle_pedidos',
      'productos',
      'variantes_producto'
  )
ORDER BY tablename;

-- ESPERADO: rowsecurity = TRUE

-- 9. BUSCAR POLITICAS DE COCINA

SELECT
    tablename,
    policyname
FROM pg_policies
WHERE schemaname = 'public'
  AND policyname ILIKE '%cocina%'
  AND tablename IN (
      'ventas',
      'detalle_ventas',
      'pedidos',
      'detalle_pedidos'
  );

-- 10. COMPARAR DATOS CON EL RESPALDO

SELECT
    'categorias' AS tabla,
    (SELECT COUNT(*) FROM public.categorias) AS original,
    (SELECT COUNT(*) FROM backup_fase1.categorias_bak) AS respaldo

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

-- 11. COMPROBAR ADMINISTRADORES ACTIVOS

SELECT
    id,
    nombre,
    rol,
    turno,
    activo,
    creado_en
FROM public.perfiles_usuarios
WHERE rol = 'admin'
  AND activo = TRUE;

-- ESPERADO: Al menos un administrador activo.

-- 12. COMPROBAR TRIGGER DE SEGURIDAD

SELECT
    trigger_name,
    event_object_table,
    action_timing,
    event_manipulation
FROM information_schema.triggers
WHERE trigger_schema = 'public'
  AND trigger_name = 'trg_proteger_cambio_rol';

-- 13. COMPROBAR FIRMAS DE VENTA POS

SELECT
    p.oid::regprocedure AS firma
FROM pg_proc p
JOIN pg_namespace n
    ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'fn_registrar_venta_pos';

