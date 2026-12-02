-- =============================================================================
-- D'Monster — Etapa 3, Fase 1: Migracion 13
-- Infraestructura SQL, RPC, RLS y seguridad para pagos digitales Yape / Plin
-- con validacion humana por supervisor y configuracion de QR.
--
-- Caracteristicas:
-- - Transaccion atomica (BEGIN; ... COMMIT;), sin modificar datos historicos.
-- - 3 tablas nuevas con RLS estricto y cero escrituras directas del cliente.
-- - 8 RPC publicas + 1 helper interno no expuesto (_fn_pago_digital_consumir_aprobacion).
-- - Integracion retrocompatible en fn_registrar_venta_pos, fn_cerrar_y_cobrar_comanda
--   y fn_comanda_enviar_a_cocina (preservando firmas exactas de Etapas 1 y 2).
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Bandera operativa en configuracion_operativa
-- -----------------------------------------------------------------------------
INSERT INTO public.configuracion_operativa (clave, valor_booleano, descripcion)
VALUES (
    'validar_pagos_digitales_yape_plin',
    TRUE,
    'Exige aprobacion humana de supervisor para confirmar pagos digitales Yape y Plin.'
)
ON CONFLICT (clave) DO NOTHING;

-- -----------------------------------------------------------------------------
-- 2. Tabla A: public.configuracion_qr_pagos
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.configuracion_qr_pagos (
    metodo_pago TEXT PRIMARY KEY CHECK (metodo_pago IN ('yape', 'plin')),
    nombre_destinatario TEXT NOT NULL CHECK (length(trim(nombre_destinatario)) BETWEEN 2 AND 100),
    referencia_qr TEXT NOT NULL CHECK (length(trim(referencia_qr)) BETWEEN 2 AND 300),
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    version_fila BIGINT NOT NULL DEFAULT 1 CHECK (version_fila >= 1),
    actualizado_por UUID REFERENCES auth.users(id),
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.configuracion_qr_pagos (metodo_pago, nombre_destinatario, referencia_qr, activo)
VALUES
    ('yape', 'D''Monster Restobar (QR Prueba Local)', 'assets/qr/yape-prueba-local.png', TRUE),
    ('plin', 'D''Monster Restobar (QR Prueba Local)', 'assets/qr/plin-prueba-local.png', TRUE)
ON CONFLICT (metodo_pago) DO NOTHING;

-- -----------------------------------------------------------------------------
-- 3. Tabla B: public.pagos_digitales_solicitudes
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pagos_digitales_solicitudes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    metodo_pago TEXT NOT NULL CHECK (metodo_pago IN ('yape', 'plin')),
    importe NUMERIC(10,2) NOT NULL CHECK (importe > 0),
    moneda TEXT NOT NULL DEFAULT 'PEN' CHECK (moneda = 'PEN'),
    origen_tipo TEXT NOT NULL CHECK (origen_tipo IN ('comanda_salon', 'pos_para_llevar', 'comanda_para_llevar', 'pedido_web')),
    comanda_id UUID REFERENCES public.comandas(id),
    pedido_id UUID REFERENCES public.pedidos(id),
    venta_id UUID REFERENCES public.ventas(id),
    clave_operacion_origen TEXT,
    firma_cuenta_esperada TEXT,
    version_comanda_esperada BIGINT,
    numero_operacion TEXT,
    comprobante_path TEXT,
    solicitado_por UUID REFERENCES auth.users(id),
    estado TEXT NOT NULL DEFAULT 'pendiente_validacion'
        CHECK (estado IN ('pendiente_validacion', 'aprobado', 'rechazado', 'cancelado', 'consumido', 'requiere_conciliacion')),
    validado_por UUID REFERENCES auth.users(id),
    validado_en TIMESTAMPTZ,
    motivo_rechazo TEXT,
    version_fila BIGINT NOT NULL DEFAULT 1 CHECK (version_fila >= 1),
    clave_idempotencia TEXT NOT NULL UNIQUE CHECK (length(trim(clave_idempotencia)) BETWEEN 8 AND 120),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT pagos_dig_origen_coherencia_chk CHECK (
        (origen_tipo IN ('comanda_salon', 'comanda_para_llevar') AND comanda_id IS NOT NULL AND pedido_id IS NULL)
        OR (origen_tipo = 'pedido_web' AND pedido_id IS NOT NULL AND comanda_id IS NULL)
        OR (origen_tipo = 'pos_para_llevar' AND clave_operacion_origen IS NOT NULL AND comanda_id IS NULL AND pedido_id IS NULL)
    ),
    CONSTRAINT pagos_dig_rechazo_motivo_chk CHECK (
        estado <> 'rechazado' OR (motivo_rechazo IS NOT NULL AND length(trim(motivo_rechazo)) >= 3)
    ),
    CONSTRAINT pagos_dig_consumido_venta_chk CHECK (
        estado <> 'consumido' OR venta_id IS NOT NULL
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pagos_dig_venta_unica
    ON public.pagos_digitales_solicitudes (venta_id)
    WHERE venta_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pagos_dig_comanda_activa
    ON public.pagos_digitales_solicitudes (comanda_id)
    WHERE comanda_id IS NOT NULL AND estado IN ('pendiente_validacion', 'aprobado');

CREATE UNIQUE INDEX IF NOT EXISTS idx_pagos_dig_pedido_activo
    ON public.pagos_digitales_solicitudes (pedido_id)
    WHERE pedido_id IS NOT NULL AND estado IN ('pendiente_validacion', 'aprobado');

CREATE UNIQUE INDEX IF NOT EXISTS idx_pagos_dig_pos_clave_activa
    ON public.pagos_digitales_solicitudes (clave_operacion_origen)
    WHERE origen_tipo = 'pos_para_llevar' AND clave_operacion_origen IS NOT NULL AND estado IN ('pendiente_validacion', 'aprobado');

CREATE INDEX IF NOT EXISTS idx_pagos_dig_estado_creado
    ON public.pagos_digitales_solicitudes (estado, creado_en DESC);

CREATE INDEX IF NOT EXISTS idx_pagos_dig_num_op
    ON public.pagos_digitales_solicitudes (metodo_pago, numero_operacion)
    WHERE numero_operacion IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 4. Tabla C: public.pagos_digitales_eventos (Auditoria inmutable)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pagos_digitales_eventos (
    id BIGSERIAL PRIMARY KEY,
    solicitud_id UUID NOT NULL REFERENCES public.pagos_digitales_solicitudes(id),
    estado_anterior TEXT,
    estado_nuevo TEXT NOT NULL,
    actor_id UUID REFERENCES auth.users(id),
    motivo TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pagos_dig_eventos_solicitud
    ON public.pagos_digitales_eventos (solicitud_id, creado_en ASC);

-- -----------------------------------------------------------------------------
-- 5. RLS y privilegios minimos en las 3 tablas nuevas
-- -----------------------------------------------------------------------------
ALTER TABLE public.configuracion_qr_pagos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pagos_digitales_solicitudes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pagos_digitales_eventos ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.configuracion_qr_pagos FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.pagos_digitales_solicitudes FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.pagos_digitales_eventos FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE public.configuracion_qr_pagos TO anon, authenticated;
GRANT SELECT ON TABLE public.pagos_digitales_solicitudes TO authenticated;
GRANT SELECT ON TABLE public.pagos_digitales_eventos TO authenticated;

DROP POLICY IF EXISTS qr_pagos_lectura_activos ON public.configuracion_qr_pagos;
CREATE POLICY qr_pagos_lectura_activos ON public.configuracion_qr_pagos
    FOR SELECT USING (activo = TRUE OR public.fn_es_admin());

DROP POLICY IF EXISTS pagos_dig_lectura_autorizada ON public.pagos_digitales_solicitudes;
CREATE POLICY pagos_dig_lectura_autorizada ON public.pagos_digitales_solicitudes
    FOR SELECT USING (
        public.fn_es_supervisor()
        OR (public.fn_es_cajero() AND solicitado_por = auth.uid())
    );

DROP POLICY IF EXISTS pagos_dig_eventos_lectura_sup ON public.pagos_digitales_eventos;
CREATE POLICY pagos_dig_eventos_lectura_sup ON public.pagos_digitales_eventos
    FOR SELECT USING (public.fn_es_supervisor());

-- -----------------------------------------------------------------------------
-- 6. Helper interno NO EXPUESTO: _fn_pago_digital_consumir_aprobacion
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fn_pago_digital_consumir_aprobacion(
    p_origen_tipo TEXT,
    p_metodo_pago TEXT,
    p_importe NUMERIC,
    p_venta_id UUID,
    p_comanda_id UUID DEFAULT NULL,
    p_pedido_id UUID DEFAULT NULL,
    p_clave_operacion_origen TEXT DEFAULT NULL,
    p_firma_cuenta TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_validar BOOLEAN := FALSE;
    v_sol RECORD;
BEGIN
    IF lower(trim(COALESCE(p_metodo_pago, ''))) NOT IN ('yape', 'plin') THEN
        RETURN jsonb_build_object('ok', TRUE, 'requiere_validacion', FALSE);
    END IF;

    SELECT valor_booleano INTO v_validar
    FROM public.configuracion_operativa
    WHERE clave = 'validar_pagos_digitales_yape_plin';

    IF COALESCE(v_validar, FALSE) = FALSE THEN
        RETURN jsonb_build_object('ok', TRUE, 'requiere_validacion', FALSE);
    END IF;

    IF p_origen_tipo IN ('comanda_salon', 'comanda_para_llevar') THEN
        SELECT * INTO v_sol
        FROM public.pagos_digitales_solicitudes
        WHERE comanda_id = p_comanda_id
          AND estado IN ('aprobado', 'pendiente_validacion', 'rechazado', 'requiere_conciliacion')
        ORDER BY creado_en DESC
        LIMIT 1
        FOR UPDATE;
    ELSIF p_origen_tipo = 'pos_para_llevar' THEN
        SELECT * INTO v_sol
        FROM public.pagos_digitales_solicitudes
        WHERE origen_tipo = 'pos_para_llevar'
          AND clave_operacion_origen = p_clave_operacion_origen
          AND estado IN ('aprobado', 'pendiente_validacion', 'rechazado', 'requiere_conciliacion')
        ORDER BY creado_en DESC
        LIMIT 1
        FOR UPDATE;
    ELSIF p_origen_tipo = 'pedido_web' THEN
        SELECT * INTO v_sol
        FROM public.pagos_digitales_solicitudes
        WHERE pedido_id = p_pedido_id
          AND estado IN ('aprobado', 'pendiente_validacion', 'rechazado', 'requiere_conciliacion')
        ORDER BY creado_en DESC
        LIMIT 1
        FOR UPDATE;
    END IF;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'PAGO_DIGITAL_NO_REGISTRADO',
            'error', 'Se requiere una solicitud de pago digital Yape/Plin aprobada por supervisor antes de confirmar la venta.');
    END IF;

    IF v_sol.estado <> 'aprobado' THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'PAGO_DIGITAL_NO_APROBADO',
            'estado_solicitud', v_sol.estado,
            'error', 'El pago digital esta en estado "' || v_sol.estado || '" y no permite confirmar la venta.');
    END IF;

    IF v_sol.metodo_pago <> lower(trim(p_metodo_pago)) THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'PAGO_DIGITAL_METODO_INCOMPATIBLE',
            'error', 'El metodo de pago aprobado (' || v_sol.metodo_pago || ') no coincide con el cobro.');
    END IF;

    IF v_sol.importe <> p_importe THEN
        UPDATE public.pagos_digitales_solicitudes
        SET estado = 'requiere_conciliacion', version_fila = version_fila + 1, actualizado_en = NOW()
        WHERE id = v_sol.id;

        INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo, metadata)
        VALUES (v_sol.id, 'aprobado', 'requiere_conciliacion', auth.uid(),
                'Importe de cuenta/venta difiere del pago aprobado',
                jsonb_build_object('importe_aprobado', v_sol.importe, 'importe_actual', p_importe));

        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'PAGO_DIGITAL_REQUIERE_CONCILIACION',
            'error', 'El importe actual (S/ ' || p_importe || ') difiere del pago aprobado (S/ ' || v_sol.importe || '). Se requiere conciliacion explicita.');
    END IF;

    IF p_firma_cuenta IS NOT NULL AND v_sol.firma_cuenta_esperada IS NOT NULL AND v_sol.firma_cuenta_esperada <> p_firma_cuenta THEN
        UPDATE public.pagos_digitales_solicitudes
        SET estado = 'requiere_conciliacion', version_fila = version_fila + 1, actualizado_en = NOW()
        WHERE id = v_sol.id;

        INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo)
        VALUES (v_sol.id, 'aprobado', 'requiere_conciliacion', auth.uid(), 'Composicion/firma de cuenta modificada tras aprobacion');

        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'PAGO_DIGITAL_FIRMA_INCOMPATIBLE',
            'error', 'La cuenta fue modificada despues de aprobar el pago digital; se requiere conciliacion.');
    END IF;

    UPDATE public.pagos_digitales_solicitudes
    SET estado = 'consumido',
        venta_id = p_venta_id,
        version_fila = version_fila + 1,
        actualizado_en = NOW()
    WHERE id = v_sol.id;

    INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo, metadata)
    VALUES (v_sol.id, 'aprobado', 'consumido', auth.uid(), 'Aprobacion consumida en venta confirmada',
            jsonb_build_object('venta_id', p_venta_id, 'importe', p_importe));

    RETURN jsonb_build_object('ok', TRUE, 'solicitud_id', v_sol.id, 'consumido', TRUE);
END;
$$;

REVOKE ALL ON FUNCTION public._fn_pago_digital_consumir_aprobacion(TEXT, TEXT, NUMERIC, UUID, UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 7. RPC 1: fn_qr_consultar_activos (Lectura publica de QR activos)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_qr_consultar_activos()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_items JSONB;
BEGIN
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'metodo_pago', metodo_pago,
            'nombre_destinatario', nombre_destinatario,
            'referencia_qr', referencia_qr,
            'activo', activo,
            'version_fila', version_fila,
            'actualizado_en', actualizado_en
        ) ORDER BY metodo_pago ASC
    ), '[]'::JSONB)
    INTO v_items
    FROM public.configuracion_qr_pagos
    WHERE activo = TRUE OR public.fn_es_admin();

    RETURN jsonb_build_object('exito', TRUE, 'qrs', v_items);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_qr_consultar_activos() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_qr_consultar_activos() TO anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 8. RPC 2: fn_admin_configurar_qr_pago (Solo admin, control optimista)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_admin_configurar_qr_pago(
    p_metodo_pago TEXT,
    p_nombre_destinatario TEXT,
    p_referencia_qr TEXT,
    p_activo BOOLEAN,
    p_version_esperada BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_met TEXT := lower(trim(COALESCE(p_metodo_pago, '')));
    v_row RECORD;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo un administrador activo puede configurar QR.');
    END IF;

    IF v_met NOT IN ('yape', 'plin') THEN
        RETURN jsonb_build_object('error', 'Metodo de pago invalido para QR (permitidos: yape, plin).');
    END IF;

    IF length(trim(COALESCE(p_nombre_destinatario, ''))) < 2 OR length(trim(COALESCE(p_referencia_qr, ''))) < 2 THEN
        RETURN jsonb_build_object('error', 'Nombre de destinatario y referencia QR son obligatorios.');
    END IF;

    SELECT * INTO v_row FROM public.configuracion_qr_pagos WHERE metodo_pago = v_met FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('error', 'Configuracion QR no inicializada.');
    END IF;

    IF v_row.version_fila <> p_version_esperada THEN
        RETURN jsonb_build_object('error', 'Conflicto de version en configuracion QR. Recargue antes de guardar.', 'codigo', 'CONFLICTO_VERSION');
    END IF;

    UPDATE public.configuracion_qr_pagos
    SET nombre_destinatario = trim(p_nombre_destinatario),
        referencia_qr = trim(p_referencia_qr),
        activo = COALESCE(p_activo, TRUE),
        version_fila = version_fila + 1,
        actualizado_por = auth.uid(),
        actualizado_en = NOW()
    WHERE metodo_pago = v_met
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'metodo_pago', v_row.metodo_pago,
        'nombre_destinatario', v_row.nombre_destinatario,
        'referencia_qr', v_row.referencia_qr,
        'activo', v_row.activo,
        'version_fila', v_row.version_fila
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_admin_configurar_qr_pago(TEXT, TEXT, TEXT, BOOLEAN, BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_admin_configurar_qr_pago(TEXT, TEXT, TEXT, BOOLEAN, BIGINT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 9. RPC 3: fn_pago_digital_registrar_solicitud (Idempotente)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_pago_digital_registrar_solicitud(
    p_origen_tipo TEXT,
    p_metodo_pago TEXT,
    p_clave_idempotencia TEXT,
    p_comanda_id UUID DEFAULT NULL,
    p_pedido_id UUID DEFAULT NULL,
    p_clave_operacion_origen TEXT DEFAULT NULL,
    p_importe_pos NUMERIC DEFAULT NULL,
    p_numero_operacion TEXT DEFAULT NULL,
    p_comprobante_path TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_met TEXT := lower(trim(COALESCE(p_metodo_pago, '')));
    v_orig TEXT := lower(trim(COALESCE(p_origen_tipo, '')));
    v_clave TEXT := trim(COALESCE(p_clave_idempotencia, ''));
    v_num_op TEXT := NULLIF(trim(COALESCE(p_numero_operacion, '')), '');
    v_comp TEXT := NULLIF(trim(COALESCE(p_comprobante_path, '')), '');
    v_existente RECORD;
    v_comanda RECORD;
    v_pedido RECORD;
    v_importe NUMERIC(10,2);
    v_firma TEXT := NULL;
    v_ver_comanda BIGINT := NULL;
    v_dup_ref BOOLEAN := FALSE;
    v_nueva RECORD;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol de cajero, supervisor o administrador activo.');
    END IF;

    IF v_met NOT IN ('yape', 'plin') THEN
        RETURN jsonb_build_object('error', 'Metodo no autorizado para validacion digital (solo yape o plin).');
    END IF;

    IF v_orig NOT IN ('comanda_salon', 'pos_para_llevar', 'comanda_para_llevar', 'pedido_web') THEN
        RETURN jsonb_build_object('error', 'Origen comercial invalido.');
    END IF;

    IF length(v_clave) < 8 OR length(v_clave) > 120 THEN
        RETURN jsonb_build_object('error', 'Clave de idempotencia invalida (8 a 120 caracteres).');
    END IF;

    SELECT * INTO v_existente FROM public.pagos_digitales_solicitudes WHERE clave_idempotencia = v_clave;
    IF FOUND THEN
        RETURN jsonb_build_object(
            'exito', TRUE,
            'idempotente', TRUE,
            'solicitud_id', v_existente.id,
            'estado', v_existente.estado,
            'importe', v_existente.importe,
            'metodo_pago', v_existente.metodo_pago,
            'version_fila', v_existente.version_fila
        );
    END IF;

    IF v_orig IN ('comanda_salon', 'comanda_para_llevar') THEN
        IF p_comanda_id IS NULL THEN
            RETURN jsonb_build_object('error', 'p_comanda_id es obligatorio para comandas.');
        END IF;
        SELECT * INTO v_comanda FROM public.comandas WHERE id = p_comanda_id FOR SHARE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('error', 'Comanda no encontrada.');
        END IF;
        IF v_comanda.estado NOT IN ('abierta', 'cuenta_solicitada') THEN
            RETURN jsonb_build_object('error', 'La comanda no admite nuevas solicitudes de pago en estado ' || v_comanda.estado);
        END IF;
        SELECT COALESCE(SUM(subtotal_snapshot), 0)::NUMERIC(10,2) INTO v_importe
        FROM public.detalle_comandas
        WHERE comanda_id = p_comanda_id AND estado_item <> 'anulado';
        IF v_importe <= 0 THEN
            RETURN jsonb_build_object('error', 'La comanda no tiene importe cobrable (> 0).');
        END IF;
        v_firma := public._fn_comanda_calcular_firma_cuenta(p_comanda_id);
        v_ver_comanda := v_comanda.version_fila;
    ELSIF v_orig = 'pedido_web' THEN
        IF p_pedido_id IS NULL THEN
            RETURN jsonb_build_object('error', 'p_pedido_id es obligatorio para pedidos web.');
        END IF;
        SELECT * INTO v_pedido FROM public.pedidos WHERE id = p_pedido_id FOR SHARE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('error', 'Pedido web no encontrado.');
        END IF;
        v_importe := v_pedido.total;
        IF v_importe IS NULL OR v_importe <= 0 THEN
            RETURN jsonb_build_object('error', 'El pedido web no tiene importe valido.');
        END IF;
    ELSE
        -- pos_para_llevar: el importe se revalida contra v_total del servidor al confirmar fn_registrar_venta_pos
        IF p_clave_operacion_origen IS NULL OR length(trim(p_clave_operacion_origen)) < 8 THEN
            RETURN jsonb_build_object('error', 'p_clave_operacion_origen es obligatorio para POS Para Llevar.');
        END IF;
        IF p_importe_pos IS NULL OR p_importe_pos <= 0 THEN
            RETURN jsonb_build_object('error', 'p_importe_pos debe ser mayor a 0.');
        END IF;
        v_importe := round(p_importe_pos::NUMERIC, 2);
    END IF;

    IF v_num_op IS NOT NULL THEN
        SELECT EXISTS(
            SELECT 1 FROM public.pagos_digitales_solicitudes
            WHERE metodo_pago = v_met AND numero_operacion = v_num_op AND estado IN ('aprobado', 'consumido', 'pendiente_validacion')
        ) INTO v_dup_ref;
    END IF;

    INSERT INTO public.pagos_digitales_solicitudes (
        metodo_pago, importe, moneda, origen_tipo, comanda_id, pedido_id, clave_operacion_origen,
        firma_cuenta_esperada, version_comanda_esperada, numero_operacion, comprobante_path,
        solicitado_por, estado, clave_idempotencia
    ) VALUES (
        v_met, v_importe, 'PEN', v_orig, p_comanda_id, p_pedido_id, NULLIF(trim(COALESCE(p_clave_operacion_origen, '')), ''),
        v_firma, v_ver_comanda, v_num_op, v_comp,
        auth.uid(), 'pendiente_validacion', v_clave
    )
    RETURNING * INTO v_nueva;

    INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo, metadata)
    VALUES (v_nueva.id, NULL, 'pendiente_validacion', auth.uid(), 'Solicitud registrada',
            jsonb_build_object('origen_tipo', v_orig, 'importe', v_importe, 'referencia_duplicada', v_dup_ref));

    RETURN jsonb_build_object(
        'exito', TRUE,
        'idempotente', FALSE,
        'solicitud_id', v_nueva.id,
        'estado', v_nueva.estado,
        'importe', v_nueva.importe,
        'moneda', v_nueva.moneda,
        'metodo_pago', v_nueva.metodo_pago,
        'version_fila', v_nueva.version_fila,
        'referencia_duplicada_detectada', v_dup_ref
    );
EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('error', 'Ya existe una solicitud activa o clave duplicada para esta operacion.', 'codigo', 'SOLICITUD_ACTIVA_EXISTENTE');
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pago_digital_registrar_solicitud(TEXT, TEXT, TEXT, UUID, UUID, TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_pago_digital_registrar_solicitud(TEXT, TEXT, TEXT, UUID, UUID, TEXT, NUMERIC, TEXT, TEXT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 10. RPC 4: fn_pago_digital_listar_pendientes (Solo supervisor/admin)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_pago_digital_listar_pendientes(
    p_estado TEXT DEFAULT 'pendiente_validacion'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_items JSONB;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_supervisor() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo supervisor o administrador puede listar pagos pendientes.');
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', s.id,
            'metodo_pago', s.metodo_pago,
            'importe', s.importe,
            'moneda', s.moneda,
            'origen_tipo', s.origen_tipo,
            'comanda_id', s.comanda_id,
            'pedido_id', s.pedido_id,
            'clave_operacion_origen', s.clave_operacion_origen,
            'numero_operacion', s.numero_operacion,
            'comprobante_path', s.comprobante_path,
            'solicitado_por', s.solicitado_por,
            'estado', s.estado,
            'version_fila', s.version_fila,
            'creado_en', s.creado_en,
            'validado_por', s.validado_por,
            'validado_en', s.validado_en,
            'motivo_rechazo', s.motivo_rechazo
        ) ORDER BY s.creado_en ASC
    ), '[]'::JSONB)
    INTO v_items
    FROM public.pagos_digitales_solicitudes s
    WHERE (p_estado IS NULL OR s.estado = p_estado);

    RETURN jsonb_build_object('exito', TRUE, 'solicitudes', v_items);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pago_digital_listar_pendientes(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_pago_digital_listar_pendientes(TEXT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 11. RPC 5: fn_pago_digital_consultar_solicitud (Cajero propia / Sup cualquiera)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_pago_digital_consultar_solicitud(
    p_solicitud_id UUID DEFAULT NULL,
    p_comanda_id UUID DEFAULT NULL,
    p_clave_operacion_origen TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_sol RECORD;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: rol no autorizado para consultar pagos digitales.');
    END IF;

    SELECT * INTO v_sol
    FROM public.pagos_digitales_solicitudes
    WHERE (p_solicitud_id IS NOT NULL AND id = p_solicitud_id)
       OR (p_solicitud_id IS NULL AND p_comanda_id IS NOT NULL AND comanda_id = p_comanda_id)
       OR (p_solicitud_id IS NULL AND p_clave_operacion_origen IS NOT NULL AND clave_operacion_origen = p_clave_operacion_origen)
    ORDER BY creado_en DESC
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('exito', TRUE, 'encontrada', FALSE, 'solicitud', NULL);
    END IF;

    IF NOT public.fn_es_supervisor() AND v_sol.solicitado_por <> auth.uid() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo puede consultar sus propias solicitudes.');
    END IF;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'encontrada', TRUE,
        'solicitud', jsonb_build_object(
            'id', v_sol.id,
            'metodo_pago', v_sol.metodo_pago,
            'importe', v_sol.importe,
            'moneda', v_sol.moneda,
            'origen_tipo', v_sol.origen_tipo,
            'comanda_id', v_sol.comanda_id,
            'pedido_id', v_sol.pedido_id,
            'venta_id', v_sol.venta_id,
            'estado', v_sol.estado,
            'numero_operacion', v_sol.numero_operacion,
            'motivo_rechazo', v_sol.motivo_rechazo,
            'version_fila', v_sol.version_fila,
            'creado_en', v_sol.creado_en,
            'validado_en', v_sol.validado_en
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pago_digital_consultar_solicitud(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_pago_digital_consultar_solicitud(UUID, UUID, TEXT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 12. RPC 6: fn_pago_digital_aprobar (Solo supervisor/admin, sin auto-aprobacion)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_pago_digital_aprobar(
    p_solicitud_id UUID,
    p_version_esperada BIGINT,
    p_observacion TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_sol RECORD;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_supervisor() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo supervisor o administrador puede aprobar pagos digitales.');
    END IF;

    SELECT * INTO v_sol FROM public.pagos_digitales_solicitudes WHERE id = p_solicitud_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('error', 'Solicitud de pago digital no encontrada.');
    END IF;

    IF v_sol.solicitado_por = auth.uid() THEN
        IF NOT public.fn_es_admin() OR length(trim(COALESCE(p_observacion, ''))) < 5 THEN
            RETURN jsonb_build_object('error', 'No se permite auto-aprobar la propia solicitud (excepcion admin requiere observacion auditable >= 5 caracteres).', 'codigo', 'AUTO_APROBACION_PROHIBIDA');
        END IF;
    END IF;

    IF v_sol.estado <> 'pendiente_validacion' THEN
        RETURN jsonb_build_object('error', 'Solo se pueden aprobar solicitudes en estado pendiente_validacion (actual: ' || v_sol.estado || ').', 'codigo', 'ESTADO_INVALIDO');
    END IF;

    IF v_sol.version_fila <> p_version_esperada THEN
        RETURN jsonb_build_object('error', 'Conflicto de version al aprobar pago digital.', 'codigo', 'CONFLICTO_VERSION');
    END IF;

    UPDATE public.pagos_digitales_solicitudes
    SET estado = 'aprobado',
        validado_por = auth.uid(),
        validado_en = NOW(),
        version_fila = version_fila + 1,
        actualizado_en = NOW()
    WHERE id = v_sol.id
    RETURNING * INTO v_sol;

    INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo)
    VALUES (v_sol.id, 'pendiente_validacion', 'aprobado', auth.uid(), COALESCE(NULLIF(trim(p_observacion), ''), 'Aprobado por supervisor'));

    RETURN jsonb_build_object(
        'exito', TRUE,
        'solicitud_id', v_sol.id,
        'estado', v_sol.estado,
        'version_fila', v_sol.version_fila,
        'validado_en', v_sol.validado_en
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pago_digital_aprobar(UUID, BIGINT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_pago_digital_aprobar(UUID, BIGINT, TEXT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 13. RPC 7: fn_pago_digital_rechazar (Motivo obligatorio >= 3 chars)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_pago_digital_rechazar(
    p_solicitud_id UUID,
    p_motivo TEXT,
    p_version_esperada BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_sol RECORD;
    v_mot TEXT := trim(COALESCE(p_motivo, ''));
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_supervisor() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: solo supervisor o administrador puede rechazar pagos digitales.');
    END IF;

    IF length(v_mot) < 3 THEN
        RETURN jsonb_build_object('error', 'El motivo de rechazo es obligatorio (minimo 3 caracteres).');
    END IF;

    SELECT * INTO v_sol FROM public.pagos_digitales_solicitudes WHERE id = p_solicitud_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('error', 'Solicitud de pago digital no encontrada.');
    END IF;

    IF v_sol.estado <> 'pendiente_validacion' THEN
        RETURN jsonb_build_object('error', 'Solo se pueden rechazar solicitudes en estado pendiente_validacion.', 'codigo', 'ESTADO_INVALIDO');
    END IF;

    IF v_sol.version_fila <> p_version_esperada THEN
        RETURN jsonb_build_object('error', 'Conflicto de version al rechazar pago digital.', 'codigo', 'CONFLICTO_VERSION');
    END IF;

    UPDATE public.pagos_digitales_solicitudes
    SET estado = 'rechazado',
        motivo_rechazo = v_mot,
        validado_por = auth.uid(),
        validado_en = NOW(),
        version_fila = version_fila + 1,
        actualizado_en = NOW()
    WHERE id = v_sol.id
    RETURNING * INTO v_sol;

    INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo)
    VALUES (v_sol.id, 'pendiente_validacion', 'rechazado', auth.uid(), v_mot);

    RETURN jsonb_build_object('exito', TRUE, 'solicitud_id', v_sol.id, 'estado', v_sol.estado, 'version_fila', v_sol.version_fila);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pago_digital_rechazar(UUID, TEXT, BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_pago_digital_rechazar(UUID, TEXT, BIGINT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 14. RPC 8: fn_pago_digital_cancelar
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_pago_digital_cancelar(
    p_solicitud_id UUID,
    p_motivo TEXT,
    p_version_esperada BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_sol RECORD;
    v_mot TEXT := trim(COALESCE(p_motivo, ''));
    v_prev TEXT;
BEGIN
    IF auth.uid() IS NULL OR NOT public.fn_es_cajero() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado.');
    END IF;

    IF length(v_mot) < 3 THEN
        RETURN jsonb_build_object('error', 'El motivo de cancelacion es obligatorio (minimo 3 caracteres).');
    END IF;

    SELECT * INTO v_sol FROM public.pagos_digitales_solicitudes WHERE id = p_solicitud_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('error', 'Solicitud no encontrada.');
    END IF;

    IF v_sol.estado = 'consumido' THEN
        RETURN jsonb_build_object('error', 'No se puede cancelar una aprobacion ya consumida en una venta.', 'codigo', 'YA_CONSUMIDO');
    END IF;

    IF NOT public.fn_es_supervisor() AND (v_sol.solicitado_por <> auth.uid() OR v_sol.estado <> 'pendiente_validacion') THEN
        RETURN jsonb_build_object('error', 'Solo el supervisor puede cancelar solicitudes ajenas o ya aprobadas.');
    END IF;

    IF v_sol.version_fila <> p_version_esperada THEN
        RETURN jsonb_build_object('error', 'Conflicto de version al cancelar solicitud.', 'codigo', 'CONFLICTO_VERSION');
    END IF;

    v_prev := v_sol.estado;
    UPDATE public.pagos_digitales_solicitudes
    SET estado = 'cancelado',
        motivo_rechazo = v_mot,
        version_fila = version_fila + 1,
        actualizado_en = NOW()
    WHERE id = v_sol.id
    RETURNING * INTO v_sol;

    INSERT INTO public.pagos_digitales_eventos (solicitud_id, estado_anterior, estado_nuevo, actor_id, motivo)
    VALUES (v_sol.id, v_prev, 'cancelado', auth.uid(), v_mot);

    RETURN jsonb_build_object('exito', TRUE, 'solicitud_id', v_sol.id, 'estado', v_sol.estado, 'version_fila', v_sol.version_fila);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pago_digital_cancelar(UUID, TEXT, BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_pago_digital_cancelar(UUID, TEXT, BIGINT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 15. Triggers anti-bypass en public.ventas y public.comanda_lotes_cocina
--     (Preservan 100% las firmas de Etapas 1 y 2 sin duplicar cuerpos RPC)
-- -----------------------------------------------------------------------------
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
        v_origen := CASE WHEN v_tipo_srv = 'para_llevar' THEN 'comanda_para_llevar' ELSE 'comanda_salon' END;
        v_firma := public._fn_comanda_calcular_firma_cuenta(NEW.comanda_origen);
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

REVOKE ALL ON FUNCTION public._trg_ventas_validar_pago_digital() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_ventas_validar_pago_digital ON public.ventas;
CREATE TRIGGER trg_ventas_validar_pago_digital
    AFTER INSERT ON public.ventas
    FOR EACH ROW
    EXECUTE FUNCTION public._trg_ventas_validar_pago_digital();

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
    -- Salon (mesa) paga despues del consumo: nunca bloquear envio a cocina
    IF v_tipo_srv IS DISTINCT FROM 'para_llevar' THEN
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

REVOKE ALL ON FUNCTION public._trg_lotes_cocina_validar_pago_anticipado() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_lotes_cocina_validar_pago_anticipado ON public.comanda_lotes_cocina;
CREATE TRIGGER trg_lotes_cocina_validar_pago_anticipado
    BEFORE INSERT ON public.comanda_lotes_cocina
    FOR EACH ROW
    EXECUTE FUNCTION public._trg_lotes_cocina_validar_pago_anticipado();

COMMIT;
