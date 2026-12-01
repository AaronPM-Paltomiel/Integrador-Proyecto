BEGIN;

-- D'MONSTER - ETAPA 1: METODOS DE PAGO EN EL POS
-- 1. COLUMNAS NECESARIAS

ALTER TABLE public.ventas
ADD COLUMN IF NOT EXISTS forma_pago VARCHAR(30);

ALTER TABLE public.ventas
ADD COLUMN IF NOT EXISTS firma_operacion TEXT;

-- 2. RESTRICCION DE METODOS DE PAGO

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'public.ventas'::regclass
          AND conname = 'ventas_forma_pago_check'
    ) THEN
        ALTER TABLE public.ventas
        ADD CONSTRAINT ventas_forma_pago_check
        CHECK (
            forma_pago IS NULL
            OR forma_pago IN (
                'efectivo',
                'tarjeta',
                'yape',
                'plin',
                'no_especificado'
            )
        );
    END IF;
END;
$$;

COMMENT ON COLUMN public.ventas.forma_pago IS
'Metodo de pago de la venta. Los registros historicos desconocidos pueden permanecer NULL.';

COMMENT ON COLUMN public.ventas.firma_operacion IS
'Firma de integridad para validar que una clave de idempotencia corresponde a la misma operacion.';

-- 3. RECUPERAR METODOS DE PAGO DE PEDIDOS WEB HISTORICOS

UPDATE public.ventas v
SET forma_pago = LOWER(TRIM(p.forma_pago))
FROM public.pedidos p
WHERE v.pedido_origen = p.id
  AND v.forma_pago IS NULL
  AND p.forma_pago IS NOT NULL
  AND LOWER(TRIM(p.forma_pago)) IN (
      'efectivo',
      'tarjeta',
      'yape',
      'plin'
  );

-- Las ventas presenciales historicas permanecen sin metodo conocido.
-- No se asigna efectivo por defecto a registros antiguos.

-- 4. RPC: REGISTRAR VENTA POS

DROP FUNCTION IF EXISTS
public.fn_registrar_venta_pos(TEXT, JSONB, TEXT, TEXT);

DROP FUNCTION IF EXISTS
public.fn_registrar_venta_pos(TEXT, JSONB, TEXT);

DROP FUNCTION IF EXISTS
public.fn_registrar_venta_pos(TEXT, JSONB);

CREATE FUNCTION public.fn_registrar_venta_pos(
    p_origen TEXT,
    p_items JSONB,
    p_clave_idempotencia TEXT,
    p_forma_pago TEXT DEFAULT 'efectivo'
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
    v_forma_pago TEXT;
    v_firma_operacion TEXT;
    v_firma_existente TEXT;

BEGIN

    -- 1. VALIDAR ROL

    IF NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object(
            'error',
            'Acceso denegado: se requiere rol de cajero, supervisor o administrador'
        );
    END IF;

    -- 2. VALIDAR CLAVE DE IDEMPOTENCIA

    IF p_clave_idempotencia IS NULL
       OR TRIM(p_clave_idempotencia) = '' THEN

        RETURN jsonb_build_object(
            'error',
            'La clave de idempotencia es obligatoria'
        );
    END IF;

    IF LENGTH(TRIM(p_clave_idempotencia)) > 64 THEN
        RETURN jsonb_build_object(
            'error',
            'La clave supera 64 caracteres'
        );
    END IF;

    v_clave := TRIM(p_clave_idempotencia);

    -- 3. VALIDAR METODO DE PAGO

    v_forma_pago := LOWER(TRIM(COALESCE(p_forma_pago, '')));

    IF v_forma_pago NOT IN (
        'efectivo',
        'tarjeta',
        'yape',
        'plin'
    ) THEN
        RETURN jsonb_build_object(
            'error',
            'Metodo de pago invalido'
        );
    END IF;

    -- 4. VALIDAR ORIGEN

    IF p_origen IS NULL
       OR (
           TRIM(p_origen) <> 'Para Llevar'
           AND TRIM(p_origen) !~ '^Mesa (10|[1-9])$'
           AND TRIM(p_origen) <> 'Delivery / Pedido'
       ) THEN

        RETURN jsonb_build_object(
            'error',
            'Origen de venta invalido'
        );
    END IF;

    -- 5. VALIDAR LISTA DE PRODUCTOS

    IF p_items IS NULL
       OR jsonb_typeof(p_items) <> 'array'
       OR jsonb_array_length(p_items) = 0 THEN

        RETURN jsonb_build_object(
            'error',
            'La venta necesita al menos un producto'
        );
    END IF;

    -- 6. GENERAR FIRMA DE LA OPERACION

    v_firma_operacion := md5(
        jsonb_build_object(
            'origen', TRIM(p_origen),
            'forma_pago', v_forma_pago,
            'items', p_items
        )::TEXT
    );

    -- 7. COMPROBAR SI LA CLAVE YA EXISTE

    SELECT
        id,
        total,
        registrado_por,
        forma_pago,
        firma_operacion
    INTO
        v_venta_id,
        v_total,
        v_registrado_por,
        v_forma_pago,
        v_firma_existente
    FROM public.ventas
    WHERE clave_idempotencia = v_clave
    FOR UPDATE;

    IF FOUND THEN

        IF v_registrado_por IS DISTINCT FROM auth.uid() THEN
            RETURN jsonb_build_object(
                'error',
                'La clave pertenece a otro usuario'
            );
        END IF;

        IF v_firma_existente IS NULL THEN
            RETURN jsonb_build_object(
                'error',
                'La clave ya existe, pero no tiene firma verificable. Se requiere revision manual.'
            );
        END IF;

        IF v_firma_existente <> v_firma_operacion THEN
            RETURN jsonb_build_object(
                'error',
                'La clave ya fue utilizada con datos diferentes. No se modifico la venta original.'
            );
        END IF;

        RETURN jsonb_build_object(
            'exito', TRUE,
            'venta_id', v_venta_id,
            'total', v_total,
            'forma_pago', v_forma_pago,
            'idempotente', TRUE
        );

    END IF;

    -- 8. VALIDAR Y CALCULAR PRODUCTOS DESDE LA BASE DE DATOS

    FOR v_item IN
        SELECT value
        FROM jsonb_array_elements(p_items)
    LOOP

        IF jsonb_typeof(v_item) <> 'object'
           OR COALESCE(v_item->>'cantidad', '') !~ '^[0-9]{1,9}$' THEN

            RETURN jsonb_build_object(
                'error',
                'Cantidad invalida en uno de los productos'
            );
        END IF;

        v_cantidad := (v_item->>'cantidad')::INTEGER;

        IF v_cantidad <= 0 THEN
            RETURN jsonb_build_object(
                'error',
                'La cantidad debe ser mayor a cero'
            );
        END IF;

        IF COALESCE(v_item->>'producto_id', '')
           !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN

            RETURN jsonb_build_object(
                'error',
                'Identificador de producto invalido'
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
                'error',
                'Producto no disponible en la carta'
            );
        END IF;

        -- VALIDAR VARIANTE

        IF v_producto.tiene_variantes THEN

            IF COALESCE(v_item->>'variante_id', '')
               !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN

                RETURN jsonb_build_object(
                    'error',
                    'Identificador de variante invalido para: ' || v_producto.nombre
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
                    'error',
                    'Variante no disponible para: ' || v_producto.nombre
                );
            END IF;

            v_precio := v_variante.precio;
            v_nombre := v_producto.nombre || ' (' || v_variante.nombre || ')';
            v_variante_nombre := v_variante.nombre;

        ELSE

            v_precio := v_producto.precio_base;
            v_nombre := v_producto.nombre;
            v_variante_nombre := NULL;

        END IF;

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

    -- 9. REGISTRAR CABECERA

    INSERT INTO public.ventas (
        origen,
        total,
        fecha,
        hora,
        registrado_por,
        clave_idempotencia,
        forma_pago,
        firma_operacion
    )
    VALUES (
        TRIM(p_origen),
        v_total,
        (NOW() AT TIME ZONE 'America/Lima')::DATE,
        (NOW() AT TIME ZONE 'America/Lima')::TIME,
        auth.uid(),
        v_clave,
        v_forma_pago,
        v_firma_operacion
    )
    RETURNING id INTO v_venta_id;

    -- 10. REGISTRAR DETALLES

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

    RETURN jsonb_build_object(
        'exito', TRUE,
        'venta_id', v_venta_id,
        'total', v_total,
        'forma_pago', v_forma_pago
    );

EXCEPTION

    WHEN unique_violation THEN

        SELECT
            id,
            total,
            registrado_por,
            forma_pago,
            firma_operacion
        INTO
            v_venta_id,
            v_total,
            v_registrado_por,
            v_forma_pago,
            v_firma_existente
        FROM public.ventas
        WHERE clave_idempotencia = v_clave;

        IF FOUND THEN

            IF v_registrado_por IS DISTINCT FROM auth.uid() THEN
                RETURN jsonb_build_object(
                    'error',
                    'La clave pertenece a otro usuario'
                );
            END IF;

            IF v_firma_existente IS NULL
               OR v_firma_existente <> v_firma_operacion THEN

                RETURN jsonb_build_object(
                    'error',
                    'La clave ya fue utilizada con otra operacion'
                );
            END IF;

            RETURN jsonb_build_object(
                'exito', TRUE,
                'venta_id', v_venta_id,
                'total', v_total,
                'forma_pago', v_forma_pago,
                'idempotente', TRUE
            );

        END IF;

        RAISE LOG 'Error de unicidad en fn_registrar_venta_pos: %', SQLERRM;

        RETURN jsonb_build_object(
            'error',
            'Se detecto un conflicto de unicidad'
        );

    WHEN OTHERS THEN

        RAISE LOG 'Error en fn_registrar_venta_pos: %', SQLERRM;

        RETURN jsonb_build_object(
            'error',
            'No se pudo registrar la venta en el servidor'
        );

END;
$$;

REVOKE ALL ON FUNCTION
public.fn_registrar_venta_pos(TEXT, JSONB, TEXT, TEXT)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
public.fn_registrar_venta_pos(TEXT, JSONB, TEXT, TEXT)
TO authenticated, service_role;

-- 5. RPC: DESPACHAR PEDIDO WEB

DROP FUNCTION IF EXISTS public.fn_despachar_pedido(UUID);

CREATE FUNCTION public.fn_despachar_pedido(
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
            'error',
            'Acceso denegado: se requiere rol de supervisor o administrador'
        );
    END IF;

    SELECT *
    INTO v_pedido
    FROM public.pedidos
    WHERE id = p_pedido_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'error',
            'Pedido no encontrado'
        );
    END IF;

    IF v_pedido.estado <> 'Pendiente' THEN
        RETURN jsonb_build_object(
            'error',
            'El pedido ya fue procesado: estado actual ' || v_pedido.estado
        );
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.ventas
        WHERE pedido_origen = p_pedido_id
    ) THEN
        RETURN jsonb_build_object(
            'error',
            'Ya existe una venta registrada para este pedido'
        );
    END IF;

    IF v_pedido.forma_pago IS NOT NULL
       AND LOWER(TRIM(v_pedido.forma_pago)) NOT IN (
           'efectivo',
           'tarjeta',
           'yape',
           'plin'
       ) THEN

        RETURN jsonb_build_object(
            'error',
            'El pedido contiene un metodo de pago no valido'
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
        registrado_por,
        forma_pago
    )
    VALUES (
        p_pedido_id,
        'Delivery / Pedido',
        v_pedido.total,
        (NOW() AT TIME ZONE 'America/Lima')::DATE,
        (NOW() AT TIME ZONE 'America/Lima')::TIME,
        auth.uid(),
        CASE
            WHEN v_pedido.forma_pago IS NULL THEN NULL
            ELSE LOWER(TRIM(v_pedido.forma_pago))
        END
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
        'forma_pago', v_pedido.forma_pago,
        'total', v_pedido.total
    );

EXCEPTION

    WHEN OTHERS THEN

        RAISE LOG 'Error en fn_despachar_pedido: %', SQLERRM;

        RETURN jsonb_build_object(
            'error',
            'Error al despachar el pedido en el servidor'
        );

END;
$$;

REVOKE ALL ON FUNCTION
public.fn_despachar_pedido(UUID)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
public.fn_despachar_pedido(UUID)
TO authenticated, service_role;

-- 6. RPC: MIS VENTAS DEL CAJERO

DROP FUNCTION IF EXISTS public.fn_mis_ventas_cajero();

CREATE FUNCTION public.fn_mis_ventas_cajero()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$

DECLARE
    v_ventas JSONB;

BEGIN

    IF NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object(
            'error',
            'Acceso denegado: se requiere rol de cajero'
        );
    END IF;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', v.id,
                'origen', v.origen,
                'forma_pago', COALESCE(
                    v.forma_pago,
                    'no_especificado'
                ),
                'total', v.total,
                'fecha', v.fecha,
                'hora', v.hora,
                'creado_en', v.creado_en
            )
            ORDER BY v.fecha DESC, v.hora DESC
        ),
        '[]'::JSONB
    )
    INTO v_ventas
    FROM public.ventas v
    WHERE v.registrado_por = auth.uid()
      AND v.fecha = (NOW() AT TIME ZONE 'America/Lima')::DATE;

    RETURN v_ventas;

END;
$$;

REVOKE ALL ON FUNCTION
public.fn_mis_ventas_cajero()
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
public.fn_mis_ventas_cajero()
TO authenticated, service_role;

COMMIT;
