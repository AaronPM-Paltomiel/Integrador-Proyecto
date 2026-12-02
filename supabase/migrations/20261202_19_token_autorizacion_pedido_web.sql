-- =============================================================================
-- D'Monster — Migracion 19: Token criptografico de autorizacion para pedidos web
-- Etapa 8 (Verificacion final previa al despliegue)
--
-- Objetivo:
-- Eliminar la dependencia exclusiva de UUID + celular para autorizar el registro
-- de pagos digitales en pedidos web anonimos.
-- Cada pedido web recibe un token criptograficamente aleatorio de 256 bits
-- generado en el servidor; PostgreSQL almacena unicamente su hash SHA-256,
-- con vigencia acotada (2 horas) y soporte de revocacion.
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- 1. Tabla privada de hashes de tokens de autorizacion por pedido web
CREATE TABLE IF NOT EXISTS public.pedido_web_tokens (
    pedido_id    UUID PRIMARY KEY REFERENCES public.pedidos(id) ON DELETE CASCADE,
    token_hash   TEXT NOT NULL,
    expira_en    TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '2 hours'),
    revocado_en  TIMESTAMPTZ,
    creado_en    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.pedido_web_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.pedido_web_tokens FROM PUBLIC, anon, authenticated;

-- 2. Helper interno: emitir token criptografico (256 bits) y guardar solo SHA-256
CREATE OR REPLACE FUNCTION public._fn_pedido_web_emitir_token(
    p_pedido_id   UUID,
    p_ttl_minutos INTEGER DEFAULT 120
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_token TEXT;
    v_hash  TEXT;
BEGIN
    v_token := encode(extensions.gen_random_bytes(32), 'hex');
    v_hash  := encode(extensions.digest(convert_to(v_token, 'UTF8'), 'sha256'), 'hex');

    INSERT INTO public.pedido_web_tokens (pedido_id, token_hash, expira_en, revocado_en)
    VALUES (p_pedido_id, v_hash, NOW() + make_interval(mins => GREATEST(COALESCE(p_ttl_minutos, 120), 5)), NULL)
    ON CONFLICT (pedido_id) DO UPDATE
        SET token_hash = EXCLUDED.token_hash,
            expira_en = EXCLUDED.expira_en,
            revocado_en = NULL,
            creado_en = NOW();

    RETURN v_token;
END;
$$;

REVOKE ALL ON FUNCTION public._fn_pedido_web_emitir_token(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_pedido_web_emitir_token(UUID, INTEGER) TO service_role;

-- 3. Helper interno: revocar token de un pedido web
CREATE OR REPLACE FUNCTION public._fn_pedido_web_revocar_token(p_pedido_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.pedido_web_tokens
    SET revocado_en = COALESCE(revocado_en, NOW())
    WHERE pedido_id = p_pedido_id;
END;
$$;

REVOKE ALL ON FUNCTION public._fn_pedido_web_revocar_token(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_pedido_web_revocar_token(UUID) TO service_role;

-- 4. RPC acotada para crear pedido web + emitir token criptografico de un solo alcance
CREATE OR REPLACE FUNCTION public.fn_crear_pedido_web_seguro(
    p_cliente_nombre    TEXT,
    p_cliente_telefono  TEXT,
    p_cliente_distrito  TEXT,
    p_cliente_direccion TEXT,
    p_forma_pago        TEXT,
    p_notas             TEXT,
    p_productos         JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_res   JSONB;
    v_pid   UUID;
    v_token TEXT;
BEGIN
    v_res := public.fn_crear_pedido(
        p_cliente_nombre,
        p_cliente_telefono,
        p_cliente_distrito,
        p_cliente_direccion,
        p_forma_pago,
        p_notas,
        p_productos
    );

    IF COALESCE((v_res->>'exito')::BOOLEAN, FALSE) = TRUE AND (v_res->>'pedido_id') IS NOT NULL THEN
        v_pid := (v_res->>'pedido_id')::UUID;
        IF lower(trim(COALESCE(p_forma_pago, ''))) IN ('yape', 'plin') THEN
            v_token := public._fn_pedido_web_emitir_token(v_pid, 120);
            v_res := v_res || jsonb_build_object('pago_token', v_token, 'pago_token_ttl_min', 120);
        END IF;
    END IF;

    RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_crear_pedido_web_seguro(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_crear_pedido_web_seguro(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) TO anon, authenticated, service_role;

-- 5. Endurecer fn_pedido_web_registrar_pago_digital: exigir token criptografico (hash SHA-256)
DROP FUNCTION IF EXISTS public.fn_pedido_web_registrar_pago_digital(UUID, TEXT, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_pedido_web_registrar_pago_digital(
    p_pedido_id          UUID,
    p_metodo_pago        TEXT,
    p_clave_idempotencia TEXT,
    p_numero_operacion   TEXT DEFAULT NULL,
    p_cliente_telefono   TEXT DEFAULT NULL,
    p_token_autorizacion TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_ped         RECORD;
    v_tok         RECORD;
    v_metodo      TEXT;
    v_existente   RECORD;
    v_sol_id      UUID;
    v_uid         UUID := auth.uid();
    v_es_staff    BOOLEAN := FALSE;
    v_hash_req    TEXT;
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

    -- Autorizacion: personal operativo activo O token criptografico valido del pedido
    IF v_uid IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.perfiles_usuarios
            WHERE id = v_uid AND rol IN ('admin', 'supervisor', 'cajero') AND activo = TRUE
        ) INTO v_es_staff;
    END IF;

    IF NOT v_es_staff THEN
        IF p_token_autorizacion IS NULL OR length(trim(p_token_autorizacion)) < 32 THEN
            RETURN jsonb_build_object(
                'ok', FALSE,
                'codigo', 'TOKEN_REQUERIDO',
                'error', 'Se requiere la credencial de autorización del pedido para registrar el pago digital.'
            );
        END IF;

        v_hash_req := encode(extensions.digest(convert_to(trim(p_token_autorizacion), 'UTF8'), 'sha256'), 'hex');
        SELECT pedido_id, token_hash, expira_en, revocado_en INTO v_tok
        FROM public.pedido_web_tokens
        WHERE pedido_id = p_pedido_id;

        IF NOT FOUND OR v_tok.revocado_en IS NOT NULL OR v_tok.expira_en <= NOW() OR v_tok.token_hash <> v_hash_req THEN
            RETURN jsonb_build_object(
                'ok', FALSE,
                'codigo', 'TOKEN_INVALIDO_O_EXPIRADO',
                'error', 'La credencial de autorización del pedido es inválida, expiró o fue revocada.'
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
    VALUES (v_sol_id, NULL, 'pendiente_validacion', v_uid, 'Registro de pago digital web autorizado', jsonb_build_object('origen', 'pedido_web', 'metodo', v_metodo));

    RETURN jsonb_build_object(
        'ok', TRUE, 'solicitud_id', v_sol_id, 'estado', 'pendiente_validacion',
        'importe', v_ped.total, 'version_fila', 1
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_pedido_web_registrar_pago_digital(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_pedido_web_registrar_pago_digital(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

COMMIT;
