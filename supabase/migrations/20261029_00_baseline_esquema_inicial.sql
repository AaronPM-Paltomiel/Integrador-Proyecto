-- =============================================================================
-- D'Monster - Baseline Inicial para Reconstruccion Local desde Cero
-- USO EXCLUSIVO EN ENTORNOS LOCALES / EFIMEROS (NO aplicar sobre produccion).
-- Consolida el esquema fundacional de supabase/sql/01..04 previo a 20261030_00.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. ESQUEMA BASE (equivalente a supabase/sql/01_esquema.sql)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.categorias (
    id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    slug           VARCHAR(50)  NOT NULL UNIQUE,
    nombre         VARCHAR(100) NOT NULL,
    orden          INTEGER      NOT NULL DEFAULT 0,
    activo         BOOLEAN      NOT NULL DEFAULT TRUE,
    creado_en      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    actualizado_en TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
COMMENT ON TABLE public.categorias IS 'Categorias de la carta del restaurante D''Monster';

CREATE TABLE IF NOT EXISTS public.productos (
    id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    categoria_id    UUID         NOT NULL REFERENCES public.categorias(id) ON DELETE RESTRICT,
    nombre          VARCHAR(150) NOT NULL,
    descripcion     TEXT,
    imagen          VARCHAR(255),
    precio_base     NUMERIC(8,2) NOT NULL CHECK (precio_base >= 0),
    tiene_variantes BOOLEAN      NOT NULL DEFAULT FALSE,
    disponible      BOOLEAN      NOT NULL DEFAULT TRUE,
    orden           INTEGER      NOT NULL DEFAULT 0,
    creado_en       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    actualizado_en  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT productos_nombre_categoria_unique UNIQUE (nombre, categoria_id)
);
COMMENT ON TABLE public.productos IS 'Catalogo de productos del restaurante';

CREATE TABLE IF NOT EXISTS public.variantes_producto (
    id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    producto_id UUID         NOT NULL REFERENCES public.productos(id) ON DELETE CASCADE,
    nombre      VARCHAR(100) NOT NULL,
    valor       VARCHAR(50)  NOT NULL,
    precio      NUMERIC(8,2) NOT NULL CHECK (precio >= 0),
    orden       INTEGER      NOT NULL DEFAULT 0,
    activo      BOOLEAN      NOT NULL DEFAULT TRUE,
    creado_en   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT variantes_producto_unique UNIQUE (producto_id, valor)
);
COMMENT ON TABLE public.variantes_producto IS 'Variantes de tamano/porcion de un producto';

CREATE TABLE IF NOT EXISTS public.pedidos (
    id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    numero_pedido     VARCHAR(10) NOT NULL UNIQUE,
    cliente_nombre    VARCHAR(150) NOT NULL,
    cliente_telefono  VARCHAR(20)  NOT NULL,
    cliente_distrito  VARCHAR(100) NOT NULL,
    cliente_direccion TEXT        NOT NULL,
    forma_pago        VARCHAR(30)  NOT NULL DEFAULT 'efectivo'
                        CHECK (forma_pago IN ('yape', 'plin', 'efectivo')),
    notas             TEXT,
    total             NUMERIC(10,2) NOT NULL CHECK (total >= 0),
    estado            VARCHAR(20)  NOT NULL DEFAULT 'Pendiente'
                        CHECK (estado IN ('Pendiente', 'Despachado', 'No concretado')),
    creado_en         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    fecha_resolucion  TIMESTAMPTZ,
    resuelto_por      UUID        REFERENCES auth.users(id) ON DELETE SET NULL
);
COMMENT ON TABLE public.pedidos IS 'Pedidos delivery realizados por clientes desde la web publica';

CREATE TABLE IF NOT EXISTS public.detalle_pedidos (
    id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    pedido_id       UUID         NOT NULL REFERENCES public.pedidos(id) ON DELETE CASCADE,
    producto_id     UUID         REFERENCES public.productos(id) ON DELETE SET NULL,
    nombre_producto VARCHAR(200) NOT NULL,
    variante        VARCHAR(100),
    cantidad        INTEGER      NOT NULL CHECK (cantidad > 0),
    precio_unitario NUMERIC(8,2) NOT NULL CHECK (precio_unitario >= 0),
    subtotal        NUMERIC(10,2) NOT NULL CHECK (subtotal >= 0),
    creado_en       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
COMMENT ON TABLE public.detalle_pedidos IS 'Productos y cantidades de cada pedido delivery';

CREATE TABLE IF NOT EXISTS public.ventas (
    id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    pedido_origen  UUID         REFERENCES public.pedidos(id) ON DELETE SET NULL,
    origen         VARCHAR(50)  NOT NULL DEFAULT 'Para Llevar'
                    CHECK (origen IN (
                        'Para Llevar', 'Delivery / Pedido',
                        'Mesa 1','Mesa 2','Mesa 3','Mesa 4','Mesa 5',
                        'Mesa 6','Mesa 7','Mesa 8','Mesa 9','Mesa 10'
                    )),
    total          NUMERIC(10,2) NOT NULL CHECK (total >= 0),
    fecha          DATE         NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima')::DATE,
    hora           TIME         NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima')::TIME,
    registrado_por UUID         REFERENCES auth.users(id) ON DELETE SET NULL,
    creado_en      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT ventas_pedido_origen_unique UNIQUE (pedido_origen)
);
COMMENT ON TABLE public.ventas IS 'Ventas cerradas: POS presencial o delivery despachado';

CREATE TABLE IF NOT EXISTS public.detalle_ventas (
    id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    venta_id        UUID         NOT NULL REFERENCES public.ventas(id) ON DELETE CASCADE,
    producto_id     UUID         REFERENCES public.productos(id) ON DELETE SET NULL,
    nombre_producto VARCHAR(200) NOT NULL,
    variante        VARCHAR(100),
    cantidad        INTEGER      NOT NULL CHECK (cantidad > 0),
    precio_unitario NUMERIC(8,2) NOT NULL CHECK (precio_unitario >= 0),
    subtotal        NUMERIC(10,2) NOT NULL CHECK (subtotal >= 0),
    creado_en       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
COMMENT ON TABLE public.detalle_ventas IS 'Detalle de cada transaccion de venta';

CREATE TABLE IF NOT EXISTS public.perfiles_usuarios (
    id             UUID        PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    rol            VARCHAR(20) NOT NULL DEFAULT 'cliente'
                    CHECK (rol IN ('admin', 'cliente')),
    nombre         VARCHAR(150),
    creado_en      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
COMMENT ON TABLE public.perfiles_usuarios IS 'Perfil extendido con rol para usuarios de Supabase Auth';

CREATE SEQUENCE IF NOT EXISTS public.seq_numero_pedido
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE OR REPLACE FUNCTION public.fn_set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.actualizado_en = NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_categorias_updated_at ON public.categorias;
CREATE TRIGGER trg_categorias_updated_at
    BEFORE UPDATE ON public.categorias
    FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_productos_updated_at ON public.productos;
CREATE TRIGGER trg_productos_updated_at
    BEFORE UPDATE ON public.productos
    FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_perfiles_updated_at ON public.perfiles_usuarios;
CREATE TRIGGER trg_perfiles_updated_at
    BEFORE UPDATE ON public.perfiles_usuarios
    FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

-- -----------------------------------------------------------------------------
-- 2. SEGURIDAD BASE, PERMISOS Y RLS (equivalente a supabase/sql/02_seguridad_rls.sql)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fn_es_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rol TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;

    SELECT rol INTO v_rol
    FROM public.perfiles_usuarios
    WHERE id = auth.uid();

    RETURN COALESCE(v_rol = 'admin', FALSE);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_es_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_es_admin() FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_es_admin() TO authenticated;

GRANT USAGE ON SCHEMA public TO anon, authenticated;

GRANT SELECT ON
    public.categorias,
    public.productos,
    public.variantes_producto
TO anon, authenticated;

GRANT INSERT, UPDATE, DELETE ON
    public.categorias,
    public.productos,
    public.variantes_producto
TO authenticated;

REVOKE INSERT, UPDATE, DELETE ON
    public.categorias,
    public.productos,
    public.variantes_producto
FROM anon;

REVOKE ALL ON
    public.pedidos,
    public.detalle_pedidos
FROM anon;

GRANT SELECT, UPDATE ON public.pedidos TO authenticated;
GRANT SELECT ON public.detalle_pedidos TO authenticated;

REVOKE ALL ON
    public.ventas,
    public.detalle_ventas
FROM anon;

GRANT SELECT, INSERT ON
    public.ventas,
    public.detalle_ventas
TO authenticated;

REVOKE ALL ON public.perfiles_usuarios FROM anon;
GRANT SELECT ON public.perfiles_usuarios TO authenticated;
REVOKE UPDATE ON public.perfiles_usuarios FROM authenticated;

REVOKE ALL ON SEQUENCE public.seq_numero_pedido
FROM PUBLIC, anon, authenticated;

ALTER TABLE public.categorias         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.productos          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.variantes_producto ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pedidos            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.detalle_pedidos    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ventas             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.detalle_ventas     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.perfiles_usuarios  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "categorias_lectura_publica" ON public.categorias;
CREATE POLICY "categorias_lectura_publica"
ON public.categorias FOR SELECT TO anon, authenticated
USING (activo = TRUE);

DROP POLICY IF EXISTS "categorias_lectura_admin" ON public.categorias;
CREATE POLICY "categorias_lectura_admin"
ON public.categorias FOR SELECT TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "categorias_escritura_admin" ON public.categorias;
CREATE POLICY "categorias_escritura_admin"
ON public.categorias FOR INSERT TO authenticated
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "categorias_actualizacion_admin" ON public.categorias;
CREATE POLICY "categorias_actualizacion_admin"
ON public.categorias FOR UPDATE TO authenticated
USING (public.fn_es_admin()) WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "categorias_eliminacion_admin" ON public.categorias;
CREATE POLICY "categorias_eliminacion_admin"
ON public.categorias FOR DELETE TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "productos_lectura_publica" ON public.productos;
CREATE POLICY "productos_lectura_publica"
ON public.productos FOR SELECT TO anon, authenticated
USING (disponible = TRUE);

DROP POLICY IF EXISTS "productos_lectura_admin" ON public.productos;
CREATE POLICY "productos_lectura_admin"
ON public.productos FOR SELECT TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "productos_insercion_admin" ON public.productos;
CREATE POLICY "productos_insercion_admin"
ON public.productos FOR INSERT TO authenticated
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "productos_actualizacion_admin" ON public.productos;
CREATE POLICY "productos_actualizacion_admin"
ON public.productos FOR UPDATE TO authenticated
USING (public.fn_es_admin()) WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "productos_eliminacion_admin" ON public.productos;
CREATE POLICY "productos_eliminacion_admin"
ON public.productos FOR DELETE TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "variantes_lectura_publica" ON public.variantes_producto;
CREATE POLICY "variantes_lectura_publica"
ON public.variantes_producto FOR SELECT TO anon, authenticated
USING (activo = TRUE);

DROP POLICY IF EXISTS "variantes_lectura_admin" ON public.variantes_producto;
CREATE POLICY "variantes_lectura_admin"
ON public.variantes_producto FOR SELECT TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "variantes_escritura_admin" ON public.variantes_producto;
CREATE POLICY "variantes_escritura_admin"
ON public.variantes_producto FOR INSERT TO authenticated
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "variantes_actualizacion_admin" ON public.variantes_producto;
CREATE POLICY "variantes_actualizacion_admin"
ON public.variantes_producto FOR UPDATE TO authenticated
USING (public.fn_es_admin()) WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "variantes_eliminacion_admin" ON public.variantes_producto;
CREATE POLICY "variantes_eliminacion_admin"
ON public.variantes_producto FOR DELETE TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "pedidos_lectura_admin" ON public.pedidos;
CREATE POLICY "pedidos_lectura_admin"
ON public.pedidos FOR SELECT TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "pedidos_actualizacion_admin" ON public.pedidos;
CREATE POLICY "pedidos_actualizacion_admin"
ON public.pedidos FOR UPDATE TO authenticated
USING (public.fn_es_admin()) WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "detalle_pedidos_lectura_admin" ON public.detalle_pedidos;
CREATE POLICY "detalle_pedidos_lectura_admin"
ON public.detalle_pedidos FOR SELECT TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "ventas_lectura_admin" ON public.ventas;
CREATE POLICY "ventas_lectura_admin"
ON public.ventas FOR SELECT TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "ventas_insercion_admin" ON public.ventas;
CREATE POLICY "ventas_insercion_admin"
ON public.ventas FOR INSERT TO authenticated
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "detalle_ventas_lectura_admin" ON public.detalle_ventas;
CREATE POLICY "detalle_ventas_lectura_admin"
ON public.detalle_ventas FOR SELECT TO authenticated
USING (public.fn_es_admin());

DROP POLICY IF EXISTS "detalle_ventas_insercion_admin" ON public.detalle_ventas;
CREATE POLICY "detalle_ventas_insercion_admin"
ON public.detalle_ventas FOR INSERT TO authenticated
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "perfiles_ver_propio" ON public.perfiles_usuarios;
CREATE POLICY "perfiles_ver_propio"
ON public.perfiles_usuarios FOR SELECT TO authenticated
USING (id = auth.uid());

DROP POLICY IF EXISTS "perfiles_lectura_admin" ON public.perfiles_usuarios;
CREATE POLICY "perfiles_lectura_admin"
ON public.perfiles_usuarios FOR SELECT TO authenticated
USING (public.fn_es_admin());

-- -----------------------------------------------------------------------------
-- 3. FUNCIONES INICIALES Y TRIGGER AUTH (equivalente a supabase/sql/03_funciones.sql)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fn_crear_pedido(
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
SET search_path = public, pg_temp
AS $$
DECLARE
    v_pedido_id         UUID;
    v_numero            BIGINT;
    v_numero_formateado TEXT;
    v_total             NUMERIC(10,2) := 0;
    v_item              JSONB;
    v_producto          RECORD;
    v_variante          RECORD;
    v_precio_unitario   NUMERIC(8,2);
    v_nombre_producto   TEXT;
    v_variante_nombre   TEXT;
    v_subtotal          NUMERIC(10,2);
    v_cantidad          INTEGER;
    v_nombre_limpio     TEXT;
    v_telefono_limpio   TEXT;
    v_distrito_limpio   TEXT;
    v_direccion_limpia  TEXT;
BEGIN
    v_nombre_limpio    := TRIM(COALESCE(p_cliente_nombre, ''));
    v_telefono_limpio  := TRIM(COALESCE(p_cliente_telefono, ''));
    v_distrito_limpio  := TRIM(COALESCE(p_cliente_distrito, ''));
    v_direccion_limpia := TRIM(COALESCE(p_cliente_direccion, ''));

    IF LENGTH(v_nombre_limpio) < 3 THEN
        RETURN jsonb_build_object('error', 'El nombre del cliente debe tener al menos 3 caracteres');
    END IF;

    IF LENGTH(v_telefono_limpio) < 7 OR LENGTH(v_telefono_limpio) > 20 THEN
        RETURN jsonb_build_object('error', 'El telefono del cliente no es valido');
    END IF;

    IF v_distrito_limpio = '' THEN
        RETURN jsonb_build_object('error', 'Debe seleccionar un distrito de entrega');
    END IF;

    IF LENGTH(v_direccion_limpia) < 5 THEN
        RETURN jsonb_build_object('error', 'La direccion de entrega debe ser mas detallada');
    END IF;

    IF p_forma_pago NOT IN ('yape', 'plin', 'efectivo') THEN
        RETURN jsonb_build_object('error', 'Forma de pago invalida');
    END IF;

    IF p_productos IS NULL OR jsonb_typeof(p_productos) != 'array' OR jsonb_array_length(p_productos) = 0 THEN
        RETURN jsonb_build_object('error', 'El pedido debe contener al menos un producto');
    END IF;

    IF jsonb_array_length(p_productos) > 30 THEN
        RETURN jsonb_build_object('error', 'El pedido supera la cantidad maxima de items permitidos');
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.pedidos
        WHERE cliente_telefono = v_telefono_limpio
          AND creado_en > NOW() - INTERVAL '2 minutes'
    ) THEN
        RETURN jsonb_build_object('error', 'Ya recibimos un pedido reciente con este telefono. Por favor espere unos momentos o contactenos por WhatsApp.');
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_productos)
    LOOP
        v_cantidad := (v_item->>'cantidad')::INTEGER;

        IF v_cantidad IS NULL OR v_cantidad <= 0 THEN
            RETURN jsonb_build_object('error', 'La cantidad de cada producto debe ser mayor a cero');
        END IF;

        IF v_cantidad > 50 THEN
            RETURN jsonb_build_object('error', 'La cantidad por producto no puede exceder 50 unidades');
        END IF;

        SELECT p.id, p.nombre, p.precio_base, p.tiene_variantes, p.disponible
        INTO v_producto
        FROM public.productos p
        WHERE p.id = (v_item->>'producto_id')::UUID;

        IF NOT FOUND THEN
            RETURN jsonb_build_object('error', 'Uno de los productos seleccionados no existe en la carta');
        END IF;

        IF NOT v_producto.disponible THEN
            RETURN jsonb_build_object('error', 'El producto "' || v_producto.nombre || '" no esta disponible actualmente');
        END IF;

        IF v_producto.tiene_variantes THEN
            IF v_item->>'variante_id' IS NULL OR TRIM(v_item->>'variante_id') = '' THEN
                RETURN jsonb_build_object('error', 'Debe seleccionar una opcion/tamano para: ' || v_producto.nombre);
            END IF;

            SELECT vp.id, vp.nombre, vp.precio, vp.activo
            INTO v_variante
            FROM public.variantes_producto vp
            WHERE vp.id = (v_item->>'variante_id')::UUID
              AND vp.producto_id = v_producto.id;

            IF NOT FOUND THEN
                RETURN jsonb_build_object('error', 'Opcion seleccionada no valida para: ' || v_producto.nombre);
            END IF;

            IF NOT v_variante.activo THEN
                RETURN jsonb_build_object('error', 'La opcion seleccionada no esta disponible para: ' || v_producto.nombre);
            END IF;

            v_precio_unitario := v_variante.precio;
        ELSE
            v_precio_unitario := v_producto.precio_base;
        END IF;

        v_subtotal := v_precio_unitario * v_cantidad;
        v_total    := v_total + v_subtotal;
    END LOOP;

    v_numero := nextval('public.seq_numero_pedido');
    v_numero_formateado := '#' || LPAD(v_numero::TEXT, 4, '0');

    INSERT INTO public.pedidos (
        numero_pedido, cliente_nombre, cliente_telefono,
        cliente_distrito, cliente_direccion, forma_pago,
        notas, total, estado
    ) VALUES (
        v_numero_formateado, v_nombre_limpio, v_telefono_limpio,
        v_distrito_limpio, v_direccion_limpia, p_forma_pago,
        NULLIF(TRIM(COALESCE(p_notas, '')), ''), v_total, 'Pendiente'
    )
    RETURNING id INTO v_pedido_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_productos)
    LOOP
        v_cantidad := (v_item->>'cantidad')::INTEGER;

        SELECT p.id, p.nombre, p.precio_base, p.tiene_variantes
        INTO v_producto
        FROM public.productos p
        WHERE p.id = (v_item->>'producto_id')::UUID;

        IF v_producto.tiene_variantes THEN
            SELECT vp.nombre, vp.precio
            INTO v_variante
            FROM public.variantes_producto vp
            WHERE vp.id = (v_item->>'variante_id')::UUID;

            v_precio_unitario := v_variante.precio;
            v_nombre_producto := v_producto.nombre || ' (' || v_variante.nombre || ')';
            v_variante_nombre := v_variante.nombre;
        ELSE
            v_precio_unitario := v_producto.precio_base;
            v_nombre_producto := v_producto.nombre;
            v_variante_nombre := NULL;
        END IF;

        v_subtotal := v_precio_unitario * v_cantidad;

        INSERT INTO public.detalle_pedidos (
            pedido_id, producto_id, nombre_producto,
            variante, cantidad, precio_unitario, subtotal
        ) VALUES (
            v_pedido_id, v_producto.id, v_nombre_producto,
            v_variante_nombre, v_cantidad, v_precio_unitario, v_subtotal
        );
    END LOOP;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'pedido_id', v_pedido_id,
        'numero_pedido', v_numero_formateado,
        'total', v_total
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('error', 'No se pudo procesar el pedido. Por favor intente nuevamente o comuniquese por WhatsApp.');
END;
$$;

REVOKE ALL ON FUNCTION public.fn_crear_pedido(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_crear_pedido(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB)
    TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_despachar_pedido(p_pedido_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_pedido     RECORD;
    v_detalle    RECORD;
    v_venta_id   UUID;
    v_ya_existe  BOOLEAN;
BEGIN
    IF NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol administrador');
    END IF;

    SELECT * INTO v_pedido
    FROM public.pedidos
    WHERE id = p_pedido_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('error', 'Pedido no encontrado');
    END IF;

    IF v_pedido.estado != 'Pendiente' THEN
        RETURN jsonb_build_object('error', 'El pedido ya fue procesado: estado actual ' || v_pedido.estado);
    END IF;

    SELECT EXISTS(
        SELECT 1 FROM public.ventas WHERE pedido_origen = p_pedido_id
    ) INTO v_ya_existe;

    IF v_ya_existe THEN
        RETURN jsonb_build_object('error', 'Ya existe una venta registrada para este pedido');
    END IF;

    UPDATE public.pedidos
    SET estado = 'Despachado',
        fecha_resolucion = NOW(),
        resuelto_por = auth.uid()
    WHERE id = p_pedido_id;

    INSERT INTO public.ventas (
        pedido_origen, origen, total, fecha, hora, registrado_por
    ) VALUES (
        p_pedido_id, 'Delivery / Pedido', v_pedido.total,
        (NOW() AT TIME ZONE 'America/Lima')::DATE,
        (NOW() AT TIME ZONE 'America/Lima')::TIME,
        auth.uid()
    )
    RETURNING id INTO v_venta_id;

    FOR v_detalle IN
        SELECT * FROM public.detalle_pedidos WHERE pedido_id = p_pedido_id
    LOOP
        INSERT INTO public.detalle_ventas (
            venta_id, producto_id, nombre_producto,
            variante, cantidad, precio_unitario, subtotal
        ) VALUES (
            v_venta_id, v_detalle.producto_id, v_detalle.nombre_producto,
            v_detalle.variante, v_detalle.cantidad,
            v_detalle.precio_unitario, v_detalle.subtotal
        );
    END LOOP;

    RETURN jsonb_build_object(
        'exito', TRUE,
        'venta_id', v_venta_id,
        'pedido_numero', v_pedido.numero_pedido,
        'total', v_pedido.total
    );

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('error', 'No se pudo despachar el pedido debido a un error en el servidor');
END;
$$;

REVOKE ALL ON FUNCTION public.fn_despachar_pedido(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_despachar_pedido(UUID) FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_despachar_pedido(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_no_concretar_pedido(p_pedido_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_pedido RECORD;
BEGIN
    IF NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol administrador');
    END IF;

    SELECT * INTO v_pedido
    FROM public.pedidos
    WHERE id = p_pedido_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('error', 'Pedido no encontrado');
    END IF;

    IF v_pedido.estado != 'Pendiente' THEN
        RETURN jsonb_build_object('error', 'El pedido ya fue procesado: estado actual ' || v_pedido.estado);
    END IF;

    UPDATE public.pedidos
    SET estado = 'No concretado',
        fecha_resolucion = NOW(),
        resuelto_por = auth.uid()
    WHERE id = p_pedido_id;

    RETURN jsonb_build_object('exito', TRUE, 'numero_pedido', v_pedido.numero_pedido);

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('error', 'No se pudo actualizar el pedido');
END;
$$;

REVOKE ALL ON FUNCTION public.fn_no_concretar_pedido(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_no_concretar_pedido(UUID) FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_no_concretar_pedido(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_registrar_venta_pos(
    p_origen TEXT,
    p_items  JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_venta_id         UUID;
    v_total            NUMERIC(10,2) := 0;
    v_item             JSONB;
    v_producto         RECORD;
    v_variante         RECORD;
    v_precio_unitario  NUMERIC(8,2);
    v_nombre_producto  TEXT;
    v_variante_nombre  TEXT;
    v_subtotal         NUMERIC(10,2);
    v_cantidad         INTEGER;
    v_origenes_validos TEXT[] := ARRAY[
        'Para Llevar', 'Mesa 1', 'Mesa 2', 'Mesa 3', 'Mesa 4', 'Mesa 5',
        'Mesa 6', 'Mesa 7', 'Mesa 8', 'Mesa 9', 'Mesa 10'
    ];
BEGIN
    IF NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol administrador');
    END IF;

    IF p_origen != ALL(v_origenes_validos) THEN
        RETURN jsonb_build_object('error', 'Origen de venta invalido: ' || COALESCE(p_origen, ''));
    END IF;

    IF p_items IS NULL OR jsonb_typeof(p_items) != 'array' OR jsonb_array_length(p_items) = 0 THEN
        RETURN jsonb_build_object('error', 'La venta debe contener al menos un producto');
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        v_cantidad := (v_item->>'cantidad')::INTEGER;
        IF v_cantidad IS NULL OR v_cantidad <= 0 THEN
            RETURN jsonb_build_object('error', 'Cantidad invalida en uno de los productos');
        END IF;

        SELECT p.id, p.nombre, p.precio_base, p.tiene_variantes, p.disponible
        INTO v_producto
        FROM public.productos p
        WHERE p.id = (v_item->>'producto_id')::UUID;

        IF NOT FOUND OR NOT v_producto.disponible THEN
            RETURN jsonb_build_object('error', 'Uno de los productos no esta disponible');
        END IF;

        IF v_producto.tiene_variantes THEN
            IF v_item->>'variante_id' IS NULL OR TRIM(v_item->>'variante_id') = '' THEN
                RETURN jsonb_build_object('error', 'Debe seleccionar una variante para: ' || v_producto.nombre);
            END IF;

            SELECT vp.nombre, vp.precio, vp.activo
            INTO v_variante
            FROM public.variantes_producto vp
            WHERE vp.id = (v_item->>'variante_id')::UUID
              AND vp.producto_id = v_producto.id;

            IF NOT FOUND OR NOT v_variante.activo THEN
                RETURN jsonb_build_object('error', 'Variante no disponible para: ' || v_producto.nombre);
            END IF;

            v_precio_unitario := v_variante.precio;
        ELSE
            v_precio_unitario := v_producto.precio_base;
        END IF;

        v_total := v_total + (v_precio_unitario * v_cantidad);
    END LOOP;

    INSERT INTO public.ventas (origen, total, fecha, hora, registrado_por)
    VALUES (
        p_origen, v_total,
        (NOW() AT TIME ZONE 'America/Lima')::DATE,
        (NOW() AT TIME ZONE 'America/Lima')::TIME,
        auth.uid()
    )
    RETURNING id INTO v_venta_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        v_cantidad := (v_item->>'cantidad')::INTEGER;

        SELECT p.id, p.nombre, p.precio_base, p.tiene_variantes
        INTO v_producto
        FROM public.productos p
        WHERE p.id = (v_item->>'producto_id')::UUID;

        IF v_producto.tiene_variantes THEN
            SELECT vp.nombre, vp.precio
            INTO v_variante
            FROM public.variantes_producto vp
            WHERE vp.id = (v_item->>'variante_id')::UUID;

            v_precio_unitario := v_variante.precio;
            v_nombre_producto := v_producto.nombre || ' (' || v_variante.nombre || ')';
            v_variante_nombre := v_variante.nombre;
        ELSE
            v_precio_unitario := v_producto.precio_base;
            v_nombre_producto := v_producto.nombre;
            v_variante_nombre := NULL;
        END IF;

        v_subtotal := v_precio_unitario * v_cantidad;

        INSERT INTO public.detalle_ventas (
            venta_id, producto_id, nombre_producto,
            variante, cantidad, precio_unitario, subtotal
        ) VALUES (
            v_venta_id, v_producto.id, v_nombre_producto,
            v_variante_nombre, v_cantidad, v_precio_unitario, v_subtotal
        );
    END LOOP;

    RETURN jsonb_build_object('exito', TRUE, 'venta_id', v_venta_id, 'total', v_total);

EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('error', 'Error al registrar la venta POS');
END;
$$;

REVOKE ALL ON FUNCTION public.fn_registrar_venta_pos(TEXT, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_registrar_venta_pos(TEXT, JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_registrar_venta_pos(TEXT, JSONB) TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_estadisticas_dashboard()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_ventas_hoy      NUMERIC(10,2) := 0;
    v_pedidos_pend    INTEGER := 0;
    v_plato_estrella  TEXT := '-';
    v_hoy             DATE := (NOW() AT TIME ZONE 'America/Lima')::DATE;
    v_dia             DATE;
    v_dias_array      JSONB := '[]'::JSONB;
    v_total_dia       NUMERIC(10,2);
    v_i               INTEGER;
BEGIN
    IF NOT public.fn_es_admin() THEN
        RETURN jsonb_build_object('error', 'Acceso denegado: se requiere rol administrador');
    END IF;

    SELECT COALESCE(SUM(total), 0) INTO v_ventas_hoy
    FROM public.ventas WHERE fecha = v_hoy;

    SELECT COUNT(*) INTO v_pedidos_pend
    FROM public.pedidos WHERE estado = 'Pendiente';

    SELECT dv.nombre_producto INTO v_plato_estrella
    FROM public.detalle_ventas dv
    GROUP BY dv.nombre_producto
    ORDER BY SUM(dv.cantidad) DESC
    LIMIT 1;

    FOR v_i IN 0..6 LOOP
        v_dia := v_hoy - (6 - v_i);

        SELECT COALESCE(SUM(total), 0) INTO v_total_dia
        FROM public.ventas WHERE fecha = v_dia;

        v_dias_array := v_dias_array || jsonb_build_object('fecha', v_dia, 'total', v_total_dia);
    END LOOP;

    RETURN jsonb_build_object(
        'ventas_hoy', v_ventas_hoy,
        'pedidos_pendientes', v_pedidos_pend,
        'plato_estrella', COALESCE(v_plato_estrella, '-'),
        'ultimos_7_dias', v_dias_array,
        'meta_diaria', 500
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_estadisticas_dashboard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_estadisticas_dashboard() FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_estadisticas_dashboard() TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_crear_perfil_usuario()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    INSERT INTO public.perfiles_usuarios (id, rol, nombre)
    VALUES (NEW.id, 'cliente', NEW.raw_user_meta_data->>'nombre')
    ON CONFLICT (id) DO NOTHING;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_crear_perfil_usuario() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_crear_perfil_usuario() FROM anon, authenticated;

DROP TRIGGER IF EXISTS trg_crear_perfil_usuario ON auth.users;
CREATE TRIGGER trg_crear_perfil_usuario
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.fn_crear_perfil_usuario();

-- -----------------------------------------------------------------------------
-- 4. INDICES DE RENDIMIENTO (equivalente a supabase/sql/04_indices.sql)
-- -----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_productos_categoria  ON public.productos(categoria_id);
CREATE INDEX IF NOT EXISTS idx_productos_disponible ON public.productos(disponible);
CREATE INDEX IF NOT EXISTS idx_productos_nombre     ON public.productos USING gin(to_tsvector('spanish', nombre));
CREATE INDEX IF NOT EXISTS idx_pedidos_estado       ON public.pedidos(estado);
CREATE INDEX IF NOT EXISTS idx_pedidos_creado_en    ON public.pedidos(creado_en DESC);
CREATE INDEX IF NOT EXISTS idx_detalle_pedidos_pedido ON public.detalle_pedidos(pedido_id);
CREATE INDEX IF NOT EXISTS idx_ventas_fecha         ON public.ventas(fecha DESC);
CREATE INDEX IF NOT EXISTS idx_ventas_origen        ON public.ventas(origen);
CREATE INDEX IF NOT EXISTS idx_detalle_ventas_venta ON public.detalle_ventas(venta_id);
CREATE INDEX IF NOT EXISTS idx_detalle_ventas_producto ON public.detalle_ventas(producto_id);
CREATE INDEX IF NOT EXISTS idx_perfiles_rol         ON public.perfiles_usuarios(rol);
