BEGIN;

-- D'MONSTER - ETAPA 1 (CORRECCION): DEFECTO SELECT INTO EN fn_registrar_venta_pos
-- Parte de la definicion exacta de 20261130_07_metodos_pago_pos.sql (produccion).
-- Utiliza un RECORD dedicado (v_venta_existente) para las consultas de idempotencia
-- (busqueda inicial y manejador unique_violation), evitando sobrescribir v_total y
-- v_forma_pago con NULL cuando no existe una venta previa.

CREATE OR REPLACE FUNCTION public.fn_registrar_venta_pos(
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
    v_forma_pago TEXT;
    v_firma_operacion TEXT;
    v_venta_existente RECORD;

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
    INTO v_venta_existente
    FROM public.ventas
    WHERE clave_idempotencia = v_clave
    FOR UPDATE;

    IF FOUND THEN

        IF v_venta_existente.registrado_por IS DISTINCT FROM auth.uid() THEN
            RETURN jsonb_build_object(
                'error',
                'La clave pertenece a otro usuario'
            );
        END IF;

        IF v_venta_existente.firma_operacion IS NULL THEN
            RETURN jsonb_build_object(
                'error',
                'La clave ya existe, pero no tiene firma verificable. Se requiere revision manual.'
            );
        END IF;

        IF v_venta_existente.firma_operacion <> v_firma_operacion THEN
            RETURN jsonb_build_object(
                'error',
                'La clave ya fue utilizada con datos diferentes. No se modifico la venta original.'
            );
        END IF;

        RETURN jsonb_build_object(
            'exito', TRUE,
            'venta_id', v_venta_existente.id,
            'total', v_venta_existente.total,
            'forma_pago', v_venta_existente.forma_pago,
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
        INTO v_venta_existente
        FROM public.ventas
        WHERE clave_idempotencia = v_clave;

        IF FOUND THEN

            IF v_venta_existente.registrado_por IS DISTINCT FROM auth.uid() THEN
                RETURN jsonb_build_object(
                    'error',
                    'La clave pertenece a otro usuario'
                );
            END IF;

            IF v_venta_existente.firma_operacion IS NULL
               OR v_venta_existente.firma_operacion <> v_firma_operacion THEN

                RETURN jsonb_build_object(
                    'error',
                    'La clave ya fue utilizada con otra operacion'
                );
            END IF;

            RETURN jsonb_build_object(
                'exito', TRUE,
                'venta_id', v_venta_existente.id,
                'total', v_venta_existente.total,
                'forma_pago', v_venta_existente.forma_pago,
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

COMMIT;
