BEGIN;

-- 1. EXTENSIÓN DEL ESQUEMA EN public.productos

ALTER TABLE public.productos
ADD COLUMN IF NOT EXISTS activo BOOLEAN NOT NULL DEFAULT TRUE;

-- Ampliar la longitud de la columna imagen para soportar URLs de Storage o URLs externas sin truncamiento
ALTER TABLE public.productos
ALTER COLUMN imagen TYPE TEXT;

COMMENT ON COLUMN public.productos.activo IS
'Indica si el producto pertenece a la carta vigente (TRUE) o está desactivado lógicamente (FALSE).';

COMMENT ON COLUMN public.productos.disponible IS
'Indica si el producto está disponible para la venta hoy (TRUE) o agotado temporalmente (FALSE).';


-- 2. TRIGGER DE INTEGRIDAD: SINCRONIZACIÓN DE ACTIVO Y DISPONIBLE

CREATE OR REPLACE FUNCTION public.fn_sincronizar_producto_activo_disponible()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF NEW.activo = FALSE THEN
        NEW.disponible := FALSE;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sincronizar_producto_activo_disponible ON public.productos;
CREATE TRIGGER trg_sincronizar_producto_activo_disponible
BEFORE INSERT OR UPDATE OF activo, disponible
ON public.productos
FOR EACH ROW
EXECUTE FUNCTION public.fn_sincronizar_producto_activo_disponible();


-- 3. POLÍTICAS RLS EN public.productos

DROP POLICY IF EXISTS "productos_lectura_admin" ON public.productos;

-- Actualizar lectura pública para anon y clientes: solo productos de la carta vigente (activo = TRUE)
DROP POLICY IF EXISTS "productos_lectura_publica" ON public.productos;
CREATE POLICY "productos_lectura_publica"
ON public.productos
FOR SELECT
TO anon, authenticated
USING (activo = TRUE);

-- Inserción y actualización exclusivas para el administrador activo
DROP POLICY IF EXISTS "productos_insercion_admin" ON public.productos;
CREATE POLICY "productos_insercion_admin"
ON public.productos
FOR INSERT
TO authenticated
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "productos_actualizacion_admin" ON public.productos;
CREATE POLICY "productos_actualizacion_admin"
ON public.productos
FOR UPDATE
TO authenticated
USING (public.fn_es_admin())
WITH CHECK (public.fn_es_admin());

-- PROTECCIÓN DE HISTÓRICO: SE PROHÍBE LA ELIMINACIÓN FÍSICA DE PRODUCTOS.
-- Se revoca DELETE y se elimina la política de eliminación física para forzar
-- la desactivación lógica (activo = FALSE), protegiendo la integridad de pedidos y ventas.
DROP POLICY IF EXISTS "productos_eliminacion_admin" ON public.productos;
REVOKE DELETE ON public.productos FROM PUBLIC, anon, authenticated;


-- 4. POLÍTICAS RLS EN public.categorias
-- Lectura pública: solo categorías activas
DROP POLICY IF EXISTS "categorias_lectura_publica" ON public.categorias;
CREATE POLICY "categorias_lectura_publica"
ON public.categorias
FOR SELECT
TO anon, authenticated
USING (activo = TRUE);

-- Lectura para personal activo (permite al admin, supervisor y cajero consultar todas las categorías)
DROP POLICY IF EXISTS "categorias_lectura_personal" ON public.categorias;
CREATE POLICY "categorias_lectura_personal"
ON public.categorias
FOR SELECT
TO authenticated
USING (public.fn_es_personal_activo());

-- Eliminar política anterior de admin redundante con personal
DROP POLICY IF EXISTS "categorias_lectura_admin" ON public.categorias;

-- Creación y actualización exclusivas para administrador activo
DROP POLICY IF EXISTS "categorias_escritura_admin" ON public.categorias;
CREATE POLICY "categorias_escritura_admin"
ON public.categorias
FOR INSERT
TO authenticated
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "categorias_actualizacion_admin" ON public.categorias;
CREATE POLICY "categorias_actualizacion_admin"
ON public.categorias
FOR UPDATE
TO authenticated
USING (public.fn_es_admin())
WITH CHECK (public.fn_es_admin());

-- Eliminación física permitida solo para admin (restringida automáticamente por ON DELETE RESTRICT si tiene productos)
DROP POLICY IF EXISTS "categorias_eliminacion_admin" ON public.categorias;
CREATE POLICY "categorias_eliminacion_admin"
ON public.categorias
FOR DELETE
TO authenticated
USING (public.fn_es_admin());


-- 5. POLÍTICAS RLS EN public.variantes_producto

DROP POLICY IF EXISTS "variantes_lectura_admin" ON public.variantes_producto;

-- Lectura pública para anon y clientes: solo variantes activas
DROP POLICY IF EXISTS "variantes_lectura_publica" ON public.variantes_producto;
CREATE POLICY "variantes_lectura_publica"
ON public.variantes_producto
FOR SELECT
TO anon, authenticated
USING (activo = TRUE);

-- Creación, modificación y eliminación exclusivas para administrador activo
DROP POLICY IF EXISTS "variantes_escritura_admin" ON public.variantes_producto;
CREATE POLICY "variantes_escritura_admin"
ON public.variantes_producto
FOR INSERT
TO authenticated
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "variantes_actualizacion_admin" ON public.variantes_producto;
CREATE POLICY "variantes_actualizacion_admin"
ON public.variantes_producto
FOR UPDATE
TO authenticated
USING (public.fn_es_admin())
WITH CHECK (public.fn_es_admin());

DROP POLICY IF EXISTS "variantes_eliminacion_admin" ON public.variantes_producto;
CREATE POLICY "variantes_eliminacion_admin"
ON public.variantes_producto
FOR DELETE
TO authenticated
USING (public.fn_es_admin());




-- 6. POLÍTICAS DE SEGURIDAD EN storage.objects EXCLUSIVAS PARA EL BUCKET 'productos'

-- A. Lectura pública de fotografías del bucket 'productos'
DROP POLICY IF EXISTS "storage_productos_lectura_publica" ON storage.objects;
CREATE POLICY "storage_productos_lectura_publica"
ON storage.objects
FOR SELECT
TO public, anon, authenticated
USING (bucket_id = 'productos');

-- B. Subida de fotografías: únicamente administrador activo
DROP POLICY IF EXISTS "storage_productos_insercion_admin" ON storage.objects;
CREATE POLICY "storage_productos_insercion_admin"
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'productos'
    AND public.fn_es_admin()
);

-- C. Modificación de fotografías: únicamente administrador activo
DROP POLICY IF EXISTS "storage_productos_actualizacion_admin" ON storage.objects;
CREATE POLICY "storage_productos_actualizacion_admin"
ON storage.objects
FOR UPDATE
TO authenticated
USING (
    bucket_id = 'productos'
    AND public.fn_es_admin()
)
WITH CHECK (
    bucket_id = 'productos'
    AND public.fn_es_admin()
);

-- D. Eliminación de fotografías: únicamente administrador activo
DROP POLICY IF EXISTS "storage_productos_eliminacion_admin" ON storage.objects;
CREATE POLICY "storage_productos_eliminacion_admin"
ON storage.objects
FOR DELETE
TO authenticated
USING (
    bucket_id = 'productos'
    AND public.fn_es_admin()
);

COMMIT;
