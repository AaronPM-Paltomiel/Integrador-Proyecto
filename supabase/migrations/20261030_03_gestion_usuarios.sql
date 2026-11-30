BEGIN;

-- 1. ASIGNAR O MODIFICAR ROL DE USUARIO

CREATE OR REPLACE FUNCTION public.fn_asignar_rol_usuario(
    p_usuario_id UUID,
    p_nuevo_rol TEXT,
    p_nombre TEXT DEFAULT NULL,
    p_turno TEXT DEFAULT 'manana'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_admin_activos INTEGER;
BEGIN
-- Solo administradores activos
    IF NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object(
            'error',
            'Solo el administrador puede asignar roles'
        );
    END IF;

-- Impedir que un administrador cambie su propio rol
IF p_usuario_id = auth.uid()
   AND EXISTS (
       SELECT 1
       FROM public.perfiles_usuarios
       WHERE id = p_usuario_id
         AND rol IS DISTINCT FROM p_nuevo_rol
   ) THEN

    RETURN jsonb_build_object(
        'error',
        'No puedes modificar tu propio rol'
    );
END IF;


-- Comprobar existencia en Supabase Auth
    IF NOT EXISTS (
        SELECT 1
        FROM auth.users
        WHERE id = p_usuario_id
    ) THEN
        RETURN jsonb_build_object(
            'error',
            'El usuario no existe en Supabase Auth'
        );
    END IF;

-- Validar rol
    IF p_nuevo_rol IS NULL
       OR p_nuevo_rol NOT IN (
           'admin',
           'supervisor',
           'cajero',
           'cocina',
           'cliente'
       ) THEN
        RETURN jsonb_build_object(
            'error', 'Rol invalido'
        );
    END IF;

-- Validar turno
    IF p_turno IS NULL
       OR p_turno NOT IN (
           'manana',
           'tarde',
           'noche'
       ) THEN
        RETURN jsonb_build_object(
            'error', 'Turno invalido'
        );
    END IF;

-- Proteger al ultimo administrador activo
    IF p_nuevo_rol != 'admin'
       AND EXISTS (
           SELECT 1
           FROM public.perfiles_usuarios
           WHERE id = p_usuario_id
             AND rol = 'admin'
             AND activo = TRUE
       ) THEN

        PERFORM id
        FROM public.perfiles_usuarios
        WHERE rol = 'admin'
          AND activo = TRUE
        FOR UPDATE;

        SELECT COUNT(*)
        INTO v_admin_activos
        FROM public.perfiles_usuarios
        WHERE rol = 'admin'
          AND activo = TRUE;

        IF v_admin_activos <= 1 THEN
            RETURN jsonb_build_object(
                'error',
                'No se puede degradar al unico administrador activo'
            );
        END IF;
    END IF;

-- Insertar perfil o actualizar uno existente
    INSERT INTO public.perfiles_usuarios (
        id,
        rol,
        nombre,
        turno,
        activo
    )
    VALUES (
        p_usuario_id,
        p_nuevo_rol,
        TRIM(COALESCE(p_nombre, '')),
        p_turno,
        TRUE
    )
    ON CONFLICT (id) DO UPDATE
    SET
        rol = EXCLUDED.rol,
        nombre = COALESCE(
            NULLIF(TRIM(EXCLUDED.nombre), ''),
            perfiles_usuarios.nombre
        ),
        turno = EXCLUDED.turno,
        activo = TRUE,
        actualizado_en = NOW();

    RETURN jsonb_build_object(
        'exito', TRUE,
        'usuario_id', p_usuario_id,
        'rol', p_nuevo_rol,
        'turno', p_turno
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
        'error',
        'No se pudo asignar el rol'
    );
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_asignar_rol_usuario(
    UUID, TEXT, TEXT, TEXT
)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_asignar_rol_usuario(
    UUID, TEXT, TEXT, TEXT
)
TO authenticated;

-- 2. DESACTIVAR USUARIO

CREATE OR REPLACE FUNCTION public.fn_desactivar_usuario(
    p_usuario_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_admin_activos INTEGER;
BEGIN
    IF NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object(
            'error',
            'Solo el administrador puede desactivar usuarios'
        );
    END IF;

-- Impedir la desactivacion propia
    IF p_usuario_id = auth.uid() THEN
        RETURN jsonb_build_object(
            'error',
            'No puedes desactivar tu propia cuenta'
        );
    END IF;

-- Proteger al ultimo administrador
    IF EXISTS (
        SELECT 1
        FROM public.perfiles_usuarios
        WHERE id = p_usuario_id
          AND rol = 'admin'
          AND activo = TRUE
    ) THEN

        PERFORM id
        FROM public.perfiles_usuarios
        WHERE rol = 'admin'
          AND activo = TRUE
        FOR UPDATE;

        SELECT COUNT(*)
        INTO v_admin_activos
        FROM public.perfiles_usuarios
        WHERE rol = 'admin'
          AND activo = TRUE;

        IF v_admin_activos <= 1 THEN
            RETURN jsonb_build_object(
                'error',
                'No se puede desactivar al unico administrador activo'
            );
        END IF;
    END IF;

-- Desactivacion logica
    UPDATE public.perfiles_usuarios
    SET
        activo = FALSE,
        actualizado_en = NOW()
    WHERE id = p_usuario_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'error',
            'Usuario no encontrado'
        );
    END IF;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'usuario_id', p_usuario_id
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
        'error',
        'No se pudo desactivar el usuario'
    );
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_desactivar_usuario(UUID)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_desactivar_usuario(UUID)
TO authenticated;

-- 3. LISTAR PERSONAL

CREATE OR REPLACE FUNCTION public.fn_listar_personal()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_resultado JSONB;
BEGIN
    IF NOT public.fn_es_supervisor() THEN
        RETURN jsonb_build_object(
            'error',
            'Se requiere rol supervisor o administrador'
        );
    END IF;

    SELECT jsonb_agg(
        jsonb_build_object(
            'id', p.id,
            'nombre', COALESCE(p.nombre, '(sin nombre)'),
            'rol', p.rol,
            'turno', p.turno,
            'activo', p.activo,
            'creado_en', p.creado_en
        )
        ORDER BY p.rol, p.nombre
    )
    INTO v_resultado
    FROM public.perfiles_usuarios p
    
WHERE p.rol IN (
    'admin',
    'supervisor',
    'cajero',
    'cocina'
)
AND (
    public.fn_es_admin()
    OR p.rol IN ('cajero', 'cocina')
);


    RETURN jsonb_build_object(
        'data',
        COALESCE(v_resultado, '[]'::JSONB)
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
        'error',
        'No se pudo listar el personal'
    );
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_listar_personal()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_listar_personal()
TO authenticated;

-- 4. CONSULTAR MI PERFIL

CREATE OR REPLACE FUNCTION public.fn_mi_perfil()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_perfil RECORD;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN jsonb_build_object(
            'error', 'No autenticado'
        );
    END IF;

    SELECT
        id,
        nombre,
        rol,
        turno,
        activo,
        creado_en
    INTO v_perfil
    FROM public.perfiles_usuarios
    WHERE id = auth.uid();

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'error', 'Perfil no encontrado'
        );
    END IF;

    IF v_perfil.activo = FALSE THEN
        RETURN jsonb_build_object(
            'error', 'Usuario inactivo'
        );
    END IF;

    RETURN jsonb_build_object(
        'id', v_perfil.id,
        'nombre', COALESCE(v_perfil.nombre, ''),
        'rol', v_perfil.rol,
        'turno', COALESCE(v_perfil.turno, 'manana'),
        'activo', v_perfil.activo
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
        'error',
        'No se pudo consultar el perfil'
    );
END;
$$;

REVOKE ALL
ON FUNCTION public.fn_mi_perfil()
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.fn_mi_perfil()
TO authenticated;

COMMIT;