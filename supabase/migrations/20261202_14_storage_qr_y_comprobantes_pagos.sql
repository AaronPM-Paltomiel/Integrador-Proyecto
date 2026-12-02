-- =============================================================================
-- D'Monster — Etapa 3, Fase 2: Migracion 14
-- Buckets y politicas RLS de Supabase Storage para:
--   1) qr-pagos (publico solo lectura; escritura exclusiva admin, <= 2 MB)
--   2) comprobantes-pagos (privado; escritura personal salon en carpeta propia,
--      lectura exclusiva dueno o supervisor/admin; cocina y anon excluidos, <= 5 MB)
-- =============================================================================

BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'qr-pagos',
    'qr-pagos',
    TRUE,
    2097152,
    ARRAY['image/png', 'image/jpeg', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'comprobantes-pagos',
    'comprobantes-pagos',
    FALSE,
    5242880,
    ARRAY['image/png', 'image/jpeg', 'image/webp', 'application/pdf']
)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Politicas RLS para bucket qr-pagos
DROP POLICY IF EXISTS qr_pagos_storage_select ON storage.objects;
CREATE POLICY qr_pagos_storage_select ON storage.objects
    FOR SELECT USING (bucket_id = 'qr-pagos');

DROP POLICY IF EXISTS qr_pagos_storage_admin_insert ON storage.objects;
CREATE POLICY qr_pagos_storage_admin_insert ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'qr-pagos' AND public.fn_es_admin());

DROP POLICY IF EXISTS qr_pagos_storage_admin_update ON storage.objects;
CREATE POLICY qr_pagos_storage_admin_update ON storage.objects
    FOR UPDATE TO authenticated
    USING (bucket_id = 'qr-pagos' AND public.fn_es_admin())
    WITH CHECK (bucket_id = 'qr-pagos' AND public.fn_es_admin());

DROP POLICY IF EXISTS qr_pagos_storage_admin_delete ON storage.objects;
CREATE POLICY qr_pagos_storage_admin_delete ON storage.objects
    FOR DELETE TO authenticated
    USING (bucket_id = 'qr-pagos' AND public.fn_es_admin());

-- Politicas RLS para bucket privado comprobantes-pagos (cocina y anon excluidos)
DROP POLICY IF EXISTS comprobantes_pagos_storage_insert ON storage.objects;
CREATE POLICY comprobantes_pagos_storage_insert ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (
        bucket_id = 'comprobantes-pagos'
        AND public.fn_es_cajero()
        AND (storage.foldername(name))[1] = auth.uid()::text
    );

DROP POLICY IF EXISTS comprobantes_pagos_storage_select ON storage.objects;
CREATE POLICY comprobantes_pagos_storage_select ON storage.objects
    FOR SELECT TO authenticated
    USING (
        bucket_id = 'comprobantes-pagos'
        AND (
            public.fn_es_supervisor()
            OR (public.fn_es_cajero() AND (storage.foldername(name))[1] = auth.uid()::text)
        )
    );

COMMIT;
