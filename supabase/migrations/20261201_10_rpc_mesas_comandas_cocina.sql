-- =============================================================================
-- D'Monster — Etapa 2, Fase 4A: Migracion 10
-- RPC transaccionales de Gestion de Mesas, Comandas y Cocina Unificada
--
-- Alcance estricto (Fase 4A):
--   - 1 funcion auxiliar interna (revocada de PUBLIC, anon y authenticated):
--       public._fn_comanda_firma_payload
--   - 19 RPC publicas SECURITY DEFINER con SET search_path = '':
--       1.  public.fn_listar_mesas_estado()
--       2.  public.fn_admin_guardar_mesa(...)
--       3.  public.fn_admin_configurar_modulo_mesas(...)
--       4.  public.fn_abrir_comanda(...)
--       5.  public.fn_obtener_comanda_detalle(...)
--       6.  public.fn_comanda_agregar_item(...)
--       7.  public.fn_comanda_editar_borrador(...)
--       8.  public.fn_comanda_retirar_borrador(...)
--       9.  public.fn_comanda_enviar_a_cocina(...)
--       10. public.fn_comanda_anular_item_enviado(...)
--       11. public.fn_comanda_solicitar_cuenta(...)
--       12. public.fn_comanda_reabrir_cuenta(...)
--       13. public.fn_comanda_cancelar(...)
--       14. public.fn_cerrar_y_cobrar_comanda(...)
--       15. public.fn_liberar_mesa(...)
--       16. public.fn_cocina_obtener_cola()
--       17. public.fn_cocina_actualizar_estado(...)
--       18. public.fn_cocina_marcar_lote_entregado(...)
--       19. public.fn_cocina_confirmar_aviso_anulacion(...)
--
-- Restricciones respetadas:
--   - No modifica Migracion 08 ni Migracion 09.
--   - No modifica fn_registrar_venta_pos (corresponde a Migracion 11 - Fase 4B).
--   - No modifica fn_crear_pedido, fn_despachar_pedido, fn_pedidos_cocina,
--     fn_actualizar_estado_preparacion ni funciones de rol.
--   - No introduce transferencia entre mesas.
--   - Orden canonico estricto de bloqueos:
--       comanda_operaciones_idempotentes -> mesas -> comandas
--       -> comanda_lotes_cocina -> detalle_comandas -> ventas.
--   - Subtransaccion explicita con SQLSTATE 'DM400' para rollback garantizado
--     ante cualquier error sin dejar reservas 'en_progreso' ni filtrar SQLERRM.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- Auxiliar interna: firma canonica JSONB (inaccesible para PUBLIC/anon/authenticated)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fn_comanda_firma_payload(
    p_accion TEXT,
    p_entidad_tipo TEXT,
    p_objetivo_id UUID,
    p_payload JSONB
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT md5(
        jsonb_build_object(
            'v', 1,
            'accion', p_accion,
            'entidad_tipo', p_entidad_tipo,
            'objetivo_id', COALESCE(p_objetivo_id::TEXT, '__NULL__'),
            'payload', COALESCE(p_payload, '{}'::JSONB)
        )::TEXT
    );
$$;

REVOKE ALL ON FUNCTION public._fn_comanda_firma_payload(TEXT, TEXT, UUID, JSONB)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public._fn_comanda_firma_payload(TEXT, TEXT, UUID, JSONB)
TO postgres, service_role;

-- -----------------------------------------------------------------------------
-- 1. public.fn_listar_mesas_estado()
--    Deriva exclusivamente los 5 estados operativos sin duplicar estado en mesas.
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
-- 2. public.fn_admin_guardar_mesa(...)
--    Exclusiva de admin activo. Inmutabilidad de numero/codigo con historico.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_admin_guardar_mesa(
    p_mesa_id UUID DEFAULT NULL,
    p_numero SMALLINT DEFAULT NULL,
    p_nombre TEXT DEFAULT NULL,
    p_capacidad SMALLINT DEFAULT 4,
    p_zona TEXT DEFAULT 'Salón',
    p_orden SMALLINT DEFAULT NULL,
    p_activa BOOLEAN DEFAULT TRUE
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

    BEGIN
        IF p_capacidad IS NULL OR p_capacidad < 1 OR p_capacidad > 30 THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La capacidad de la mesa debe estar entre 1 y 30';
        END IF;

        v_zona := TRIM(COALESCE(p_zona, ''));
        IF LENGTH(v_zona) < 2 OR LENGTH(v_zona) > 40 THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'La zona debe tener entre 2 y 40 caracteres';
        END IF;

        IF p_activa IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El estado activa es obligatorio';
        END IF;

        IF p_mesa_id IS NULL THEN
            -- Alta de mesa nueva
            IF p_numero IS NULL OR p_numero < 1 OR p_numero > 99 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El numero de mesa debe estar entre 1 y 99';
            END IF;

            v_codigo := 'Mesa ' || p_numero::TEXT;
            v_nombre := COALESCE(NULLIF(TRIM(COALESCE(p_nombre, '')), ''), v_codigo);
            IF LENGTH(v_nombre) < 2 OR LENGTH(v_nombre) > 50 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El nombre de la mesa debe tener entre 2 y 50 caracteres';
            END IF;

            v_orden := COALESCE(p_orden, p_numero);
            IF v_orden < 0 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El orden de la mesa no puede ser negativo';
            END IF;

            IF EXISTS (SELECT 1 FROM public.mesas WHERE numero = p_numero) THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Ya existe una mesa con el numero ' || p_numero::TEXT;
            END IF;

            INSERT INTO public.mesas (numero, codigo, nombre, capacidad, zona, orden, activa)
            VALUES (p_numero, v_codigo, v_nombre, p_capacidad, v_zona, v_orden, p_activa)
            RETURNING * INTO v_saved;
        ELSE
            -- Edicion de mesa existente: bloquear mesa primero (orden canonico: mesas -> comandas)
            SELECT * INTO v_mesa
            FROM public.mesas
            WHERE id = p_mesa_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Mesa no encontrada';
            END IF;

            -- Bloquear posibles comandas reservadas en orden canonico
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
            IF v_orden < 0 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El orden de la mesa no puede ser negativo';
            END IF;

            UPDATE public.mesas
            SET
                numero = p_numero,
                codigo = v_codigo,
                nombre = v_nombre,
                capacidad = p_capacidad,
                zona = v_zona,
                orden = v_orden,
                activa = p_activa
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
                'actualizado_en', v_saved.actualizado_en
            )
        );
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN unique_violation THEN
            RETURN jsonb_build_object('error', 'Conflicto de unicidad: el numero o codigo de mesa ya existe');
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_admin_guardar_mesa: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo guardar la configuracion de la mesa');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. public.fn_admin_configurar_modulo_mesas(...)
--    Exclusiva de admin activo. Consulta o actualiza bloquear_venta_directa_mesas.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_admin_configurar_modulo_mesas(
    p_bloquear_venta_directa_mesas BOOLEAN DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_cfg RECORD;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo un administrador activo puede gestionar la configuracion operativa');
    END IF;

    IF p_bloquear_venta_directa_mesas IS NULL THEN
        SELECT clave, valor_booleano, descripcion, actualizado_por, actualizado_en
        INTO v_cfg
        FROM public.configuracion_operativa
        WHERE clave = 'bloquear_venta_directa_mesas';
    ELSE
        UPDATE public.configuracion_operativa
        SET
            valor_booleano = p_bloquear_venta_directa_mesas,
            actualizado_por = auth.uid()
        WHERE clave = 'bloquear_venta_directa_mesas'
        RETURNING clave, valor_booleano, descripcion, actualizado_por, actualizado_en
        INTO v_cfg;
    END IF;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('error', 'Configuracion operativa no inicializada');
    END IF;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'clave', v_cfg.clave,
        'valor_booleano', v_cfg.valor_booleano,
        'descripcion', v_cfg.descripcion,
        'actualizado_por', v_cfg.actualizado_por,
        'actualizado_en', v_cfg.actualizado_en
    );
EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'Error en fn_admin_configurar_modulo_mesas: %', SQLERRM;
    RETURN jsonb_build_object('error', 'No se pudo gestionar la configuracion operativa');
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. public.fn_abrir_comanda(...)
--    Abre comanda 'mesa' o 'para_llevar' con reserva atomica idempotente PK.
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
        -- Paso 1 (orden canonico): reserva atomica PK en comanda_operaciones_idempotentes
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

        -- Paso 2 (orden canonico): bloquear mesa si corresponde
        IF v_tipo = 'mesa' THEN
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
            codigo_comanda, tipo_servicio, mesa_id, referencia_cliente, abierta_por
        )
        VALUES (
            v_codigo, v_tipo, p_mesa_id, v_ref, v_uid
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
-- 5. public.fn_obtener_comanda_detalle(p_comanda_id UUID)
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
            'anulacion_vista_cocina_en', d.anulacion_vista_cocina_en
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
            'pendiente_liberar_mesa', (v_comanda.tipo_servicio = 'mesa' AND v_comanda.estado = 'pagada' AND v_comanda.mesa_liberada_en IS NULL)
        )
    );
EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'Error en fn_obtener_comanda_detalle: %', SQLERRM;
    RETURN jsonb_build_object('error', 'No se pudo obtener el detalle de la comanda');
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. public.fn_comanda_agregar_item(...)
--    Captura precios oficiales desde BD; nunca fusiona lineas.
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
    v_subtotal NUMERIC(10,2);
    v_var_nombre VARCHAR(100) := NULL;
    v_det RECORD;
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
        RETURN jsonb_build_object('error', 'La cantidad debe estar entre 1 y 50');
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

        -- Bloquear comanda (orden canonico: op_idemp -> comandas)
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

        -- Consultar precio oficial autorizado en PostgreSQL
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
            estado_item, agregado_por
        )
        VALUES (
            p_comanda_id, NULL, p_producto_id, p_variante_id,
            v_prod.nombre, v_var_nombre, p_cantidad,
            v_precio, v_subtotal, v_obs,
            'borrador', v_uid
        )
        RETURNING * INTO v_det;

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
            'estado_item', v_det.estado_item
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
-- 7. public.fn_comanda_editar_borrador(...)
--    Si incrementa cantidad tras cambio de precio: conserva unidades originales
--    a su precio snapshot y crea nueva linea borrador para el delta al precio vigente.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_comanda_editar_borrador(
    p_detalle_id UUID,
    p_cantidad INTEGER,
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
        RETURN jsonb_build_object('error', 'Debe indicar un item de borrador valido');
    END IF;

    IF p_cantidad IS NULL OR p_cantidad < 1 OR p_cantidad > 50 THEN
        RETURN jsonb_build_object('error', 'La cantidad debe estar entre 1 y 50');
    END IF;

    v_obs := NULLIF(TRIM(COALESCE(p_observaciones, '')), '');
    IF v_obs IS NOT NULL AND LENGTH(v_obs) > 200 THEN
        RETURN jsonb_build_object('error', 'Las observaciones no pueden superar 200 caracteres');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'editar_borrador',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object('detalle_id', p_detalle_id, 'cantidad', p_cantidad, 'observaciones', v_obs)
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

        -- Lectura no bloqueante para obtener comanda_id y adquirir bloqueos en orden canonico: comandas -> detalle_comandas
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
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se pueden editar items en estado borrador (estado actual: ' || v_det.estado_item || ')';
        END IF;

        IF p_cantidad > v_det.cantidad THEN
            -- Validar disponibilidad y precio vigente para las unidades adicionales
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

            IF v_precio_vigente <> v_det.precio_unitario_snapshot THEN
                -- Precio cambio: preservar unidades anteriores al precio snapshot y crear linea borrador por el delta al precio vigente
                v_delta := p_cantidad - v_det.cantidad;
                v_precio_dividido := TRUE;

                UPDATE public.detalle_comandas
                SET observaciones = v_obs
                WHERE id = p_detalle_id
                RETURNING * INTO v_det;

                INSERT INTO public.detalle_comandas (
                    comanda_id, lote_cocina_id, producto_id, variante_id,
                    nombre_producto_snapshot, variante_snapshot, cantidad,
                    precio_unitario_snapshot, subtotal_snapshot, observaciones,
                    estado_item, agregado_por
                )
                VALUES (
                    v_det.comanda_id, NULL, v_det.producto_id, v_det.variante_id,
                    v_det.nombre_producto_snapshot, v_det.variante_snapshot, v_delta,
                    v_precio_vigente, ROUND(v_precio_vigente * v_delta, 2), v_obs,
                    'borrador', v_uid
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
                    observaciones = v_obs
                WHERE id = p_detalle_id
                RETURNING * INTO v_det;
            END IF;
        ELSE
            UPDATE public.detalle_comandas
            SET
                cantidad = p_cantidad,
                subtotal_snapshot = ROUND(v_det.precio_unitario_snapshot * p_cantidad, 2),
                observaciones = v_obs
            WHERE id = p_detalle_id
            RETURNING * INTO v_det;
        END IF;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'detalle_id', v_det.id,
            'comanda_id', v_det.comanda_id,
            'cantidad', v_det.cantidad,
            'precio_unitario_snapshot', v_det.precio_unitario_snapshot,
            'subtotal_snapshot', v_det.subtotal_snapshot,
            'observaciones', v_det.observaciones,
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
-- 8. public.fn_comanda_retirar_borrador(...)
--    Elimina fisicamente SOLO items en borrador de comandas abiertas.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_comanda_retirar_borrador(
    p_detalle_id UUID,
    p_clave_idempotencia TEXT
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
    v_comanda_id UUID;
    v_comanda RECORD;
    v_det RECORD;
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
        RETURN jsonb_build_object('error', 'Debe indicar un item de borrador valido');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'retirar_borrador',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object('detalle_id', p_detalle_id)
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

        DELETE FROM public.detalle_comandas WHERE id = p_detalle_id;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'detalle_id', p_detalle_id,
            'comanda_id', v_comanda_id,
            'retirado', TRUE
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
            RETURN jsonb_build_object('error', 'No se pudo retirar el producto en borrador');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 9. public.fn_comanda_enviar_a_cocina(...)
--    Crea lote atomico para los borradores autorizados (admite p_detalle_ids
--    explicito para evitar incorporar silenciosamente productos concurrentes).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_comanda_enviar_a_cocina(
    p_comanda_id UUID,
    p_clave_idempotencia TEXT,
    p_detalle_ids UUID[] DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_ids_ordenados UUID[];
    v_firma TEXT;
    v_op RECORD;
    v_comanda RECORD;
    v_target_ids UUID[];
    v_numero_lote SMALLINT;
    v_lote RECORD;
    v_updated_cnt INTEGER;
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

    IF p_detalle_ids IS NOT NULL THEN
        IF COALESCE(array_length(p_detalle_ids, 1), 0) = 0 THEN
            RETURN jsonb_build_object('error', 'La lista de productos a enviar a cocina no puede estar vacia');
        END IF;
        SELECT array_agg(DISTINCT x ORDER BY x) INTO v_ids_ordenados FROM unnest(p_detalle_ids) AS x WHERE x IS NOT NULL;
        IF COALESCE(array_length(v_ids_ordenados, 1), 0) <> array_length(p_detalle_ids, 1) THEN
            RETURN jsonb_build_object('error', 'La lista de items contiene identificadores nulos o duplicados');
        END IF;
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'enviar_a_cocina',
        'lote_cocina',
        p_comanda_id,
        jsonb_build_object('comanda_id', p_comanda_id, 'detalle_ids', v_ids_ordenados)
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

        -- Bloquear comanda (serializa creacion de lotes de esta comanda)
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

        -- Bloquear los borradores objetivo en orden determinista por id ASC
        IF v_ids_ordenados IS NOT NULL THEN
            SELECT array_agg(d.id ORDER BY d.id ASC)
            INTO v_target_ids
            FROM (
                SELECT id
                FROM public.detalle_comandas
                WHERE comanda_id = p_comanda_id
                  AND id = ANY(v_ids_ordenados)
                  AND estado_item = 'borrador'
                ORDER BY id ASC
                FOR UPDATE
            ) d;

            IF COALESCE(array_length(v_target_ids, 1), 0) <> array_length(v_ids_ordenados, 1) THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Uno o mas productos seleccionados ya no estan en borrador o no pertenecen a la comanda';
            END IF;
        ELSE
            SELECT array_agg(d.id ORDER BY d.id ASC)
            INTO v_target_ids
            FROM (
                SELECT id
                FROM public.detalle_comandas
                WHERE comanda_id = p_comanda_id
                  AND estado_item = 'borrador'
                ORDER BY id ASC
                FOR UPDATE
            ) d;

            IF COALESCE(array_length(v_target_ids, 1), 0) = 0 THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No hay productos en borrador para enviar a cocina';
            END IF;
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
            estado_item = 'enviado'
        WHERE comanda_id = p_comanda_id
          AND id = ANY(v_target_ids)
          AND estado_item = 'borrador';

        GET DIAGNOSTICS v_updated_cnt = ROW_COUNT;
        IF v_updated_cnt <> array_length(v_target_ids, 1) THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Error de consistencia al vincular los items al lote de cocina';
        END IF;

        UPDATE public.comandas
        SET hubo_envios_cocina = TRUE
        WHERE id = p_comanda_id;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'lote_id', v_lote.id,
            'comanda_id', p_comanda_id,
            'numero_lote', v_lote.numero_lote,
            'es_adicional', (v_lote.numero_lote > 1),
            'estado_preparacion', v_lote.estado_preparacion,
            'items_enviados', v_updated_cnt,
            'detalle_ids', to_jsonb(v_target_ids),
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
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_comanda_enviar_a_cocina: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo enviar la ronda a cocina');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 10. public.fn_comanda_anular_item_enviado(...)
--     Exclusivo de supervisor y admin activos. Conserva historico y notifica cocina.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_comanda_anular_item_enviado(
    p_detalle_id UUID,
    p_motivo TEXT,
    p_clave_idempotencia TEXT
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

    v_firma := public._fn_comanda_firma_payload(
        'anular_item_enviado',
        'detalle_comanda',
        p_detalle_id,
        jsonb_build_object('detalle_id', p_detalle_id, 'motivo', v_motivo)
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

        -- Lectura inicial para adquirir bloqueos en orden canonico: comandas -> comanda_lotes_cocina -> detalle_comandas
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

        v_now := GREATEST(NOW(), v_det.creado_en);

        UPDATE public.detalle_comandas
        SET
            estado_anterior_anulacion = v_det.estado_item,
            estado_item = 'anulado',
            motivo_anulacion = v_motivo,
            anulado_por = v_uid,
            anulado_en = v_now,
            anulacion_vista_cocina_por = NULL,
            anulacion_vista_cocina_en = NULL
        WHERE id = p_detalle_id;

        -- Si todos los items del lote quedaron anulados, marcar el lote Cancelado preservando evidencia historica (listo_en/retirado_en)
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

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'detalle_id', p_detalle_id,
            'comanda_id', v_comanda_id,
            'lote_id', v_det.lote_cocina_id,
            'estado_anterior', v_det.estado_item,
            'estado_item', 'anulado',
            'motivo_anulacion', v_motivo,
            'anulado_en', v_now,
            'lote_cancelado', v_lote_cancelado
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
-- 11. public.fn_comanda_solicitar_cuenta(...)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_comanda_solicitar_cuenta(
    p_comanda_id UUID,
    p_clave_idempotencia TEXT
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
    v_comanda RECORD;
    v_total NUMERIC(10,2);
    v_items_activos INTEGER;
    v_now TIMESTAMPTZ;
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

    v_firma := public._fn_comanda_firma_payload(
        'solicitar_cuenta',
        'comanda',
        p_comanda_id,
        jsonb_build_object('comanda_id', p_comanda_id)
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

        SELECT COUNT(*), COALESCE(SUM(subtotal_snapshot), 0::NUMERIC(10,2))
        INTO v_items_activos, v_total
        FROM public.detalle_comandas
        WHERE comanda_id = p_comanda_id
          AND estado_item <> 'anulado';

        IF v_items_activos = 0 THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede solicitar cuenta de una comanda sin consumos activos';
        END IF;

        v_now := GREATEST(NOW(), v_comanda.abierta_en);

        UPDATE public.comandas
        SET
            estado = 'cuenta_solicitada',
            cuenta_solicitada_por = v_uid,
            cuenta_solicitada_en = v_now
        WHERE id = p_comanda_id;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', p_comanda_id,
            'estado', 'cuenta_solicitada',
            'cuenta_solicitada_en', v_now,
            'total_actual', v_total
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
            RETURN jsonb_build_object('error', 'No se pudo solicitar la cuenta de la comanda');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 12. public.fn_comanda_reabrir_cuenta(...)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_comanda_reabrir_cuenta(
    p_comanda_id UUID,
    p_clave_idempotencia TEXT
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

    IF p_comanda_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de comanda invalido');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'reabrir_cuenta',
        'comanda',
        p_comanda_id,
        jsonb_build_object('comanda_id', p_comanda_id)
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
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se puede reabrir una comanda en estado cuenta_solicitada (estado actual: ' || v_comanda.estado || ')';
        END IF;

        UPDATE public.comandas
        SET estado = 'abierta'
        WHERE id = p_comanda_id;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', p_comanda_id,
            'estado', 'abierta'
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
            RETURN jsonb_build_object('error', 'No se pudo reabrir la comanda');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 13. public.fn_comanda_cancelar(...)
--     Cajero solo si hubo_envios_cocina = FALSE; supervisor/admin siempre que no
--     este pagada. Retira borradores sin lote, anula enviados, cancela lotes
--     preservando historial y libera mesa sin generar ventas.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_comanda_cancelar(
    p_comanda_id UUID,
    p_motivo TEXT,
    p_clave_idempotencia TEXT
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
    v_firma TEXT;
    v_op RECORD;
    v_comanda RECORD;
    v_now TIMESTAMPTZ;
    v_borradores_retirados INTEGER := 0;
    v_items_anulados INTEGER := 0;
    v_lotes_cancelados INTEGER := 0;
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

    v_firma := public._fn_comanda_firma_payload(
        'cancelar_comanda',
        'comanda',
        p_comanda_id,
        jsonb_build_object('comanda_id', p_comanda_id, 'motivo', v_motivo)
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

        -- Orden canonico: op_idemp -> comandas -> comanda_lotes_cocina -> detalle_comandas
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

        PERFORM id FROM public.comanda_lotes_cocina WHERE comanda_id = p_comanda_id ORDER BY id ASC FOR UPDATE;
        PERFORM id FROM public.detalle_comandas WHERE comanda_id = p_comanda_id ORDER BY id ASC FOR UPDATE;

        v_now := GREATEST(NOW(), v_comanda.abierta_en);

        -- 1. Retirar borradores que nunca tuvieron lote de cocina (respeta CHECK de detalle_comandas)
        DELETE FROM public.detalle_comandas
        WHERE comanda_id = p_comanda_id
          AND estado_item = 'borrador';
        GET DIAGNOSTICS v_borradores_retirados = ROW_COUNT;

        -- 2. Anular con trazabilidad todos los items enviados activos
        UPDATE public.detalle_comandas
        SET
            estado_anterior_anulacion = estado_item,
            estado_item = 'anulado',
            motivo_anulacion = v_motivo,
            anulado_por = v_uid,
            anulado_en = GREATEST(v_now, creado_en),
            anulacion_vista_cocina_por = NULL,
            anulacion_vista_cocina_en = NULL
        WHERE comanda_id = p_comanda_id
          AND estado_item IN ('enviado', 'en_preparacion', 'listo');
        GET DIAGNOSTICS v_items_anulados = ROW_COUNT;

        -- 3. Cancelar lotes no cancelados preservando evidencia historica (listo_en/retirado_en)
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

        -- 4. Marcar comanda cancelada y liberar mesa si corresponde
        UPDATE public.comandas
        SET
            estado = 'cancelada',
            estado_pago = 'no_aplica',
            motivo_cancelacion = v_motivo,
            cerrada_por = v_uid,
            cerrada_en = v_now,
            mesa_liberada_por = CASE WHEN tipo_servicio = 'mesa' THEN v_uid ELSE NULL END,
            mesa_liberada_en = CASE WHEN tipo_servicio = 'mesa' THEN v_now ELSE NULL END
        WHERE id = p_comanda_id;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', p_comanda_id,
            'estado', 'cancelada',
            'estado_pago', 'no_aplica',
            'motivo_cancelacion', v_motivo,
            'borradores_retirados', v_borradores_retirados,
            'items_anulados', v_items_anulados,
            'lotes_cancelados', v_lotes_cancelados,
            'mesa_liberada', (v_comanda.tipo_servicio = 'mesa')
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
-- 14. public.fn_cerrar_y_cobrar_comanda(...)
--     Cierre financiero atomico:
--       - Bloquea borradores y cuentas vacias.
--       - Exige confirmacion explicita si hay cocina pendiente.
--       - Valida p_total_esperado si se envia (evita cobrar cuenta alterada).
--       - Emite ventas + detalle_ventas desde snapshots autorizados.
--       - Deja mesa_liberada_en = NULL (estado derivado pagada_por_liberar).
--       - Firma con prefijo 'comanda:' y proteccion contra colision de claves POS.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_cerrar_y_cobrar_comanda(
    p_comanda_id UUID,
    p_forma_pago TEXT,
    p_clave_idempotencia TEXT,
    p_confirmar_cocina_pendiente BOOLEAN DEFAULT FALSE,
    p_total_esperado NUMERIC(10,2) DEFAULT NULL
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

    IF p_total_esperado IS NOT NULL AND (p_total_esperado < 0 OR p_total_esperado = 'NaN'::NUMERIC) THEN
        RETURN jsonb_build_object('error', 'El total esperado indicado no es valido');
    END IF;

    v_firma_op := public._fn_comanda_firma_payload(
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

    BEGIN
        -- Paso 1: Reserva atomica PK en comanda_operaciones_idempotentes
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

        IF v_comanda.tipo_servicio = 'mesa' THEN
            SELECT id, codigo INTO v_mesa FROM public.mesas WHERE id = v_comanda.mesa_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Mesa asociada a la comanda no encontrada';
            END IF;
            v_origen_venta := v_mesa.codigo;
        ELSE
            v_origen_venta := 'Para Llevar';
        END IF;

        -- Bloquear lotes y detalles en orden determinista
        PERFORM id FROM public.comanda_lotes_cocina WHERE comanda_id = p_comanda_id ORDER BY id ASC FOR UPDATE;
        PERFORM id FROM public.detalle_comandas WHERE comanda_id = p_comanda_id ORDER BY id ASC FOR UPDATE;

        -- Verificar ausencia de venta previa para la comanda o colision de clave en public.ventas (RECORD dedicado)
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

        -- Verificar lotes pendientes en cocina
        SELECT COUNT(*) INTO v_lotes_pendientes
        FROM public.comanda_lotes_cocina
        WHERE comanda_id = p_comanda_id
          AND estado_preparacion IN ('Pendiente', 'En preparación');

        IF v_lotes_pendientes > 0 AND NOT v_confirmar THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Existen ' || v_lotes_pendientes::TEXT || ' ronda(s) pendientes en cocina; se requiere confirmacion explicita para cobrar antes de su entrega';
        END IF;

        -- Calcular total exclusivamente desde snapshots autorizados (excluyendo anulados)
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

        IF p_total_esperado IS NOT NULL AND v_total_calculado IS DISTINCT FROM ROUND(p_total_esperado, 2) THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El total actual de la comanda (S/ ' || v_total_calculado::TEXT || ') difiere del total esperado (S/ ' || ROUND(p_total_esperado, 2)::TEXT || '); actualice la cuenta antes de cobrar';
        END IF;

        -- Firma de dominio diferenciado ('comanda:...') imposible de confundir con POS directo
        v_firma_venta := 'comanda:' || md5(
            jsonb_build_object(
                'dominio', 'comanda_cobro',
                'comanda_id', p_comanda_id,
                'origen', v_origen_venta,
                'forma_pago', v_forma_pago,
                'total', v_total_calculado,
                'items', v_items_firma
            )::TEXT
        );

        v_now := GREATEST(NOW(), v_comanda.abierta_en);

        -- Insertar cabecera en public.ventas
        INSERT INTO public.ventas (
            comanda_origen,
            origen,
            total,
            fecha,
            hora,
            registrado_por,
            forma_pago,
            clave_idempotencia,
            firma_operacion
        )
        VALUES (
            p_comanda_id,
            v_origen_venta,
            v_total_calculado,
            (v_now AT TIME ZONE 'America/Lima')::DATE,
            (v_now AT TIME ZONE 'America/Lima')::TIME,
            v_uid,
            v_forma_pago,
            v_clave,
            v_firma_venta
        )
        RETURNING id INTO v_venta_id;

        -- Insertar detalles en public.detalle_ventas desde snapshots autorizados
        FOR v_det IN
            SELECT
                producto_id, nombre_producto_snapshot, variante_snapshot,
                cantidad, precio_unitario_snapshot, subtotal_snapshot
            FROM public.detalle_comandas
            WHERE comanda_id = p_comanda_id
              AND estado_item <> 'anulado'
            ORDER BY creado_en ASC, id ASC
        LOOP
            v_nombre_venta := CASE
                WHEN v_det.variante_snapshot IS NOT NULL THEN
                    LEFT(v_det.nombre_producto_snapshot || ' (' || v_det.variante_snapshot || ')', 200)
                ELSE
                    v_det.nombre_producto_snapshot
            END;

            INSERT INTO public.detalle_ventas (
                venta_id, producto_id, nombre_producto, variante,
                cantidad, precio_unitario, subtotal
            )
            VALUES (
                v_venta_id, v_det.producto_id, v_nombre_venta, v_det.variante_snapshot,
                v_det.cantidad, v_det.precio_unitario_snapshot, v_det.subtotal_snapshot
            );
        END LOOP;

        -- Verificar coherencia contable exacta dentro de la transaccion
        SELECT COALESCE(SUM(subtotal), 0::NUMERIC(10,2))
        INTO v_suma_detalles_venta
        FROM public.detalle_ventas
        WHERE venta_id = v_venta_id;

        IF v_suma_detalles_venta IS DISTINCT FROM v_total_calculado THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Inconsistencia contable interna entre cabecera y detalle de venta';
        END IF;

        -- Marcar comanda pagada dejando mesa_liberada_en en NULL (pagada_por_liberar si es mesa)
        UPDATE public.comandas
        SET
            estado = 'pagada',
            estado_pago = 'pagado',
            forma_pago = v_forma_pago,
            total_final = v_total_calculado,
            cerrada_por = v_uid,
            cerrada_en = v_now
        WHERE id = p_comanda_id;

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
            'cerrada_en', v_now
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
        WHEN unique_violation THEN
            RETURN jsonb_build_object('error', 'Conflicto de concurrencia: la comanda o clave de cobro ya fue registrada');
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_cerrar_y_cobrar_comanda: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo completar el cobro de la comanda');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 15. public.fn_liberar_mesa(...)
--     Identifica exactamente la comanda pagada a liberar; un reintento antiguo
--     jamas libera una comanda nueva abierta posteriormente en la misma mesa.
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
        RETURN jsonb_build_object('error', 'Debe indicar la comanda especifica que desea liberar');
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

        -- Lectura inicial para bloquear en orden canonico: mesas -> comandas -> ventas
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

        -- Confirmar existencia y coherencia de venta definitiva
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
            -- Ya liberada previamente: idempotencia natural sin alterar nada ni tocar comandas nuevas
            v_ya_liberada := TRUE;
            v_now := v_comanda.mesa_liberada_en;
        ELSE
            v_now := GREATEST(NOW(), v_comanda.cerrada_en);
            UPDATE public.comandas
            SET
                mesa_liberada_en = v_now,
                mesa_liberada_por = v_uid
            WHERE id = p_comanda_id;
        END IF;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'comanda_id', p_comanda_id,
            'mesa_id', v_comanda.mesa_id,
            'venta_id', v_venta.id,
            'mesa_liberada_en', v_now,
            'ya_liberada', v_ya_liberada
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
-- 16. public.fn_cocina_obtener_cola()
--     Cola unificada FIFO (Delivery Web + Lotes de Comandas) sin montos ni PII.
--     Operativa para cocina; monitoreo de solo lectura para supervisor y admin.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_cocina_obtener_cola()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_es_cocina BOOLEAN;
    v_es_sup BOOLEAN;
    v_data JSONB;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN jsonb_build_object('error', 'Usuario no autenticado');
    END IF;

    v_es_cocina := public.fn_es_cocina();
    v_es_sup := public.fn_es_supervisor();

    IF NOT (v_es_cocina OR v_es_sup) THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo cocina, supervisor o administrador activo puede consultar la cola de cocina');
    END IF;

    WITH delivery_items AS (
        SELECT
            p.creado_en AS orden_ts,
            jsonb_build_object(
                'origen_tipo', 'delivery_web',
                'origen_id', p.id,
                'codigo', p.numero_pedido,
                'etiqueta_origen', 'Delivery Web',
                'numero_lote', 1,
                'es_adicional', FALSE,
                'estado_preparacion', COALESCE(p.estado_preparacion, 'Pendiente'),
                'comanda_pagada', FALSE,
                'retirado_en', NULL,
                'aviso_cancelacion_pendiente', FALSE,
                'hora', to_char(p.creado_en AT TIME ZONE 'America/Lima', 'HH24:MI'),
                'creado_en', p.creado_en,
                'notas_preparacion', CASE
                    WHEN NULLIF(TRIM(p.notas), '') IS NULL THEN '(sin notas de preparación)'
                    ELSE '(consultar observaciones con supervisor)'
                END,
                'platillos', COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'nombre_producto', dp.nombre_producto,
                            'variante', COALESCE(dp.variante, 'Estandar'),
                            'cantidad', dp.cantidad
                        )
                        ORDER BY dp.creado_en ASC, dp.id ASC
                    )
                    FROM public.detalle_pedidos dp
                    WHERE dp.pedido_id = p.id
                ), '[]'::JSONB),
                'avisos_anulacion', '[]'::JSONB
            ) AS item_json
        FROM public.pedidos p
        WHERE p.estado = 'Pendiente'
    ),
    lote_items AS (
        SELECT
            l.enviado_en AS orden_ts,
            jsonb_build_object(
                'origen_tipo', 'lote_comanda',
                'tipo_servicio', c.tipo_servicio,
                'origen_id', l.id,
                'lote_id', l.id,
                'comanda_id', c.id,
                'codigo', c.codigo_comanda,
                'etiqueta_origen', CASE WHEN c.tipo_servicio = 'mesa' THEN m.codigo ELSE 'Para Llevar' END,
                'referencia_operativa', c.referencia_cliente,
                'numero_lote', l.numero_lote,
                'es_adicional', (l.numero_lote > 1),
                'estado_preparacion', l.estado_preparacion,
                'comanda_pagada', (c.estado = 'pagada'),
                'retirado_en', l.retirado_en,
                'aviso_cancelacion_pendiente', (l.estado_preparacion = 'Cancelado' AND l.aviso_cancelacion_visto_en IS NULL),
                'hora', to_char(l.enviado_en AT TIME ZONE 'America/Lima', 'HH24:MI'),
                'creado_en', l.enviado_en,
                'platillos', COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'detalle_id', d.id,
                            'nombre_producto', d.nombre_producto_snapshot,
                            'variante', COALESCE(d.variante_snapshot, 'Estandar'),
                            'cantidad', d.cantidad,
                            'observaciones', d.observaciones,
                            'estado_item', d.estado_item
                        )
                        ORDER BY d.creado_en ASC, d.id ASC
                    )
                    FROM public.detalle_comandas d
                    WHERE d.lote_cocina_id = l.id
                      AND d.estado_item <> 'anulado'
                ), '[]'::JSONB),
                'avisos_anulacion', COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'detalle_id', d.id,
                            'nombre_producto', d.nombre_producto_snapshot,
                            'variante', COALESCE(d.variante_snapshot, 'Estandar'),
                            'cantidad', d.cantidad,
                            'estado_anterior_anulacion', d.estado_anterior_anulacion,
                            'motivo_anulacion', d.motivo_anulacion,
                            'anulado_en', d.anulado_en
                        )
                        ORDER BY d.anulado_en ASC, d.id ASC
                    )
                    FROM public.detalle_comandas d
                    WHERE d.lote_cocina_id = l.id
                      AND d.estado_item = 'anulado'
                      AND d.anulacion_vista_cocina_en IS NULL
                ), '[]'::JSONB)
            ) AS item_json
        FROM public.comanda_lotes_cocina l
        JOIN public.comandas c ON c.id = l.comanda_id
        LEFT JOIN public.mesas m ON m.id = c.mesa_id
        WHERE l.estado_preparacion IN ('Pendiente', 'En preparación')
           OR (l.estado_preparacion = 'Listo' AND l.retirado_en IS NULL)
           OR (l.estado_preparacion = 'Cancelado' AND l.aviso_cancelacion_visto_en IS NULL)
           OR EXISTS (
               SELECT 1
               FROM public.detalle_comandas d
               WHERE d.lote_cocina_id = l.id
                 AND d.estado_item = 'anulado'
                 AND d.anulacion_vista_cocina_en IS NULL
           )
    ),
    unificada AS (
        SELECT orden_ts, item_json FROM delivery_items
        UNION ALL
        SELECT orden_ts, item_json FROM lote_items
    )
    SELECT COALESCE(jsonb_agg(item_json ORDER BY orden_ts ASC), '[]'::JSONB)
    INTO v_data
    FROM unificada;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'solo_lectura', (NOT v_es_cocina),
        'data', v_data
    );
EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'Error en fn_cocina_obtener_cola: %', SQLERRM;
    RETURN jsonb_build_object('error', 'No se pudo consultar la cola unificada de cocina');
END;
$$;

-- -----------------------------------------------------------------------------
-- 17. public.fn_cocina_actualizar_estado(...)
--     Exclusiva del rol cocina activo. Admin y supervisor tienen monitoreo solo lectura.
--     Transiciones estrictas: Pendiente -> En preparación -> Listo.
--     Funciona incluso tras el pago de la comanda sin modificar public.ventas.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_cocina_actualizar_estado(
    p_origen_tipo TEXT,
    p_origen_id UUID,
    p_nuevo_estado TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_tipo TEXT;
    v_comanda_id UUID;
    v_lote RECORD;
    v_pedido RECORD;
    v_estado_actual TEXT;
    v_now TIMESTAMPTZ;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cocina() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo el personal de cocina activo puede modificar estados de preparacion');
    END IF;

    v_tipo := LOWER(TRIM(COALESCE(p_origen_tipo, '')));
    IF v_tipo NOT IN ('lote_comanda', 'delivery_web') THEN
        RETURN jsonb_build_object('error', 'Tipo de origen de cocina invalido: use lote_comanda o delivery_web');
    END IF;

    IF p_origen_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de origen invalido');
    END IF;

    IF p_nuevo_estado IS NULL OR p_nuevo_estado NOT IN ('En preparación', 'Listo') THEN
        RETURN jsonb_build_object('error', 'Estado invalido: solo se permite avanzar a "En preparación" o "Listo"');
    END IF;

    BEGIN
        IF v_tipo = 'delivery_web' THEN
            SELECT id, numero_pedido, estado, estado_preparacion
            INTO v_pedido
            FROM public.pedidos
            WHERE id = p_origen_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Pedido delivery no encontrado';
            END IF;

            IF v_pedido.estado <> 'Pendiente' THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede modificar un pedido delivery ya cerrado';
            END IF;

            v_estado_actual := COALESCE(v_pedido.estado_preparacion, 'Pendiente');
            IF v_estado_actual = p_nuevo_estado THEN
                RETURN jsonb_build_object(
                    'exito', TRUE, 'origen_tipo', 'delivery_web', 'origen_id', v_pedido.id,
                    'estado_preparacion', v_estado_actual, 'idempotente', TRUE
                );
            END IF;

            IF v_estado_actual = 'Listo' THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El pedido ya esta listo y no puede retroceder';
            END IF;
            IF v_estado_actual = 'Pendiente' AND p_nuevo_estado <> 'En preparación' THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Debe pasar primero a "En preparación" antes de "Listo"';
            END IF;

            UPDATE public.pedidos
            SET estado_preparacion = p_nuevo_estado
            WHERE id = p_origen_id;

            RETURN jsonb_build_object(
                'exito', TRUE,
                'origen_tipo', 'delivery_web',
                'origen_id', v_pedido.id,
                'estado_anterior', v_estado_actual,
                'estado_preparacion', p_nuevo_estado
            );
        ELSE
            -- Orden canonico: comandas -> comanda_lotes_cocina -> detalle_comandas
            SELECT comanda_id INTO v_comanda_id
            FROM public.comanda_lotes_cocina
            WHERE id = p_origen_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Lote de cocina no encontrado';
            END IF;

            PERFORM id FROM public.comandas WHERE id = v_comanda_id FOR UPDATE;

            SELECT * INTO v_lote
            FROM public.comanda_lotes_cocina
            WHERE id = p_origen_id
            FOR UPDATE;

            v_estado_actual := v_lote.estado_preparacion;

            IF v_estado_actual = 'Cancelado' THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'No se puede modificar un lote de cocina cancelado';
            END IF;

            IF v_estado_actual = p_nuevo_estado THEN
                RETURN jsonb_build_object(
                    'exito', TRUE, 'origen_tipo', 'lote_comanda', 'origen_id', v_lote.id,
                    'comanda_id', v_lote.comanda_id, 'estado_preparacion', v_estado_actual, 'idempotente', TRUE
                );
            END IF;

            IF v_estado_actual = 'Listo' THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El lote ya esta en estado "Listo" y no puede retroceder';
            END IF;

            IF v_estado_actual = 'Pendiente' AND p_nuevo_estado <> 'En preparación' THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Un lote pendiente debe pasar primero a "En preparación" antes de "Listo"';
            END IF;

            PERFORM id FROM public.detalle_comandas WHERE lote_cocina_id = p_origen_id ORDER BY id ASC FOR UPDATE;

            IF p_nuevo_estado = 'En preparación' THEN
                v_now := GREATEST(NOW(), v_lote.enviado_en);
                UPDATE public.comanda_lotes_cocina
                SET
                    estado_preparacion = 'En preparación',
                    iniciado_por = v_uid,
                    iniciado_en = v_now
                WHERE id = p_origen_id;

                UPDATE public.detalle_comandas
                SET estado_item = 'en_preparacion'
                WHERE lote_cocina_id = p_origen_id
                  AND estado_item = 'enviado';
            ELSE
                v_now := GREATEST(NOW(), COALESCE(v_lote.iniciado_en, v_lote.enviado_en));
                UPDATE public.comanda_lotes_cocina
                SET
                    estado_preparacion = 'Listo',
                    listo_por = v_uid,
                    listo_en = v_now
                WHERE id = p_origen_id;

                UPDATE public.detalle_comandas
                SET estado_item = 'listo'
                WHERE lote_cocina_id = p_origen_id
                  AND estado_item IN ('enviado', 'en_preparacion');
            END IF;

            RETURN jsonb_build_object(
                'exito', TRUE,
                'origen_tipo', 'lote_comanda',
                'origen_id', v_lote.id,
                'comanda_id', v_lote.comanda_id,
                'estado_anterior', v_estado_actual,
                'estado_preparacion', p_nuevo_estado
            );
        END IF;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_cocina_actualizar_estado: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo actualizar el estado de preparacion');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 18. public.fn_cocina_marcar_lote_entregado(...)
--     Marca retirado_en y retirado_por exclusivamente en lotes 'Listo'.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_cocina_marcar_lote_entregado(
    p_lote_id UUID,
    p_clave_idempotencia TEXT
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
    v_comanda_id UUID;
    v_lote RECORD;
    v_now TIMESTAMPTZ;
    v_ya_retirado BOOLEAN := FALSE;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_personal_activo() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere personal activo autorizado');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_lote_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de lote invalido');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'marcar_lote_entregado',
        'lote_cocina',
        p_lote_id,
        jsonb_build_object('lote_id', p_lote_id)
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'marcar_lote_entregado', 'lote_cocina',
            p_lote_id, NULL, v_firma, 'en_progreso', NULL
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
            IF v_op.accion <> 'marcar_lote_entregado' OR v_op.entidad_tipo <> 'lote_cocina'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_lote_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT comanda_id INTO v_comanda_id
        FROM public.comanda_lotes_cocina
        WHERE id = p_lote_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Lote de cocina no encontrado';
        END IF;

        PERFORM id FROM public.comandas WHERE id = v_comanda_id FOR UPDATE;

        SELECT * INTO v_lote
        FROM public.comanda_lotes_cocina
        WHERE id = p_lote_id
        FOR UPDATE;

        IF v_lote.estado_preparacion <> 'Listo' THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Solo se puede registrar el retiro de lotes en estado "Listo" (estado actual: ' || v_lote.estado_preparacion || ')';
        END IF;

        IF v_lote.retirado_en IS NOT NULL THEN
            v_ya_retirado := TRUE;
            v_now := v_lote.retirado_en;
        ELSE
            v_now := GREATEST(NOW(), v_lote.listo_en);
            UPDATE public.comanda_lotes_cocina
            SET
                retirado_en = v_now,
                retirado_por = v_uid
            WHERE id = p_lote_id;
        END IF;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'lote_id', p_lote_id,
            'comanda_id', v_comanda_id,
            'retirado_en', v_now,
            'ya_retirado', v_ya_retirado
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = p_lote_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_cocina_marcar_lote_entregado: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo registrar el retiro del lote');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 19. public.fn_cocina_confirmar_aviso_anulacion(...)
--     Exclusiva del rol cocina activo. Marca SOLO los IDs explicitos recibidos
--     para impedir ocultar anulaciones posteriores no visualizadas.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_cocina_confirmar_aviso_anulacion(
    p_lote_id UUID,
    p_clave_idempotencia TEXT,
    p_detalle_ids UUID[] DEFAULT NULL,
    p_confirmar_cancelacion_lote BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_clave TEXT;
    v_ids_ordenados UUID[];
    v_conf_lote BOOLEAN := COALESCE(p_confirmar_cancelacion_lote, FALSE);
    v_firma TEXT;
    v_op RECORD;
    v_comanda_id UUID;
    v_lote RECORD;
    v_det_confirmados INTEGER := 0;
    v_lote_confirmado BOOLEAN := FALSE;
    v_resp JSONB;
BEGIN
    IF v_uid IS NULL OR NOT public.fn_es_cocina() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo el personal de cocina activo puede confirmar avisos de anulacion');
    END IF;

    v_clave := TRIM(COALESCE(p_clave_idempotencia, ''));
    IF LENGTH(v_clave) < 8 OR LENGTH(v_clave) > 64 OR v_clave ~ '[[:space:]]' THEN
        RETURN jsonb_build_object('error', 'La clave de idempotencia debe tener entre 8 y 64 caracteres sin espacios');
    END IF;

    IF p_lote_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Identificador de lote invalido');
    END IF;

    IF p_detalle_ids IS NOT NULL AND COALESCE(array_length(p_detalle_ids, 1), 0) > 0 THEN
        SELECT array_agg(DISTINCT x ORDER BY x) INTO v_ids_ordenados FROM unnest(p_detalle_ids) AS x WHERE x IS NOT NULL;
    END IF;

    IF COALESCE(array_length(v_ids_ordenados, 1), 0) = 0 AND NOT v_conf_lote THEN
        RETURN jsonb_build_object('error', 'Debe indicar los identificadores de items anulados visualizados o confirmar la cancelacion del lote');
    END IF;

    v_firma := public._fn_comanda_firma_payload(
        'confirmar_aviso_anulacion',
        'lote_cocina',
        p_lote_id,
        jsonb_build_object(
            'lote_id', p_lote_id,
            'detalle_ids', v_ids_ordenados,
            'confirmar_cancelacion_lote', v_conf_lote
        )
    );

    BEGIN
        INSERT INTO public.comanda_operaciones_idempotentes (
            clave_idempotencia, usuario_id, accion, entidad_tipo,
            solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json
        )
        VALUES (
            v_clave, v_uid, 'confirmar_aviso_anulacion', 'lote_cocina',
            p_lote_id, NULL, v_firma, 'en_progreso', NULL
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
            IF v_op.accion <> 'confirmar_aviso_anulacion' OR v_op.entidad_tipo <> 'lote_cocina'
               OR v_op.solicitud_objetivo_id IS DISTINCT FROM p_lote_id
               OR v_op.firma_payload <> v_firma THEN
                RETURN jsonb_build_object('error', 'La clave de idempotencia ya fue utilizada con una accion o datos diferentes');
            END IF;
            IF v_op.estado_operacion <> 'completada' OR v_op.respuesta_json IS NULL THEN
                RETURN jsonb_build_object('error', 'La operacion asociada a esta clave no se encuentra completada');
            END IF;

            RETURN v_op.respuesta_json || jsonb_build_object('idempotente', TRUE);
        END IF;

        SELECT comanda_id INTO v_comanda_id
        FROM public.comanda_lotes_cocina
        WHERE id = p_lote_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'Lote de cocina no encontrado';
        END IF;

        PERFORM id FROM public.comandas WHERE id = v_comanda_id FOR UPDATE;

        SELECT * INTO v_lote
        FROM public.comanda_lotes_cocina
        WHERE id = p_lote_id
        FOR UPDATE;

        IF v_ids_ordenados IS NOT NULL THEN
            PERFORM id FROM public.detalle_comandas
            WHERE lote_cocina_id = p_lote_id AND id = ANY(v_ids_ordenados)
            ORDER BY id ASC
            FOR UPDATE;

            -- Confirmar exclusivamente los items anulados exactos recibidos (nunca anulaciones posteriores no listadas)
            UPDATE public.detalle_comandas
            SET
                anulacion_vista_cocina_por = v_uid,
                anulacion_vista_cocina_en = GREATEST(NOW(), anulado_en)
            WHERE lote_cocina_id = p_lote_id
              AND id = ANY(v_ids_ordenados)
              AND estado_item = 'anulado'
              AND anulacion_vista_cocina_en IS NULL;

            GET DIAGNOSTICS v_det_confirmados = ROW_COUNT;
        END IF;

        IF v_conf_lote THEN
            IF v_lote.estado_preparacion <> 'Cancelado' THEN
                RAISE EXCEPTION USING ERRCODE = 'DM400', MESSAGE = 'El lote no se encuentra en estado Cancelado';
            END IF;

            IF v_lote.aviso_cancelacion_visto_en IS NULL THEN
                UPDATE public.comanda_lotes_cocina
                SET
                    aviso_cancelacion_visto_por = v_uid,
                    aviso_cancelacion_visto_en = GREATEST(NOW(), cancelado_en)
                WHERE id = p_lote_id;
                v_lote_confirmado := TRUE;
            END IF;
        END IF;

        v_resp := jsonb_build_object(
            'exito', TRUE,
            'lote_id', p_lote_id,
            'detalles_confirmados', v_det_confirmados,
            'cancelacion_lote_confirmada', v_lote_confirmado
        );

        UPDATE public.comanda_operaciones_idempotentes
        SET
            estado_operacion = 'completada',
            entidad_id = p_lote_id,
            respuesta_json = v_resp
        WHERE clave_idempotencia = v_clave;

        RETURN v_resp;
    EXCEPTION
        WHEN SQLSTATE 'DM400' THEN
            RETURN jsonb_build_object('error', SQLERRM);
        WHEN OTHERS THEN
            RAISE LOG 'Error en fn_cocina_confirmar_aviso_anulacion: %', SQLERRM;
            RETURN jsonb_build_object('error', 'No se pudo confirmar el aviso de anulacion');
    END;
END;
$$;

-- -----------------------------------------------------------------------------
-- Privilegios minimos de ejecucion (neutralizando pg_default_acl de Supabase)
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_listar_mesas_estado() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_admin_guardar_mesa(UUID, SMALLINT, TEXT, SMALLINT, TEXT, SMALLINT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_admin_configurar_modulo_mesas(BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_abrir_comanda(TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_obtener_comanda_detalle(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_agregar_item(UUID, UUID, UUID, INTEGER, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_editar_borrador(UUID, INTEGER, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_retirar_borrador(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_enviar_a_cocina(UUID, TEXT, UUID[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_anular_item_enviado(UUID, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_solicitar_cuenta(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_reabrir_cuenta(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_comanda_cancelar(UUID, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_cerrar_y_cobrar_comanda(UUID, TEXT, TEXT, BOOLEAN, NUMERIC) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_liberar_mesa(UUID, TEXT, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_cocina_obtener_cola() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_cocina_actualizar_estado(TEXT, UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_cocina_marcar_lote_entregado(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_cocina_confirmar_aviso_anulacion(UUID, TEXT, UUID[], BOOLEAN) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.fn_listar_mesas_estado() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_admin_guardar_mesa(UUID, SMALLINT, TEXT, SMALLINT, TEXT, SMALLINT, BOOLEAN) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_admin_configurar_modulo_mesas(BOOLEAN) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_abrir_comanda(TEXT, UUID, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_obtener_comanda_detalle(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_agregar_item(UUID, UUID, UUID, INTEGER, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_editar_borrador(UUID, INTEGER, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_retirar_borrador(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_enviar_a_cocina(UUID, TEXT, UUID[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_anular_item_enviado(UUID, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_solicitar_cuenta(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_reabrir_cuenta(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_comanda_cancelar(UUID, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_cerrar_y_cobrar_comanda(UUID, TEXT, TEXT, BOOLEAN, NUMERIC) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_liberar_mesa(UUID, TEXT, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_cocina_obtener_cola() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_cocina_actualizar_estado(TEXT, UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_cocina_marcar_lote_entregado(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_cocina_confirmar_aviso_anulacion(UUID, TEXT, UUID[], BOOLEAN) TO authenticated, service_role;

COMMIT;

