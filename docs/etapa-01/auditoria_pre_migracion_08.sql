-- BLOQUE 01 — DEFINICIONES COMPLETAS DE FUNCIONES CRITICAS Y DE ROLES (3.A / 3.E)
BEGIN TRANSACTION READ ONLY;

WITH objetivo(orden_grupo, grupo, nombre_funcion) AS (
    VALUES
        (1, '1_CRITICA_3A',      'fn_registrar_venta_pos'),
        (2, '1_CRITICA_3A',      'fn_mis_ventas_cajero'),
        (3, '1_CRITICA_3A',      'fn_despachar_pedido'),
        (4, '1_CRITICA_3A',      'fn_es_cajero'),
        (5, '2_ROLES_3E',        'fn_obtener_rol'),
        (6, '2_ROLES_3E',        'fn_es_admin'),
        (7, '2_ROLES_3E',        'fn_es_supervisor'),
        (8, '2_ROLES_3E',        'fn_es_cocina'),
        (9, '2_ROLES_3E',        'fn_es_personal_activo'),
        (10, '2_ROLES_3E',       'fn_proteger_cambio_rol')
)
SELECT
    o.grupo,
    o.nombre_funcion,
    CASE WHEN p.oid IS NULL THEN 'AUSENTE' ELSE 'EXISTE' END AS estado_existencia,
    p.oid AS funcion_oid,
    p.oid::regprocedure::text AS firma,
    CASE
        WHEN p.oid IS NOT NULL AND p.prokind = 'f'
        THEN md5(pg_get_functiondef(p.oid))
        ELSE NULL
    END AS md5_definicion,
    CASE
        WHEN p.oid IS NOT NULL AND p.prokind = 'f'
        THEN encode(pg_catalog.sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex')
        ELSE NULL
    END AS sha256_definicion,
    CASE
        WHEN p.oid IS NOT NULL AND p.prokind = 'f'
        THEN length(pg_get_functiondef(p.oid))
        ELSE NULL
    END AS longitud_caracteres,
    CASE
        WHEN p.oid IS NOT NULL AND p.prokind = 'f'
        THEN pg_get_functiondef(p.oid)
        ELSE NULL
    END AS definicion_sql_completa
FROM objetivo o
LEFT JOIN pg_namespace n
    ON n.nspname = 'public'
LEFT JOIN pg_proc p
    ON p.pronamespace = n.oid
   AND p.proname = o.nombre_funcion
ORDER BY o.orden_grupo, p.oid::regprocedure::text;

COMMIT;

-- BLOQUE 02 — METADATOS DE FUNCIONES, SOBRECARGAS Y DIAGNOSTICO SELECT INTO (3.B)

BEGIN TRANSACTION READ ONLY;

WITH funcs AS (
    SELECT
        p.oid,
        p.proname AS nombre_funcion,
        p.oid::regprocedure::text AS firma,
        pg_get_function_identity_arguments(p.oid) AS argumentos_identidad,
        pg_get_function_arguments(p.oid) AS argumentos_completos,
        pg_get_function_result(p.oid) AS tipo_retorno,
        p.pronargs AS cantidad_argumentos,
        p.pronargdefaults AS cantidad_defaults,
        pg_get_expr(p.proargdefaults, 0) AS argumentos_predeterminados,
        COUNT(*) OVER (PARTITION BY p.proname) AS cantidad_sobrecargas,
        p.prosecdef AS es_security_definer,
        p.proconfig AS proconfig_completo,
        (
            SELECT cfg
            FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg
            WHERE cfg LIKE 'search_path=%'
            LIMIT 1
        ) AS search_path_configurado,
        pg_get_userbyid(p.proowner) AS propietario,
        CASE WHEN p.prokind = 'f' THEN pg_get_functiondef(p.oid) ELSE '' END AS def_sql
    FROM pg_proc p
    JOIN pg_namespace n
        ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
          'fn_registrar_venta_pos',
          'fn_mis_ventas_cajero',
          'fn_despachar_pedido',
          'fn_es_cajero',
          'fn_obtener_rol',
          'fn_es_admin',
          'fn_es_supervisor',
          'fn_es_cocina',
          'fn_es_personal_activo',
          'fn_proteger_cambio_rol'
      )
),
analizadas AS (
    SELECT
        f.*,
        regexp_replace(f.def_sql, '\s+', ' ', 'g') AS def_norm
    FROM funcs f
)
SELECT
    a.nombre_funcion,
    a.firma,
    a.argumentos_identidad,
    a.argumentos_completos,
    a.tipo_retorno,
    a.cantidad_sobrecargas,
    a.cantidad_defaults,
    a.argumentos_predeterminados,
    a.es_security_definer,
    a.search_path_configurado,
    a.proconfig_completo,
    a.propietario,
    md5(a.def_sql) AS md5_definicion,
    encode(pg_catalog.sha256(convert_to(a.def_sql, 'UTF8')), 'hex') AS sha256_definicion,
    CASE
        WHEN a.nombre_funcion <> 'fn_registrar_venta_pos' THEN NULL
        ELSE (a.def_norm ~* '\mv_venta_existente\s+record\M')
    END AS declara_v_venta_existente,
    CASE
        WHEN a.nombre_funcion <> 'fn_registrar_venta_pos' THEN NULL
        ELSE (
            SELECT COUNT(*)
            FROM regexp_matches(a.def_norm, '\mINTO\s+v_venta_existente\M', 'gi')
        )
    END AS conteo_into_v_venta_existente,
    CASE
        WHEN a.nombre_funcion <> 'fn_registrar_venta_pos' THEN NULL
        ELSE (
            a.def_norm ~* '\mINTO\s+v_venta_id\s*,\s*v_total\s*,\s*v_registrado_por\s*,\s*v_forma_pago\M'
        )
    END AS tiene_defecto_select_into_mig07,
    CASE
        WHEN a.nombre_funcion <> 'fn_registrar_venta_pos' THEN 'NO_APLICA'
        WHEN a.cantidad_argumentos = 4
             AND (a.def_norm ~* '\mv_venta_existente\s+record\M')
             AND (
                 SELECT COUNT(*)
                 FROM regexp_matches(a.def_norm, '\mINTO\s+v_venta_existente\M', 'gi')
             ) >= 2
             AND NOT (
                 a.def_norm ~* '\mINTO\s+v_venta_id\s*,\s*v_total\s*,\s*v_registrado_por\s*,\s*v_forma_pago\M'
             )
        THEN 'MIGRACION_08_APLICADA (usa RECORD v_venta_existente sin defecto SELECT INTO)'
        WHEN a.cantidad_argumentos = 4
             AND (a.def_norm ~* '\mINTO\s+v_venta_id\s*,\s*v_total\s*,\s*v_registrado_por\s*,\s*v_forma_pago\M')
             AND NOT (a.def_norm ~* '\mv_venta_existente\s+record\M')
        THEN 'MIGRACION_07_VIGENTE_CON_DEFECTO_SELECT_INTO (elegible para Migracion 08)'
        WHEN a.cantidad_argumentos IN (2, 3)
        THEN 'VERSION_PRE_MIGRACION_07 (falta Migracion 07 — BLOQUEAR Migracion 08)'
        ELSE 'VERSION_NO_RECONOCIDA (requiere inspeccion manual del BLOQUE 01)'
    END AS diagnostico_version_pos
FROM analizadas a
ORDER BY
    CASE a.nombre_funcion
        WHEN 'fn_registrar_venta_pos' THEN 1
        WHEN 'fn_mis_ventas_cajero' THEN 2
        WHEN 'fn_despachar_pedido' THEN 3
        WHEN 'fn_es_cajero' THEN 4
        ELSE 5
    END,
    a.nombre_funcion,
    a.firma;

COMMIT;

-- BLOQUE 03 — COLUMNAS DE public.ventas Y public.detalle_ventas (3.C)

BEGIN TRANSACTION READ ONLY;

SELECT
    c.relname AS tabla,
    a.attnum AS posicion,
    a.attname AS columna,
    pg_catalog.format_type(a.atttypid, a.atttypmod) AS tipo_dato_exacto,
    a.attnotnull AS es_not_null,
    pg_get_expr(ad.adbin, ad.adrelid) AS valor_default,
    col_description(c.oid, a.attnum) AS comentario
FROM pg_class c
JOIN pg_namespace n
    ON n.oid = c.relnamespace
JOIN pg_attribute a
    ON a.attrelid = c.oid
LEFT JOIN pg_attrdef ad
    ON ad.adrelid = a.attrelid
   AND ad.adnum = a.attnum
WHERE n.nspname = 'public'
  AND c.relname IN ('ventas', 'detalle_ventas')
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY
    CASE c.relname WHEN 'ventas' THEN 1 ELSE 2 END,
    a.attnum;

COMMIT;

-- BLOQUE 04 — RESTRICCIONES (PK, FK, UNIQUE, CHECK) DE ventas Y detalle_ventas (3.C)

BEGIN TRANSACTION READ ONLY;

SELECT
    t.relname AS tabla,
    con.conname AS nombre_restriccion,
    con.contype AS tipo_codigo,
    CASE con.contype
        WHEN 'p' THEN 'PRIMARY KEY'
        WHEN 'f' THEN 'FOREIGN KEY'
        WHEN 'u' THEN 'UNIQUE'
        WHEN 'c' THEN 'CHECK'
        WHEN 'x' THEN 'EXCLUSION'
        ELSE con.contype::text
    END AS tipo_restriccion,
    con.convalidated AS esta_validada,
    CASE
        WHEN con.confrelid <> 0 THEN con.confrelid::regclass::text
        ELSE NULL
    END AS tabla_referenciada,
    pg_get_constraintdef(con.oid, TRUE) AS definicion_restriccion
FROM pg_constraint con
JOIN pg_class t
    ON t.oid = con.conrelid
JOIN pg_namespace n
    ON n.oid = t.relnamespace
WHERE n.nspname = 'public'
  AND t.relname IN ('ventas', 'detalle_ventas')
ORDER BY
    CASE t.relname WHEN 'ventas' THEN 1 ELSE 2 END,
    CASE con.contype WHEN 'p' THEN 1 WHEN 'u' THEN 2 WHEN 'f' THEN 3 WHEN 'c' THEN 4 ELSE 5 END,
    con.conname;

COMMIT;



-- BLOQUE 05 — INDICES COMPLETOS DE public.ventas Y public.detalle_ventas (3.C)

BEGIN TRANSACTION READ ONLY;

SELECT
    t.relname AS tabla,
    ic.relname AS nombre_indice,
    am.amname AS metodo_acceso,
    i.indisprimary AS es_pk,
    i.indisunique AS es_unico,
    i.indisvalid AS indisvalid,
    i.indisready AS indisready,
    i.indislive AS indislive,
    (i.indpred IS NOT NULL) AS es_parcial,
    pg_get_expr(i.indpred, i.indrelid) AS predicado_parcial,
    pg_get_indexdef(i.indexrelid) AS definicion_indice
FROM pg_index i
JOIN pg_class ic
    ON ic.oid = i.indexrelid
JOIN pg_am am
    ON am.oid = ic.relam
JOIN pg_class t
    ON t.oid = i.indrelid
JOIN pg_namespace n
    ON n.oid = t.relnamespace
WHERE n.nspname = 'public'
  AND t.relname IN ('ventas', 'detalle_ventas')
ORDER BY
    CASE t.relname WHEN 'ventas' THEN 1 ELSE 2 END,
    i.indisprimary DESC,
    i.indisunique DESC,
    ic.relname;

COMMIT;

-- BLOQUE 06 — VERIFICACION ESPECIFICA DEL INDICE UNICO DE IDEMPOTENCIA (3.D)
BEGIN TRANSACTION READ ONLY;

WITH indices_clave AS (
    SELECT
        ic.relname AS nombre_indice,
        i.indisunique,
        i.indisvalid,
        i.indisready,
        i.indislive,
        i.indnkeyatts AS cantidad_columnas_clave,
        (
            SELECT string_agg(
                CASE
                    WHEN k.attnum = 0 THEN '(expresion)'
                    ELSE COALESCE(a.attname, '(desconocida)')
                END,
                ', ' ORDER BY k.ord
            )
            FROM unnest(i.indkey::smallint[]) WITH ORDINALITY AS k(attnum, ord)
            LEFT JOIN pg_attribute a
                ON a.attrelid = i.indrelid
               AND a.attnum = k.attnum
            WHERE k.ord <= i.indnkeyatts
        ) AS columnas_clave,
        (i.indpred IS NOT NULL) AS es_parcial,
        pg_get_expr(i.indpred, i.indrelid) AS predicado_parcial,
        pg_get_indexdef(i.indexrelid) AS definicion_indice
    FROM pg_index i
    JOIN pg_class ic
        ON ic.oid = i.indexrelid
    JOIN pg_class t
        ON t.oid = i.indrelid
    JOIN pg_namespace n
        ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'ventas'
      AND (
          pg_get_indexdef(i.indexrelid) ILIKE '%clave_idempotencia%'
          OR EXISTS (
              SELECT 1
              FROM unnest(i.indkey::smallint[]) AS k(attnum)
              JOIN pg_attribute a
                  ON a.attrelid = i.indrelid
                 AND a.attnum = k.attnum
              WHERE a.attname = 'clave_idempotencia'
          )
      )
)
SELECT
    nombre_indice,
    indisunique,
    indisvalid,
    indisready,
    indislive,
    cantidad_columnas_clave,
    columnas_clave,
    es_parcial,
    predicado_parcial,
    (
        indisunique
        AND indisvalid
        AND indisready
        AND indislive
        AND cantidad_columnas_clave = 1
        AND columnas_clave = 'clave_idempotencia'
        AND (
            NOT es_parcial
            OR regexp_replace(COALESCE(predicado_parcial, ''), '\s+', ' ', 'g') ~* '^\(?clave_idempotencia IS NOT NULL\)?$'
        )
    ) AS protege_efectivamente_clave_idempotencia,
    definicion_indice
FROM indices_clave
ORDER BY nombre_indice;

COMMIT;

-- BLOQUE 07 — AUDITORIA DE DATOS DE IDEMPOTENCIA E HISTORICO (3.D)

BEGIN TRANSACTION READ ONLY;

SELECT
    COUNT(*) AS total_ventas,

    -- ANOMALIAS REALES DE IDEMPOTENCIA (deben ser 0)
    (
        SELECT COUNT(*)
        FROM (
            SELECT clave_idempotencia
            FROM public.ventas
            WHERE clave_idempotencia IS NOT NULL
            GROUP BY clave_idempotencia
            HAVING COUNT(*) > 1
        ) dup
    ) AS claves_duplicadas_no_nulas,
    (
        SELECT COALESCE(SUM(cnt), 0)
        FROM (
            SELECT COUNT(*) AS cnt
            FROM public.ventas
            WHERE clave_idempotencia IS NOT NULL
            GROUP BY clave_idempotencia
            HAVING COUNT(*) > 1
        ) dup_filas
    ) AS filas_involucradas_en_duplicados,
    COUNT(*) FILTER (
        WHERE clave_idempotencia IS NOT NULL
          AND TRIM(clave_idempotencia) = ''
    ) AS claves_vacias_o_espacios,
    COUNT(*) FILTER (
        WHERE clave_idempotencia IS NULL
          AND firma_operacion IS NOT NULL
    ) AS anomalia_sin_clave_pero_con_firma,
    COUNT(*) FILTER (
        WHERE firma_operacion IS NOT NULL
          AND firma_operacion !~ '^[0-9a-f]{32}$'
    ) AS firma_operacion_formato_invalido,

    -- REGISTROS CON IDEMPOTENCIA COMPLETA (Migracion 07+)
    COUNT(*) FILTER (
        WHERE clave_idempotencia IS NOT NULL
          AND firma_operacion IS NOT NULL
          AND firma_operacion ~ '^[0-9a-f]{32}$'
    ) AS ventas_con_clave_y_firma_validas,

    -- REGISTROS HISTORICOS / DELIVERY PERMITIDOS (NO son corrupcion automatica)
    COUNT(*) FILTER (
        WHERE clave_idempotencia IS NOT NULL
          AND firma_operacion IS NULL
    ) AS historico_con_clave_sin_firma_pre_mig07,
    MIN(fecha) FILTER (
        WHERE clave_idempotencia IS NOT NULL
          AND firma_operacion IS NULL
    ) AS fecha_min_con_clave_sin_firma,
    MAX(fecha) FILTER (
        WHERE clave_idempotencia IS NOT NULL
          AND firma_operacion IS NULL
    ) AS fecha_max_con_clave_sin_firma,
    COUNT(*) FILTER (
        WHERE pedido_origen IS NOT NULL
          AND clave_idempotencia IS NULL
          AND firma_operacion IS NULL
    ) AS esperado_delivery_sin_clave_ni_firma,
    COUNT(*) FILTER (
        WHERE pedido_origen IS NULL
          AND clave_idempotencia IS NULL
          AND firma_operacion IS NULL
    ) AS historico_pos_sin_clave_ni_firma_pre_mig01,
    MIN(fecha) FILTER (
        WHERE pedido_origen IS NULL
          AND clave_idempotencia IS NULL
          AND firma_operacion IS NULL
    ) AS fecha_min_pos_sin_clave,
    MAX(fecha) FILTER (
        WHERE pedido_origen IS NULL
          AND clave_idempotencia IS NULL
          AND firma_operacion IS NULL
    ) AS fecha_max_pos_sin_clave
FROM public.ventas;

COMMIT;

-- BLOQUE 08 — PERMISOS EXECUTE DE FUNCIONES (PUBLIC via aclexplode + ROLES) (3.E)

BEGIN TRANSACTION READ ONLY;

SELECT
    CASE
        WHEN p.proname IN ('fn_registrar_venta_pos', 'fn_mis_ventas_cajero', 'fn_despachar_pedido', 'fn_es_cajero')
        THEN '1_CRITICA_3A'
        ELSE '2_VERIFICACION_ROLES_3E'
    END AS grupo,
    p.proname AS nombre_funcion,
    p.oid::regprocedure::text AS firma,
    p.prosecdef AS es_security_definer,
    EXISTS (
        SELECT 1
        FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
        WHERE a.grantee = 0
          AND a.privilege_type = 'EXECUTE'
    ) AS public_exec,
    has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
    has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_exec,
    has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec,
    COALESCE(p.proacl::text, '(ACL por defecto del propietario)') AS proacl_detalle
FROM pg_proc p
JOIN pg_namespace n
    ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
      'fn_registrar_venta_pos',
      'fn_mis_ventas_cajero',
      'fn_despachar_pedido',
      'fn_es_cajero',
      'fn_obtener_rol',
      'fn_es_admin',
      'fn_es_supervisor',
      'fn_es_cocina',
      'fn_es_personal_activo',
      'fn_proteger_cambio_rol'
  )
ORDER BY grupo, p.proname, p.oid::regprocedure::text;

COMMIT;

-- BLOQUE 09 — PRIVILEGIOS EFECTIVOS DE TABLAS RELEVANTES Y ESTADO RLS (3.E)

BEGIN TRANSACTION READ ONLY;

SELECT
    c.relname AS tabla,
    c.relrowsecurity AS rls_habilitado,
    c.relforcerowsecurity AS rls_forzado,
    EXISTS (
        SELECT 1
        FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
        WHERE a.grantee = 0
          AND a.privilege_type = 'SELECT'
    ) AS public_select,
    EXISTS (
        SELECT 1
        FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
        WHERE a.grantee = 0
          AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    ) AS public_escritura,
    has_table_privilege('anon', c.oid, 'SELECT') AS anon_select,
    has_table_privilege('anon', c.oid, 'INSERT') AS anon_insert,
    has_table_privilege('anon', c.oid, 'UPDATE') AS anon_update,
    has_table_privilege('anon', c.oid, 'DELETE') AS anon_delete,
    has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_select,
    has_table_privilege('authenticated', c.oid, 'INSERT') AS auth_insert,
    has_table_privilege('authenticated', c.oid, 'UPDATE') AS auth_update,
    has_table_privilege('authenticated', c.oid, 'DELETE') AS auth_delete,
    has_table_privilege('service_role', c.oid, 'SELECT') AS service_select,
    has_table_privilege('service_role', c.oid, 'INSERT') AS service_insert,
    has_table_privilege('service_role', c.oid, 'UPDATE') AS service_update,
    has_table_privilege('service_role', c.oid, 'DELETE') AS service_delete
FROM pg_class c
JOIN pg_namespace n
    ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND c.relname IN (
      'ventas',
      'detalle_ventas',
      'pedidos',
      'detalle_pedidos',
      'productos',
      'variantes_producto',
      'categorias',
      'perfiles_usuarios'
  )
ORDER BY
    CASE c.relname
        WHEN 'ventas' THEN 1
        WHEN 'detalle_ventas' THEN 2
        WHEN 'perfiles_usuarios' THEN 3
        WHEN 'pedidos' THEN 4
        WHEN 'detalle_pedidos' THEN 5
        WHEN 'productos' THEN 6
        WHEN 'variantes_producto' THEN 7
        WHEN 'categorias' THEN 8
        ELSE 9
    END;

COMMIT;

-- BLOQUE 10 — POLITICAS RLS VIGENTES Y FUNCIONES DE ROL UTILIZADAS (3.E)
BEGIN TRANSACTION READ ONLY;

SELECT
    pol.schemaname AS esquema,
    pol.tablename AS tabla,
    pol.policyname AS nombre_politica,
    pol.permissive AS tipo_politica,
    pol.roles AS roles_aplicables,
    pol.cmd AS operacion,
    COALESCE(
        (
            SELECT string_agg(DISTINCT m[1], ', ' ORDER BY m[1])
            FROM regexp_matches(
                COALESCE(pol.qual, '') || ' ' || COALESCE(pol.with_check, ''),
                '\m(fn_[a-z0-9_]+)\M',
                'gi'
            ) AS m
        ),
        '(ninguna funcion fn_*)'
    ) AS funciones_rol_detectadas,
    pol.qual AS expresion_using,
    pol.with_check AS expresion_with_check
FROM pg_policies pol
WHERE pol.schemaname = 'public'
  AND pol.tablename IN (
      'ventas',
      'detalle_ventas',
      'pedidos',
      'detalle_pedidos',
      'productos',
      'variantes_producto',
      'categorias',
      'perfiles_usuarios'
  )
ORDER BY
    CASE pol.tablename
        WHEN 'ventas' THEN 1
        WHEN 'detalle_ventas' THEN 2
        WHEN 'perfiles_usuarios' THEN 3
        WHEN 'pedidos' THEN 4
        WHEN 'detalle_pedidos' THEN 5
        WHEN 'productos' THEN 6
        WHEN 'variantes_producto' THEN 7
        WHEN 'categorias' THEN 8
        ELSE 9
    END,
    pol.cmd,
    pol.policyname;

COMMIT;

-- BLOQUE 11 — INTEGRIDAD CONTABLE GLOBAL DE ventas Y detalle_ventas (3.F)

BEGIN TRANSACTION READ ONLY;

WITH sumas_detalle AS (
    SELECT
        venta_id,
        COUNT(*) AS num_lineas,
        SUM(subtotal) AS suma_subtotales
    FROM public.detalle_ventas
    GROUP BY venta_id
)
SELECT
    current_setting('server_version') AS postgresql_version,
    (NOW() AT TIME ZONE 'America/Lima')::timestamp(0) AS auditado_en_lima,

    -- 1. VOLUMEN GENERAL
    (SELECT COUNT(*) FROM public.ventas) AS total_ventas,
    (SELECT COUNT(*) FROM public.detalle_ventas) AS total_detalles,

    -- 2. INTEGRIDAD RELACIONAL (ANOMALIAS REALES: esperado = 0)
    (
        SELECT COUNT(*)
        FROM public.ventas v
        LEFT JOIN sumas_detalle sd ON sd.venta_id = v.id
        WHERE COALESCE(sd.num_lineas, 0) = 0
    ) AS anomalia_ventas_sin_detalle,
    (
        SELECT COUNT(*)
        FROM public.detalle_ventas dv
        LEFT JOIN public.ventas v ON v.id = dv.venta_id
        WHERE v.id IS NULL
    ) AS anomalia_detalles_huerfanos,

    -- 3. INTEGRIDAD ARITMETICA / MONETARIA (ANOMALIAS REALES: esperado = 0)
    (
        SELECT COUNT(*)
        FROM public.ventas v
        LEFT JOIN sumas_detalle sd ON sd.venta_id = v.id
        WHERE v.total IS DISTINCT FROM COALESCE(sd.suma_subtotales, 0)
    ) AS anomalia_ventas_total_distinto_de_subtotales,
    (
        SELECT COUNT(*)
        FROM public.detalle_ventas dv
        WHERE dv.subtotal IS DISTINCT FROM ROUND(dv.precio_unitario * dv.cantidad, 2)
    ) AS anomalia_detalles_descuadre_linea,
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.total < 0
    ) AS anomalia_ventas_total_negativo,
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.total = 0
    ) AS revision_ventas_total_cero,
    (
        SELECT COUNT(*)
        FROM public.detalle_ventas dv
        WHERE dv.cantidad <= 0
           OR dv.precio_unitario < 0
           OR dv.subtotal < 0
    ) AS anomalia_detalles_valores_no_validos,

    -- 4. VALORES NULL INESPERADOS (ANOMALIAS REALES: esperado = 0)
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.total IS NULL
    ) AS anomalia_ventas_total_null,
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.origen IS NULL OR TRIM(v.origen) = ''
    ) AS anomalia_ventas_origen_null_o_vacio,
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.fecha IS NULL OR v.hora IS NULL
    ) AS anomalia_ventas_fecha_o_hora_null,
    (
        SELECT COUNT(*)
        FROM public.detalle_ventas dv
        WHERE dv.venta_id IS NULL
           OR dv.nombre_producto IS NULL
           OR dv.cantidad IS NULL
           OR dv.precio_unitario IS NULL
           OR dv.subtotal IS NULL
    ) AS anomalia_detalles_campos_obligatorios_null,

    -- 5. METODOS DE PAGO Y ORIGENES INVALIDOS (ANOMALIAS REALES: esperado = 0)
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.forma_pago IS NOT NULL
          AND v.forma_pago NOT IN ('efectivo', 'tarjeta', 'yape', 'plin', 'no_especificado')
    ) AS anomalia_ventas_forma_pago_invalida,
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.firma_operacion IS NOT NULL
          AND v.forma_pago IS NULL
    ) AS anomalia_ventas_con_firma_sin_forma_pago,
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.origen IS NOT NULL
          AND v.origen NOT IN (
              'Para Llevar', 'Delivery / Pedido',
              'Mesa 1', 'Mesa 2', 'Mesa 3', 'Mesa 4', 'Mesa 5',
              'Mesa 6', 'Mesa 7', 'Mesa 8', 'Mesa 9', 'Mesa 10'
          )
    ) AS anomalia_ventas_origen_invalido,

    -- 6. VALORES NULL PERMITIDOS POR HISTORIAL DE ESQUEMA / MIGRACIONES (INFORMATIVOS)
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.forma_pago IS NULL
    ) AS permitido_historico_ventas_sin_forma_pago,
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.forma_pago = 'no_especificado'
    ) AS permitido_ventas_forma_pago_no_especificado,
    (
        SELECT COUNT(*)
        FROM public.ventas v
        WHERE v.registrado_por IS NULL
    ) AS permitido_historico_o_user_borrado_registrado_por_null,
    (
        SELECT COUNT(*)
        FROM public.detalle_ventas dv
        WHERE dv.producto_id IS NULL
    ) AS permitido_producto_eliminado_detalle_producto_id_null;

COMMIT;

-- BLOQUE 12 — DISTRIBUCION DE VENTAS POR forma_pago Y CANAL (3.F)

BEGIN TRANSACTION READ ONLY;

WITH total_global AS (
    SELECT COUNT(*) AS n_total
    FROM public.ventas
)
SELECT
    COALESCE(v.forma_pago, '(NULL - historico sin metodo)') AS forma_pago_valor,
    CASE
        WHEN v.forma_pago IS NULL THEN 'PERMITIDO_HISTORICO_NULL'
        WHEN v.forma_pago IN ('efectivo', 'tarjeta', 'yape', 'plin') THEN 'VALIDO_POS_OPERATIVO'
        WHEN v.forma_pago = 'no_especificado' THEN 'PERMITIDO_CHECK_NO_ESPECIFICADO'
        ELSE 'ALERTA_METODO_PAGO_INVALIDO'
    END AS clasificacion,
    CASE
        WHEN v.pedido_origen IS NOT NULL THEN 'Delivery (pedido_origen)'
        ELSE 'POS presencial'
    END AS canal_venta,
    COUNT(*) AS cantidad_ventas,
    ROUND(
        CASE
            WHEN tg.n_total > 0 THEN (COUNT(*)::NUMERIC * 100.0) / tg.n_total
            ELSE 0
        END,
        2
    ) AS porcentaje_total,
    COALESCE(SUM(v.total), 0)::NUMERIC(12,2) AS suma_totales,
    MIN(v.fecha) AS primera_fecha,
    MAX(v.fecha) AS ultima_fecha
FROM public.ventas v
CROSS JOIN total_global tg
GROUP BY
    v.forma_pago,
    CASE WHEN v.pedido_origen IS NOT NULL THEN 'Delivery (pedido_origen)' ELSE 'POS presencial' END,
    tg.n_total
ORDER BY
    CASE
        WHEN v.forma_pago IS NOT NULL
         AND v.forma_pago NOT IN ('efectivo', 'tarjeta', 'yape', 'plin', 'no_especificado') THEN 0
        WHEN v.forma_pago IS NULL THEN 2
        ELSE 1
    END,
    cantidad_ventas DESC,
    forma_pago_valor;

COMMIT;
