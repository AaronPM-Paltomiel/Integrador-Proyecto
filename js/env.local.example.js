// =============================================================================
// D'Monster - Plantilla de configuracion LOCAL (versionada en Git)
// Copiar como js/env.js (archivo ignorado por Git) y reemplazar la clave
// publishable local obtenida mediante `supabase status`.
// NUNCA incluir claves secret ni service_role en el navegador.
// =============================================================================

window.DM_ENV = Object.freeze({
    ENTORNO: 'local',
    PROYECTO_ID: 'dmonster-local',
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_PUBLISHABLE_KEY: 'REEMPLAZAR_CON_PUBLISHABLE_KEY_LOCAL'
});
