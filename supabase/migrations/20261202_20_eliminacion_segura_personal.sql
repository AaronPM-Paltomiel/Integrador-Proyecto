-- =============================================================================
-- D'Monster — Migracion 20: Eliminacion segura, reactivacion y dependencias de personal
-- Etapa 9, Fase 1 (Solo Local; pendiente despliegue en Fase 2)
-- =============================================================================

BEGIN;

-- 1. RPC administrativa: verificar dependencias comerciales/operativas de un trabajador
CREATE OR REPLACE FUNCTION public.fn_personal_verificar_dependencias(p_usuario_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_perf RECORD;
    v_admins_activos INTEGER := 0;
    v_ventas INTEGER := 0;
    v_comandas INTEGER := 0;
    v_detalles INTEGER := 0;
    v_lotes INTEGER := 0;
    v_pagos INTEGER := 0;
    v_contacto INTEGER := 0;
    v_total_deps INTEGER := 0;
    v_es_auto BOOLEAN := FALSE;
    v_es_ultimo_admin BOOLEAN := FALSE;
BEGIN
    IF NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_AUTORIZADO', 'error', 'Solo el administrador activo puede consultar dependencias.');
    END IF;

    SELECT id, rol, nombre, activo INTO v_perf
    FROM public.perfiles_usuarios
    WHERE id = p_usuario_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_ENCONTRADO', 'error', 'Trabajador no encontrado.');
    END IF;

    v_es_auto := (p_usuario_id = v_uid);
    SELECT count(*) INTO v_admins_activos
    FROM public.perfiles_usuarios
    WHERE rol = 'admin' AND activo = TRUE;
    v_es_ultimo_admin := (v_perf.rol = 'admin' AND v_perf.activo = TRUE AND v_admins_activos <= 1);

    SELECT count(*) INTO v_comandas FROM public.comandas
    WHERE abierta_por = p_usuario_id OR cerrada_por = p_usuario_id OR cuenta_solicitada_por = p_usuario_id OR mesa_liberada_por = p_usuario_id;

    SELECT count(*) INTO v_detalles FROM public.detalle_comandas
    WHERE agregado_por = p_usuario_id OR anulado_por = p_usuario_id OR anulacion_vista_cocina_por = p_usuario_id;

    SELECT count(*) INTO v_lotes FROM public.comanda_lotes_cocina
    WHERE enviado_por = p_usuario_id OR iniciado_por = p_usuario_id OR listo_por = p_usuario_id OR retirado_por = p_usuario_id OR cancelado_por = p_usuario_id;

    SELECT count(*) INTO v_pagos FROM public.pagos_digitales_solicitudes
    WHERE solicitado_por = p_usuario_id OR validado_por = p_usuario_id;

    SELECT count(*) INTO v_contacto FROM public.mensajes_contacto
    WHERE atendido_por = p_usuario_id;

    v_total_deps := v_ventas + v_comandas + v_detalles + v_lotes + v_pagos + v_contacto;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'usuario_id', p_usuario_id,
        'rol', v_perf.rol,
        'activo', v_perf.activo,
        'es_auto', v_es_auto,
        'es_ultimo_admin', v_es_ultimo_admin,
        'tiene_dependencias', (v_total_deps > 0),
        'total_dependencias', v_total_deps,
        'detalle_dependencias', jsonb_build_object(
            'comandas', v_comandas,
            'detalle_comandas', v_detalles,
            'lotes_cocina', v_lotes,
            'pagos_digitales', v_pagos,
            'mensajes_contacto', v_contacto
        ),
        'elegible_eliminacion', (NOT v_es_auto AND NOT v_es_ultimo_admin AND v_total_deps = 0)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_personal_verificar_dependencias(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_personal_verificar_dependencias(UUID) TO authenticated, service_role;

-- 2. RPC administrativa: reactivar trabajador inactivo
CREATE OR REPLACE FUNCTION public.fn_personal_reactivar_usuario(p_usuario_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_AUTORIZADO', 'error', 'Solo el administrador activo puede reactivar trabajadores.');
    END IF;

    UPDATE public.perfiles_usuarios
    SET activo = TRUE, actualizado_en = NOW()
    WHERE id = p_usuario_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_ENCONTRADO', 'error', 'Trabajador no encontrado.');
    END IF;

    RETURN jsonb_build_object('ok', TRUE, 'exito', TRUE, 'usuario_id', p_usuario_id, 'activo', TRUE);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_personal_reactivar_usuario(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_personal_reactivar_usuario(UUID) TO authenticated, service_role;

-- 3. RPC administrativa: archivar (si tiene dependencias) o eliminar perfil elegible
CREATE OR REPLACE FUNCTION public.fn_personal_eliminar_o_archivar(
    p_usuario_id            UUID,
    p_confirmar_eliminacion BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_dep JSONB;
BEGIN
    v_dep := public.fn_personal_verificar_dependencias(p_usuario_id);
    IF COALESCE((v_dep->>'ok')::BOOLEAN, FALSE) = FALSE THEN
        RETURN v_dep;
    END IF;

    IF COALESCE((v_dep->>'es_auto')::BOOLEAN, FALSE) THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'AUTO_ELIMINACION_PROHIBIDA', 'error', 'No puedes eliminar ni desactivar tu propia cuenta administrativa.');
    END IF;

    IF COALESCE((v_dep->>'es_ultimo_admin')::BOOLEAN, FALSE) THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'ULTIMO_ADMIN', 'error', 'No se puede eliminar ni desactivar al último administrador activo.');
    END IF;

    -- Si tiene dependencias comerciales/operativas: archivar (desactivar) preservando historial
    IF COALESCE((v_dep->>'tiene_dependencias')::BOOLEAN, FALSE) THEN
        UPDATE public.perfiles_usuarios
        SET activo = FALSE, actualizado_en = NOW()
        WHERE id = p_usuario_id;
        RETURN jsonb_build_object(
            'ok', TRUE,
            'accion', 'archivado',
            'usuario_id', p_usuario_id,
            'mensaje', 'El trabajador tiene registros comerciales/operativos asociados. Fue archivado (desactivado) preservando el historial.',
            'detalle_dependencias', v_dep->'detalle_dependencias'
        );
    END IF;

    IF NOT COALESCE(p_confirmar_eliminacion, FALSE) THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'CONFIRMACION_REQUERIDA', 'error', 'Se requiere confirmación explícita para eliminar el trabajador.');
    END IF;

    DELETE FROM public.perfiles_usuarios WHERE id = p_usuario_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'accion', 'perfil_eliminado',
        'usuario_id', p_usuario_id,
        'mensaje', 'Perfil sin dependencias eliminado de forma segura.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_personal_eliminar_o_archivar(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_personal_eliminar_o_archivar(UUID, BOOLEAN) TO authenticated, service_role;

COMMIT;
