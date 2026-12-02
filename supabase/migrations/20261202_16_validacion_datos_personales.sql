-- =============================================================================
-- D'Monster — Migracion 16: Validacion integral de datos personales (Etapa 4)
--
-- Alcance:
-- 1. Helpers internos (NO expuestos como RPC publicas) para:
--    - Normalizacion y validacion de nombres personales (Unicode, tildes, ñ,
--      dieresis, nombres compuestos, guiones y apostrofos legitimos).
--    - Normalizacion y validacion de celulares peruanos a E.164 (+519XXXXXXXX).
--    - Validacion razonable de correos electronicos (permite +, ., _, -).
-- 2. Triggers de transicion segura (BEFORE INSERT OR UPDATE) en:
--    - public.pedidos (cliente_nombre, cliente_telefono)
--    - public.perfiles_usuarios (nombre)
--    Preservan 100% de registros historicos cuando se actualizan otros campos
--    (como estado de pedido), y exigen formato valido en nuevos registros o al
--    modificar especificamente el campo personal.
-- =============================================================================

BEGIN;

-- 1. Helper interno: normalizar nombre personal
CREATE OR REPLACE FUNCTION public._fn_normalizar_nombre_personal(p_valor TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
    IF p_valor IS NULL THEN
        RETURN '';
    END IF;
    RETURN regexp_replace(btrim(p_valor), '\s+', ' ', 'g');
END;
$$;

REVOKE ALL ON FUNCTION public._fn_normalizar_nombre_personal(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_normalizar_nombre_personal(TEXT) TO service_role;

-- 2. Helper interno: validar nombre personal (equivalente a js/validaciones-service.js)
CREATE OR REPLACE FUNCTION public._fn_validar_nombre_personal(
    p_valor TEXT,
    p_min_len INTEGER DEFAULT 2,
    p_max_len INTEGER DEFAULT 120
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_norm TEXT;
BEGIN
    IF p_valor IS NULL THEN
        RETURN FALSE;
    END IF;

    -- Rechazar caracteres de control
    IF p_valor ~ '[\x00-\x1F\x7F]' THEN
        RETURN FALSE;
    END IF;

    v_norm := public._fn_normalizar_nombre_personal(p_valor);

    IF length(v_norm) < p_min_len OR length(v_norm) > p_max_len THEN
        RETURN FALSE;
    END IF;

    -- Rechazar digitos
    IF v_norm ~ '[0-9]' THEN
        RETURN FALSE;
    END IF;

    -- Rechazar guiones o apostrofos repetidos
    IF v_norm ~ '[''’-]{2,}' THEN
        RETURN FALSE;
    END IF;

    -- Solo letras Unicode ([[:alpha:]]), espacios internos simples y guion/apostrofo entre letras
    RETURN v_norm ~ '^[[:alpha:]]+([''’-][[:alpha:]]+)*( [[:alpha:]]+([''’-][[:alpha:]]+)*)*$';
END;
$$;

REVOKE ALL ON FUNCTION public._fn_validar_nombre_personal(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_validar_nombre_personal(TEXT, INTEGER, INTEGER) TO service_role;

-- 3. Helper interno: normalizar y validar celular peruano a E.164 (+519XXXXXXXX)
CREATE OR REPLACE FUNCTION public._fn_normalizar_celular_peruano(p_valor TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_limpio TEXT;
    v_sin_sep TEXT;
    v_local TEXT;
BEGIN
    IF p_valor IS NULL OR p_valor ~ '[\x00-\x1F\x7F]' THEN
        RETURN NULL;
    END IF;

    v_limpio := btrim(p_valor);
    IF v_limpio = '' THEN
        RETURN NULL;
    END IF;

    -- Solo digitos, +, espacios y guiones
    IF v_limpio ~ '[^0-9+\s-]' THEN
        RETURN NULL;
    END IF;

    v_sin_sep := regexp_replace(v_limpio, '[\s-]+', '', 'g');

    -- Rechazar '+' fuera del inicio o multiples '+'
    IF length(v_sin_sep) - length(replace(v_sin_sep, '+', '')) > 1 THEN
        RETURN NULL;
    END IF;
    IF position('+' IN v_sin_sep) > 1 THEN
        RETURN NULL;
    END IF;

    IF left(v_sin_sep, 1) = '+' THEN
        IF left(v_sin_sep, 3) <> '+51' THEN
            RETURN NULL;
        END IF;
        v_local := substring(v_sin_sep FROM 4);
    ELSIF length(v_sin_sep) = 11 AND left(v_sin_sep, 2) = '51' THEN
        v_local := substring(v_sin_sep FROM 3);
    ELSE
        v_local := v_sin_sep;
    END IF;

    IF v_local !~ '^9[0-9]{8}$' THEN
        RETURN NULL;
    END IF;

    RETURN '+51' || v_local;
END;
$$;

REVOKE ALL ON FUNCTION public._fn_normalizar_celular_peruano(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_normalizar_celular_peruano(TEXT) TO service_role;

-- 4. Helper interno: validar correo electronico razonable (reutilizable en Etapas 5 y 6)
CREATE OR REPLACE FUNCTION public._fn_validar_correo_electronico(p_valor TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_norm TEXT;
    v_pos INTEGER;
    v_local TEXT;
    v_dom TEXT;
BEGIN
    IF p_valor IS NULL OR p_valor ~ '[\x00-\x1F\x7F]' THEN
        RETURN FALSE;
    END IF;

    v_norm := btrim(p_valor);
    IF v_norm = '' OR length(v_norm) > 254 OR v_norm ~ '\s' THEN
        RETURN FALSE;
    END IF;

    -- Exactamente un '@'
    IF length(v_norm) - length(replace(v_norm, '@', '')) <> 1 THEN
        RETURN FALSE;
    END IF;

    v_pos := position('@' IN v_norm);
    v_local := left(v_norm, v_pos - 1);
    v_dom := substring(v_norm FROM v_pos + 1);

    IF length(v_local) < 1 OR length(v_local) > 64 THEN
        RETURN FALSE;
    END IF;
    IF left(v_local, 1) = '.' OR right(v_local, 1) = '.' OR position('..' IN v_local) > 0 THEN
        RETURN FALSE;
    END IF;
    IF v_local !~ '^[A-Za-z0-9.!#$%&''*+/=?^_`{|}~-]+$' THEN
        RETURN FALSE;
    END IF;

    IF v_dom !~ '^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$' THEN
        RETURN FALSE;
    END IF;

    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public._fn_validar_correo_electronico(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._fn_validar_correo_electronico(TEXT) TO service_role;

-- 5. Trigger de transicion segura en public.pedidos
CREATE OR REPLACE FUNCTION public._trg_pedidos_validar_datos_personales()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tel_e164 TEXT;
BEGIN
    IF TG_OP = 'INSERT' OR NEW.cliente_nombre IS DISTINCT FROM OLD.cliente_nombre THEN
        NEW.cliente_nombre := public._fn_normalizar_nombre_personal(NEW.cliente_nombre);
        IF NOT public._fn_validar_nombre_personal(NEW.cliente_nombre, 3, 120) THEN
            RAISE EXCEPTION USING
                ERRCODE = 'DM400',
                MESSAGE = 'El nombre completo del cliente solo admite letras, espacios, tildes, ñ, guiones o apóstrofos válidos (3 a 120 caracteres).';
        END IF;
    END IF;

    IF TG_OP = 'INSERT' OR NEW.cliente_telefono IS DISTINCT FROM OLD.cliente_telefono THEN
        v_tel_e164 := public._fn_normalizar_celular_peruano(NEW.cliente_telefono);
        IF v_tel_e164 IS NULL THEN
            RAISE EXCEPTION USING
                ERRCODE = 'DM400',
                MESSAGE = 'El celular del cliente debe ser un número peruano válido (+51 seguido de 9 dígitos iniciando en 9).';
        END IF;
        NEW.cliente_telefono := v_tel_e164;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._trg_pedidos_validar_datos_personales() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._trg_pedidos_validar_datos_personales() TO service_role;

DROP TRIGGER IF EXISTS trg_pedidos_validar_datos_personales ON public.pedidos;
CREATE TRIGGER trg_pedidos_validar_datos_personales
BEFORE INSERT OR UPDATE ON public.pedidos
FOR EACH ROW
EXECUTE FUNCTION public._trg_pedidos_validar_datos_personales();

-- 6. Trigger de transicion segura en public.perfiles_usuarios
CREATE OR REPLACE FUNCTION public._trg_perfiles_usuarios_validar_datos_personales()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF TG_OP = 'INSERT' OR NEW.nombre IS DISTINCT FROM OLD.nombre THEN
        NEW.nombre := public._fn_normalizar_nombre_personal(NEW.nombre);
        IF NOT public._fn_validar_nombre_personal(NEW.nombre, 2, 100) THEN
            RAISE EXCEPTION USING
                ERRCODE = 'DM400',
                MESSAGE = 'El nombre del perfil solo admite letras, espacios, tildes, ñ, guiones o apóstrofos válidos (2 a 100 caracteres).';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._trg_perfiles_usuarios_validar_datos_personales() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._trg_perfiles_usuarios_validar_datos_personales() TO service_role;

DROP TRIGGER IF EXISTS trg_perfiles_usuarios_validar_datos_personales ON public.perfiles_usuarios;
CREATE TRIGGER trg_perfiles_usuarios_validar_datos_personales
BEFORE INSERT OR UPDATE ON public.perfiles_usuarios
FOR EACH ROW
EXECUTE FUNCTION public._trg_perfiles_usuarios_validar_datos_personales();

COMMIT;
