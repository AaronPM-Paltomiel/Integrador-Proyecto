// =============================================================================
// D'Monster - Plantilla de configuracion de PRODUCCION (versionada en Git)
// En el despliegue (CI/CD o servidor estatico), generar js/env.js a partir de
// esta plantilla inyectando unicamente parametros publicos del proyecto.
// NUNCA incluir claves secret ni service_role en el navegador.
// =============================================================================

window.DM_ENV = Object.freeze({
    ENTORNO: 'produccion',
    PROYECTO_ID: 'REEMPLAZAR_CON_PROJECT_REF_PRODUCCION',
    SUPABASE_URL: 'https://REEMPLAZAR_CON_PROJECT_REF.supabase.co',
    SUPABASE_PUBLISHABLE_KEY: 'REEMPLAZAR_CON_PUBLISHABLE_KEY_PUBLICA_PRODUCCION'
});
