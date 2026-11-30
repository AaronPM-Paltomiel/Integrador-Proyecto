BEGIN;
-- 1. AMPLIAR LOS ROLES PERMITIDOS

ALTER TABLE public.perfiles_usuarios
DROP CONSTRAINT IF EXISTS perfiles_usuarios_rol_check;

ALTER TABLE public.perfiles_usuarios
ADD CONSTRAINT perfiles_usuarios_rol_check
CHECK (
    rol IN (
        'admin',
        'supervisor',
        'cajero',
        'cocina',
        'cliente'
    )
);

-- 2. AGREGAR COLUMNA TURNO

ALTER TABLE public.perfiles_usuarios
ADD COLUMN IF NOT EXISTS turno VARCHAR(10)
DEFAULT 'manana';

-- Comprobar si ya existe el constraint del turno.
-- Esto evita crear dos veces la misma restriccion.

DO $$
BEGIN

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid =
            'public.perfiles_usuarios'::regclass
          AND conname =
            'perfiles_usuarios_turno_check'
    ) THEN

        ALTER TABLE public.perfiles_usuarios
        ADD CONSTRAINT perfiles_usuarios_turno_check
        CHECK (
            turno IN (
                'manana',
                'tarde',
                'noche'
            )
        );

    END IF;

END;
$$;

-- 3. AGREGAR ESTADO ACTIVO

ALTER TABLE public.perfiles_usuarios
ADD COLUMN IF NOT EXISTS activo BOOLEAN
NOT NULL DEFAULT TRUE;

-- 4. AGREGAR CLAVE DE IDEMPOTENCIA

ALTER TABLE public.ventas
ADD COLUMN IF NOT EXISTS clave_idempotencia
VARCHAR(64);

-- Crear UNIQUE solo si aun no existe.

DO $$
BEGIN

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'public.ventas'::regclass
          AND conname =
            'ventas_clave_idempotencia_unique'
    ) THEN

        ALTER TABLE public.ventas
        ADD CONSTRAINT ventas_clave_idempotencia_unique
        UNIQUE (clave_idempotencia);

    END IF;

END;
$$;

-- 5. FUNCION: OBTENER ROL DEL USUARIO

CREATE OR REPLACE FUNCTION public.fn_obtener_rol()
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rol TEXT;
BEGIN

    IF auth.uid() IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT rol
    INTO v_rol
    FROM public.perfiles_usuarios
    WHERE id = auth.uid()
      AND activo = TRUE;

    RETURN v_rol;

END;
$$;

REVOKE ALL
ON FUNCTION public.fn_obtener_rol()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_obtener_rol()
TO authenticated;

-- 6. FUNCION: VERIFICAR ADMINISTRADOR

CREATE OR REPLACE FUNCTION public.fn_es_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN

    RETURN COALESCE(
        public.fn_obtener_rol() = 'admin',
        FALSE
    );

END;
$$;

REVOKE ALL
ON FUNCTION public.fn_es_admin()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_es_admin()
TO authenticated;

-- 7. FUNCION: VERIFICAR SUPERVISOR

CREATE OR REPLACE FUNCTION public.fn_es_supervisor()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN

    RETURN COALESCE(
        public.fn_obtener_rol()
            IN ('admin', 'supervisor'),
        FALSE
    );

END;
$$;

REVOKE ALL
ON FUNCTION public.fn_es_supervisor()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_es_supervisor()
TO authenticated;

-- 8. FUNCION: VERIFICAR CAJERO

CREATE OR REPLACE FUNCTION public.fn_es_cajero()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN

    RETURN COALESCE(
        public.fn_obtener_rol()
            IN ('admin', 'supervisor', 'cajero'),
        FALSE
    );

END;
$$;

REVOKE ALL
ON FUNCTION public.fn_es_cajero()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_es_cajero()
TO authenticated;

-- 9. FUNCION: VERIFICAR COCINA

CREATE OR REPLACE FUNCTION public.fn_es_cocina()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN

    RETURN COALESCE(
        public.fn_obtener_rol() = 'cocina',
        FALSE
    );

END;
$$;

REVOKE ALL
ON FUNCTION public.fn_es_cocina()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_es_cocina()
TO authenticated;

-- 10. FUNCION: VERIFICAR PERSONAL ACTIVO

CREATE OR REPLACE FUNCTION public.fn_es_personal_activo()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN

    RETURN COALESCE(
        public.fn_obtener_rol()
            IN (
                'admin',
                'supervisor',
                'cajero',
                'cocina'
            ),
        FALSE
    );

END;
$$;

REVOKE ALL
ON FUNCTION public.fn_es_personal_activo()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_es_personal_activo()
TO authenticated;

-- 11. FUNCION: PROTEGER CAMBIOS DE ROL

CREATE OR REPLACE FUNCTION
public.fn_proteger_cambio_rol()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN

    -- Si un usuario autenticado intenta
    -- modificar su propio perfil:

    IF auth.uid() IS NOT NULL
       AND NEW.id = auth.uid() THEN

        -- Impedir cambio de rol propio.

        IF OLD.rol IS DISTINCT FROM NEW.rol THEN

            RAISE EXCEPTION
                'No puedes modificar tu propio rol';

        END IF;

        -- Impedir modificar el estado activo propio.

        IF OLD.activo IS DISTINCT FROM NEW.activo THEN

            RAISE EXCEPTION
                'No puedes modificar tu propio estado de activacion';

        END IF;

    END IF;

    RETURN NEW;

END;
$$;

-- Evitar ejecucion directa de la funcion trigger.

REVOKE ALL
ON FUNCTION public.fn_proteger_cambio_rol()
FROM PUBLIC, anon, authenticated;

-- 12. CREAR TRIGGER DE PROTECCION

DROP TRIGGER IF EXISTS trg_proteger_cambio_rol
ON public.perfiles_usuarios;

CREATE TRIGGER trg_proteger_cambio_rol
BEFORE UPDATE
ON public.perfiles_usuarios
FOR EACH ROW
EXECUTE FUNCTION public.fn_proteger_cambio_rol();

COMMIT;
