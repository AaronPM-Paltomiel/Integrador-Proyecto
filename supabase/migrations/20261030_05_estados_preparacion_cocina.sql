BEGIN;
-- 1. AGREGAR E INICIALIZAR COLUMNA estado_preparacion

DO $$
DECLARE
    v_columna_existia BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'pedidos'
          AND column_name = 'estado_preparacion'
    ) INTO v_columna_existia;

    -- A. Primera instalación: la columna no existe
    IF NOT v_columna_existia THEN
        -- 1. Agregar columna inicialmente sin default para poblar con precisión
        ALTER TABLE public.pedidos
        ADD COLUMN estado_preparacion VARCHAR(20);

        -- 2. Poblar pedidos existentes según su estado comercial:
        --    - Despachados: ya fueron atendidos, quedan en 'Listo'.
        --    - Pendientes y otros: quedan en 'Pendiente'.
        UPDATE public.pedidos
        SET estado_preparacion = CASE
            WHEN estado = 'Despachado' THEN 'Listo'
            ELSE 'Pendiente'
        END;
    ELSE
        -- B. Re-ejecución segura:
        -- 1. Solo poblar filas que pudieran tener NULL
        UPDATE public.pedidos
        SET estado_preparacion = CASE
            WHEN estado = 'Despachado' THEN 'Listo'
            ELSE 'Pendiente'
        END
        WHERE estado_preparacion IS NULL;

        -- 2. Sincronizar pedidos comercialmente 'Despachado' que hayan quedado
        --    en 'Pendiente' por un DEFAULT previo. Como están despachados y
        --    cerrados comercialmente, su preparación está concluida ('Listo').
        --    IMPORTANTE: Los pedidos con estado = 'Pendiente' NUNCA son tocados
        --    aquí, preservando intacto el progreso de cocina ('En preparación' o 'Listo').
        UPDATE public.pedidos
        SET estado_preparacion = 'Listo'
        WHERE estado = 'Despachado'
          AND estado_preparacion = 'Pendiente';
    END IF;
END;
$$;

-- Establecer el valor por defecto para nuevos pedidos futuros
ALTER TABLE public.pedidos
ALTER COLUMN estado_preparacion SET DEFAULT 'Pendiente';

-- Establecer NOT NULL para garantizar consistencia e integridad
ALTER TABLE public.pedidos
ALTER COLUMN estado_preparacion SET NOT NULL;

-- Restricción CHECK para los 3 estados operativos permitidos
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'public.pedidos'::regclass
          AND conname = 'pedidos_estado_preparacion_check'
    ) THEN
        ALTER TABLE public.pedidos
        ADD CONSTRAINT pedidos_estado_preparacion_check
        CHECK (
            estado_preparacion IN (
                'Pendiente',
                'En preparación',
                'Listo'
            )
        );
    END IF;
END;
$$;

COMMENT ON COLUMN public.pedidos.estado_preparacion IS
'Estado operativo de preparación en cocina: Pendiente, En preparación, Listo. Independiente del estado comercial.';


-- 2. RPC: ACTUALIZAR ESTADO DE PREPARACIÓN DE UN PEDIDO
-- Roles permitidos: cocina y admin activo.
-- Transiciones permitidas: 'Pendiente' -> 'En preparación' -> 'Listo'.
-- Bloquea la fila con FOR UPDATE para evitar colisiones.
-- Es idempotente ante reintentos.
-- No genera ventas ni modifica datos comerciales.

CREATE OR REPLACE FUNCTION public.fn_actualizar_estado_preparacion(
    p_pedido_id UUID,
    p_nuevo_estado TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_pedido RECORD;
    v_estado_actual TEXT;
BEGIN
    -- 1. Validar autenticación
    IF auth.uid() IS NULL THEN
        RETURN jsonb_build_object(
            'error', 'Usuario no autenticado'
        );
    END IF;

    -- 2. Validar rol: exclusivo para cocina y administrador activo
    IF NOT (
        public.fn_es_cocina()
        OR public.fn_es_admin()
    ) THEN
        RETURN jsonb_build_object(
            'error', 'Acceso denegado: solo el personal de cocina o administrador puede cambiar el estado de preparación'
        );
    END IF;

    -- 3. Validar nuevo estado solicitado
    IF p_nuevo_estado IS NULL OR p_nuevo_estado NOT IN ('En preparación', 'Listo') THEN
        RETURN jsonb_build_object(
            'error', 'Estado inválido. Solo se permite avanzar a "En preparación" o "Listo"'
        );
    END IF;

    -- 4. Bloquear y consultar el pedido
    SELECT id, numero_pedido, estado, estado_preparacion
    INTO v_pedido
    FROM public.pedidos
    WHERE id = p_pedido_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'error', 'Pedido no encontrado'
        );
    END IF;

    -- 5. No permitir modificar pedidos comercialmente cerrados
    IF v_pedido.estado != 'Pendiente' THEN
        RETURN jsonb_build_object(
            'error', 'No se puede modificar la preparación de un pedido que ya está ' || LOWER(v_pedido.estado)
        );
    END IF;

    v_estado_actual := COALESCE(v_pedido.estado_preparacion, 'Pendiente');

    -- 6. Idempotencia: si ya está en el estado solicitado
    IF v_estado_actual = p_nuevo_estado THEN
        RETURN jsonb_build_object(
            'exito', TRUE,
            'pedido_id', v_pedido.id,
            'numero_pedido', v_pedido.numero_pedido,
            'estado_preparacion', v_estado_actual,
            'idempotente', TRUE
        );
    END IF;

    -- 7. Validar transiciones estrictas:
    --    - 'Pendiente' -> 'En preparación'
    --    - 'En preparación' -> 'Listo'
    IF v_estado_actual = 'Listo' THEN
        RETURN jsonb_build_object(
            'error', 'El pedido ya está listo para despacho y no puede retroceder de estado'
        );
    END IF;

    IF v_estado_actual = 'Pendiente' AND p_nuevo_estado != 'En preparación' THEN
        RETURN jsonb_build_object(
            'error', 'Un pedido pendiente debe pasar primero a "En preparación" antes de marcarse como "Listo"'
        );
    END IF;

    IF v_estado_actual = 'En preparación' AND p_nuevo_estado != 'Listo' THEN
        RETURN jsonb_build_object(
            'error', 'Un pedido en preparación solo puede avanzar a "Listo"'
        );
    END IF;

    -- 8. Actualizar únicamente el estado de preparación
    UPDATE public.pedidos
    SET estado_preparacion = p_nuevo_estado
    WHERE id = p_pedido_id;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'pedido_id', v_pedido.id,
        'numero_pedido', v_pedido.numero_pedido,
        'estado_preparacion_anterior', v_estado_actual,
        'estado_preparacion', p_nuevo_estado
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
        'error', 'No se pudo actualizar el estado de preparación'
    );
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_actualizar_estado_preparacion(UUID, TEXT)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_actualizar_estado_preparacion(UUID, TEXT)
TO authenticated;


-- 3. ACTUALIZAR fn_pedidos_cocina
-- Devuelve pedidos con estado comercial 'Pendiente' en cualquiera de
-- sus estados de preparación ('Pendiente', 'En preparación', 'Listo').
-- Incluye estado_preparacion.
-- Protege datos privados: indica si existen observaciones sin revelar texto libre.
-- Al despacharse o cancelarse comercialmente, desaparecen de la vista de cocina.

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
            'estado_preparacion', COALESCE(p.estado_preparacion, 'Pendiente'),
            'hora_pedido',
                to_char(
                    p.creado_en
                        AT TIME ZONE 'America/Lima',
                    'HH24:MI'
                ),
            'creado_en', p.creado_en,

            -- Protección de datos privados: no exponer el texto libre de pedidos.notas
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
    WHERE p.estado = 'Pendiente';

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
