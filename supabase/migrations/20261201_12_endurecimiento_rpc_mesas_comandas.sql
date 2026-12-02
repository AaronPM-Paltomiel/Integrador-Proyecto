BEGIN;

-- =============================================================================
-- D'MONSTER — ETAPA 2, FASE 4C (MIGRACION 12)
-- Endurecimiento transaccional definitivo de RPCs de Mesas, Comandas y POS
-- =============================================================================
-- Alcance estricto:
--   1. NO modifica Migraciones 08, 09, 10 ni 11 (cambios 100 % aditivos y versionados).
--   2. Agrega version_fila BIGINT NOT NULL DEFAULT 1 (CHECK >= 1) en comandas,
--      detalle_comandas, mesas y configuracion_operativa (preserva datos existentes).
--   3. Endurece fn_registrar_venta_pos en modo estrictamente fail-closed (Paso 7
--      historico antes de Paso 7b; sin COALESCE(..., FALSE); rechaza si falta la
--      configuracion o si su valor es NULL/TRUE; solo permite nuevas Mesa 1..99 si
--      existe exactamente valor_booleano = FALSE).
--   4. Establece modos operativos mutuamente excluyentes en fn_abrir_comanda:
--      nuevas aperturas tipo 'mesa' exigen bloquear_venta_directa_mesas = TRUE
--      con FOR SHARE (fail-closed si falta fila o es FALSE); 'para_llevar' operativo
--      en ambos modos; recuperaciones idempotentes confirmadas preservadas.
--   5. Endurece fn_admin_configurar_modulo_mesas: exige p_version_esperada al
--      mutar, bloquea FOR UPDATE (orden canonico nivel 2) e impide transicion a
--      FALSE mientras existan mesas reservadas, lotes activos/listos sin retirar
--      o avisos de anulacion/cancelacion de mesa pendientes en cocina.
--   6. Agrega helper interno _fn_comanda_calcular_firma_cuenta (SHA-256 via
--      extensions.digest) expuesto en fn_obtener_comanda_detalle y exigido junto
--      a p_total_esperado y p_version_esperada en fn_cerrar_y_cobrar_comanda.
--   7. Exige p_detalle_ids no nulo/no vacio/sin duplicados y p_versiones_esperadas
--      en fn_comanda_enviar_a_cocina (impide arrastrar borradores concurrentes o
--      modificados).
--   8. Exige control optimista version_fila en editar_borrador, retirar_borrador,
--      anular_item_enviado, solicitar_cuenta, reabrir_cuenta, cancelar,
--      cerrar_y_cobrar_comanda y admin_guardar_mesa (edicion).
--   9. Elimina sobrecargas antiguas mediante DROP FUNCTION dentro de la misma
--      transaccion (cero firmas antiguas accesibles para bypass), preservando
--      recuperacion idempotente de operaciones confirmadas pre-Migracion 12.
--  10. No altera fn_actualizar_estado_preparacion, fn_crear_pedido,
--      fn_despachar_pedido ni cocina post-pago.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. EXTENSIONES Y COLUMNAS DE VERSIONAMIENTO OPTIMISTA
-- -----------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

ALTER TABLE public.comandas
    ADD COLUMN IF NOT EXISTS version_fila BIGINT NOT NULL DEFAULT 1;
ALTER TABLE public.comandas
    DROP CONSTRAINT IF EXISTS comandas_version_fila_check;
ALTER TABLE public.comandas
    ADD CONSTRAINT comandas_version_fila_check CHECK (version_fila >= 1);

ALTER TABLE public.detalle_comandas
    ADD COLUMN IF NOT EXISTS version_fila BIGINT NOT NULL DEFAULT 1;
ALTER TABLE public.detalle_comandas
    DROP CONSTRAINT IF EXISTS detalle_comandas_version_fila_check;
ALTER TABLE public.detalle_comandas
    ADD CONSTRAINT detalle_comandas_version_fila_check CHECK (version_fila >= 1);

ALTER TABLE public.mesas
    ADD COLUMN IF NOT EXISTS version_fila BIGINT NOT NULL DEFAULT 1;
ALTER TABLE public.mesas
    DROP CONSTRAINT IF EXISTS mesas_version_fila_check;
ALTER TABLE public.mesas
    ADD CONSTRAINT mesas_version_fila_check CHECK (version_fila >= 1);

ALTER TABLE public.configuracion_operativa
    ADD COLUMN IF NOT EXISTS version_fila BIGINT NOT NULL DEFAULT 1;
ALTER TABLE public.configuracion_operativa
    DROP CONSTRAINT IF EXISTS config_operativa_version_fila_check;
ALTER TABLE public.configuracion_operativa
    ADD CONSTRAINT config_operativa_version_fila_check CHECK (version_fila >= 1);

-- -----------------------------------------------------------------------------
-- 1. HELPER INTERNO SHA-256 PARA FIRMA DETERMINISTA DE CUENTA COMERCIAL
--    Insensible a timestamps volatiles y a estados de preparacion de cocina
--    ('enviado', 'en_preparacion', 'listo' se normalizan como 'activo').
--    Sensible a identidad de comanda, estado comercial, borradores, items,
--    productos, variantes, nombres snapshot, cantidades, precios, subtotales,
--    observaciones y anulaciones.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fn_comanda_calcular_firma_cuenta(
    p_comanda_id UUID
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_comanda RECORD;
    v_items JSONB;
    v_borradores INTEGER;
    v_total_cobrable NUMERIC(10,2);
    v_canonical JSONB;
BEGIN
    SELECT id, tipo_servicio, mesa_id, estado
    INTO v_comanda
    FROM public.comandas
    WHERE id = p_comanda_id;

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT
        COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', d.id,
                'producto_id', d.producto_id,
                'variante_id', d.variante_id,
                'nombre', d.nombre_producto_snapshot,
                'variante', d.variante_snapshot,
                'cantidad', d.cantidad,
                'precio', d.precio_unitario_snapshot,
                'subtotal', d.subtotal_snapshot,
                'obs', d.observaciones,
                'estado_comercial', CASE
                    WHEN d.estado_item = 'borrador' THEN 'borrador'
                    WHEN d.estado_item = 'anulado' THEN 'anulado'
                    ELSE 'activo'
                END,
                'anulado', (d.estado_item = 'anulado'),
                'motivo_anulacion', d.motivo_anulacion
            )
            ORDER BY d.id ASC
        ), '[]'::JSONB),
        COUNT(*) FILTER (WHERE d.estado_item = 'borrador'),
        COALESCE(SUM(CASE WHEN d.estado_item <> 'anulado' THEN d.subtotal_snapshot ELSE 0 END), 0::NUMERIC(10,2))
    INTO v_items, v_borradores, v_total_cobrable
    FROM public.detalle_comandas d
    WHERE d.comanda_id = p_comanda_id;

    v_canonical := jsonb_build_object(
        'v', 1,
        'comanda_id', v_comanda.id,
        'tipo_servicio', v_comanda.tipo_servicio,
        'mesa_id', v_comanda.mesa_id,
        'estado', v_comanda.estado,
        'items_borrador', v_borradores,
        'total_cobrable', v_total_cobrable,
        'items', v_items
    );

    RETURN encode(extensions.digest(convert_to(v_canonical::TEXT, 'UTF8'), 'sha256'), 'hex');
END;
$$;

REVOKE ALL ON FUNCTION public._fn_comanda_calcular_firma_cuenta(UUID)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_comanda_calcular_firma_cuenta(UUID)
TO service_role;

-- -----------------------------------------------------------------------------
-- 2. public.fn_registrar_venta_pos (FAIL-CLOSED EN PASO 7b)
--    Misma firma exacta (sin sobrecargas). Preserva Paso 7 historico antes de 7b.
-- -----------------------------------------------------------------------------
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
    v_clave TEXT;
    v_forma_pago TEXT;
    v_origen TEXT;
    v_bloquear_mesas BOOLEAN;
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
    IF v_forma_pago NOT IN ('efectivo', 'tarjeta', 'yape', 'plin') THEN
        RETURN jsonb_build_object('error', 'Metodo de pago invalido');
    END IF;

    -- 4. VALIDAR ORIGEN
    v_origen := TRIM(COALESCE(p_origen, ''));
    IF v_origen = ''
       OR (
           v_origen <> 'Para Llevar'
           AND v_origen !~ '^Mesa [1-9][0-9]?$'
           AND v_origen <> 'Delivery / Pedido'
       ) THEN
        RETURN jsonb_build_object('error', 'Origen de venta invalido');
    END IF;

    -- 5. VALIDAR LISTA DE PRODUCTOS
    IF p_items IS NULL
       OR jsonb_typeof(p_items) <> 'array'
       OR jsonb_array_length(p_items) = 0 THEN
        RETURN jsonb_build_object('error', 'La venta necesita al menos un producto');
    END IF;

    -- 6. GENERAR FIRMA DE LA OPERACION
    v_firma_operacion := md5(
        jsonb_build_object(
            'origen', v_origen,
            'forma_pago', v_forma_pago,
            'items', p_items
        )::TEXT
    );

    -- 7. COMPROBAR SI LA CLAVE YA EXISTE (ANTES DEL CONTROL ANTI-BYPASS
    --    PARA PRESERVAR RECUPERACION HISTORICA DE ETAPA 1)
    SELECT
        id,
        total,
        registrado_por,
        forma_pago,
        firma_operacion,
        comanda_origen
    INTO v_venta_existente
    FROM public.ventas
    WHERE clave_idempotencia = v_clave
    FOR UPDATE;

    IF FOUND THEN
        IF v_venta_existente.comanda_origen IS NOT NULL THEN
            RETURN jsonb_build_object(
                'error',
                'La clave pertenece a una venta de comanda y no puede recuperarse como venta POS directa'
            );
        END IF;

        IF v_venta_existente.registrado_por IS DISTINCT FROM auth.uid() THEN
            RETURN jsonb_build_object('error', 'La clave pertenece a otro usuario');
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

    -- 7b. CONTROL ANTI-BYPASS FAIL-CLOSED PARA NUEVAS VENTAS DIRECTAS DE MESAS
    --     (Paso 7 no encontro fila => 0 bloqueos sobre ventas => adquiere FOR SHARE
    --      en nivel 2 del orden canonico antes de insertar en nivel 7 ventas.)
    IF v_origen ~ '^Mesa [1-9][0-9]?$' THEN
        SELECT valor_booleano
        INTO v_bloquear_mesas
        FROM public.configuracion_operativa
        WHERE clave = 'bloquear_venta_directa_mesas'
        FOR SHARE;

        IF NOT FOUND OR v_bloquear_mesas IS NULL THEN
            RETURN jsonb_build_object(
                'error',
                'Configuracion operativa del modulo de mesas no disponible; las ventas directas de mesa permanecen bloqueadas por seguridad'
            );
        END IF;

        IF v_bloquear_mesas IS DISTINCT FROM FALSE THEN
            RETURN jsonb_build_object(
                'error',
                'Las ventas de mesa deben gestionarse desde el modulo de Mesas y Comandas'
            );
        END IF;
    END IF;

    -- 8. VALIDAR Y CALCULAR PRODUCTOS DESDE LA BASE DE DATOS
    FOR v_item IN
        SELECT value
        FROM jsonb_array_elements(p_items)
    LOOP
        IF jsonb_typeof(v_item) <> 'object'
           OR COALESCE(v_item->>'cantidad', '') !~ '^[0-9]{1,9}$' THEN
            RETURN jsonb_build_object('error', 'Cantidad invalida en uno de los productos');
        END IF;

        v_cantidad := (v_item->>'cantidad')::INTEGER;
        IF v_cantidad <= 0 THEN
            RETURN jsonb_build_object('error', 'La cantidad debe ser mayor a cero');
        END IF;

        IF COALESCE(v_item->>'producto_id', '')
           !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
            RETURN jsonb_build_object('error', 'Identificador de producto invalido');
        END IF;

        SELECT p.id, p.nombre, p.precio_base, p.tiene_variantes, p.disponible
        INTO v_producto
        FROM public.productos p
        WHERE p.id = (v_item->>'producto_id')::UUID;

        IF NOT FOUND OR NOT v_producto.disponible THEN
            RETURN jsonb_build_object('error', 'Producto no disponible en la carta');
        END IF;

        IF v_producto.tiene_variantes THEN
            IF COALESCE(v_item->>'variante_id', '')
               !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
                RETURN jsonb_build_object('error', 'Identificador de variante invalido para: ' || v_producto.nombre);
            END IF;

            SELECT vp.id, vp.nombre, vp.precio, vp.activo
            INTO v_variante
            FROM public.variantes_producto vp
            WHERE vp.id = (v_item->>'variante_id')::UUID
              AND vp.producto_id = v_producto.id;

            IF NOT FOUND OR NOT v_variante.activo THEN
                RETURN jsonb_build_object('error', 'Variante no disponible para: ' || v_producto.nombre);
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
        origen, total, fecha, hora, registrado_por,
        clave_idempotencia, forma_pago, firma_operacion
    )
    VALUES (
        v_origen, v_total,
        (NOW() AT TIME ZONE 'America/Lima')::DATE,
        (NOW() AT TIME ZONE 'America/Lima')::TIME,
        auth.uid(), v_clave, v_forma_pago, v_firma_operacion
    )
    RETURNING id INTO v_venta_id;

    -- 10. REGISTRAR DETALLES
    FOR v_item IN
        SELECT value
        FROM jsonb_array_elements(v_items_validados)
    LOOP
        INSERT INTO public.detalle_ventas (
            venta_id, producto_id, nombre_producto, variante,
            cantidad, precio_unitario, subtotal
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
        SELECT id, total, registrado_por, forma_pago, firma_operacion, comanda_origen
        INTO v_venta_existente
        FROM public.ventas
        WHERE clave_idempotencia = v_clave;

        IF FOUND THEN
            IF v_venta_existente.comanda_origen IS NOT NULL THEN
                RETURN jsonb_build_object(
                    'error',
                    'La clave pertenece a una venta de comanda y no puede recuperarse como venta POS directa'
                );
            END IF;

            IF v_venta_existente.registrado_por IS DISTINCT FROM auth.uid() THEN
                RETURN jsonb_build_object('error', 'La clave pertenece a otro usuario');
            END IF;

            IF v_venta_existente.firma_operacion IS NULL
               OR v_venta_existente.firma_operacion <> v_firma_operacion THEN
                RETURN jsonb_build_object('error', 'La clave ya fue utilizada con otra operacion');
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
        RETURN jsonb_build_object('error', 'Se detecto un conflicto de unicidad');

    WHEN OTHERS THEN
        RAISE LOG 'Error en fn_registrar_venta_pos: %', SQLERRM;
        RETURN jsonb_build_object('error', 'No se pudo registrar la venta en el servidor');
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. public.fn_listar_mesas_estado() — expone version_fila de mesas y comandas
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_listar_mesas_estado()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_mesas JSONB;
    v_para_llevar JSONB;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    SELECT COALESCE(jsonb_agg(row_data ORDER BY orden ASC, numero ASC), '[]'::JSONB)
    INTO v_mesas
    FROM (
        SELECT
            m.orden,
            m.numero,
            jsonb_build_object(
                'id', m.id,
                'numero', m.numero,
                'codigo', m.codigo,
                'nombre', m.nombre,
                'capacidad', m.capacidad,
                'zona', m.zona,
                'orden', m.orden,
                'activa', m.activa,
                'version_fila', m.version_fila,
                'estado_operativo', CASE
                    WHEN NOT m.activa THEN 'inactiva'
                    WHEN c.id IS NULL THEN 'disponible'
                    WHEN c.estado = 'abierta' THEN 'ocupada'
                    WHEN c.estado = 'cuenta_solicitada' THEN 'pendiente_cobro'
                    WHEN c.estado = 'pagada' AND c.mesa_liberada_en IS NULL THEN 'pagada_por_liberar'
                    ELSE 'disponible'
                END,
                'comanda_activa', CASE
                    WHEN c.id IS NULL THEN NULL
                    ELSE jsonb_build_object(
                        'id', c.id,
                        'codigo_comanda', c.codigo_comanda,
                        'estado', c.estado,
                        'estado_pago', c.estado_pago,
                        'forma_pago', c.forma_pago,
                        'total_final', c.total_final,
                        'referencia_cliente', c.referencia_cliente,
                        'hubo_envios_cocina', c.hubo_envios_cocina,
                        'version_fila', c.version_fila,
                        'abierta_en', c.abierta_en,
                        'cuenta_solicitada_en', c.cuenta_solicitada_en,
                        'cerrada_en', c.cerrada_en,
                        'total_acumulado', COALESCE((
                            SELECT SUM(d.subtotal_snapshot)
                            FROM public.detalle_comandas d
                            WHERE d.comanda_id = c.id AND d.estado_item <> 'anulado'
                        ), 0::NUMERIC(10,2)),
                        'items_borrador', (
                            SELECT COUNT(*)
                            FROM public.detalle_comandas d
                            WHERE d.comanda_id = c.id AND d.estado_item = 'borrador'
                        ),
                        'items_activos', (
                            SELECT COUNT(*)
                            FROM public.detalle_comandas d
                            WHERE d.comanda_id = c.id AND d.estado_item <> 'anulado'
                        ),
                        'resumen_cocina', jsonb_build_object(
                            'lotes_pendientes', (
                                SELECT COUNT(*) FROM public.comanda_lotes_cocina l
                                WHERE l.comanda_id = c.id AND l.estado_preparacion = 'Pendiente'
                            ),
                            'lotes_en_preparacion', (
                                SELECT COUNT(*) FROM public.comanda_lotes_cocina l
                                WHERE l.comanda_id = c.id AND l.estado_preparacion = 'En preparación'
                            ),
                            'lotes_listos_sin_retirar', (
                                SELECT COUNT(*) FROM public.comanda_lotes_cocina l
                                WHERE l.comanda_id = c.id AND l.estado_preparacion = 'Listo' AND l.retirado_en IS NULL
                            )
                        )
                    )
                END
            ) AS row_data
        FROM public.mesas m
        LEFT JOIN public.comandas c
            ON c.mesa_id = m.id
           AND c.estado IN ('abierta', 'cuenta_solicitada', 'pagada')
           AND c.mesa_liberada_en IS NULL
    ) sub;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', c.id,
            'codigo_comanda', c.codigo_comanda,
            'estado', c.estado,
            'estado_pago', c.estado_pago,
            'referencia_cliente', c.referencia_cliente,
            'hubo_envios_cocina', c.hubo_envios_cocina,
            'version_fila', c.version_fila,
            'abierta_en', c.abierta_en,
            'total_acumulado', COALESCE((
                SELECT SUM(d.subtotal_snapshot)
                FROM public.detalle_comandas d
                WHERE d.comanda_id = c.id AND d.estado_item <> 'anulado'
            ), 0::NUMERIC(10,2)),
            'items_borrador', (
                SELECT COUNT(*) FROM public.detalle_comandas d
                WHERE d.comanda_id = c.id AND d.estado_item = 'borrador'
            )
        )
        ORDER BY c.abierta_en ASC
    ), '[]'::JSONB)
    INTO v_para_llevar
    FROM public.comandas c
    WHERE c.tipo_servicio = 'para_llevar'
      AND c.estado IN ('abierta', 'cuenta_solicitada');

    RETURN jsonb_build_object(
        'exito', TRUE,
        'mesas', v_mesas,
        'para_llevar_activas', v_para_llevar
    );
EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'Error en fn_listar_mesas_estado: %', SQLERRM;
    RETURN jsonb_build_object('error', 'No se pudo consultar el estado de las mesas');
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. public.fn_obtener_comanda_detalle(p_comanda_id UUID)
--    Expone version_fila (comanda e items) + resumen.firma_cuenta (SHA-256).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_obtener_comanda_detalle(
    p_comanda_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_comanda RECORD;
    v_mesa RECORD;
    v_mesa_codigo TEXT := NULL;
    v_mesa_nombre TEXT := NULL;
    v_venta RECORD;
    v_venta_json JSONB := NULL;
    v_items JSONB;
    v_lotes JSONB;
    v_total_activo NUMERIC(10,2);
    v_borradores INTEGER;
    v_lotes_pendientes INTEGER;
    v_firma_cuenta TEXT;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    IF p_comanda_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de comanda invalido');
    END IF;

    SELECT * INTO v_comanda FROM public.comandas WHERE id = p_comanda_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('error', 'Comanda no encontrada');
    END IF;

    IF v_comanda.mesa_id IS NOT NULL THEN
        SELECT id, numero, codigo, nombre, zona, activa INTO v_mesa
        FROM public.mesas WHERE id = v_comanda.mesa_id;
        IF FOUND THEN
            v_mesa_codigo := v_mesa.codigo;
            v_mesa_nombre := v_mesa.nombre;
        END IF;
    END IF;

    SELECT id, total, forma_pago, fecha, hora, creado_en INTO v_venta
    FROM public.ventas WHERE comanda_origen = p_comanda_id;
    IF FOUND THEN
        v_venta_json := jsonb_build_object(
            'id', v_venta.id, 'total', v_venta.total, 'forma_pago', v_venta.forma_pago,
            'fecha', v_venta.fecha, 'hora', v_venta.hora, 'creado_en', v_venta.creado_en
        );
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', d.id,
            'lote_cocina_id', d.lote_cocina_id,
            'producto_id', d.producto_id,
            'variante_id', d.variante_id,
            'nombre_producto_snapshot', d.nombre_producto_snapshot,
            'variante_snapshot', d.variante_snapshot,
            'cantidad', d.cantidad,
            'precio_unitario_snapshot', d.precio_unitario_snapshot,
            'subtotal_snapshot', d.subtotal_snapshot,
            'observaciones', d.observaciones,
            'estado_item', d.estado_item,
            'estado_anterior_anulacion', d.estado_anterior_anulacion,
            'motivo_anulacion', d.motivo_anulacion,
            'agregado_por', d.agregado_por,
            'creado_en', d.creado_en,
            'anulado_por', d.anulado_por,
            'anulado_en', d.anulado_en,
            'anulacion_vista_cocina_en', d.anulacion_vista_cocina_en,
            'version_fila', d.version_fila
        )
        ORDER BY d.creado_en ASC, d.id ASC
    ), '[]'::JSONB)
    INTO v_items
    FROM public.detalle_comandas d
    WHERE d.comanda_id = p_comanda_id;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', l.id,
            'numero_lote', l.numero_lote,
            'estado_preparacion', l.estado_preparacion,
            'enviado_por', l.enviado_por,
            'enviado_en', l.enviado_en,
            'iniciado_en', l.iniciado_en,
            'listo_en', l.listo_en,
            'retirado_en', l.retirado_en,
            'cancelado_en', l.cancelado_en,
            'aviso_cancelacion_visto_en', l.aviso_cancelacion_visto_en
        )
        ORDER BY l.numero_lote ASC
    ), '[]'::JSONB)
    INTO v_lotes
    FROM public.comanda_lotes_cocina l
    WHERE l.comanda_id = p_comanda_id;

    SELECT
        COALESCE(SUM(CASE WHEN estado_item <> 'anulado' THEN subtotal_snapshot ELSE 0 END), 0::NUMERIC(10,2)),
        COUNT(*) FILTER (WHERE estado_item = 'borrador')
    INTO v_total_activo, v_borradores
    FROM public.detalle_comandas
    WHERE comanda_id = p_comanda_id;

    SELECT COUNT(*) INTO v_lotes_pendientes
    FROM public.comanda_lotes_cocina
    WHERE comanda_id = p_comanda_id
      AND estado_preparacion IN ('Pendiente', 'En preparación');

    v_firma_cuenta := public._fn_comanda_calcular_firma_cuenta(p_comanda_id);

    RETURN jsonb_build_object(
        'exito', TRUE,
        'comanda', jsonb_build_object(
            'id', v_comanda.id,
            'codigo_comanda', v_comanda.codigo_comanda,
            'tipo_servicio', v_comanda.tipo_servicio,
            'mesa_id', v_comanda.mesa_id,
            'mesa_codigo', v_mesa_codigo,
            'mesa_nombre', v_mesa_nombre,
            'referencia_cliente', v_comanda.referencia_cliente,
            'estado', v_comanda.estado,
            'estado_pago', v_comanda.estado_pago,
            'forma_pago', v_comanda.forma_pago,
            'total_final', v_comanda.total_final,
            'hubo_envios_cocina', v_comanda.hubo_envios_cocina,
            'motivo_cancelacion', v_comanda.motivo_cancelacion,
            'version_fila', v_comanda.version_fila,
            'abierta_por', v_comanda.abierta_por,
            'abierta_en', v_comanda.abierta_en,
            'cuenta_solicitada_en', v_comanda.cuenta_solicitada_en,
            'cerrada_en', v_comanda.cerrada_en,
            'mesa_liberada_en', v_comanda.mesa_liberada_en,
            'mesa_liberada_por', v_comanda.mesa_liberada_por
        ),
        'venta', v_venta_json,
        'lotes', v_lotes,
        'items', v_items,
        'resumen', jsonb_build_object(
            'total_acumulado', v_total_activo,
            'items_borrador', v_borradores,
            'lotes_cocina_pendientes', v_lotes_pendientes,
            'puede_cobrar', (v_comanda.estado IN ('abierta', 'cuenta_solicitada') AND v_borradores = 0 AND v_total_activo > 0),
            'requiere_confirmacion_cocina', (v_lotes_pendientes > 0),
            'pendiente_liberar_mesa', (v_comanda.tipo_servicio = 'mesa' AND v_comanda.estado = 'pagada' AND v_comanda.mesa_liberada_en IS NULL),
            'firma_cuenta', v_firma_cuenta,
            'version_fila', v_comanda.version_fila
        )
    );
EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'Error en fn_obtener_comanda_detalle: %', SQLERRM;
    RETURN jsonb_build_object('error', 'No se pudo obtener el detalle de la comanda');
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. public.fn_admin_guardar_mesa — version_fila optimista en edicion (sin sobrecarga)
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_admin_guardar_mesa(UUID, SMALLINT, TEXT, SMALLINT, TEXT, SMALLINT, BOOLEAN);

CREATE OR REPLACE FUNCTION public.fn_admin_guardar_mesa(
    p_mesa_id UUID DEFAULT NULL,
    p_numero SMALLINT DEFAULT NULL,
    p_nombre TEXT DEFAULT NULL,
    p_capacidad SMALLINT DEFAULT 4,
    p_zona TEXT DEFAULT 'Salón',
    p_orden SMALLINT DEFAULT NULL,
    p_activa BOOLEAN DEFAULT TRUE,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_mesa RECORD;
    v_nombre TEXT;
    v_zona TEXT;
    v_codigo VARCHAR(20);
    v_orden SMALLINT;
    v_tiene_historico BOOLEAN;
    v_tiene_reserva BOOLEAN;
    v_saved RECORD;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo un administrador activo puede gestionar mesas');
    END IF;

    v_zona := COALESCE(NULLIF(TRIM(COALESCE(p_zona, '')), ''), 'Salón');
    IF LENGTH(v_zona) > 40 THEN
        RETURN jsonb_build_object('error', 'La zona no puede superar 40 caracteres');
    END IF;

    IF p_capacidad IS NULL OR p_capacidad < 1 OR p_capacidad > 30 THEN
        RETURN jsonb_build_object('error', 'La capacidad de la mesa debe estar entre 1 y 30 personas');
    END IF;

    BEGIN
        IF p_mesa_id IS NULL THEN
            IF p_numero IS NULL OR p_numero < 1 OR p_numero > 99 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El numero de mesa debe estar entre 1 y 99';
            END IF;

            v_codigo := 'Mesa ' || p_numero::TEXT;
            v_nombre := COALESCE(NULLIF(TRIM(COALESCE(p_nombre, '')), ''), v_codigo);
            IF LENGTH(v_nombre) < 2 OR LENGTH(v_nombre) > 50 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El nombre de la mesa debe tener entre 2 y 50 caracteres';
            END IF;

            v_orden := COALESCE(p_orden, p_numero);
            IF v_orden < 1 OR v_orden > 999 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El orden visual debe estar entre 1 y 999';
            END IF;

            IF EXISTS (SELECT 1 FROM public.mesas WHERE numero = p_numero) THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Ya existe una mesa con el numero ' || p_numero::TEXT;
            END IF;

            INSERT INTO public.mesas (numero, codigo, nombre, capacidad, zona, orden, activa, version_fila)
            VALUES (p_numero, v_codigo, v_nombre, p_capacidad, v_zona, v_orden, COALESCE(p_activa, TRUE), 1)
            RETURNING * INTO v_saved;
        ELSE
            IF p_version_esperada IS NULL OR p_version_esperada < 1 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La version esperada de la mesa es obligatoria para editarla';
            END IF;

            -- Orden canonico: mesas -> comandas
            SELECT * INTO v_mesa
            FROM public.mesas
            WHERE id = p_mesa_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Mesa no encontrada';
            END IF;

            IF v_mesa.version_fila <> p_version_esperada THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La mesa fue modificada concurrentemente (version actual ' || v_mesa.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice antes de guardar';
            END IF;

            PERFORM 1
            FROM public.comandas c
            WHERE c.mesa_id = p_mesa_id
              AND c.estado IN ('abierta', 'cuenta_solicitada', 'pagada')
              AND c.mesa_liberada_en IS NULL
            ORDER BY c.id ASC
            FOR UPDATE;
            v_tiene_reserva := FOUND;

            IF p_activa = FALSE AND v_tiene_reserva THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede desactivar una mesa con comanda activa o pendiente de liberacion';
            END IF;

            IF p_numero IS NOT NULL AND p_numero <> v_mesa.numero THEN
                IF p_numero < 1 OR p_numero > 99 THEN
                    RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El numero de mesa debe estar entre 1 y 99';
                END IF;

                SELECT (
                    EXISTS (SELECT 1 FROM public.comandas WHERE mesa_id = p_mesa_id)
                    OR EXISTS (SELECT 1 FROM public.ventas WHERE origen = v_mesa.codigo)
                ) INTO v_tiene_historico;

                IF v_tiene_historico THEN
                    RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede cambiar el numero ni el codigo de una mesa con historial de comandas o ventas';
                END IF;

                IF EXISTS (SELECT 1 FROM public.mesas WHERE numero = p_numero AND id <> p_mesa_id) THEN
                    RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Ya existe otra mesa con el numero ' || p_numero::TEXT;
                END IF;

                v_codigo := 'Mesa ' || p_numero::TEXT;
            ELSE
                p_numero := v_mesa.numero;
                v_codigo := v_mesa.codigo;
            END IF;

            v_nombre := COALESCE(NULLIF(TRIM(COALESCE(p_nombre, '')), ''), v_mesa.nombre);
            IF LENGTH(v_nombre) < 2 OR LENGTH(v_nombre) > 50 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El nombre de la mesa debe tener entre 2 y 50 caracteres';
            END IF;

            v_orden := COALESCE(p_orden, v_mesa.orden);
            IF v_orden < 1 OR v_orden > 999 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El orden visual debe estar entre 1 y 999';
            END IF;

            UPDATE public.mesas
            SET
                numero = p_numero,
                codigo = v_codigo,
                nombre = v_nombre,
                capacidad = p_capacidad,
                zona = v_zona,
                orden = v_orden,
                activa = COALESCE(p_activa, v_mesa.activa),
                version_fila = version_fila + 1
            WHERE id = p_mesa_id
            RETURNING * INTO v_saved;
        END IF;

        RETURN jsonb_build_object(
            'exito', TRUE,
            'mesa', jsonb_build_object(
                'id', v_saved.id,
                'numero', v_saved.numero,
                'codigo', v_saved.codigo,
                'nombre', v_saved.nombre,
                'capacidad', v_saved.capacidad,
                'zona', v_saved.zona,
                'orden', v_saved.orden,
                'activa', v_saved.activa,
                'version_fila', v_saved.version_fila,
                'actualizado_en', v_saved.actualizado_en
            )
        );
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN unique_violation THEN
            RETURN jsonb_build_object('error', 'Ya existe una mesa registrada con ese numero o codigo');
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_admin_guardar_mesa: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo guardar la configuracion de la mesa');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. public.fn_admin_configurar_modulo_mesas — desactivacion segura + version_fila
--    Orden canonico: configuracion_operativa (FOR UPDATE) -> comandas/lotes/detalles
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_admin_configurar_modulo_mesas(BOOLEAN);

CREATE OR REPLACE FUNCTION public.fn_admin_configurar_modulo_mesas(
    p_bloquear_venta_directa_mesas BOOLEAN DEFAULT NULL,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_cfg RECORD;
    v_mesas_reservadas INTEGER := 0;
    v_lotes_activos INTEGER := 0;
    v_lotes_sin_retirar INTEGER := 0;
    v_avisos_lote INTEGER := 0;
    v_avisos_item INTEGER := 0;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo un administrador activo puede gestionar la configuracion operativa');
    END IF;

    IF p_bloquear_venta_directa_mesas IS NULL THEN
        SELECT clave, valor_booleano, version_fila, descripcion, actualizado_por, actualizado_en
        INTO v_cfg
        FROM public.configuracion_operativa
        WHERE clave = 'bloquear_venta_directa_mesas';

        IF NOT FOUND THEN
            RETURN jsonb_build_object('error', 'Configuracion operativa no inicializada');
        END IF;

        RETURN jsonb_build_object(
            'exito', TRUE,
            'clave', v_cfg.clave,
            'valor_booleano', v_cfg.valor_booleano,
            'version_fila', v_cfg.version_fila,
            'descripcion', v_cfg.descripcion,
            'actualizado_por', v_cfg.actualizado_por,
            'actualizado_en', v_cfg.actualizado_en
        );
    END IF;

    IF p_version_esperada IS NULL OR p_version_esperada < 1 THEN
        RETURN jsonb_build_object('error', 'La version esperada de la configuracion es obligatoria para modificar la bandera operativa');
    END IF;

    BEGIN
        -- Nivel 2 del orden canonico: FOR UPDATE serializa frente a fn_abrir_comanda y fn_registrar_venta_pos (FOR SHARE)
        SELECT clave, valor_booleano, version_fila, descripcion, actualizado_por, actualizado_en
        INTO v_cfg
        FROM public.configuracion_operativa
        WHERE clave = 'bloquear_venta_directa_mesas'
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Configuracion operativa no inicializada';
        END IF;

        IF v_cfg.version_fila <> p_version_esperada THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La configuracion operativa fue modificada concurrentemente (version actual ' || v_cfg.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice antes de cambiar el modo';
        END IF;

        -- Al desactivar (transicion a FALSE), impedir si existe cualquier operacion de mesa pendiente o en curso
        IF p_bloquear_venta_directa_mesas = FALSE THEN
            SELECT COUNT(*) INTO v_mesas_reservadas
            FROM public.comandas c
            WHERE c.tipo_servicio = 'mesa'
              AND c.estado IN ('abierta', 'cuenta_solicitada', 'pagada')
              AND c.mesa_liberada_en IS NULL;

            SELECT
                COUNT(*) FILTER (WHERE l.estado_preparacion IN ('Pendiente', 'En preparación')),
                COUNT(*) FILTER (WHERE l.estado_preparacion = 'Listo' AND l.retirado_en IS NULL),
                COUNT(*) FILTER (WHERE l.estado_preparacion = 'Cancelado' AND l.aviso_cancelacion_visto_en IS NULL)
            INTO v_lotes_activos, v_lotes_sin_retirar, v_avisos_lote
            FROM public.comanda_lotes_cocina l
            JOIN public.comandas c ON c.id = l.comanda_id
            WHERE c.tipo_servicio = 'mesa';

            SELECT COUNT(*) INTO v_avisos_item
            FROM public.detalle_comandas d
            JOIN public.comandas c ON c.id = d.comanda_id
            WHERE c.tipo_servicio = 'mesa'
              AND d.estado_item = 'anulado'
              AND d.anulacion_vista_cocina_en IS NULL;

            IF v_mesas_reservadas > 0 OR v_lotes_activos > 0 OR v_lotes_sin_retirar > 0 OR v_avisos_lote > 0 OR v_avisos_item > 0 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400',
                    MESSAGE = 'No se puede desactivar el control anti-bypass mientras existan operaciones pendientes de mesa (mesas_reservadas='
                        || v_mesas_reservadas::TEXT
                        || ', lotes_en_cocina=' || v_lotes_activos::TEXT
                        || ', lotes_sin_retirar=' || v_lotes_sin_retirar::TEXT
                        || ', avisos_pendientes=' || (v_avisos_lote + v_avisos_item)::TEXT || ')';
            END IF;
        END IF;

        UPDATE public.configuracion_operativa
        SET
            valor_booleano = p_bloquear_venta_directa_mesas,
            actualizado_por = auth.uid(),
            version_fila = version_fila + 1
        WHERE clave = 'bloquear_venta_directa_mesas'
        RETURNING clave, valor_booleano, version_fila, descripcion, actualizado_por, actualizado_en
        INTO v_cfg;

        RETURN jsonb_build_object(
            'exito', TRUE,
            'clave', v_cfg.clave,
            'valor_booleano', v_cfg.valor_booleano,
            'version_fila', v_cfg.version_fila,
            'descripcion', v_cfg.descripcion,
            'actualizado_por', v_cfg.actualizado_por,
            'actualizado_en', v_cfg.actualizado_en
        );
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_admin_configurar_modulo_mesas: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo gestionar la configuracion operativa');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. public.fn_abrir_comanda — modos mutuamente excluyentes + FOR SHARE
--    Misma firma exacta. Paso 1 idempotente ANTES de validar modo operativo.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_abrir_comanda(
    p_tipo_servicio TEXT,
    p_mesa_id UUID DEFAULT NULL,
    p_referencia_cliente TEXT DEFAULT NULL,
    p_clave_idempotencia TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_tipo TEXT;
    v_ref TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_bloquear_mesas BOOLEAN;
    v_mesa RECORD;
    v_mesa_codigo TEXT := NULL;
    v_seq BIGINT;
    v_codigo VARCHAR(16);
    v_comanda RECORD;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    v_tipo := LOWER(TRIM(COALESCE(p_tipo_servicio, '')));
    IF v_tipo NOT IN ('mesa', 'para_llevar') THEN
        RETURN jsonb_build_object('error', 'Tipo de servicio invalido: use mesa o para_llevar');
    END IF;

    v_ref := NULLIF(TRIM(COALESCE(p_referencia_cliente, '')), '');
    IF v_ref IS NOT NULL AND LENGTH(v_ref) > 80 THEN
        RETURN jsonb_build_object('error', 'La referencia operativa no puede superar 80 caracteres');
    END IF;

    IF v_tipo = 'mesa' AND p_mesa_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Debe indicar una mesa valida para abrir una comanda de mesa');
    END IF;
    IF v_tipo = 'para_llevar' AND p_mesa_id IS NOT NULL THEN
        RETURN jsonb_build_object('error', 'Una comanda Para Llevar no puede asociarse a una mesa');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'abrir_comanda',
        'comanda',
        p_mesa_id,
        jsonb_build_object('tipo_servicio', v_tipo, 'mesa_id', p_mesa_id, 'referencia_cliente', v_ref)
    );

    BEGIN
        -- Nivel 1: reserva atomica / recuperacion idempotente ANTES de comprobar modo operativo
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'abrir_comanda', 'comanda',
            p_mesa_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'abrir_comanda' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_mesa_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        -- Nivel 2 -> Nivel 3: para nuevas aperturas de MESA, exigir modo comandas activo (bandera TRUE, fail-closed)
        IF v_tipo = 'mesa' THEN
            SELECT valor_booleano
            INTO v_bloquear_mesas
            FROM public.configuracion_operativa
            WHERE clave = 'bloquear_venta_directa_mesas'
            FOR SHARE;

            IF NOT FOUND OR v_bloquear_mesas IS NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Configuracion operativa del modulo de mesas no disponible; apertura de mesas bloqueada por seguridad';
            END IF;

            IF v_bloquear_mesas IS DISTINCT FROM TRUE THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El modulo de comandas de mesa no esta habilitado en el modo operativo actual (bloquear_venta_directa_mesas=FALSE)';
            END IF;

            SELECT * INTO v_mesa
            FROM public.mesas
            WHERE id = p_mesa_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La mesa seleccionada no existe';
            END IF;

            IF NOT v_mesa.activa THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La mesa se encuentra inactiva y no puede recibir comandas';
            END IF;

            IF EXISTS (
                SELECT 1
                FROM public.comandas c
                WHERE c.mesa_id = p_mesa_id
                  AND c.estado IN ('abierta', 'cuenta_solicitada', 'pagada')
                  AND c.mesa_liberada_en IS NULL
            ) THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La mesa ya tiene una comanda activa o pendiente de liberacion';
            END IF;

            v_mesa_codigo := v_mesa.codigo;
        END IF;

        v_seq := nextval('public.seq_numero_comanda');
        v_codigo := 'C-' || LPAD(v_seq::TEXT, 4, '0');

        INSERT INTO public.comandas (
            codigo_comanda, tipo_servicio, mesa_id, referencia_cliente, abierta_por, version_fila
        )
        VALUES (
            v_codigo, v_tipo, p_mesa_id, v_ref, v_uid, 1
        )
        RETURNING * INTO v_comanda;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', v_comanda.id,
            'codigo_comanda', v_comanda.codigo_comanda,
            'tipo_servicio', v_comanda.tipo_servicio,
            'mesa_id', v_comanda.mesa_id,
            'mesa_codigo', v_mesa_codigo,
            'referencia_cliente', v_comanda.referencia_cliente,
            'estado', v_comanda.estado,
            'estado_pago', v_comanda.estado_pago,
            'version_fila', v_comanda.version_fila,
            'abierta_en', v_comanda.abierta_en
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = v_comanda.id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN unique_violation THEN
            RETURN jsonb_build_object('error', 'La mesa ya tiene una comanda reservada en este momento');
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_abrir_comanda: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo abrir la comanda en el servidor');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. public.fn_comanda_agregar_item — incrementa comandas.version_fila y retorna versiones
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_comanda_agregar_item(
    p_comanda_id UUID,
    p_producto_id UUID,
    p_variante_id UUID DEFAULT NULL,
    p_cantidad INTEGER DEFAULT 1,
    p_observaciones TEXT DEFAULT NULL,
    p_clave_idempotencia TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_obs TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_comanda RECORD;
    v_prod RECORD;
    v_var RECORD;
    v_precio NUMERIC(8,2);
    v_var_nombre VARCHAR(100) := NULL;
    v_subtotal NUMERIC(10,2);
    v_det RECORD;
    v_new_comanda_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_comanda_id IS NULL OR p_producto_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Debe indicar comanda y producto validos');
    END IF;

    IF p_cantidad IS NULL OR p_cantidad < 1 OR p_cantidad > 50 THEN
        RETURN jsonb_build_object('error', 'La cantidad debe estar entre 1 y 50 unidades');
    END IF;

    v_obs := NULLIF(TRIM(COALESCE(p_observaciones, '')), '');
    IF v_obs IS NOT NULL AND LENGTH(v_obs) > 200 THEN
        RETURN jsonb_build_object('error', 'Las observaciones no pueden superar 200 caracteres');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'agregar_item',
        'detalle_comanda',
        p_comanda_id,
        jsonb_build_object(
            'comanda_id', p_comanda_id,
            'producto_id', p_producto_id,
            'variante_id', p_variante_id,
            'cantidad', p_cantidad,
            'observaciones', v_obs
        )
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'agregar_item', 'detalle_comanda',
            p_comanda_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'agregar_item' OR v_op.entidad_tipo <> 'detalle_comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = p_comanda_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Comanda no encontrada';
        END IF;

        IF v_comanda.estado <> 'abierta' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se pueden agregar productos a una comanda abierta (estado actual: ' || v_comanda.estado || ')';
        END IF;

        SELECT id, nombre, precio_base, tiene_variantes, disponible, activo
        INTO v_prod
        FROM public.productos
        WHERE id = p_producto_id;

        IF NOT FOUND OR NOT v_prod.activo OR NOT v_prod.disponible THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Producto no disponible en la carta';
        END IF;

        IF v_prod.tiene_variantes THEN
            IF p_variante_id IS NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Debe seleccionar una variante valida para ' || v_prod.nombre;
            END IF;

            SELECT id, producto_id, nombre, valor, precio, activo
            INTO v_var
            FROM public.variantes_producto
            WHERE id = p_variante_id
              AND producto_id = p_producto_id;

            IF NOT FOUND OR NOT v_var.activo THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Variante no disponible para ' || v_prod.nombre;
            END IF;

            v_precio := v_var.precio;
            v_var_nombre := v_var.nombre;
        ELSE
            IF p_variante_id IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El producto seleccionado no admite variantes';
            END IF;
            v_precio := v_prod.precio_base;
        END IF;

        v_subtotal := ROUND(v_precio * p_cantidad, 2);

        INSERT INTO public.detalle_comandas (
            comanda_id, lote_cocina_id, producto_id, variante_id,
            nombre_producto_snapshot, variante_snapshot, cantidad,
            precio_unitario_snapshot, subtotal_snapshot, observaciones,
            estado_item, agregado_por, version_fila
        )
        VALUES (
            p_comanda_id, NULL, p_producto_id, p_variante_id,
            v_prod.nombre, v_var_nombre, p_cantidad,
            v_precio, v_subtotal, v_obs,
            'borrador', v_uid, 1
        )
        RETURNING * INTO v_det;

        UPDATE public.comandas
        SET version_fila = version_fila + 1
        WHERE id = p_comanda_id
        RETURNING version_fila INTO v_new_comanda_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'detalle_id', v_det.id,
            'comanda_id', v_det.comanda_id,
            'producto_id', v_det.producto_id,
            'variante_id', v_det.variante_id,
            'nombre_producto_snapshot', v_det.nombre_producto_snapshot,
            'variante_snapshot', v_det.variante_snapshot,
            'cantidad', v_det.cantidad,
            'precio_unitario_snapshot', v_det.precio_unitario_snapshot,
            'subtotal_snapshot', v_det.subtotal_snapshot,
            'observaciones', v_det.observaciones,
            'estado_item', v_det.estado_item,
            'version_fila', v_det.version_fila,
            'comanda_version_fila', v_new_comanda_ver
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = v_det.id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_agregar_item: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo agregar el producto a la comanda');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 9. public.fn_comanda_editar_borrador — version_fila optimista obligatoria
--    (sin sobrecarga antigua; recupera confirmadas pre-Mig 12 cuando NULL)
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_comanda_editar_borrador(UUID, INTEGER, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_comanda_editar_borrador(
    p_detalle_id UUID,
    p_cantidad INTEGER,
    p_observaciones TEXT DEFAULT NULL,
    p_clave_idempotencia TEXT DEFAULT NULL,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_obs TEXT;
    v_firma_v1 TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_comanda_id UUID;
    v_comanda RECORD;
    v_det RECORD;
    v_prod RECORD;
    v_var RECORD;
    v_precio_vigente NUMERIC(8,2);
    v_delta INTEGER;
    v_det_extra RECORD;
    v_det_extra_id UUID := NULL;
    v_precio_extra NUMERIC(8,2) := NULL;
    v_cant_extra INTEGER := NULL;
    v_precio_dividido BOOLEAN := FALSE;
    v_new_comanda_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_detalle_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de item invalido');
    END IF;

    IF p_cantidad IS NULL OR p_cantidad < 1 OR p_cantidad > 50 THEN
        RETURN jsonb_build_object('error', 'La cantidad debe estar entre 1 y 50 unidades');
    END IF;

    v_obs := NULLIF(TRIM(COALESCE(p_observaciones, '')), '');
    IF v_obs IS NOT NULL AND LENGTH(v_obs) > 200 THEN
        RETURN jsonb_build_object('error', 'Las observaciones no pueden superar 200 caracteres');
    END IF;

    v_firma_v1 := public._fn_comanda_firma_payload(
        'editar_borrador',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object('detalle_id', p_detalle_id, 'cantidad', p_cantidad, 'observaciones', v_obs)
    );

    -- Compatibilidad exclusiva para recuperacion historica confirmada pre-Migracion 12
    IF p_version_esperada IS NULL THEN
        SELECT * INTO v_op
        FROM public.comanda_operaciones_idempotentes
        WHERE clave_idempotencia = v_clave
        FOR UPDATE;

        IF FOUND THEN
            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'editar_borrador' OR v_op.entidad_tipo <> 'detalle_comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_detalle_id
               OR v_op.firma_payload <> v_firma_v1 THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;
            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        RETURN jsonb_build_object('error', 'La version esperada del borrador es obligatoria para editarlo');
    END IF;

    IF p_version_esperada < 1 THEN
        RETURN jsonb_build_object('error', 'La version esperada del borrador debe ser mayor o igual a 1');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'editar_borrador',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object(
            'v', 2,
            'detalle_id', p_detalle_id,
            'cantidad', p_cantidad,
            'observaciones', v_obs,
            'version_esperada', p_version_esperada
        )
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'editar_borrador', 'detalle_comanda',
            p_detalle_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'editar_borrador' OR v_op.entidad_tipo <> 'detalle_comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_detalle_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT comanda_id INTO v_comanda_id
        FROM public.detalle_comandas
        WHERE id = p_detalle_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Item de comanda no encontrado';
        END IF;

        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = v_comanda_id
        FOR UPDATE;

        IF v_comanda.estado <> 'abierta' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se pueden editar borradores en una comanda abierta';
        END IF;

        SELECT * INTO v_det
        FROM public.detalle_comandas
        WHERE id = p_detalle_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Item de comanda no encontrado';
        END IF;

        IF v_det.estado_item <> 'borrador' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se pueden editar items en estado borrador';
        END IF;

        IF v_det.version_fila <> p_version_esperada THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El borrador fue modificado concurrentemente (version actual ' || v_det.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice la comanda';
        END IF;

        IF p_cantidad > v_det.cantidad THEN
            SELECT id, nombre, precio_base, tiene_variantes, disponible, activo
            INTO v_prod
            FROM public.productos
            WHERE id = v_det.producto_id;

            IF NOT FOUND OR NOT v_prod.activo OR NOT v_prod.disponible THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se pueden agregar mas unidades: producto no disponible en la carta';
            END IF;

            IF v_det.variante_id IS NOT NULL THEN
                SELECT id, precio, activo INTO v_var
                FROM public.variantes_producto
                WHERE id = v_det.variante_id AND producto_id = v_det.producto_id;

                IF NOT FOUND OR NOT v_var.activo THEN
                    RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se pueden agregar mas unidades: variante no disponible';
                END IF;
                v_precio_vigente := v_var.precio;
            ELSE
                v_precio_vigente := v_prod.precio_base;
            END IF;

            IF v_precio_vigente IS DISTINCT FROM v_det.precio_unitario_snapshot THEN
                v_precio_dividido := TRUE;
                v_delta := p_cantidad - v_det.cantidad;

                UPDATE public.detalle_comandas
                SET
                    observaciones = v_obs,
                    version_fila = version_fila + 1
                WHERE id = p_detalle_id
                RETURNING * INTO v_det;

                INSERT INTO public.detalle_comandas (
                    comanda_id, lote_cocina_id, producto_id, variante_id,
                    nombre_producto_snapshot, variante_snapshot, cantidad,
                    precio_unitario_snapshot, subtotal_snapshot, observaciones,
                    estado_item, agregado_por, version_fila
                )
                VALUES (
                    v_det.comanda_id, NULL, v_det.producto_id, v_det.variante_id,
                    v_det.nombre_producto_snapshot, v_det.variante_snapshot, v_delta,
                    v_precio_vigente, ROUND(v_precio_vigente * v_delta, 2), v_obs,
                    'borrador', v_uid, 1
                )
                RETURNING * INTO v_det_extra;

                v_det_extra_id := v_det_extra.id;
                v_precio_extra := v_det_extra.precio_unitario_snapshot;
                v_cant_extra := v_det_extra.cantidad;
            ELSE
                UPDATE public.detalle_comandas
                SET
                    cantidad = p_cantidad,
                    subtotal_snapshot = ROUND(v_det.precio_unitario_snapshot * p_cantidad, 2),
                    observaciones = v_obs,
                    version_fila = version_fila + 1
                WHERE id = p_detalle_id
                RETURNING * INTO v_det;
            END IF;
        ELSE
            UPDATE public.detalle_comandas
            SET
                cantidad = p_cantidad,
                subtotal_snapshot = ROUND(v_det.precio_unitario_snapshot * p_cantidad, 2),
                observaciones = v_obs,
                version_fila = version_fila + 1
            WHERE id = p_detalle_id
            RETURNING * INTO v_det;
        END IF;

        UPDATE public.comandas
        SET version_fila = version_fila + 1
        WHERE id = v_comanda_id
        RETURNING version_fila INTO v_new_comanda_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'detalle_id', v_det.id,
            'comanda_id', v_det.comanda_id,
            'cantidad', v_det.cantidad,
            'precio_unitario_snapshot', v_det.precio_unitario_snapshot,
            'subtotal_snapshot', v_det.subtotal_snapshot,
            'observaciones', v_det.observaciones,
            'version_fila', v_det.version_fila,
            'comanda_version_fila', v_new_comanda_ver,
            'precio_dividido', v_precio_dividido,
            'detalle_adicional_id', v_det_extra_id,
            'precio_unitario_adicional', v_precio_extra,
            'cantidad_adicional', v_cant_extra
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = v_det.id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_editar_borrador: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo editar el producto en borrador');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 10. public.fn_comanda_retirar_borrador — version_fila optimista obligatoria
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_comanda_retirar_borrador(UUID, TEXT);

CREATE OR REPLACE FUNCTION public.fn_comanda_retirar_borrador(
    p_detalle_id UUID,
    p_clave_idempotencia TEXT,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_firma_v1 TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_comanda_id UUID;
    v_comanda RECORD;
    v_det RECORD;
    v_new_comanda_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_detalle_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de item invalido');
    END IF;

    v_firma_v1 := public._fn_comanda_firma_payload(
        'retirar_borrador',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object('detalle_id', p_detalle_id)
    );

    IF p_version_esperada IS NULL THEN
        SELECT * INTO v_op
        FROM public.comanda_operaciones_idempotentes
        WHERE clave_idempotencia = v_clave
        FOR UPDATE;

        IF FOUND THEN
            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'retirar_borrador' OR v_op.entidad_tipo <> 'detalle_comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_detalle_id
               OR v_op.firma_payload <> v_firma_v1 THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;
            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        RETURN jsonb_build_object('error', 'La version esperada del borrador es obligatoria para retirarlo');
    END IF;

    IF p_version_esperada < 1 THEN
        RETURN jsonb_build_object('error', 'La version esperada del borrador debe ser mayor o igual a 1');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'retirar_borrador',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object('v', 2, 'detalle_id', p_detalle_id, 'version_esperada', p_version_esperada)
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'retirar_borrador', 'detalle_comanda',
            p_detalle_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'retirar_borrador' OR v_op.entidad_tipo <> 'detalle_comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_detalle_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT comanda_id INTO v_comanda_id
        FROM public.detalle_comandas
        WHERE id = p_detalle_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Item de comanda no encontrado';
        END IF;

        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = v_comanda_id
        FOR UPDATE;

        IF v_comanda.estado <> 'abierta' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se pueden retirar borradores de una comanda abierta';
        END IF;

        SELECT * INTO v_det
        FROM public.detalle_comandas
        WHERE id = p_detalle_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Item de comanda no encontrado';
        END IF;

        IF v_det.estado_item <> 'borrador' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede eliminar un producto ya enviado a cocina; debe anularse con autorizacion de supervisor o admin';
        END IF;

        IF v_det.version_fila <> p_version_esperada THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El borrador fue modificado concurrentemente (version actual ' || v_det.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice antes de retirarlo';
        END IF;

        DELETE FROM public.detalle_comandas WHERE id = p_detalle_id;

        UPDATE public.comandas
        SET version_fila = version_fila + 1
        WHERE id = v_comanda_id
        RETURNING version_fila INTO v_new_comanda_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'detalle_id', p_detalle_id,
            'comanda_id', v_comanda_id,
            'retirado', TRUE,
            'comanda_version_fila', v_new_comanda_ver
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = p_detalle_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_retirar_borrador: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo retirar el borrador');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 11. public.fn_comanda_enviar_a_cocina — p_detalle_ids + p_versiones_esperadas obligatorios
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_comanda_enviar_a_cocina(UUID, TEXT, UUID[]);

CREATE OR REPLACE FUNCTION public.fn_comanda_enviar_a_cocina(
    p_comanda_id UUID,
    p_clave_idempotencia TEXT,
    p_detalle_ids UUID[] DEFAULT NULL,
    p_versiones_esperadas BIGINT[] DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_ids_v1 UUID[] := NULL;
    v_firma_v1 TEXT;
    v_expected_pairs JSONB;
    v_ids_ordenados UUID[];
    v_firma TEXT;
    v_op RECORD;
    v_comanda RECORD;
    v_locked_count INTEGER;
    v_version_mismatch_count INTEGER;
    v_numero_lote SMALLINT;
    v_lote RECORD;
    v_new_comanda_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_comanda_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de comanda invalido');
    END IF;

    -- Compatibilidad exclusiva para recuperacion historica confirmada pre-Migracion 12
    IF p_versiones_esperadas IS NULL THEN
        IF p_detalle_ids IS NOT NULL THEN
            SELECT array_agg(DISTINCT x ORDER BY x)
            INTO v_ids_v1
            FROM unnest(p_detalle_ids) AS x
            WHERE x IS NOT NULL;
        END IF;

        v_firma_v1 := public._fn_comanda_firma_payload(
            'enviar_a_cocina',
            'lote_cocina',
            p_comanda_id,
            jsonb_build_object('comanda_id', p_comanda_id, 'detalle_ids', v_ids_v1)
        );

        SELECT * INTO v_op
        FROM public.comanda_operaciones_idempotentes
        WHERE clave_idempotencia = v_clave
        FOR UPDATE;

        IF FOUND THEN
            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'enviar_a_cocina' OR v_op.entidad_tipo <> 'lote_cocina'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma_v1 THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;
            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        IF p_detalle_ids IS NULL OR COALESCE(array_length(p_detalle_ids, 1), 0) = 0 THEN
            RETURN jsonb_build_object('error', 'Debe indicar explicitamente los identificadores de borradores a enviar a cocina');
        END IF;
        RETURN jsonb_build_object('error', 'Debe indicar las versiones esperadas de los borradores seleccionados para enviar a cocina');
    END IF;

    -- Validaciones estrictas v2 para nuevos envios
    IF p_detalle_ids IS NULL OR COALESCE(array_length(p_detalle_ids, 1), 0) = 0 THEN
        RETURN jsonb_build_object('error', 'Debe indicar explicitamente los identificadores de borradores a enviar a cocina');
    END IF;

    IF COALESCE(array_length(p_versiones_esperadas, 1), 0) <> array_length(p_detalle_ids, 1) THEN
        RETURN jsonb_build_object('error', 'La cantidad de versiones esperadas debe coincidir exactamente con la cantidad de borradores seleccionados');
    END IF;

    IF EXISTS (SELECT 1 FROM unnest(p_detalle_ids) AS x WHERE x IS NULL) THEN
        RETURN jsonb_build_object('error', 'La lista de borradores contiene un identificador nulo');
    END IF;

    IF EXISTS (SELECT 1 FROM unnest(p_versiones_esperadas) AS v WHERE v IS NULL OR v < 1) THEN
        RETURN jsonb_build_object('error', 'Todas las versiones esperadas deben ser numeros enteros mayores o iguales a 1');
    END IF;

    SELECT array_agg(DISTINCT x ORDER BY x)
    INTO v_ids_ordenados
    FROM unnest(p_detalle_ids) AS x;

    IF array_length(v_ids_ordenados, 1) <> array_length(p_detalle_ids, 1) THEN
        RETURN jsonb_build_object('error', 'La lista de borradores contiene identificadores duplicados');
    END IF;

    -- Construir pares canonicos ordenados por id ASC
    SELECT jsonb_agg(jsonb_build_object('id', t.det_id, 'version', t.ver) ORDER BY t.det_id ASC)
    INTO v_expected_pairs
    FROM unnest(p_detalle_ids, p_versiones_esperadas) AS t(det_id, ver);

    v_firma := public._fn_comanda_firma_payload(
        'enviar_a_cocina',
        'lote_cocina',
        p_comanda_id,
        jsonb_build_object('v', 2, 'comanda_id', p_comanda_id, 'items_esperados', v_expected_pairs)
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'enviar_a_cocina', 'lote_cocina',
            p_comanda_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'enviar_a_cocina' OR v_op.entidad_tipo <> 'lote_cocina'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        -- Orden canonico: op_idemp -> comandas -> detalle_comandas (ORDER BY id ASC)
        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = p_comanda_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Comanda no encontrada';
        END IF;

        IF v_comanda.estado <> 'abierta' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se pueden enviar rondas a cocina desde una comanda abierta';
        END IF;

        -- Bloquear estrictamente los borradores solicitados en orden determinista y verificar version_fila
        WITH locked AS (
            SELECT d.id, d.version_fila
            FROM public.detalle_comandas d
            WHERE d.comanda_id = p_comanda_id
              AND d.id = ANY(v_ids_ordenados)
              AND d.estado_item = 'borrador'
            ORDER BY d.id ASC
            FOR UPDATE
        ),
        expected AS (
            SELECT
                (elem->>'id')::UUID AS det_id,
                (elem->>'version')::BIGINT AS exp_ver
            FROM jsonb_array_elements(v_expected_pairs) AS elem
        )
        SELECT
            (SELECT COUNT(*) FROM locked),
            (SELECT COUNT(*) FROM locked l JOIN expected e ON e.det_id = l.id WHERE l.version_fila <> e.exp_ver)
        INTO v_locked_count, v_version_mismatch_count;

        IF COALESCE(v_locked_count, 0) <> array_length(v_ids_ordenados, 1) THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Uno o mas productos seleccionados ya no estan en borrador o no pertenecen a la comanda';
        END IF;

        IF COALESCE(v_version_mismatch_count, 0) > 0 THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Uno o mas borradores seleccionados fueron modificados concurrentemente; actualice la comanda antes de enviar a cocina';
        END IF;

        SELECT COALESCE(MAX(numero_lote), 0)::SMALLINT + 1
        INTO v_numero_lote
        FROM public.comanda_lotes_cocina
        WHERE comanda_id = p_comanda_id;

        INSERT INTO public.comanda_lotes_cocina (
            comanda_id, numero_lote, estado_preparacion, clave_envio_idempotencia, enviado_por
        )
        VALUES (
            p_comanda_id, v_numero_lote, 'Pendiente', v_clave, v_uid
        )
        RETURNING * INTO v_lote;

        UPDATE public.detalle_comandas
        SET
            lote_cocina_id = v_lote.id,
            estado_item = 'enviado',
            version_fila = version_fila + 1
        WHERE comanda_id = p_comanda_id
          AND id = ANY(v_ids_ordenados)
          AND estado_item = 'borrador';

        UPDATE public.comandas
        SET
            hubo_envios_cocina = TRUE,
            version_fila = version_fila + 1
        WHERE id = p_comanda_id
        RETURNING version_fila INTO v_new_comanda_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'lote_id', v_lote.id,
            'comanda_id', p_comanda_id,
            'numero_lote', v_lote.numero_lote,
            'es_adicional', (v_lote.numero_lote > 1),
            'estado_preparacion', v_lote.estado_preparacion,
            'items_enviados', array_length(v_ids_ordenados, 1),
            'detalle_ids', to_jsonb(v_ids_ordenados),
            'comanda_version_fila', v_new_comanda_ver,
            'enviado_en', v_lote.enviado_en
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = v_lote.id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN unique_violation THEN
            RETURN jsonb_build_object('error', 'Conflicto de concurrencia al numerar la ronda de cocina; reintente con la misma clave');
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_enviar_a_cocina: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo enviar la ronda a cocina');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 12. public.fn_comanda_anular_item_enviado — version_fila optimista obligatoria
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_comanda_anular_item_enviado(UUID, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_comanda_anular_item_enviado(
    p_detalle_id UUID,
    p_motivo TEXT,
    p_clave_idempotencia TEXT,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_motivo TEXT;
    v_firma_v1 TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_comanda_id UUID;
    v_lote_id UUID;
    v_comanda RECORD;
    v_lote RECORD;
    v_det RECORD;
    v_now TIMESTAMPTZ;
    v_restantes INTEGER;
    v_lote_cancelado BOOLEAN := FALSE;
    v_new_det_ver BIGINT;
    v_new_comanda_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_supervisor() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo supervisor o administrador activo puede anular items enviados a cocina');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_detalle_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de item invalido');
    END IF;

    v_motivo := TRIM(COALESCE(p_motivo, ''));
    IF LENGTH(v_motivo) < 5 OR LENGTH(v_motivo) > 200 THEN
        RETURN jsonb_build_object('error', 'Debe indicar un motivo de anulacion entre 5 y 200 caracteres');
    END IF;

    v_firma_v1 := public._fn_comanda_firma_payload(
        'anular_item_enviado',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object('detalle_id', p_detalle_id, 'motivo', v_motivo)
    );

    IF p_version_esperada IS NULL THEN
        SELECT * INTO v_op
        FROM public.comanda_operaciones_idempotentes
        WHERE clave_idempotencia = v_clave
        FOR UPDATE;

        IF FOUND THEN
            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'anular_item_enviado' OR v_op.entidad_tipo <> 'detalle_comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_detalle_id
               OR v_op.firma_payload <> v_firma_v1 THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;
            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        RETURN jsonb_build_object('error', 'La version esperada del item es obligatoria para anularlo');
    END IF;

    IF p_version_esperada < 1 THEN
        RETURN jsonb_build_object('error', 'La version esperada del item debe ser mayor o igual a 1');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'anular_item_enviado',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object('v', 2, 'detalle_id', p_detalle_id, 'motivo', v_motivo, 'version_esperada', p_version_esperada)
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'anular_item_enviado', 'detalle_comanda',
            p_detalle_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'anular_item_enviado' OR v_op.entidad_tipo <> 'detalle_comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_detalle_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT comanda_id, lote_cocina_id INTO v_comanda_id, v_lote_id
        FROM public.detalle_comandas
        WHERE id = p_detalle_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Item de comanda no encontrado';
        END IF;

        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = v_comanda_id
        FOR UPDATE;

        IF v_comanda.estado NOT IN ('abierta', 'cuenta_solicitada') THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se pueden anular items de una comanda pagada o cancelada';
        END IF;

        IF v_lote_id IS NOT NULL THEN
            SELECT * INTO v_lote
            FROM public.comanda_lotes_cocina
            WHERE id = v_lote_id
            FOR UPDATE;
        END IF;

        SELECT * INTO v_det
        FROM public.detalle_comandas
        WHERE id = p_detalle_id
        FOR UPDATE;

        IF v_det.estado_item = 'borrador' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El item sigue en borrador; retirelo con fn_comanda_retirar_borrador';
        END IF;

        IF v_det.estado_item = 'anulado' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El item ya fue anulado previamente';
        END IF;

        IF v_det.version_fila <> p_version_esperada THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El item fue modificado concurrentemente (version actual ' || v_det.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice antes de anular';
        END IF;

        v_now := GREATEST(NOW(), v_det.creado_en);

        UPDATE public.detalle_comandas
        SET
            estado_anterior_anulacion = v_det.estado_item,
            estado_item = 'anulado',
            motivo_anulacion = v_motivo,
            anulado_por = v_uid,
            anulado_en = v_now,
            anulacion_vista_cocina_por = NULL,
            anulacion_vista_cocina_en = NULL,
            version_fila = version_fila + 1
        WHERE id = p_detalle_id
        RETURNING version_fila INTO v_new_det_ver;

        SELECT COUNT(*) INTO v_restantes
        FROM public.detalle_comandas
        WHERE lote_cocina_id = v_det.lote_cocina_id
          AND estado_item <> 'anulado';

        IF v_restantes = 0 AND v_lote.estado_preparacion <> 'Cancelado' THEN
            UPDATE public.comanda_lotes_cocina
            SET
                estado_preparacion = 'Cancelado',
                cancelado_por = v_uid,
                cancelado_en = GREATEST(v_now, v_lote.enviado_en),
                aviso_cancelacion_visto_por = NULL,
                aviso_cancelacion_visto_en = NULL
            WHERE id = v_det.lote_cocina_id;
            v_lote_cancelado := TRUE;
        END IF;

        UPDATE public.comandas
        SET version_fila = version_fila + 1
        WHERE id = v_comanda_id
        RETURNING version_fila INTO v_new_comanda_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'detalle_id', p_detalle_id,
            'comanda_id', v_comanda_id,
            'lote_id', v_det.lote_cocina_id,
            'estado_anterior', v_det.estado_item,
            'estado_item', 'anulado',
            'motivo_anulacion', v_motivo,
            'anulado_en', v_now,
            'lote_cancelado', v_lote_cancelado,
            'version_fila', v_new_det_ver,
            'comanda_version_fila', v_new_comanda_ver
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = p_detalle_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_anular_item_enviado: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo anular el item enviado');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 13. public.fn_comanda_solicitar_cuenta — version_fila optimista obligatoria
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_comanda_solicitar_cuenta(UUID, TEXT);

CREATE OR REPLACE FUNCTION public.fn_comanda_solicitar_cuenta(
    p_comanda_id UUID,
    p_clave_idempotencia TEXT,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_firma_v1 TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_comanda RECORD;
    v_borradores INTEGER;
    v_items_activos INTEGER;
    v_total_actual NUMERIC(10,2);
    v_now TIMESTAMPTZ;
    v_new_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_comanda_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de comanda invalido');
    END IF;

    v_firma_v1 := public._fn_comanda_firma_payload(
        'solicitar_cuenta',
        'comanda',
        p_comanda_id,
        jsonb_build_object('comanda_id', p_comanda_id)
    );

    IF p_version_esperada IS NULL THEN
        SELECT * INTO v_op
        FROM public.comanda_operaciones_idempotentes
        WHERE clave_idempotencia = v_clave
        FOR UPDATE;

        IF FOUND THEN
            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'solicitar_cuenta' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma_v1 THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;
            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        RETURN jsonb_build_object('error', 'La version esperada de la comanda es obligatoria para solicitar la cuenta');
    END IF;

    IF p_version_esperada < 1 THEN
        RETURN jsonb_build_object('error', 'La version esperada de la comanda debe ser mayor o igual a 1');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'solicitar_cuenta',
        'comanda',
        p_comanda_id,
        jsonb_build_object('v', 2, 'comanda_id', p_comanda_id, 'version_esperada', p_version_esperada)
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'solicitar_cuenta', 'comanda',
            p_comanda_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'solicitar_cuenta' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = p_comanda_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Comanda no encontrada';
        END IF;

        IF v_comanda.estado <> 'abierta' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se puede solicitar cuenta desde una comanda abierta (estado actual: ' || v_comanda.estado || ')';
        END IF;

        IF v_comanda.version_fila <> p_version_esperada THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La comanda fue modificada concurrentemente (version actual ' || v_comanda.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice antes de solicitar la cuenta';
        END IF;

        SELECT
            COUNT(*) FILTER (WHERE estado_item = 'borrador'),
            COUNT(*) FILTER (WHERE estado_item <> 'anulado'),
            COALESCE(SUM(CASE WHEN estado_item <> 'anulado' THEN subtotal_snapshot ELSE 0 END), 0::NUMERIC(10,2))
        INTO v_borradores, v_items_activos, v_total_actual
        FROM public.detalle_comandas
        WHERE comanda_id = p_comanda_id;

        IF v_borradores > 0 THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede solicitar la cuenta mientras existan productos en borrador; envielos a cocina o retirelos primero';
        END IF;

        IF v_items_activos = 0 OR v_total_actual <= 0 THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede solicitar la cuenta de una comanda sin consumos activos';
        END IF;

        v_now := GREATEST(NOW(), v_comanda.abierta_en);

        UPDATE public.comandas
        SET
            estado = 'cuenta_solicitada',
            cuenta_solicitada_por = v_uid,
            cuenta_solicitada_en = v_now,
            version_fila = version_fila + 1
        WHERE id = p_comanda_id
        RETURNING version_fila INTO v_new_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', p_comanda_id,
            'estado', 'cuenta_solicitada',
            'cuenta_solicitada_en', v_now,
            'total_actual', v_total_actual,
            'version_fila', v_new_ver
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = p_comanda_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_solicitar_cuenta: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo solicitar la cuenta');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 14. public.fn_comanda_reabrir_cuenta — version_fila optimista obligatoria
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_comanda_reabrir_cuenta(UUID, TEXT);

CREATE OR REPLACE FUNCTION public.fn_comanda_reabrir_cuenta(
    p_comanda_id UUID,
    p_clave_idempotencia TEXT,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_firma_v1 TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_comanda RECORD;
    v_new_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_comanda_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de comanda invalido');
    END IF;

    v_firma_v1 := public._fn_comanda_firma_payload(
        'reabrir_cuenta',
        'comanda',
        p_comanda_id,
        jsonb_build_object('comanda_id', p_comanda_id)
    );

    IF p_version_esperada IS NULL THEN
        SELECT * INTO v_op
        FROM public.comanda_operaciones_idempotentes
        WHERE clave_idempotencia = v_clave
        FOR UPDATE;

        IF FOUND THEN
            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'reabrir_cuenta' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma_v1 THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;
            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        RETURN jsonb_build_object('error', 'La version esperada de la comanda es obligatoria para reabrir la cuenta');
    END IF;

    IF p_version_esperada < 1 THEN
        RETURN jsonb_build_object('error', 'La version esperada de la comanda debe ser mayor o igual a 1');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'reabrir_cuenta',
        'comanda',
        p_comanda_id,
        jsonb_build_object('v', 2, 'comanda_id', p_comanda_id, 'version_esperada', p_version_esperada)
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'reabrir_cuenta', 'comanda',
            p_comanda_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'reabrir_cuenta' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = p_comanda_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Comanda no encontrada';
        END IF;

        IF v_comanda.estado <> 'cuenta_solicitada' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se puede reabrir una comanda que este pendiente de cobro (estado actual: ' || v_comanda.estado || ')';
        END IF;

        IF v_comanda.version_fila <> p_version_esperada THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La comanda fue modificada concurrentemente (version actual ' || v_comanda.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice antes de reabrir';
        END IF;

        UPDATE public.comandas
        SET
            estado = 'abierta',
            cuenta_solicitada_por = NULL,
            cuenta_solicitada_en = NULL,
            version_fila = version_fila + 1
        WHERE id = p_comanda_id
        RETURNING version_fila INTO v_new_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', p_comanda_id,
            'estado', 'abierta',
            'version_fila', v_new_ver
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = p_comanda_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_reabrir_cuenta: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo reabrir la cuenta');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 15. public.fn_comanda_cancelar — version_fila optimista obligatoria
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_comanda_cancelar(UUID, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_comanda_cancelar(
    p_comanda_id UUID,
    p_motivo TEXT,
    p_clave_idempotencia TEXT,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_motivo TEXT;
    v_firma_v1 TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_comanda RECORD;
    v_now TIMESTAMPTZ;
    v_borradores_retirados INTEGER := 0;
    v_items_anulados INTEGER := 0;
    v_lotes_cancelados INTEGER := 0;
    v_new_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_comanda_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de comanda invalido');
    END IF;

    v_motivo := TRIM(COALESCE(p_motivo, ''));
    IF LENGTH(v_motivo) < 5 OR LENGTH(v_motivo) > 200 THEN
        RETURN jsonb_build_object('error', 'Debe indicar un motivo de cancelacion entre 5 y 200 caracteres');
    END IF;

    v_firma_v1 := public._fn_comanda_firma_payload(
        'cancelar_comanda',
        'comanda',
        p_comanda_id,
        jsonb_build_object('comanda_id', p_comanda_id, 'motivo', v_motivo)
    );

    IF p_version_esperada IS NULL THEN
        SELECT * INTO v_op
        FROM public.comanda_operaciones_idempotentes
        WHERE clave_idempotencia = v_clave
        FOR UPDATE;

        IF FOUND THEN
            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'cancelar_comanda' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma_v1 THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;
            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        RETURN jsonb_build_object('error', 'La version esperada de la comanda es obligatoria para cancelarla');
    END IF;

    IF p_version_esperada < 1 THEN
        RETURN jsonb_build_object('error', 'La version esperada de la comanda debe ser mayor o igual a 1');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'cancelar_comanda',
        'comanda',
        p_comanda_id,
        jsonb_build_object('v', 2, 'comanda_id', p_comanda_id, 'motivo', v_motivo, 'version_esperada', p_version_esperada)
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'cancelar_comanda', 'comanda',
            p_comanda_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'cancelar_comanda' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = p_comanda_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Comanda no encontrada';
        END IF;

        IF v_comanda.estado NOT IN ('abierta', 'cuenta_solicitada') THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede cancelar una comanda en estado ' || v_comanda.estado;
        END IF;

        IF v_comanda.hubo_envios_cocina AND NOT public.fn_es_supervisor() THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Acceso denegado: solo supervisor o administrador puede cancelar comandas con envios historicos a cocina';
        END IF;

        IF v_comanda.version_fila <> p_version_esperada THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La comanda fue modificada concurrentemente (version actual ' || v_comanda.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice antes de cancelar';
        END IF;

        PERFORM id FROM public.comanda_lotes_cocina WHERE comanda_id = p_comanda_id ORDER BY id ASC FOR UPDATE;
        PERFORM id FROM public.detalle_comandas WHERE comanda_id = p_comanda_id ORDER BY id ASC FOR UPDATE;

        v_now := GREATEST(NOW(), v_comanda.abierta_en);

        DELETE FROM public.detalle_comandas
        WHERE comanda_id = p_comanda_id
          AND estado_item = 'borrador';
        GET DIAGNOSTICS v_borradores_retirados = ROW_COUNT;

        UPDATE public.detalle_comandas
        SET
            estado_anterior_anulacion = estado_item,
            estado_item = 'anulado',
            motivo_anulacion = v_motivo,
            anulado_por = v_uid,
            anulado_en = GREATEST(v_now, creado_en),
            anulacion_vista_cocina_por = NULL,
            anulacion_vista_cocina_en = NULL,
            version_fila = version_fila + 1
        WHERE comanda_id = p_comanda_id
          AND estado_item IN ('enviado', 'en_preparacion', 'listo');
        GET DIAGNOSTICS v_items_anulados = ROW_COUNT;

        UPDATE public.comanda_lotes_cocina
        SET
            estado_preparacion = 'Cancelado',
            cancelado_por = v_uid,
            cancelado_en = GREATEST(v_now, enviado_en),
            aviso_cancelacion_visto_por = NULL,
            aviso_cancelacion_visto_en = NULL
        WHERE comanda_id = p_comanda_id
          AND estado_preparacion <> 'Cancelado';
        GET DIAGNOSTICS v_lotes_cancelados = ROW_COUNT;

        UPDATE public.comandas
        SET
            estado = 'cancelada',
            estado_pago = 'no_aplica',
            motivo_cancelacion = v_motivo,
            cerrada_por = v_uid,
            cerrada_en = v_now,
            mesa_liberada_por = CASE WHEN tipo_servicio = 'mesa' THEN v_uid ELSE NULL END,
            mesa_liberada_en = CASE WHEN tipo_servicio = 'mesa' THEN v_now ELSE NULL END,
            version_fila = version_fila + 1
        WHERE id = p_comanda_id
        RETURNING version_fila INTO v_new_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', p_comanda_id,
            'estado', 'cancelada',
            'estado_pago', 'no_aplica',
            'motivo_cancelacion', v_motivo,
            'borradores_retirados', v_borradores_retirados,
            'items_anulados', v_items_anulados,
            'lotes_cancelados', v_lotes_cancelados,
            'mesa_liberada', (v_comanda.tipo_servicio = 'mesa'),
            'version_fila', v_new_ver
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = p_comanda_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_cancelar: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo cancelar la comanda');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 16. public.fn_cerrar_y_cobrar_comanda — p_total_esperado + p_firma_cuenta
--     + p_version_esperada obligatorios en nuevos cobros (sin sobrecarga antigua)
-- -----------------------------------------------------------------------------
DROP FUNCTION public.fn_cerrar_y_cobrar_comanda(UUID, TEXT, TEXT, BOOLEAN, NUMERIC);

CREATE OR REPLACE FUNCTION public.fn_cerrar_y_cobrar_comanda(
    p_comanda_id UUID,
    p_forma_pago TEXT,
    p_clave_idempotencia TEXT,
    p_confirmar_cocina_pendiente BOOLEAN DEFAULT FALSE,
    p_total_esperado NUMERIC(10,2) DEFAULT NULL,
    p_firma_cuenta TEXT DEFAULT NULL,
    p_version_esperada BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_forma_pago TEXT;
    v_confirmar BOOLEAN := COALESCE(p_confirmar_cocina_pendiente, FALSE);
    v_firma_cuenta_req TEXT;
    v_firma_cuenta_actual TEXT;
    v_firma_op_v1 TEXT;
    v_firma_op TEXT;
    v_firma_venta TEXT;
    v_op RECORD;
    v_comanda RECORD;
    v_mesa RECORD;
    v_venta_existente RECORD;
    v_origen_venta VARCHAR(50);
    v_borradores INTEGER;
    v_lotes_pendientes INTEGER;
    v_items_cobrables INTEGER;
    v_total_calculado NUMERIC(10,2);
    v_suma_detalles_venta NUMERIC(10,2);
    v_items_firma JSONB;
    v_venta_id UUID;
    v_now TIMESTAMPTZ;
    v_det RECORD;
    v_nombre_venta VARCHAR(200);
    v_new_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_comanda_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de comanda invalido');
    END IF;

    v_forma_pago := LOWER(TRIM(COALESCE(p_forma_pago, '')));
    IF v_forma_pago NOT IN ('efectivo', 'tarjeta', 'yape', 'plin') THEN
        RETURN jsonb_build_object('error', 'Metodo de pago invalido');
    END IF;

    -- Compatibilidad exclusiva para recuperacion historica confirmada pre-Migracion 12
    IF p_firma_cuenta IS NULL AND p_version_esperada IS NULL THEN
        v_firma_op_v1 := public._fn_comanda_firma_payload(
            'cerrar_y_cobrar_comanda',
            'comanda',
            p_comanda_id,
            jsonb_build_object(
                'comanda_id', p_comanda_id,
                'forma_pago', v_forma_pago,
                'confirmar_cocina_pendiente', v_confirmar,
                'total_esperado', p_total_esperado
            )
        );

        SELECT * INTO v_op
        FROM public.comanda_operaciones_idempotentes
        WHERE clave_idempotencia = v_clave
        FOR UPDATE;

        IF FOUND THEN
            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'cerrar_y_cobrar_comanda' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma_op_v1 THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;
            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;
    END IF;

    -- Validaciones estrictas obligatorias para nuevos cobros (Migracion 12)
    IF p_total_esperado IS NULL THEN
        RETURN jsonb_build_object('error', 'El importe total esperado es obligatorio para confirmar el cobro');
    END IF;

    IF p_total_esperado = 'NaN'::NUMERIC
       OR p_total_esperado = 'Infinity'::NUMERIC
       OR p_total_esperado = '-Infinity'::NUMERIC
       OR p_total_esperado <= 0
       OR p_total_esperado > 99999999.99 THEN
        RETURN jsonb_build_object('error', 'El total esperado indicado no es valido');
    END IF;

    v_firma_cuenta_req := LOWER(TRIM(COALESCE(p_firma_cuenta, '')));
    IF v_firma_cuenta_req !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('error', 'La firma de cuenta (SHA-256) es obligatoria y debe tener formato hexadecimal valido');
    END IF;

    IF p_version_esperada IS NULL OR p_version_esperada < 1 THEN
        RETURN jsonb_build_object('error', 'La version esperada de la comanda es obligatoria para confirmar el cobro');
    END IF;

    v_firma_op := public._fn_comanda_firma_payload(
        'cerrar_y_cobrar_comanda',
        'comanda',
        p_comanda_id,
        jsonb_build_object(
            'v', 2,
            'comanda_id', p_comanda_id,
            'forma_pago', v_forma_pago,
            'confirmar_cocina_pendiente', v_confirmar,
            'total_esperado', ROUND(p_total_esperado, 2),
            'firma_cuenta', v_firma_cuenta_req,
            'version_esperada', p_version_esperada
        )
    );

    BEGIN
        -- Paso 1: Reserva atomica PK en comanda_operaciones_idempotentes (antes de estado vivo!)
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'cerrar_y_cobrar_comanda', 'comanda',
            p_comanda_id, NULL, v_firma_op, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'cerrar_y_cobrar_comanda' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma_op THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        -- Paso 2 (orden canonico): comandas -> comanda_lotes_cocina -> detalle_comandas -> ventas
        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = p_comanda_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Comanda no encontrada';
        END IF;

        IF v_comanda.estado NOT IN ('abierta', 'cuenta_solicitada') THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La comanda ya fue cerrada o cancelada (estado actual: ' || v_comanda.estado || ')';
        END IF;

        IF v_comanda.version_fila <> p_version_esperada THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La comanda fue modificada concurrentemente (version actual ' || v_comanda.version_fila::TEXT || ', esperada ' || p_version_esperada::TEXT || '); actualice la cuenta antes de cobrar';
        END IF;

        IF v_comanda.tipo_servicio = 'mesa' THEN
            SELECT id, codigo INTO v_mesa FROM public.mesas WHERE id = v_comanda.mesa_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Mesa asociada a la comanda no encontrada';
            END IF;
            v_origen_venta := v_mesa.codigo;
        ELSE
            v_origen_venta := 'Para Llevar';
        END IF;

        PERFORM id FROM public.comanda_lotes_cocina WHERE comanda_id = p_comanda_id ORDER BY id ASC FOR UPDATE;
        PERFORM id FROM public.detalle_comandas WHERE comanda_id = p_comanda_id ORDER BY id ASC FOR UPDATE;

        -- Verificar ausencia de venta previa para la comanda o colision de clave en public.ventas
        SELECT id, comanda_origen, total, forma_pago, registrado_por
        INTO v_venta_existente
        FROM public.ventas
        WHERE comanda_origen = p_comanda_id;

        IF FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Ya existe una venta definitiva registrada para esta comanda';
        END IF;

        SELECT id, comanda_origen, total, forma_pago, registrado_por
        INTO v_venta_existente
        FROM public.ventas
        WHERE clave_idempotencia = v_clave;

        IF FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La clave de idempotencia ya fue utilizada en otra venta';
        END IF;

        -- Verificar borradores (bloqueo estricto)
        SELECT COUNT(*) INTO v_borradores
        FROM public.detalle_comandas
        WHERE comanda_id = p_comanda_id
          AND estado_item = 'borrador';

        IF v_borradores > 0 THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede cobrar mientras existan ' || v_borradores::TEXT || ' producto(s) en borrador; envielos a cocina o retirelos primero';
        END IF;

        -- Verificar lotes pendientes en cocina (independiente de la firma financiera)
        SELECT COUNT(*) INTO v_lotes_pendientes
        FROM public.comanda_lotes_cocina
        WHERE comanda_id = p_comanda_id
          AND estado_preparacion IN ('Pendiente', 'En preparación');

        IF v_lotes_pendientes > 0 AND NOT v_confirmar THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Existen ' || v_lotes_pendientes::TEXT || ' ronda(s) pendientes en cocina; se requiere confirmacion explicita para cobrar antes de su entrega';
        END IF;

        -- Recalcular total y firma de cuenta bajo bloqueos exclusivos
        SELECT
            COUNT(*),
            COALESCE(SUM(subtotal_snapshot), 0::NUMERIC(10,2)),
            COALESCE(jsonb_agg(
                jsonb_build_object(
                    'detalle_id', id,
                    'producto_id', producto_id,
                    'variante_id', variante_id,
                    'cantidad', cantidad,
                    'precio', precio_unitario_snapshot,
                    'subtotal', subtotal_snapshot
                )
                ORDER BY id ASC
            ), '[]'::JSONB)
        INTO v_items_cobrables, v_total_calculado, v_items_firma
        FROM public.detalle_comandas
        WHERE comanda_id = p_comanda_id
          AND estado_item <> 'anulado';

        IF v_items_cobrables = 0 OR v_total_calculado <= 0 THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La comanda no tiene consumos cobrables';
        END IF;

        IF v_total_calculado IS DISTINCT FROM ROUND(p_total_esperado, 2) THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El total actual de la comanda (S/ ' || v_total_calculado::TEXT || ') difiere del total esperado (S/ ' || ROUND(p_total_esperado, 2)::TEXT || '); actualice la cuenta antes de cobrar';
        END IF;

        v_firma_cuenta_actual := public._fn_comanda_calcular_firma_cuenta(p_comanda_id);
        IF v_firma_cuenta_actual IS DISTINCT FROM v_firma_cuenta_req THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La composicion de la cuenta cambio desde la ultima consulta (firma de cuenta desactualizada); actualice antes de cobrar';
        END IF;

        v_firma_venta := 'comanda:' || md5(
            jsonb_build_object(
                'dominio', 'comanda_cobro',
                'comanda_id', p_comanda_id,
                'origen', v_origen_venta,
                'forma_pago', v_forma_pago,
                'total', v_total_calculado,
                'firma_cuenta', v_firma_cuenta_actual,
                'items', v_items_firma
            )::TEXT
        );

        v_now := GREATEST(NOW(), v_comanda.abierta_en);

        INSERT INTO public.ventas (
            origen, total, fecha, hora, registrado_por,
            clave_idempotencia, forma_pago, firma_operacion,
            pedido_origen, comanda_origen
        )
        VALUES (
            v_origen_venta,
            v_total_calculado,
            (v_now AT TIME ZONE 'America/Lima')::DATE,
            (v_now AT TIME ZONE 'America/Lima')::TIME,
            v_uid,
            v_clave,
            v_forma_pago,
            v_firma_venta,
            NULL,
            p_comanda_id
        )
        RETURNING id INTO v_venta_id;

        FOR v_det IN
            SELECT *
            FROM public.detalle_comandas
            WHERE comanda_id = p_comanda_id
              AND estado_item <> 'anulado'
            ORDER BY creado_en ASC, id ASC
        LOOP
            IF v_det.variante_snapshot IS NOT NULL THEN
                v_nombre_venta := LEFT(v_det.nombre_producto_snapshot || ' (' || v_det.variante_snapshot || ')', 200);
            ELSE
                v_nombre_venta := LEFT(v_det.nombre_producto_snapshot, 200);
            END IF;

            INSERT INTO public.detalle_ventas (
                venta_id, producto_id, nombre_producto, variante,
                cantidad, precio_unitario, subtotal
            )
            VALUES (
                v_venta_id,
                v_det.producto_id,
                v_nombre_venta,
                v_det.variante_snapshot,
                v_det.cantidad,
                v_det.precio_unitario_snapshot,
                v_det.subtotal_snapshot
            );
        END LOOP;

        SELECT COALESCE(SUM(subtotal), 0::NUMERIC(10,2))
        INTO v_suma_detalles_venta
        FROM public.detalle_ventas
        WHERE venta_id = v_venta_id;

        IF v_suma_detalles_venta IS DISTINCT FROM v_total_calculado THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Inconsistencia interna detectada entre cabecera y detalles de venta';
        END IF;

        UPDATE public.comandas
        SET
            estado = 'pagada',
            estado_pago = 'pagado',
            forma_pago = v_forma_pago,
            total_final = v_total_calculado,
            cerrada_por = v_uid,
            cerrada_en = v_now,
            mesa_liberada_por = NULL,
            mesa_liberada_en = NULL,
            version_fila = version_fila + 1
        WHERE id = p_comanda_id
        RETURNING version_fila INTO v_new_ver;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'venta_id', v_venta_id,
            'comanda_id', p_comanda_id,
            'codigo_comanda', v_comanda.codigo_comanda,
            'origen', v_origen_venta,
            'total', v_total_calculado,
            'forma_pago', v_forma_pago,
            'items_cobrados', v_items_cobrables,
            'lotes_cocina_pendientes', v_lotes_pendientes,
            'mesa_pendiente_liberar', (v_comanda.tipo_servicio = 'mesa'),
            'firma_cuenta', v_firma_cuenta_actual,
            'version_fila', v_new_ver,
            'cerrada_en', v_now
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = v_venta_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN unique_violation THEN
            RETURN jsonb_build_object('error', 'Ya existe una venta registrada para esta comanda o clave de idempotencia');
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_cerrar_y_cobrar_comanda: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo completar el cobro de la comanda');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 17. public.fn_liberar_mesa — incrementa version_fila en liberacion efectiva
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_liberar_mesa(
    p_comanda_id UUID,
    p_clave_idempotencia TEXT,
    p_mesa_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_firma TEXT;
    v_op RECORD;
    v_mesa_id_lookup UUID;
    v_comanda RECORD;
    v_venta RECORD;
    v_now TIMESTAMPTZ;
    v_ya_liberada BOOLEAN := FALSE;
    v_new_ver BIGINT;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_comanda_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Debe indicar el identificador exacto de la comanda a liberar');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'liberar_mesa',
        'comanda',
        p_comanda_id,
        jsonb_build_object('comanda_id', p_comanda_id, 'mesa_id', p_mesa_id)
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'liberar_mesa', 'comanda',
            p_comanda_id, NULL, v_firma, 'en_progreso', NULL
        )
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO v_op;

        IF NOT FOUND THEN
            SELECT * INTO v_op
            FROM public.comanda_operaciones_idempotentes
            WHERE clave_idempotencia = v_clave
            FOR UPDATE;

            IF v_op.usuario_id <> v_uid THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia pertenece a otro usuario');
            END IF;
            IF v_op.accion <> 'liberar_mesa' OR v_op.entidad_tipo <> 'comanda'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_comanda_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT mesa_id INTO v_mesa_id_lookup
        FROM public.comandas
        WHERE id = p_comanda_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Comanda no encontrada';
        END IF;

        IF v_mesa_id_lookup IS NOT NULL THEN
            PERFORM id FROM public.mesas WHERE id = v_mesa_id_lookup FOR UPDATE;
        END IF;

        SELECT * INTO v_comanda
        FROM public.comandas
        WHERE id = p_comanda_id
        FOR UPDATE;

        IF v_comanda.tipo_servicio <> 'mesa' OR v_comanda.mesa_id IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo las comandas de mesa admiten liberacion fisica';
        END IF;

        IF p_mesa_id IS NOT NULL AND v_comanda.mesa_id <> p_mesa_id THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La comanda no corresponde a la mesa indicada';
        END IF;

        IF v_comanda.estado <> 'pagada' OR v_comanda.estado_pago <> 'pagado' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede liberar la mesa sin cobro confirmado (estado actual: ' || v_comanda.estado || ')';
        END IF;

        SELECT id, total, forma_pago
        INTO v_venta
        FROM public.ventas
        WHERE comanda_origen = p_comanda_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se encontro la venta definitiva asociada a esta comanda';
        END IF;

        IF v_venta.total IS DISTINCT FROM v_comanda.total_final
           OR v_venta.forma_pago IS DISTINCT FROM v_comanda.forma_pago THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Inconsistencia entre los importes o metodo de pago de la comanda y su venta';
        END IF;

        IF v_comanda.mesa_liberada_en IS NOT NULL THEN
            v_ya_liberada := TRUE;
            v_now := v_comanda.mesa_liberada_en;
            v_new_ver := v_comanda.version_fila;
        ELSE
            v_now := GREATEST(NOW(), v_comanda.cerrada_en);
            UPDATE public.comandas
            SET
                mesa_liberada_en = v_now,
                mesa_liberada_por = v_uid,
                version_fila = version_fila + 1
            WHERE id = p_comanda_id
            RETURNING version_fila INTO v_new_ver;
        END IF;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', p_comanda_id,
            'mesa_id', v_comanda.mesa_id,
            'venta_id', v_venta.id,
            'mesa_liberada_en', v_now,
            'ya_liberada', v_ya_liberada,
            'version_fila', v_new_ver
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = p_comanda_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_liberar_mesa: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo liberar la mesa');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 18. PRIVILEGIOS EXPLICITOS CON FIRMAS COMPLETAS (REVOCAR PUBLIC Y anon)
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_registrar_venta_pos(TEXT, JSONB, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_listar_mesas_estado() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_obtener_comanda_detalle(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_admin_guardar_mesa(UUID, SMALLINT, TEXT, SMALLINT, TEXT, SMALLINT, BOOLEAN, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_admin_configurar_modulo_mesas(BOOLEAN, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_abrir_comanda(TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_agregar_item(UUID, UUID, UUID, INTEGER, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_editar_borrador(UUID, INTEGER, TEXT, TEXT, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_retirar_borrador(UUID, TEXT, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_enviar_a_cocina(UUID, TEXT, UUID[], BIGINT[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_anular_item_enviado(UUID, TEXT, TEXT, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_solicitar_cuenta(UUID, TEXT, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_reabrir_cuenta(UUID, TEXT, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_cancelar(UUID, TEXT, TEXT, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_cerrar_y_cobrar_comanda(UUID, TEXT, TEXT, BOOLEAN, NUMERIC, TEXT, BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_liberar_mesa(UUID, TEXT, UUID) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.fn_registrar_venta_pos(TEXT, JSONB, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_listar_mesas_estado() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_obtener_comanda_detalle(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_admin_guardar_mesa(UUID, SMALLINT, TEXT, SMALLINT, TEXT, SMALLINT, BOOLEAN, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_admin_configurar_modulo_mesas(BOOLEAN, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_abrir_comanda(TEXT, UUID, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_agregar_item(UUID, UUID, UUID, INTEGER, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_editar_borrador(UUID, INTEGER, TEXT, TEXT, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_retirar_borrador(UUID, TEXT, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_enviar_a_cocina(UUID, TEXT, UUID[], BIGINT[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_anular_item_enviado(UUID, TEXT, TEXT, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_solicitar_cuenta(UUID, TEXT, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_reabrir_cuenta(UUID, TEXT, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_cancelar(UUID, TEXT, TEXT, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_cerrar_y_cobrar_comanda(UUID, TEXT, TEXT, BOOLEAN, NUMERIC, TEXT, BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_liberar_mesa(UUID, TEXT, UUID) TO authenticated, service_role;

COMMIT;
