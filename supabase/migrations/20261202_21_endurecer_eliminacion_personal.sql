-- =============================================================================
-- D'Monster — Migracion 21: Endurecimiento de eliminacion de personal (Etapa 9)
-- Impide que una llamada RPC directa desde el navegador elimine un perfil
-- dejando una cuenta Auth activa sin perfil. La eliminacion fisica queda
-- reservada exclusivamente a service_role (Edge Function eliminar-trabajador).
-- =============================================================================

BEGIN;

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
    v_es_service BOOLEAN := (current_setting('request.jwt.claim.role', true) = 'service_role');
BEGIN
    IF NOT v_es_service THEN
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

        -- Llamadas directas desde navegador siempre archivan (desactivan) para evitar cuentas Auth huerfanas
        UPDATE public.perfiles_usuarios
        SET activo = FALSE, actualizado_en = NOW()
        WHERE id = p_usuario_id;

        RETURN jsonb_build_object(
            'ok', TRUE,
            'accion', 'archivado',
            'usuario_id', p_usuario_id,
            'mensaje', 'Trabajador archivado (desactivado) preservando integridad con Auth e historial.'
        );
    END IF;

    -- Solo service_role (desde Edge Function eliminar-trabajador tras borrar Auth) puede eliminar fisicamente el perfil
    IF NOT COALESCE(p_confirmar_eliminacion, FALSE) THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'CONFIRMACION_REQUERIDA', 'error', 'Confirmación explícita requerida.');
    END IF;

    DELETE FROM public.perfiles_usuarios WHERE id = p_usuario_id;
    RETURN jsonb_build_object('ok', TRUE, 'accion', 'perfil_eliminado', 'usuario_id', p_usuario_id);
END;
$$;

COMMIT;
