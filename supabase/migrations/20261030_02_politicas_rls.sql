BEGIN;
-- 1. POLITICAS DE PERFILES DE USUARIOS

DROP POLICY IF EXISTS "perfiles_lectura_admin"
ON public.perfiles_usuarios;

CREATE POLICY "perfiles_lectura_admin"
ON public.perfiles_usuarios
FOR SELECT TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "perfiles_ver_propio"
ON public.perfiles_usuarios;

CREATE POLICY "perfiles_ver_propio"
ON public.perfiles_usuarios
FOR SELECT TO authenticated
USING (id = auth.uid());

DROP POLICY IF EXISTS "perfiles_actualizacion_admin"
ON public.perfiles_usuarios;

CREATE POLICY "perfiles_actualizacion_admin"
ON public.perfiles_usuarios
FOR UPDATE TO authenticated
USING (public.fn_es_admin())
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "perfiles_insercion_admin"
ON public.perfiles_usuarios;

CREATE POLICY "perfiles_insercion_admin"
ON public.perfiles_usuarios
FOR INSERT TO authenticated
WITH CHECK (public.fn_es_admin());

-- Las modificaciones de roles se realizaran mediante RPC.
-- Revisar la compatibilidad con fn_crear_perfil_usuario.
REVOKE INSERT, UPDATE, DELETE
ON public.perfiles_usuarios
FROM PUBLIC, anon, authenticated;

-- 2. POLITICAS DE VENTAS

-- Las ventas se registran mediante funciones RPC autorizadas.
REVOKE INSERT, UPDATE, DELETE
ON public.ventas
FROM PUBLIC, anon, authenticated;

-- Eliminar politicas anteriores de escritura
DROP POLICY IF EXISTS "ventas_insercion_admin"
ON public.ventas;

DROP POLICY IF EXISTS "ventas_insercion_cajero"
ON public.ventas;

-- Eliminar politicas anteriores de lectura
DROP POLICY IF EXISTS "ventas_lectura_admin"
ON public.ventas;

DROP POLICY IF EXISTS "ventas_lectura_supervisor"
ON public.ventas;

DROP POLICY IF EXISTS "ventas_lectura_cajero_propio"
ON public.ventas;

-- Administrador y supervisor: pueden consultar todas las ventas.
CREATE POLICY "ventas_lectura_supervisor"
ON public.ventas
FOR SELECT TO authenticated
USING (public.fn_es_supervisor());

-- Cajero: puede consultar solamente las ventas registradas por el.
CREATE POLICY "ventas_lectura_cajero_propio"
ON public.ventas
FOR SELECT TO authenticated
USING (
    public.fn_es_cajero()
    AND registrado_por = auth.uid()
);

-- 3. POLITICAS DE DETALLE DE VENTAS

-- Impedir modificaciones directas desde el frontend.
REVOKE INSERT, UPDATE, DELETE
ON public.detalle_ventas
FROM PUBLIC, anon, authenticated;

-- Eliminar politicas anteriores de escritura
DROP POLICY IF EXISTS "detalle_ventas_insercion_admin"
ON public.detalle_ventas;

DROP POLICY IF EXISTS "detalle_ventas_insercion_cajero"
ON public.detalle_ventas;

-- Eliminar politicas anteriores de lectura
DROP POLICY IF EXISTS "detalle_ventas_lectura_admin"
ON public.detalle_ventas;

DROP POLICY IF EXISTS "detalle_ventas_lectura_supervisor"
ON public.detalle_ventas;

DROP POLICY IF EXISTS "detalle_ventas_lectura_cajero_propio"
ON public.detalle_ventas;

-- Administrador y supervisor: pueden consultar todos los detalles de ventas.
CREATE POLICY "detalle_ventas_lectura_supervisor"
ON public.detalle_ventas
FOR SELECT TO authenticated
USING (public.fn_es_supervisor());

-- Cajero:puede consultar solamente los detalles de las ventas que registro.
CREATE POLICY "detalle_ventas_lectura_cajero_propio"
ON public.detalle_ventas
FOR SELECT TO authenticated
USING (
    public.fn_es_cajero()
    AND EXISTS (
        SELECT 1
        FROM public.ventas v
        WHERE v.id = detalle_ventas.venta_id
          AND v.registrado_por = auth.uid()
    )
);


-- 4. POLITICAS DE PEDIDOS

-- =====================================================
-- 4. POLITICAS DE PEDIDOS
-- =====================================================

-- Eliminar politicas anteriores de lectura
DROP POLICY IF EXISTS "pedidos_lectura_admin"
ON public.pedidos;

DROP POLICY IF EXISTS "pedidos_lectura_supervisor"
ON public.pedidos;

DROP POLICY IF EXISTS "pedidos_lectura_cajero"
ON public.pedidos;

DROP POLICY IF EXISTS "pedidos_lectura_cocina"
ON public.pedidos;

-- Administrador y supervisor:
-- pueden consultar todos los pedidos.
CREATE POLICY "pedidos_lectura_supervisor"
ON public.pedidos
FOR SELECT TO authenticated
USING (public.fn_es_supervisor());

-- Cajero:
-- puede consultar pedidos para la atencion.
CREATE POLICY "pedidos_lectura_cajero"
ON public.pedidos
FOR SELECT TO authenticated
USING (public.fn_es_cajero());

-- Eliminar politicas anteriores de actualizacion
DROP POLICY IF EXISTS "pedidos_actualizacion_admin"
ON public.pedidos;

DROP POLICY IF EXISTS "pedidos_actualizacion_supervisor"
ON public.pedidos;

-- Impedir modificaciones directas desde el frontend.
-- Los cambios de estado se realizan mediante RPC:
-- fn_despachar_pedido()
-- fn_no_concretar_pedido()
REVOKE UPDATE
ON public.pedidos
FROM PUBLIC, anon, authenticated;

-- 5. POLITICAS DE DETALLE DE PEDIDOS

DROP POLICY IF EXISTS "detalle_pedidos_lectura_admin"
ON public.detalle_pedidos;

DROP POLICY IF EXISTS "detalle_pedidos_lectura_supervisor"
ON public.detalle_pedidos;

CREATE POLICY "detalle_pedidos_lectura_supervisor"
ON public.detalle_pedidos
FOR SELECT TO authenticated
USING (public.fn_es_supervisor());

DROP POLICY IF EXISTS "detalle_pedidos_lectura_cajero"
ON public.detalle_pedidos;

CREATE POLICY "detalle_pedidos_lectura_cajero"
ON public.detalle_pedidos
FOR SELECT TO authenticated
USING (public.fn_es_cajero());

DROP POLICY IF EXISTS "detalle_pedidos_lectura_cocina"
ON public.detalle_pedidos;

-- 6. POLITICAS DE PRODUCTOS Y VARIANTES

DROP POLICY IF EXISTS "productos_lectura_cocina"
ON public.productos;

DROP POLICY IF EXISTS "productos_lectura_personal"
ON public.productos;

CREATE POLICY "productos_lectura_personal"
ON public.productos
FOR SELECT TO authenticated
USING (public.fn_es_personal_activo());

DROP POLICY IF EXISTS "variantes_lectura_cocina"
ON public.variantes_producto;

DROP POLICY IF EXISTS "variantes_lectura_personal"
ON public.variantes_producto;

CREATE POLICY "variantes_lectura_personal"
ON public.variantes_producto
FOR SELECT TO authenticated
USING (public.fn_es_personal_activo());

-- 7. FUNCION: DESPACHAR PEDIDO

CREATE OR REPLACE FUNCTION public.fn_despachar_pedido(
    p_pedido_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_pedido RECORD;
    v_detalle RECORD;
    v_venta_id UUID;
BEGIN
    IF NOT public.fn_es_supervisor() THEN
        RETURN jsonb_build_object(
            'error', 'Acceso denegado'
        );
    END IF;

    SELECT *
    INTO v_pedido
    FROM public.pedidos
    WHERE id = p_pedido_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'error', 'Pedido no encontrado'
        );
    END IF;

    IF v_pedido.estado != 'Pendiente' THEN
        RETURN jsonb_build_object(
            'error', 'El pedido ya fue procesado'
        );
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.ventas
        WHERE pedido_origen = p_pedido_id
    ) THEN
        RETURN jsonb_build_object(
            'error', 'Ya existe una venta para este pedido'
        );
    END IF;

    UPDATE public.pedidos
    SET
        estado = 'Despachado',
        fecha_resolucion = NOW(),
        resuelto_por = auth.uid()
    WHERE id = p_pedido_id;

    INSERT INTO public.ventas (
        pedido_origen,
        origen,
        total,
        fecha,
        hora,
        registrado_por
    )
    VALUES (
        p_pedido_id,
        'Delivery / Pedido',
        v_pedido.total,
        (NOW() AT TIME ZONE 'America/Lima')::DATE,
        (NOW() AT TIME ZONE 'America/Lima')::TIME,
        auth.uid()
    )
    RETURNING id INTO v_venta_id;

    FOR v_detalle IN
        SELECT *
        FROM public.detalle_pedidos
        WHERE pedido_id = p_pedido_id
    LOOP
        INSERT INTO public.detalle_ventas (
            venta_id,
            producto_id,
            nombre_producto,
            variante,
            cantidad,
            precio_unitario,
            subtotal
        )
        VALUES (
            v_venta_id,
            v_detalle.producto_id,
            v_detalle.nombre_producto,
            v_detalle.variante,
            v_detalle.cantidad,
            v_detalle.precio_unitario,
            v_detalle.subtotal
        );
    END LOOP;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'venta_id', v_venta_id,
        'pedido_numero', v_pedido.numero_pedido,
        'total', v_pedido.total
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
        'error', 'No se pudo despachar el pedido'
    );
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_despachar_pedido(UUID)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_despachar_pedido(UUID)
TO authenticated;

-- 8. FUNCION: NO CONCRETAR PEDIDO

CREATE OR REPLACE FUNCTION public.fn_no_concretar_pedido(
    p_pedido_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_pedido RECORD;
BEGIN
    IF NOT public.fn_es_supervisor() THEN
        RETURN jsonb_build_object(
            'error', 'Acceso denegado'
        );
    END IF;

    SELECT *
    INTO v_pedido
    FROM public.pedidos
    WHERE id = p_pedido_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'error', 'Pedido no encontrado'
        );
    END IF;

    IF v_pedido.estado != 'Pendiente' THEN
        RETURN jsonb_build_object(
            'error', 'El pedido ya fue procesado'
        );
    END IF;

    UPDATE public.pedidos
    SET
        estado = 'No concretado',
        fecha_resolucion = NOW(),
        resuelto_por = auth.uid()
    WHERE id = p_pedido_id;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'numero_pedido', v_pedido.numero_pedido
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
        'error', 'No se pudo actualizar el pedido'
    );
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_no_concretar_pedido(UUID)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_no_concretar_pedido(UUID)
TO authenticated;

-- 9. FUNCION: REGISTRAR VENTA POS

-- Eliminar la firma antigua para requerir idempotencia.
DROP FUNCTION IF EXISTS
public.fn_registrar_venta_pos(TEXT, JSONB);

-- REGISTRAR VENTA POS
-- Roles permitidos: admin, supervisor y cajero

CREATE OR REPLACE FUNCTION public.fn_registrar_venta_pos(
    p_origen TEXT,
    p_items JSONB,
    p_clave_idempotencia TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_venta_id UUID;
    v_total NUMERIC(10,2) := 0;
    v_item JSONB;
    v_producto RECORD;
    v_variante RECORD;
    v_precio NUMERIC(8,2);
    v_nombre TEXT;
    v_variante_nombre TEXT;
    v_subtotal NUMERIC(10,2);
    v_cantidad INTEGER;
    v_items_validados JSONB := '[]'::JSONB;
    v_clave VARCHAR(64);
    v_registrado_por UUID;
BEGIN
    -- 1. Validar permisos
    IF NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object(
            'error', 'Acceso denegado'
        );
    END IF;

    -- 2. Validar clave de idempotencia
    IF p_clave_idempotencia IS NULL
       OR TRIM(p_clave_idempotencia) = '' THEN
        RETURN jsonb_build_object(
            'error', 'La clave de idempotencia es obligatoria'
        );
    END IF;

    IF LENGTH(TRIM(p_clave_idempotencia)) > 64 THEN
        RETURN jsonb_build_object(
            'error', 'La clave supera 64 caracteres'
        );
    END IF;

    v_clave := TRIM(p_clave_idempotencia);

    -- 3. Detectar ventas registradas anteriormente
    SELECT id, total, registrado_por
    INTO v_venta_id, v_total, v_registrado_por
    FROM public.ventas
    WHERE clave_idempotencia = v_clave;

    IF FOUND THEN
        IF v_registrado_por IS DISTINCT FROM auth.uid() THEN
            RETURN jsonb_build_object(
                'error', 'La clave pertenece a otro usuario'
            );
        END IF;

        RETURN jsonb_build_object(
            'exito', TRUE,
            'venta_id', v_venta_id,
            'total', v_total,
            'idempotente', TRUE
        );
    END IF;

    -- Reiniciar el total para una venta nueva
    v_total := 0;

    -- 4. Validar origen de venta
    IF p_origen IS NULL
       OR (
           TRIM(p_origen) <> 'Para Llevar'
           AND TRIM(p_origen) !~ '^Mesa (10|[1-9])$'
           AND TRIM(p_origen) <> 'Delivery / Pedido'
       ) THEN
        RETURN jsonb_build_object(
            'error', 'Origen de venta invalido'
        );
    END IF;

    -- 5. Validar lista de productos
    IF p_items IS NULL
       OR jsonb_typeof(p_items) <> 'array' THEN
        RETURN jsonb_build_object(
            'error', 'La venta necesita productos'
        );
    END IF;

    IF jsonb_array_length(p_items) = 0 THEN
        RETURN jsonb_build_object(
            'error', 'La venta necesita productos'
        );
    END IF;

    -- 6. Validar productos y calcular precios
    FOR v_item IN
        SELECT value
        FROM jsonb_array_elements(p_items)
    LOOP
        -- Validar formato del item y cantidad
        IF jsonb_typeof(v_item) <> 'object'
           OR COALESCE(v_item->>'cantidad', '')
              !~ '^[0-9]{1,9}$' THEN
            RETURN jsonb_build_object(
                'error', 'Cantidad invalida'
            );
        END IF;

        v_cantidad := (v_item->>'cantidad')::INTEGER;

        IF v_cantidad <= 0 THEN
            RETURN jsonb_build_object(
                'error', 'La cantidad debe ser mayor a cero'
            );
        END IF;

        -- Validar UUID del producto
        IF COALESCE(v_item->>'producto_id', '')
           !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
            RETURN jsonb_build_object(
                'error', 'Identificador de producto invalido'
            );
        END IF;

        SELECT
            p.id,
            p.nombre,
            p.precio_base,
            p.tiene_variantes,
            p.disponible
        INTO v_producto
        FROM public.productos p
        WHERE p.id = (v_item->>'producto_id')::UUID;

        IF NOT FOUND OR NOT v_producto.disponible THEN
            RETURN jsonb_build_object(
                'error', 'Producto no disponible'
            );
        END IF;

        -- 7. Validar variante si corresponde
        IF v_producto.tiene_variantes THEN

            IF COALESCE(v_item->>'variante_id', '')
               !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
                RETURN jsonb_build_object(
                    'error', 'Identificador de variante invalido'
                );
            END IF;

            SELECT
                vp.id,
                vp.nombre,
                vp.precio,
                vp.activo
            INTO v_variante
            FROM public.variantes_producto vp
            WHERE vp.id = (v_item->>'variante_id')::UUID
              AND vp.producto_id = v_producto.id;

            IF NOT FOUND OR NOT v_variante.activo THEN
                RETURN jsonb_build_object(
                    'error', 'Variante no disponible'
                );
            END IF;

            v_precio := v_variante.precio;

            v_nombre :=
                v_producto.nombre ||
                ' (' || v_variante.nombre || ')';

            v_variante_nombre := v_variante.nombre;

        ELSE
            v_precio := v_producto.precio_base;
            v_nombre := v_producto.nombre;
            v_variante_nombre := NULL;
        END IF;

        -- 8. Calcular subtotal y total
        v_subtotal := v_precio * v_cantidad;
        v_total := v_total + v_subtotal;

        v_items_validados :=
            v_items_validados ||
            jsonb_build_object(
                'producto_id', v_producto.id,
                'nombre_producto', v_nombre,
                'variante', v_variante_nombre,
                'cantidad', v_cantidad,
                'precio_unitario', v_precio,
                'subtotal', v_subtotal
            );

    END LOOP;

    -- 9. Registrar venta
    INSERT INTO public.ventas (
        origen,
        total,
        fecha,
        hora,
        registrado_por,
        clave_idempotencia
    )
    VALUES (
        TRIM(p_origen),
        v_total,
        (NOW() AT TIME ZONE 'America/Lima')::DATE,
        (NOW() AT TIME ZONE 'America/Lima')::TIME,
        auth.uid(),
        v_clave
    )
    RETURNING id INTO v_venta_id;

    -- 10. Registrar detalle de la venta
    FOR v_item IN
        SELECT value
        FROM jsonb_array_elements(v_items_validados)
    LOOP
        INSERT INTO public.detalle_ventas (
            venta_id,
            producto_id,
            nombre_producto,
            variante,
            cantidad,
            precio_unitario,
            subtotal
        )
        VALUES (
            v_venta_id,
            (v_item->>'producto_id')::UUID,
            v_item->>'nombre_producto',
            v_item->>'variante',
            (v_item->>'cantidad')::INTEGER,
            (v_item->>'precio_unitario')::NUMERIC(8,2),
            (v_item->>'subtotal')::NUMERIC(10,2)
        );
    END LOOP;

    -- 11. Confirmar venta
    RETURN jsonb_build_object(
        'exito', TRUE,
        'venta_id', v_venta_id,
        'total', v_total
    );

EXCEPTION
    -- Si otra solicitud registró la misma clave
    WHEN unique_violation THEN

        IF v_clave IS NOT NULL THEN
            SELECT id, total, registrado_por
            INTO v_venta_id, v_total, v_registrado_por
            FROM public.ventas
            WHERE clave_idempotencia = v_clave;

            IF FOUND THEN
                IF v_registrado_por IS DISTINCT FROM auth.uid() THEN
                    RETURN jsonb_build_object(
                        'error', 'Clave de otro usuario'
                    );
                END IF;

                RETURN jsonb_build_object(
                    'exito', TRUE,
                    'venta_id', v_venta_id,
                    'total', v_total,
                    'idempotente', TRUE
                );
            END IF;
        END IF;

        RETURN jsonb_build_object(
            'error', 'Conflicto al registrar la venta'
        );

    WHEN OTHERS THEN
        RAISE LOG 'Error en fn_registrar_venta_pos: %', SQLERRM;

        RETURN jsonb_build_object(
            'error', 'No se pudo registrar la venta POS'
        );
END;
$$;


REVOKE ALL
ON FUNCTION public.fn_registrar_venta_pos(
    TEXT, JSONB, TEXT
)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_registrar_venta_pos(
    TEXT, JSONB, TEXT
)
TO authenticated;

-- 10. FUNCION: ESTADISTICAS DEL DASHBOARD


-- =====================================================
-- ESTADÍSTICAS DEL DASHBOARD
-- Acceso: Administrador y Supervisor
-- =====================================================

CREATE OR REPLACE FUNCTION public.fn_estadisticas_dashboard()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_ventas_hoy NUMERIC(10,2) := 0;
    v_pedidos_pend INTEGER := 0;
    v_plato_estrella TEXT := '-';

    -- Fecha actual de Peru
    v_hoy DATE :=
        (NOW() AT TIME ZONE 'America/Lima')::DATE;

    v_dia DATE;
    v_dias JSONB := '[]'::JSONB;
    v_total_dia NUMERIC(10,2);
    v_i INTEGER;

BEGIN
    -- Verificar que sea administrador o supervisor
    IF NOT public.fn_es_supervisor() THEN
        RETURN jsonb_build_object(
            'error',
            'Acceso denegado: se requiere rol administrador o supervisor'
        );
    END IF;

    -- 1. Total vendido hoy
    SELECT COALESCE(SUM(total), 0)
    INTO v_ventas_hoy
    FROM public.ventas
    WHERE fecha = v_hoy;

    -- 2. Cantidad de pedidos pendientes
    SELECT COUNT(*)
    INTO v_pedidos_pend
    FROM public.pedidos
    WHERE estado = 'Pendiente';

    -- 3. Producto más vendido
    SELECT dv.nombre_producto
    INTO v_plato_estrella
    FROM public.detalle_ventas dv
    GROUP BY dv.nombre_producto
    ORDER BY SUM(dv.cantidad) DESC
    LIMIT 1;

    -- 4. Ventas de los últimos 7 días
    FOR v_i IN 0..6 LOOP

        v_dia := v_hoy - (6 - v_i);

        SELECT COALESCE(SUM(total), 0)
        INTO v_total_dia
        FROM public.ventas
        WHERE fecha = v_dia;

        v_dias :=
            v_dias ||
            jsonb_build_object(
                'fecha', v_dia,
                'total', v_total_dia
            );

    END LOOP;

    -- 5. Devolver estadísticas al dashboard
    RETURN jsonb_build_object(
        'ventas_hoy', v_ventas_hoy,
        'pedidos_pendientes', v_pedidos_pend,
        'plato_estrella',
            COALESCE(v_plato_estrella, '-'),
        'ultimos_7_dias', v_dias,
        'meta_diaria', 500
    );

END;
$$;


REVOKE ALL
ON FUNCTION public.fn_estadisticas_dashboard()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_estadisticas_dashboard()
TO authenticated;

-- 11. FUNCION AUXILIAR: NOTAS DE COCINA

CREATE OR REPLACE FUNCTION
public.fn_extraer_notas_cocina(p_notas TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_segmentos TEXT[];
    v_seg TEXT;
    v_notas TEXT[] := ARRAY[]::TEXT[];
    v_limpio TEXT;
BEGIN
    IF NULLIF(TRIM(p_notas), '') IS NULL THEN
        RETURN '(sin notas de preparación)';
    END IF;

    v_segmentos :=
        regexp_split_to_array(
            p_notas,
            E'[\r\n,;]+'
        );

    FOREACH v_seg IN ARRAY v_segmentos
    LOOP
        v_limpio := TRIM(v_seg);

        IF v_limpio = '' THEN
            CONTINUE;
        END IF;

        IF v_limpio ~* 
           '(vuelto|pago|billete|efectivo|yape|plin)' THEN
            CONTINUE;
        END IF;

        IF v_limpio ~*
           '(\+?51)?\s*9[0-9]{8}|llamar|whatsapp|contacto' THEN
            CONTINUE;
        END IF;

        IF v_limpio ~*
           '(piso|dpto|departamento|edificio|recepción|vigilancia|portón|puerta|referencia|entregar)' THEN
            CONTINUE;
        END IF;

        v_notas := array_append(
            v_notas, v_limpio
        );
    END LOOP;

    IF COALESCE(array_length(v_notas, 1), 0) = 0 THEN
        RETURN '(sin notas de preparación)';
    END IF;

    RETURN array_to_string(v_notas, ', ');
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_extraer_notas_cocina(TEXT)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_extraer_notas_cocina(TEXT)
TO authenticated;

-- 12. FUNCION: CONSULTAR PEDIDOS PARA COCINA

CREATE OR REPLACE FUNCTION public.fn_pedidos_cocina()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_pedidos JSONB;
BEGIN
    IF NOT (
        public.fn_es_cocina()
        OR public.fn_es_admin()
    ) THEN
        RETURN jsonb_build_object(
            'error', 'Acceso denegado'
        );
    END IF;

    SELECT jsonb_agg(
        jsonb_build_object(
            'id', p.id,
            'numero_pedido', p.numero_pedido,
            'tipo_pedido', 'Delivery Web',
            'estado_pedido', p.estado,
            'hora_pedido',
                to_char(
                    p.creado_en
                        AT TIME ZONE 'America/Lima',
                    'HH24:MI'
                ),
            'creado_en', p.creado_en,

            -- No exponer notas libres historicas.
            'notas_preparacion',
                CASE
                    WHEN NULLIF(TRIM(p.notas), '') IS NULL
                    THEN '(sin notas de preparación)'
                    ELSE '(consultar observaciones con supervisor)'
                END,

            'platillos', (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'nombre_producto', dp.nombre_producto,
                        'variante',
                            COALESCE(dp.variante, 'Estandar'),
                        'cantidad', dp.cantidad
                    )
                )
                FROM public.detalle_pedidos dp
                WHERE dp.pedido_id = p.id
            )
        )
        ORDER BY p.creado_en ASC
    )
    INTO v_pedidos
    FROM public.pedidos p
    WHERE p.estado IN ('Pendiente', 'Despachado');

    RETURN jsonb_build_object(
        'exito', TRUE,
        'data', COALESCE(v_pedidos, '[]'::JSONB)
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
        'error', 'No se pudieron consultar las comandas'
    );
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_pedidos_cocina()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_pedidos_cocina()
TO authenticated;
COMMIT;