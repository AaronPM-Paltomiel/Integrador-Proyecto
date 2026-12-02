-- =============================================================================
-- D'Monster — Migracion 22: Bloqueo definitivo de eliminacion fisica de personal
-- Garantiza que fn_personal_eliminar_o_archivar permanezca revocada tras
-- reconstruir la base de datos. Solo se utiliza desactivacion/reactivacion.
-- =============================================================================

BEGIN;

REVOKE ALL ON FUNCTION public.fn_personal_eliminar_o_archivar(UUID, BOOLEAN)
FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
