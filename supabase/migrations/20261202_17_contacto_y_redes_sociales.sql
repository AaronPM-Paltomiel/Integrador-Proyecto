-- =============================================================================
-- D'Monster — Migracion 17: Contacto, redes sociales y atencion administrativa
-- Etapa 5 (Fase unica) — Solo Local (pendiente despliegue conjunto en Etapa 8)
-- =============================================================================

BEGIN;

-- 1. Tabla de mensajes de contacto
CREATE TABLE IF NOT EXISTS public.mensajes_contacto (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nombre_completo    TEXT NOT NULL,
    celular            TEXT NOT NULL,
    correo             TEXT NOT NULL,
    asunto             TEXT NOT NULL DEFAULT 'Consulta general',
    medio_origen       TEXT,
    mensaje            TEXT NOT NULL,
    estado             TEXT NOT NULL DEFAULT 'nuevo' CHECK (estado IN ('nuevo', 'leido', 'atendido')),
    clave_idempotencia TEXT UNIQUE,
    creado_en          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    leido_en           TIMESTAMPTZ,
    atendido_por       UUID REFERENCES auth.users(id),
    atendido_en        TIMESTAMPTZ,
    version_fila       INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_mensajes_contacto_estado_creado
    ON public.mensajes_contacto (estado, creado_en DESC);
CREATE INDEX IF NOT EXISTS idx_mensajes_contacto_rate_cel
    ON public.mensajes_contacto (celular, creado_en DESC);
CREATE INDEX IF NOT EXISTS idx_mensajes_contacto_rate_correo
    ON public.mensajes_contacto (lower(correo), creado_en DESC);

ALTER TABLE public.mensajes_contacto ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.mensajes_contacto FROM PUBLIC, anon, authenticated;

-- 2. Tabla de configuracion de redes sociales oficiales
CREATE TABLE IF NOT EXISTS public.configuracion_redes_sociales (
    red             TEXT PRIMARY KEY CHECK (red IN ('facebook', 'instagram', 'tiktok')),
    url             TEXT,
    habilitado      BOOLEAN NOT NULL DEFAULT FALSE,
    actualizado_en  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actualizado_por UUID REFERENCES auth.users(id),
    version_fila    INTEGER NOT NULL DEFAULT 1
);

ALTER TABLE public.configuracion_redes_sociales ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.configuracion_redes_sociales FROM PUBLIC, anon, authenticated;

INSERT INTO public.configuracion_redes_sociales (red, url, habilitado)
VALUES
    ('facebook', NULL, FALSE),
    ('instagram', NULL, FALSE),
    ('tiktok', NULL, FALSE)
ON CONFLICT (red) DO NOTHING;

-- 3. Helper interno: validar URL oficial de red social (no expuesto como RPC)
CREATE OR REPLACE FUNCTION public._fn_validar_url_red_social(p_red TEXT, p_url TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_u TEXT;
    v_host TEXT;
BEGIN
    IF p_url IS NULL THEN
        RETURN FALSE;
    END IF;
    v_u := btrim(p_url);
    IF v_u = '' OR length(v_u) > 300 OR v_u ~ '[\x00-\x1F\x7F\s]' THEN
        RETURN FALSE;
    END IF;
    -- Solo HTTPS, sin credenciales embebidas en autoridad
    IF v_u !~ '^https://' THEN
        RETURN FALSE;
    END IF;
    v_host := lower(split_part(substring(v_u FROM 9), '/', 1));
    IF v_host = '' OR position('@' IN v_host) > 0 OR position(':' IN v_host) > 0 THEN
        RETURN FALSE;
    END IF;

    IF p_red = 'facebook' THEN
        RETURN v_host IN ('facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'fb.com', 'www.fb.com');
    ELSIF p_red = 'instagram' THEN
        RETURN v_host IN ('instagram.com', 'www.instagram.com');
    ELSIF p_red = 'tiktok' THEN
        RETURN v_host IN ('tiktok.com', 'www.tiktok.com', 'vm.tiktok.com');
    END IF;
    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public._fn_validar_url_red_social(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_validar_url_red_social(TEXT, TEXT) TO service_role;

-- 4. RPC publica acotada: registrar mensaje de contacto
CREATE OR REPLACE FUNCTION public.fn_contacto_registrar_mensaje(
    p_nombre_completo    TEXT,
    p_celular            TEXT,
    p_correo             TEXT,
    p_mensaje            TEXT,
    p_asunto             TEXT DEFAULT 'Consulta general',
    p_medio_origen       TEXT DEFAULT NULL,
    p_clave_idempotencia TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_nombre   TEXT;
    v_celular  TEXT;
    v_correo   TEXT;
    v_mensaje  TEXT;
    v_asunto   TEXT;
    v_medio    TEXT;
    v_clave    TEXT;
    v_existente RECORD;
    v_recientes INTEGER;
    v_id       UUID;
    v_creado   TIMESTAMPTZ;
BEGIN
    v_clave := NULLIF(btrim(COALESCE(p_clave_idempotencia, '')), '');
    IF v_clave IS NOT NULL THEN
        SELECT id, estado, creado_en INTO v_existente
        FROM public.mensajes_contacto
        WHERE clave_idempotencia = v_clave;
        IF FOUND THEN
            RETURN jsonb_build_object(
                'ok', TRUE,
                'mensaje_id', v_existente.id,
                'estado', v_existente.estado,
                'creado_en', v_existente.creado_en,
                'duplicado', TRUE
            );
        END IF;
    END IF;

    -- Validar nombre reutilizando helper de Etapa 4
    v_nombre := public._fn_normalizar_nombre_personal(p_nombre_completo);
    IF NOT public._fn_validar_nombre_personal(v_nombre, 3, 120) THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NOMBRE_INVALIDO', 'error', 'Ingresa un nombre completo válido (3 a 120 caracteres, solo letras y separadores legítimos).');
    END IF;

    -- Validar celular peruano a E.164 reutilizando helper de Etapa 4
    v_celular := public._fn_normalizar_celular_peruano(p_celular);
    IF v_celular IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'CELULAR_INVALIDO', 'error', 'Ingresa un celular peruano válido (+51 seguido de 9 dígitos iniciando en 9).');
    END IF;

    -- Validar correo reutilizando helper de Etapa 4
    v_correo := btrim(COALESCE(p_correo, ''));
    IF NOT public._fn_validar_correo_electronico(v_correo) THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'CORREO_INVALIDO', 'error', 'Ingresa un correo electrónico válido.');
    END IF;
    v_correo := split_part(v_correo, '@', 1) || '@' || lower(split_part(v_correo, '@', 2));

    -- Validar mensaje (10 a 1000 caracteres, sin caracteres de control)
    IF p_mensaje IS NULL OR p_mensaje ~ '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]' THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'MENSAJE_INVALIDO', 'error', 'El mensaje contiene caracteres no permitidos.');
    END IF;
    v_mensaje := btrim(p_mensaje);
    IF length(v_mensaje) < 10 OR length(v_mensaje) > 1000 THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'MENSAJE_LONGITUD', 'error', 'El mensaje debe tener entre 10 y 1000 caracteres.');
    END IF;

    v_asunto := COALESCE(NULLIF(btrim(COALESCE(p_asunto, '')), ''), 'Consulta general');
    IF length(v_asunto) > 80 THEN
        v_asunto := left(v_asunto, 80);
    END IF;
    v_medio := NULLIF(left(btrim(COALESCE(p_medio_origen, '')), 40), '');

    -- Control de frecuencia anti-spam (max 5 mensajes por celular o correo en 15 minutos)
    SELECT count(*) INTO v_recientes
    FROM public.mensajes_contacto
    WHERE creado_en >= NOW() - INTERVAL '15 minutes'
      AND (celular = v_celular OR lower(correo) = lower(v_correo));
    IF v_recientes >= 5 THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'RATE_LIMIT', 'error', 'Has enviado demasiados mensajes recientes. Intenta nuevamente en unos minutos.');
    END IF;

    INSERT INTO public.mensajes_contacto (
        nombre_completo, celular, correo, asunto, medio_origen, mensaje, estado, clave_idempotencia
    ) VALUES (
        v_nombre, v_celular, v_correo, v_asunto, v_medio, v_mensaje, 'nuevo', v_clave
    )
    RETURNING id, creado_en INTO v_id, v_creado;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'mensaje_id', v_id,
        'estado', 'nuevo',
        'creado_en', v_creado,
        'duplicado', FALSE
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_contacto_registrar_mensaje(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_contacto_registrar_mensaje(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 5. RPC administrativa: listar mensajes y contadores (solo admin)
CREATE OR REPLACE FUNCTION public.fn_contacto_listar_mensajes(
    p_estado   TEXT DEFAULT NULL,
    p_busqueda TEXT DEFAULT NULL,
    p_limite   INTEGER DEFAULT 50
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_es_admin BOOLEAN := FALSE;
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limite, 50), 1), 200);
    v_q TEXT := NULLIF(btrim(COALESCE(p_busqueda, '')), '');
    v_est TEXT := NULLIF(lower(btrim(COALESCE(p_estado, ''))), '');
    v_cont JSONB;
    v_rows JSONB;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM public.perfiles_usuarios
        WHERE id = v_uid AND rol = 'admin' AND activo = TRUE
    ) INTO v_es_admin;
    IF NOT v_es_admin THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_AUTORIZADO', 'error', 'Solo el administrador puede consultar mensajes de contacto.');
    END IF;

    SELECT jsonb_build_object(
        'nuevo', count(*) FILTER (WHERE estado = 'nuevo'),
        'leido', count(*) FILTER (WHERE estado = 'leido'),
        'atendido', count(*) FILTER (WHERE estado = 'atendido'),
        'total', count(*)
    ) INTO v_cont
    FROM public.mensajes_contacto;

    SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb) INTO v_rows
    FROM (
        SELECT
            m.id, m.nombre_completo, m.celular, m.correo, m.asunto, m.medio_origen,
            m.mensaje, m.estado, m.creado_en, m.leido_en, m.atendido_por, m.atendido_en,
            m.version_fila, p.nombre AS atendido_por_nombre
        FROM public.mensajes_contacto m
        LEFT JOIN public.perfiles_usuarios p ON p.id = m.atendido_por
        WHERE (v_est IS NULL OR m.estado = v_est)
          AND (
              v_q IS NULL
              OR m.nombre_completo ILIKE '%' || v_q || '%'
              OR m.correo ILIKE '%' || v_q || '%'
              OR m.celular ILIKE '%' || v_q || '%'
              OR m.mensaje ILIKE '%' || v_q || '%'
          )
        ORDER BY m.creado_en DESC
        LIMIT v_lim
    ) t;

    RETURN jsonb_build_object('ok', TRUE, 'contadores', v_cont, 'mensajes', v_rows);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_contacto_listar_mensajes(TEXT, TEXT, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_contacto_listar_mensajes(TEXT, TEXT, INTEGER) TO authenticated, service_role;

-- 6. RPC administrativa: actualizar estado de mensaje (solo admin, no altera contenido)
CREATE OR REPLACE FUNCTION public.fn_contacto_actualizar_estado(
    p_mensaje_id       UUID,
    p_nuevo_estado     TEXT,
    p_version_esperada INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_es_admin BOOLEAN := FALSE;
    v_dest TEXT := lower(btrim(COALESCE(p_nuevo_estado, '')));
    v_row public.mensajes_contacto%ROWTYPE;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM public.perfiles_usuarios
        WHERE id = v_uid AND rol = 'admin' AND activo = TRUE
    ) INTO v_es_admin;
    IF NOT v_es_admin THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_AUTORIZADO', 'error', 'Solo el administrador puede actualizar el estado de mensajes.');
    END IF;

    IF v_dest NOT IN ('leido', 'atendido') THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'ESTADO_INVALIDO', 'error', 'Estado destino no permitido.');
    END IF;

    SELECT * INTO v_row FROM public.mensajes_contacto WHERE id = p_mensaje_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_ENCONTRADO', 'error', 'Mensaje no encontrado.');
    END IF;

    IF p_version_esperada IS NOT NULL AND v_row.version_fila <> p_version_esperada THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'CONFLICTO_VERSION', 'error', 'El mensaje fue actualizado por otra sesión. Recarga la bandeja.');
    END IF;

    -- Idempotencia si ya esta en el estado destino
    IF v_row.estado = v_dest THEN
        RETURN jsonb_build_object('ok', TRUE, 'mensaje_id', v_row.id, 'estado', v_row.estado, 'version_fila', v_row.version_fila, 'idempotente', TRUE);
    END IF;

    -- No retroceder de atendido a leido
    IF v_row.estado = 'atendido' AND v_dest = 'leido' THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'TRANSICION_INVALIDA', 'error', 'Un mensaje atendido no puede volver a estado leído.');
    END IF;

    UPDATE public.mensajes_contacto
    SET estado = v_dest,
        leido_en = COALESCE(leido_en, NOW()),
        atendido_por = CASE WHEN v_dest = 'atendido' THEN v_uid ELSE atendido_por END,
        atendido_en = CASE WHEN v_dest = 'atendido' THEN NOW() ELSE atendido_en END,
        version_fila = version_fila + 1
    WHERE id = p_mensaje_id
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'mensaje_id', v_row.id,
        'estado', v_row.estado,
        'leido_en', v_row.leido_en,
        'atendido_por', v_row.atendido_por,
        'atendido_en', v_row.atendido_en,
        'version_fila', v_row.version_fila
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_contacto_actualizar_estado(UUID, TEXT, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_contacto_actualizar_estado(UUID, TEXT, INTEGER) TO authenticated, service_role;

-- 7. RPC publica: redes sociales habilitadas
CREATE OR REPLACE FUNCTION public.fn_redes_sociales_publicas()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rows JSONB;
BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('red', red, 'url', url) ORDER BY red), '[]'::jsonb)
    INTO v_rows
    FROM public.configuracion_redes_sociales
    WHERE habilitado = TRUE AND url IS NOT NULL;

    RETURN jsonb_build_object('ok', TRUE, 'redes', v_rows);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_redes_sociales_publicas() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_redes_sociales_publicas() TO anon, authenticated, service_role;

-- 8. RPC administrativa: listar configuracion completa de redes sociales (solo admin)
CREATE OR REPLACE FUNCTION public.fn_redes_sociales_admin_listar()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_es_admin BOOLEAN := FALSE;
    v_rows JSONB;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM public.perfiles_usuarios
        WHERE id = v_uid AND rol = 'admin' AND activo = TRUE
    ) INTO v_es_admin;
    IF NOT v_es_admin THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_AUTORIZADO', 'error', 'Solo el administrador puede consultar esta configuración.');
    END IF;

    SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb) INTO v_rows
    FROM (
        SELECT r.red, r.url, r.habilitado, r.actualizado_en, r.actualizado_por, r.version_fila, p.nombre AS actualizado_por_nombre
        FROM public.configuracion_redes_sociales r
        LEFT JOIN public.perfiles_usuarios p ON p.id = r.actualizado_por
        ORDER BY r.red
    ) t;

    RETURN jsonb_build_object('ok', TRUE, 'redes', v_rows);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_redes_sociales_admin_listar() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_redes_sociales_admin_listar() TO authenticated, service_role;

-- 9. RPC administrativa: guardar configuracion de una red social (solo admin)
CREATE OR REPLACE FUNCTION public.fn_redes_sociales_admin_guardar(
    p_red              TEXT,
    p_url              TEXT,
    p_habilitado       BOOLEAN,
    p_version_esperada INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_es_admin BOOLEAN := FALSE;
    v_red TEXT := lower(btrim(COALESCE(p_red, '')));
    v_url TEXT := NULLIF(btrim(COALESCE(p_url, '')), '');
    v_row public.configuracion_redes_sociales%ROWTYPE;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM public.perfiles_usuarios
        WHERE id = v_uid AND rol = 'admin' AND activo = TRUE
    ) INTO v_es_admin;
    IF NOT v_es_admin THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'NO_AUTORIZADO', 'error', 'Solo el administrador puede modificar redes sociales.');
    END IF;

    IF v_red NOT IN ('facebook', 'instagram', 'tiktok') THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'RED_INVALIDA', 'error', 'Red social no soportada.');
    END IF;

    IF p_habilitado AND v_url IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'URL_REQUERIDA', 'error', 'Debes ingresar una URL HTTPS oficial para habilitar esta red social.');
    END IF;

    IF v_url IS NOT NULL AND NOT public._fn_validar_url_red_social(v_red, v_url) THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'URL_INVALIDA', 'error', 'La URL debe ser HTTPS y pertenecer al dominio oficial de ' || v_red || '.');
    END IF;

    SELECT * INTO v_row FROM public.configuracion_redes_sociales WHERE red = v_red FOR UPDATE;
    IF p_version_esperada IS NOT NULL AND v_row.version_fila <> p_version_esperada THEN
        RETURN jsonb_build_object('ok', FALSE, 'codigo', 'CONFLICTO_VERSION', 'error', 'Conflicto de versión. Recarga la configuración antes de guardar.');
    END IF;

    UPDATE public.configuracion_redes_sociales
    SET url = v_url,
        habilitado = COALESCE(p_habilitado, FALSE),
        actualizado_en = NOW(),
        actualizado_por = v_uid,
        version_fila = version_fila + 1
    WHERE red = v_red
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'red', v_row.red,
        'url', v_row.url,
        'habilitado', v_row.habilitado,
        'actualizado_en', v_row.actualizado_en,
        'version_fila', v_row.version_fila
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_redes_sociales_admin_guardar(TEXT, TEXT, BOOLEAN, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_redes_sociales_admin_guardar(TEXT, TEXT, BOOLEAN, INTEGER) TO authenticated, service_role;

COMMIT;
