-- =============================================================================
-- D'Monster — Migracion 18: Endurecimiento de seguridad Etapa 8 Fase 1
--
-- Hallazgos cerrados:
-- 1. Firma comercial estable para Comanda Para Llevar (_fn_comanda_calcular_firma_comercial):
--    Vincula la aprobacion al contenido comercial (producto, variante, cantidad,
--    precio, subtotal) sin invalidarla al cambiar estado_cocina, impidiendo
--    sustitucion de productos por otros de igual importe tras la aprobacion.
-- 2. Autorizacion reforzada en fn_pedido_web_registrar_pago_digital:
--    Exige verificacion del telefono titular del pedido (normalizado a E.164)
--    para clientes/anon, impidiendo que un tercero con solo el UUID registre o
--    altere pagos de un pedido ajeno.
-- 3. Proteccion contra cambio arbitrario de forma_pago digital a efectivo/tarjeta
--    en public.pedidos cuando existe solicitud digital activa/aprobada.
-- =============================================================================

BEGIN;

-- 1. Helper interno: firma comercial estable (excluye estado_cocina)
CREATE OR REPLACE FUNCTION public._fn_comanda_calcular_firma_comercial(p_comanda_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_payload TEXT;
BEGIN
    SELECT COALESCE(
        string_agg(
            COALESCE(producto_id::text, '') || '|' ||
            COALESCE(variante_id::text, '') || '|' ||
            COALESCE(cantidad::text, '0') || '|' ||
            COALESCE(precio_unitario_snapshot::text, '0') || '|' ||
            COALESCE(subtotal_snapshot::text, '0'),
            ';' ORDER BY producto_id, variante_id, id
        ),
        'EMPTY'
    )
    INTO v_payload
    FROM public.detalle_comandas
    WHERE comanda_id = p_comanda_id
      AND estado_item <> 'anulado';

    RETURN md5(v_payload);
END;
$$;

REVOKE ALL ON FUNCTION public._fn_comanda_calcular_firma_comercial(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_comanda_calcular_firma_comercial(UUID) TO service_role;

-- 2. Trigger en pagos_digitales_solicitudes para sellar firma comercial en comanda_para_llevar
CREATE OR REPLACE FUNCTION public._trg_solicitudes_sellar_firma_comercial()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF NEW.origen_tipo = 'comanda_para_llevar' AND NEW.comanda_id IS NOT NULL THEN
        NEW.firma_cuenta_esperada := public._fn_comanda_calcular_firma_comercial(NEW.comanda_id);
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._trg_solicitudes_sellar_firma_comercial() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._trg_solicitudes_sellar_firma_comercial() TO service_role;

DROP TRIGGER IF EXISTS trg_solicitudes_sellar_firma_comercial ON public.pagos_digitales_solicitudes;
CREATE TRIGGER trg_solicitudes_sellar_firma_comercial
BEFORE INSERT ON public.pagos_digitales_solicitudes
FOR EACH ROW
EXECUTE FUNCTION public._trg_solicitudes_sellar_firma_comercial();

-- 3. Actualizar _trg_ventas_validar_pago_digital para validar firma comercial en Para Llevar
CREATE OR REPLACE FUNCTION public._trg_ventas_validar_pago_digital()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_origen TEXT;
    v_tipo_srv TEXT;
    v_firma TEXT := NULL;
    v_res JSONB;
BEGIN
    IF lower(trim(COALESCE(NEW.forma_pago, ''))) NOT IN ('yape', 'plin') THEN
        RETURN NEW;
    END IF;

    IF NEW.comanda_origen IS NOT NULL THEN
        SELECT tipo_servicio INTO v_tipo_srv FROM public.comandas WHERE id = NEW.comanda_origen;
        IF v_tipo_srv = 'para_llevar' THEN
            v_origen := 'comanda_para_llevar';
            v_firma := public._fn_comanda_calcular_firma_comercial(NEW.comanda_origen);
        ELSE
            v_origen := 'comanda_salon';
            v_firma := public._fn_comanda_calcular_firma_cuenta(NEW.comanda_origen);
        END IF;
    ELSIF NEW.pedido_origen IS NOT NULL THEN
        v_origen := 'pedido_web';
    ELSE
        v_origen := 'pos_para_llevar';
    END IF;

    v_res := public._fn_pago_digital_consumir_aprobacion(
        v_origen,
        NEW.forma_pago,
        NEW.total,
        NEW.id,
        NEW.comanda_origen,
        NEW.pedido_origen,
        NEW.clave_idempotencia,
        v_firma
    );

    IF COALESCE((v_res->>'ok')::BOOLEAN, FALSE) = FALSE THEN
        RAISE EXCEPTION USING ERRCODE = 'DM402', MESSAGE = COALESCE(v_res->>'error', 'Pago digital Yape/Plin no aprobado o contenido comercial modificado.');
    END IF;

    RETURN NEW;
END;
$$;

-- 4. Endurecer fn_pedido_web_registrar_pago_digital: verificacion de titularidad telefonica (no solo UUID)
DROP FUNCTION IF EXISTS public.fn_pedido_web_registrar_pago_digital(UUID, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_pedido_web_registrar_pago_digital(
    p_pedido_id          UUID,
    p_metodo_pago        TEXT,
    p_clave_idempotencia TEXT,
    p_numero_operacion   TEXT DEFAULT NULL,
    p_cliente_telefono   TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_ped         RECORD;
    v_metodo      TEXT;
    v_existente   RECORD;
    v_sol_id      UUID;
    v_uid         UUID := auth.uid();
    v_es_staff    BOOLEAN := FALSE;
    v_tel_ped     TEXT;
    v_tel_req     TEXT;
BEGIN
    v_metodo := lower(trim(COALESCE(p_metodo_pago, '')));
    IF v_metodo NOT IN ('yape', 'plin') THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'METODO_INVALIDO', 'error', 'Método digital inválido.');
    END IF;
    IF p_clave_idempotencia IS NULL OR length(trim(p_clave_idempotencia)) < 6 THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'CLAVE_INVALIDA', 'error', 'Clave de idempotencia requerida.');
    END IF;

    SELECT id, forma_pago, total, estado, cliente_telefono INTO v_ped
    FROM public.pedidos WHERE id = p_pedido_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'PEDIDO_NO_ENCONTRADO', 'error', 'Pedido web no encontrado.');
    END IF;

    -- Autorizacion: personal operativo activo O titular verificando celular del pedido
    IF v_uid IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.perfiles_usuarios
            WHERE id = v_uid AND rol IN ('admin', 'supervisor', 'cajero') AND activo = TRUE
        ) INTO v_es_staff;
    END IF;

    IF NOT v_es_staff THEN
        v_tel_ped := public._fn_normalizar_celular_peruano(v_ped.cliente_telefono);
        v_tel_req := public._fn_normalizar_celular_peruano(p_cliente_telefono);
        IF v_tel_ped IS NULL OR v_tel_req IS NULL OR v_tel_ped <> v_tel_req THEN
            RETURN jsonb_build_object(
                'ok', FALSE,
                'codigo', 'NO_AUTORIZADO',
                'error', 'Se requiere verificar el celular titular del pedido para registrar el pago digital.'
            );
        END IF;
    END IF;

    IF lower(trim(COALESCE(v_ped.forma_pago, ''))) <> v_metodo THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'METODO_NO_COINCIDE', 'error', 'El método no coincide con el pedido web.');
    END IF;

    SELECT id, estado, importe, version_fila INTO v_existente
    FROM public.pagos_digitales_solicitudes
    WHERE clave_idempotencia = trim(p_clave_idempotencia);
    IF FOUND THEN
        RETURN jsonb_build_object(
            'ok', TRUE, 'idempotente', TRUE,
            'solicitud_id', v_existente.id, 'estado', v_existente.estado,
            'importe', v_existente.importe, 'version_fila', v_existente.version_fila
        );
    END IF;

    INSERT INTO public.pagos_digitales_solicitudes (
        origen_tipo, metodo_pago, importe, pedido_id,
        numero_operacion, clave_idempotencia, solicitado_por, estado
    ) VALUES (
        'pedido_web', v_metodo, v_ped.total, v_ped.id,
        NULLIF(trim(COALESCE(p_numero_operacion, '')), ''),
        trim(p_clave_idempotencia), v_uid, 'pendiente_validacion'
    )
    RETURNING id INTO v_sol_id;

    INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo, metadata)
    VALUES (v_sol_id, NULL, 'pendiente_validacion', v_uid, 'Registro de pago digital web', jsonb_build_object('origen', 'pedido_web', 'metodo', v_metodo));

    RETURN jsonb_build_object(
        'ok', TRUE, 'solicitud_id', v_sol_id, 'estado', 'pendiente_validacion',
        'importe', v_ped.total, 'version_fila', 1
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pedido_web_registrar_pago_digital(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_pedido_web_registrar_pago_digital(UUID, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 5. Impedir cambio arbitrario de forma_pago digital a efectivo/tarjeta si existe solicitud activa/aprobada
CREATE OR REPLACE FUNCTION public._trg_pedidos_validar_pago_digital_prep()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_validar     BOOLEAN := FALSE;
    v_activado_en TIMESTAMPTZ;
    v_forma_old   TEXT := lower(trim(COALESCE(OLD.forma_pago, '')));
    v_forma_new   TEXT := lower(trim(COALESCE(NEW.forma_pago, '')));
    v_tiene_aprob BOOLEAN := FALSE;
    v_tiene_sol   BOOLEAN := FALSE;
BEGIN
    SELECT valor_booleano, actualizado_en
    INTO v_validar, v_activado_en
    FROM public.configuracion_operativa
    WHERE clave = 'validar_pagos_digitales_yape_plin';

    IF COALESCE(v_validar, FALSE) = FALSE THEN
        RETURN NEW;
    END IF;

    -- Impedir evasion cambiando forma_pago de yape/plin a efectivo/tarjeta si hay solicitud digital activa/aprobada
    IF v_forma_old IN ('yape', 'plin') AND v_forma_new NOT IN ('yape', 'plin') THEN
        SELECT EXISTS (
            SELECT 1 FROM public.pagos_digitales_solicitudes
            WHERE pedido_id = NEW.id
              AND estado IN ('pendiente_validacion', 'aprobado', 'consumido', 'requiere_conciliacion')
        ) INTO v_tiene_sol;
        IF v_tiene_sol THEN
            RAISE EXCEPTION USING
                ERRCODE = 'DM402',
                MESSAGE = 'No se puede cambiar la forma de pago de un pedido web con solicitud digital activa o aprobada.';
        END IF;
    END IF;

    IF v_forma_new NOT IN ('yape', 'plin') THEN
        RETURN NEW;
    END IF;

    IF NEW.creado_en IS NOT NULL AND v_activado_en IS NOT NULL AND NEW.creado_en < v_activado_en THEN
        RETURN NEW;
    END IF;

    IF NEW.estado_preparacion IN ('En preparación', 'Listo')
       OR NEW.estado = 'Despachado' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.pagos_digitales_solicitudes
            WHERE pedido_id = NEW.id
              AND origen_tipo = 'pedido_web'
              AND metodo_pago = v_forma_new
              AND importe = NEW.total
              AND estado IN ('aprobado', 'consumido')
        ) INTO v_tiene_aprob;

        IF NOT v_tiene_aprob THEN
            RAISE EXCEPTION USING
                ERRCODE = 'DM402',
                MESSAGE = 'No se puede preparar ni despachar un pedido web Yape/Plin sin pago digital aprobado por el supervisor.';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

COMMIT;
