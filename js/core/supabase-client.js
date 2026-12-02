// =============================================================================
// D'Monster - Cliente Supabase con configuracion explicita y politica fail-closed
// Requiere:
//   1. <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
//   2. <script src="/js/core/env.js"></script> (define window.DM_ENV)
// Sin fallback automatico a produccion. Si la configuracion falta o es invalida,
// la inicializacion se bloquea explicitamente (window.dm.supabase = null).
// =============================================================================

(function () {
    'use strict';

    window.dm = window.dm || {};

    function registrarLogCliente(nivel, evento, datos) {
        try {
            var lg = window.dm && window.dm.logger;
            if (lg && typeof lg.registrar === 'function') {
                lg.registrar(Object.assign({ nivel: nivel, modulo: 'supabase-client', evento: evento }, datos || {}));
            }
        } catch (_) {
            // Un fallo del logger nunca debe interrumpir la inicializacion
        }
    }

    function bloquearInicializacion(motivo) {
        window.dm.supabase = null;
        window.dm.env = null;
        window.dm.envError = motivo;
        registrarLogCliente('ERROR', 'inicializar_cliente', {
            resultado: 'bloqueado',
            errorCodigo: 'CONFIG_BLOQUEADA',
            error: motivo
        });
        console.error('D\'Monster [FAIL-CLOSED] Cliente Supabase bloqueado:', motivo);
    }

    // Codificacion Base64URL sin perdida para construir identificadores canonicos libres de colisiones
    function codificarBase64UrlUtf8(texto) {
        const bytes = new TextEncoder().encode(texto);
        let binario = '';
        for (let i = 0; i < bytes.length; i++) {
            binario += String.fromCharCode(bytes[i]);
        }
        return btoa(binario)
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');
    }

    function esClavePrivadaProhibida(clave) {
        const k = clave.trim();
        if (/^sb_secret_/i.test(k)) {
            return true;
        }
        // Si tiene estructura JWT (3 segmentos), inspeccionar payload para rechazar service_role
        const partes = k.split('.');
        if (partes.length === 3) {
            try {
                const base64 = partes[1].replace(/-/g, '+').replace(/_/g, '/');
                const pad = base64.length % 4 === 0 ? '' : '='.repeat(4 - (base64.length % 4));
                const payload = JSON.parse(atob(base64 + pad));
                if (payload && String(payload.role || '').toLowerCase() === 'service_role') {
                    return true;
                }
            } catch (_) {
                // No es un JWT decodificable; continuar validacion normal
            }
        }
        return false;
    }

    function validarConfiguracionEntorno(cfg) {
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
            return {
                valido: false,
                error: 'Falta la configuracion de entorno (js/env.js / window.DM_ENV).'
            };
        }

        const entorno = typeof cfg.ENTORNO === 'string' ? cfg.ENTORNO.trim().toLowerCase() : '';
        if (entorno !== 'local' && entorno !== 'produccion') {
            return {
                valido: false,
                error: 'ENTORNO invalido en window.DM_ENV. Valores permitidos: "local" o "produccion".'
            };
        }

        const proyectoId = typeof cfg.PROYECTO_ID === 'string' ? cfg.PROYECTO_ID.trim() : '';
        if (
            !proyectoId ||
            !/^[a-z0-9][a-z0-9-]{1,62}$/i.test(proyectoId) ||
            /REEMPLAZAR/i.test(proyectoId)
        ) {
            return {
                valido: false,
                error: 'PROYECTO_ID ausente, con marcador de plantilla o formato invalido en window.DM_ENV.'
            };
        }

        const rawUrl = typeof cfg.SUPABASE_URL === 'string' ? cfg.SUPABASE_URL.trim() : '';
        if (!rawUrl || /REEMPLAZAR/i.test(rawUrl)) {
            return {
                valido: false,
                error: 'SUPABASE_URL ausente o sin configurar en window.DM_ENV.'
            };
        }

        let parsedUrl;
        try {
            parsedUrl = new URL(rawUrl);
        } catch (_) {
            return {
                valido: false,
                error: 'SUPABASE_URL no tiene un formato de URL valido.'
            };
        }

        if (parsedUrl.username || parsedUrl.password) {
            return {
                valido: false,
                error: 'SUPABASE_URL no debe contener credenciales embebidas.'
            };
        }

        if ((parsedUrl.pathname && parsedUrl.pathname !== '/') || parsedUrl.search || parsedUrl.hash) {
            return {
                valido: false,
                error: 'SUPABASE_URL debe especificar unicamente origen canonico (sin ruta, query ni hash).'
            };
        }

        const protocolo = parsedUrl.protocol.toLowerCase();
        const hostname = parsedUrl.hostname.toLowerCase();
        const puertoExplicito = parsedUrl.port ? String(parsedUrl.port) : '';

        if (puertoExplicito) {
            const pNum = Number(puertoExplicito);
            if (!Number.isInteger(pNum) || pNum < 1 || pNum > 65535) {
                return {
                    valido: false,
                    error: 'Puerto invalido en SUPABASE_URL.'
                };
            }
        }

        const esLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
        const matchSupabaseCloud = /^([a-z0-9]{10,40})\.supabase\.co$/.exec(hostname);

        if (entorno === 'local') {
            if (protocolo !== 'http:') {
                return {
                    valido: false,
                    error: 'Entorno "local" requiere protocolo http: (combinacion incoherente bloqueada).'
                };
            }
            if (!esLoopback || matchSupabaseCloud) {
                return {
                    valido: false,
                    error: 'Entorno "local" solo permite hosts loopback (127.0.0.1 o localhost). URL remota rechazada.'
                };
            }
            if (!puertoExplicito) {
                return {
                    valido: false,
                    error: 'Entorno "local" requiere un puerto explicito (ej. http://127.0.0.1:54321).'
                };
            }
        }

        if (entorno === 'produccion') {
            if (protocolo !== 'https:') {
                return {
                    valido: false,
                    error: 'Entorno "produccion" requiere protocolo https:.'
                };
            }
            if (esLoopback || !matchSupabaseCloud) {
                return {
                    valido: false,
                    error: 'Entorno "produccion" requiere un dominio valido *.supabase.co (URL local o no reconocida rechazada).'
                };
            }
            if (puertoExplicito && puertoExplicito !== '443') {
                return {
                    valido: false,
                    error: 'Entorno "produccion" solo permite el puerto HTTPS estandar (443).'
                };
            }
            const refSubdominio = matchSupabaseCloud[1];
            if (proyectoId.toLowerCase() !== refSubdominio.toLowerCase()) {
                return {
                    valido: false,
                    error: 'Incoherencia entre PROYECTO_ID y el subdominio de SUPABASE_URL en produccion.'
                };
            }
        }

        const publishableKey = typeof cfg.SUPABASE_PUBLISHABLE_KEY === 'string'
            ? cfg.SUPABASE_PUBLISHABLE_KEY.trim()
            : '';

        if (!publishableKey || /REEMPLAZAR/i.test(publishableKey)) {
            return {
                valido: false,
                error: 'SUPABASE_PUBLISHABLE_KEY ausente o sin configurar en window.DM_ENV.'
            };
        }

        if (esClavePrivadaProhibida(publishableKey)) {
            return {
                valido: false,
                error: 'BLOQUEO DE SEGURIDAD: Se detecto una clave secreta o service_role en el navegador.'
            };
        }

        const puertoEfectivo = puertoExplicito || (protocolo === 'https:' ? '443' : '80');
        const canonicalOrigin = protocolo + '//' + hostname + ':' + puertoEfectivo;
        const urlCliente = (protocolo === 'https:' && puertoEfectivo === '443')
            ? (protocolo + '//' + hostname)
            : canonicalOrigin;

        // Identificador canonico inequivoco sin sanitizacion destructiva ni split('_')
        const tuplaCanonica = JSON.stringify([entorno, proyectoId.toLowerCase(), canonicalOrigin]);
        const envId = 'v1.' + codificarBase64UrlUtf8(tuplaCanonica);

        return {
            valido: true,
            entorno: entorno,
            proyectoId: proyectoId.toLowerCase(),
            protocolo: protocolo,
            hostname: hostname,
            puerto: puertoEfectivo,
            canonicalOrigin: canonicalOrigin,
            supabaseUrl: urlCliente,
            publishableKey: publishableKey,
            envId: envId
        };
    }

    // Sanitizar mensajes de error para garantizar que nunca se expongan claves ni tokens en la UI
    function sanitizarMensajeIndicador(texto) {
        return String(texto || 'Configuracion de entorno invalida o ausente.')
            .replace(/sb_(?:secret|publishable)_[A-Za-z0-9_-]+/gi, '[CLAVE_OCULTA]')
            .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[TOKEN_OCULTO]');
    }

    // Indicador visual discreto del entorno validado por supabase-client.js.
    // Se basa exclusivamente en el estado validado (window.dm.env / window.dm.envError),
    // no muestra credenciales, no incluye boton de cambio y aclara que valida configuracion
    // (no conectividad de red activa).
    function renderizarIndicadorEntorno() {
        if (typeof document === 'undefined') return;

        function montar() {
            if (!document.body) return;

            var existente = document.getElementById('dm-indicador-entorno');
            if (existente && existente.parentNode) {
                existente.parentNode.removeChild(existente);
            }

            var esValido = Boolean(window.dm && window.dm.supabase && window.dm.env && !window.dm.envError);
            var entornoActivo = esValido ? window.dm.env.entorno : 'invalida';
            var proyectoId = esValido ? window.dm.env.proyectoId : '';

            var estilosPorEstado = {
                local: {
                    etiqueta: 'MODO LOCAL' + (proyectoId ? (' · ' + proyectoId) : ''),
                    bg: '#fff3cd',
                    color: '#664d03',
                    border: '#e0a800',
                    dot: '#d39e00',
                    tooltip: 'Configuración validada: MODO LOCAL (' + (window.dm?.env?.supabaseUrl || '') + '). Indica configuración válida; no confirma conexión de red activa.'
                },
                produccion: {
                    etiqueta: 'PRODUCCIÓN' + (proyectoId ? (' · ' + proyectoId) : ''),
                    bg: '#d4edda',
                    color: '#155724',
                    border: '#28a745',
                    dot: '#1e7e34',
                    tooltip: 'Configuración validada: PRODUCCIÓN (' + proyectoId + '). Indica configuración válida; no confirma conexión de red activa.'
                },
                invalida: {
                    etiqueta: 'CONFIGURACIÓN INVÁLIDA',
                    bg: '#f8d7da',
                    color: '#721c24',
                    border: '#dc3545',
                    dot: '#c82333',
                    tooltip: 'Entorno bloqueado (fail-closed): ' + sanitizarMensajeIndicador(window.dm?.envError)
                }
            };

            var cfgVisual = estilosPorEstado[entornoActivo] || estilosPorEstado.invalida;
            var badge = document.createElement('div');
            badge.id = 'dm-indicador-entorno';
            badge.setAttribute('role', 'status');
            badge.setAttribute('aria-live', 'polite');
            badge.setAttribute('data-dm-env-estado', entornoActivo);
            badge.setAttribute('title', cfgVisual.tooltip);
            badge.setAttribute('aria-label', cfgVisual.tooltip);
            badge.style.cssText =
                'position:fixed;bottom:12px;right:14px;z-index:9999;' +
                'display:inline-flex;align-items:center;gap:7px;' +
                'padding:6px 12px;border-radius:999px;' +
                'font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;' +
                'font-size:12px;font-weight:700;letter-spacing:0.03em;line-height:1.2;' +
                'background:' + cfgVisual.bg + ';color:' + cfgVisual.color + ';' +
                'border:1px solid ' + cfgVisual.border + ';' +
                'box-shadow:0 2px 10px rgba(0,0,0,0.14);' +
                'user-select:none;pointer-events:auto;';

            var punto = document.createElement('span');
            punto.setAttribute('aria-hidden', 'true');
            punto.style.cssText =
                'width:8px;height:8px;border-radius:50%;display:inline-block;flex-shrink:0;' +
                'background:' + cfgVisual.dot + ';';

            var texto = document.createElement('span');
            texto.textContent = cfgVisual.etiqueta;

            badge.appendChild(punto);
            badge.appendChild(texto);
            document.body.appendChild(badge);
        }

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', montar, { once: true });
        } else {
            montar();
        }
    }

    // Exponer validador puro para pruebas de configuracion
    window.dm.validarConfiguracionEntorno = validarConfiguracionEntorno;
    window.dm.renderizarIndicadorEntorno = renderizarIndicadorEntorno;

    if (typeof window.supabase === 'undefined' || typeof window.supabase.createClient !== 'function') {
        bloquearInicializacion('No se cargo el SDK oficial de Supabase (@supabase/supabase-js).');
        renderizarIndicadorEntorno();
        return;
    }

    const validacion = validarConfiguracionEntorno(window.DM_ENV);
    if (!validacion.valido) {
        bloquearInicializacion(validacion.error);
        renderizarIndicadorEntorno();
        return;
    }

    const storageKeyAuth = 'dm_auth_session_' + validacion.envId;

    const cliente = window.supabase.createClient(
        validacion.supabaseUrl,
        validacion.publishableKey,
        {
            auth: {
                storageKey: storageKeyAuth,
                autoRefreshToken: true,
                persistSession: true,
                detectSessionInUrl: true
            }
        }
    );

    window.dm.envError = null;
    window.dm.env = Object.freeze({
        entorno: validacion.entorno,
        proyectoId: validacion.proyectoId,
        protocolo: validacion.protocolo,
        hostname: validacion.hostname,
        puerto: validacion.puerto,
        canonicalOrigin: validacion.canonicalOrigin,
        supabaseUrl: validacion.supabaseUrl,
        envId: validacion.envId,
        authStorageKey: storageKeyAuth
    });
    window.dm.supabase = cliente;
    registrarLogCliente('INFO', 'inicializar_cliente', {
        resultado: 'exito',
        detalles: {
            proyecto_id: validacion.proyectoId,
            entorno_detectado: validacion.entorno,
            origen_http: validacion.canonicalOrigin
        }
    });
    renderizarIndicadorEntorno();
})();
