-- =============================================================================
-- D'Monster — Etapa 3, Fase 3: Migracion 15
-- Proteccion server-side de pedidos web con pago digital anticipado (Yape/Plin)
-- y RPC limitada para registro de referencia de pago web sin exponer finanzas.
-- =============================================================================

BEGIN;

-- 1. Trigger BEFORE UPDATE ON public.pedidos: impide preparar o despachar pedidos web
--    nuevos con Yape/Plin sin aprobacion valida en pagos_digitales_solicitudes.
--    Preserva 100% de pedidos historicos (creado_en < activacion) y efectivo/tarjeta.
CREATE OR REPLACE FUNCTION public._trg_pedidos_validar_pago_digital_prep()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_validar BOOLEAN := FALSE;
    v_activado_en TIMESTAMPTZ;
    v_aprobado BOOLEAN := FALSE;
BEGIN
    IF lower(trim(COALESCE(NEW.forma_pago, ''))) NOT IN ('yape', 'plin') THEN
        RETURN NEW;
    END IF;

    IF NOT (
        (NEW.estado_preparacion IN ('En preparación', 'Listo') AND NEW.estado_preparacion IS DISTINCT FROM OLD.estado_preparacion)
        OR (NEW.estado = 'Despachado' AND NEW.estado IS DISTINCT FROM OLD.estado)
    ) THEN
        RETURN NEW;
    END IF;

    SELECT valor_booleano, actualizado_en INTO v_validar, v_activado_en
    FROM public.configuracion_operativa
    WHERE clave = 'validar_pagos_digitales_yape_plin';

    IF COALESCE(v_validar, FALSE) = FALSE OR NEW.creado_en < v_activado_en THEN
        RETURN NEW;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.pagos_digitales_solicitudes
        WHERE pedido_id = NEW.id
          AND metodo_pago = lower(trim(NEW.forma_pago))
          AND importe = NEW.total
          AND estado IN ('aprobado', 'consumido')
    ) INTO v_aprobado;

    IF NOT v_aprobado THEN
        RAISE EXCEPTION USING ERRCODE = 'DM402',
            MESSAGE = 'El pedido web con pago digital Yape/Plin requiere aprobacion del supervisor antes de prepararse o despacharse.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._trg_pedidos_validar_pago_digital_prep() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_pedidos_validar_pago_digital_prep ON public.pedidos;
CREATE TRIGGER trg_pedidos_validar_pago_digital_prep
    BEFORE UPDATE ON public.pedidos
    FOR EACH ROW
    EXECUTE FUNCTION public._trg_pedidos_validar_pago_digital_prep();

-- 2. RPC estrictamente acotada para registrar solicitud de pago digital de un pedido web
--    (No expone aprobaciones, listados ni datos de otros clientes; usa importe del servidor)
CREATE OR REPLACE FUNCTION public.fn_pedido_web_registrar_pago_digital(
    p_pedido_id UUID,
    p_metodo_pago TEXT,
    p_clave_idempotencia TEXT,
    p_numero_operacion TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_met TEXT := lower(trim(COALESCE(p_metodo_pago, '')));
    v_clave TEXT := trim(COALESCE(p_clave_idempotencia, ''));
    v_ped RECORD;
    v_ex RECORD;
    v_nueva RECORD;
BEGIN
    IF p_pedido_id IS NULL THEN
        RETURN jsonb_build_object('error', 'p_pedido_id es obligatorio.');
    END IF;
    IF v_met NOT IN ('yape', 'plin') THEN
        RETURN jsonb_build_object('error', 'Metodo invalido (solo yape o plin).');
    END IF;
    IF length(v_clave) < 8 OR length(v_clave) > 120 THEN
        RETURN jsonb_build_object('error', 'Clave de idempotencia invalida.');
    END IF;

    SELECT * INTO v_ex FROM public.pagos_digitales_solicitudes WHERE clave_idempotencia = v_clave;
    IF FOUND THEN
        RETURN jsonb_build_object('exito', TRUE, 'idempotente', TRUE, 'solicitud_id', v_ex.id, 'estado', v_ex.estado, 'importe', v_ex.importe);
    END IF;

    SELECT id, total, forma_pago, estado INTO v_ped FROM public.pedidos WHERE id = p_pedido_id FOR SHARE;
    IF NOT FOUND OR v_ped.estado <> 'Pendiente' THEN
        RETURN jsonb_build_object('error', 'Pedido web no disponible para registro de pago digital.');
    END IF;

    INSERT INTO public.pagos_digitales_solicitudes (
        metodo_pago, importe, moneda, origen_tipo, pedido_id, numero_operacion,
        solicitado_por, estado, clave_idempotencia
    ) VALUES (
        v_met, v_ped.total, 'PEN', 'pedido_web', v_ped.id, NULLIF(trim(COALESCE(p_numero_operacion, '')), ''),
        auth.uid(), 'pendiente_validacion', v_clave
    )
    RETURNING * INTO v_nueva;

    INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo)
    VALUES (v_nueva.id, NULL, 'pendiente_validacion', auth.uid(), 'Solicitud web registrada');

    RETURN jsonb_build_object('exito', TRUE, 'idempotente', FALSE, 'solicitud_id', v_nueva.id, 'estado', v_nueva.estado, 'importe', v_nueva.importe);
EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('error', 'Ya existe una solicitud activa para este pedido web.');
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pedido_web_registrar_pago_digital(UUID, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_pedido_web_registrar_pago_digital(UUID, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 3. Correccion en trigger de Para Llevar: si una comanda tuvo un rechazo previo
--    pero luego obtuvo una solicitud aprobada o consumida, debe habilitar cocina.
CREATE OR REPLACE FUNCTION public._trg_lotes_cocina_validar_pago_anticipado()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_validar BOOLEAN := FALSE;
    v_tipo_srv TEXT;
    v_bloqueado BOOLEAN := FALSE;
BEGIN
    SELECT valor_booleano INTO v_validar
    FROM public.configuracion_operativa
    WHERE clave = 'validar_pagos_digitales_yape_plin';

    IF COALESCE(v_validar, FALSE) = FALSE THEN
        RETURN NEW;
    END IF;

    SELECT tipo_servicio INTO v_tipo_srv FROM public.comandas WHERE id = NEW.comanda_id;
    IF v_tipo_srv IS DISTINCT FROM 'para_llevar' THEN
        RETURN NEW;
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.pagos_digitales_solicitudes
        WHERE comanda_id = NEW.comanda_id
          AND estado IN ('aprobado', 'consumido')
    ) THEN
        RETURN NEW;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.pagos_digitales_solicitudes
        WHERE comanda_id = NEW.comanda_id
          AND estado IN ('pendiente_validacion', 'rechazado', 'requiere_conciliacion')
    ) INTO v_bloqueado;

    IF v_bloqueado THEN
        RAISE EXCEPTION USING ERRCODE = 'DM402',
            MESSAGE = 'No se puede enviar a cocina una comanda Para Llevar con pago digital Yape/Plin pendiente o rechazado.';
    END IF;

    RETURN NEW;
END;
$$;

-- 4. Correccion en trigger de ventas para Para Llevar con pago anticipado:
--    Al enviar a cocina tras la aprobacion, cambia el estado de cocina de los items
--    (lo que altera firma_cuenta), manteniendo intactos comanda_id, metodo e importe.
--    Para Salon se mantiene verificacion estricta de firma_cuenta; para Para Llevar se
--    valida comanda_id + metodo_pago + importe exacto.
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
            v_firma := NULL;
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
        RAISE EXCEPTION USING ERRCODE = 'DM402', MESSAGE = COALESCE(v_res->>'error', 'Pago digital Yape/Plin no aprobado.');
    END IF;

    RETURN NEW;
END;
$$;

COMMIT;
