// =============================================================================
// D'Monster — Servicio de Contacto y Redes Sociales (Etapa 5)
//
// Namespace publico: window.dm.contacto
// Sin PII en logs. Fail-closed si el entorno Supabase esta bloqueado.
// =============================================================================
(function (root) {
    'use strict';

    var HOSTS_REDES = {
        facebook: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'fb.com', 'www.fb.com'],
        instagram: ['instagram.com', 'www.instagram.com'],
        tiktok: ['tiktok.com', 'www.tiktok.com', 'vm.tiktok.com']
    };
    var ETIQUETAS_REDES = {
        facebook: 'Facebook',
        instagram: 'Instagram',
        tiktok: 'TikTok'
    };

    function obtenerCliente() {
        if (!root.dm || root.dm.envError || !root.dm.supabase) {
            return { cliente: null, error: (root.dm && root.dm.envError) || 'Conexión con el servidor no disponible.' };
        }
        return { cliente: root.dm.supabase, error: null };
    }

    function logSeguro(nivel, evento, datos) {
        try {
            if (root.dm && root.dm.logger && typeof root.dm.logger.registrar === 'function') {
                root.dm.logger.registrar(Object.assign({ nivel: nivel, modulo: 'contacto-service', evento: evento }, datos || {}));
            }
        } catch (_) {}
    }

    function validarUrlRedSocial(red, url) {
        var r = String(red || '').trim().toLowerCase();
        var u = String(url || '').trim();
        if (!HOSTS_REDES[r]) return { valido: false, motivo: 'Red social no soportada.' };
        if (!u) return { valido: false, motivo: 'Ingresa una URL HTTPS oficial.' };
        if (u.length > 300 || /[\u0000-\u001F\u007F\s]/.test(u)) {
            return { valido: false, motivo: 'La URL contiene caracteres o longitud no permitidos.' };
        }
        var parsed;
        try {
            parsed = new URL(u);
        } catch (_) {
            return { valido: false, motivo: 'Ingresa una URL HTTPS válida.' };
        }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
            return { valido: false, motivo: 'Solo se admiten URLs HTTPS oficiales sin credenciales ni puertos.' };
        }
        var host = parsed.hostname.toLowerCase();
        if (HOSTS_REDES[r].indexOf(host) === -1) {
            return { valido: false, motivo: 'El dominio no corresponde a una URL oficial de ' + ETIQUETAS_REDES[r] + '.' };
        }
        return { valido: true, urlNormalizada: u, motivo: '' };
    }

    async function registrarMensaje(payload) {
        var cli = obtenerCliente();
        if (!cli.cliente) return { ok: false, codigo: 'ENTORNO_BLOQUEADO', error: cli.error };
        try {
            var res = await cli.cliente.rpc('fn_contacto_registrar_mensaje', {
                p_nombre_completo: payload.nombreCompleto,
                p_celular: payload.celular,
                p_correo: payload.correo,
                p_mensaje: payload.mensaje,
                p_asunto: payload.asunto || 'Consulta general',
                p_medio_origen: payload.medioOrigen || null,
                p_clave_idempotencia: payload.claveIdempotencia || null
            });
            if (res.error) {
                logSeguro('ERROR', 'registrar_mensaje', { resultado: 'error_tecnico', errorCodigo: res.error.code || 'RPC_ERROR' });
                return { ok: false, codigo: 'ERROR_CONEXION', error: 'No se pudo enviar el mensaje. Verifica tu conexión e inténtalo nuevamente.' };
            }
            var data = res.data || {};
            if (!data.ok) {
                return { ok: false, codigo: data.codigo || 'RECHAZADO', error: data.error || 'No se pudo registrar el mensaje.' };
            }
            logSeguro('INFO', 'registrar_mensaje', { resultado: 'ok', duplicado: Boolean(data.duplicado) });
            return { ok: true, data: data };
        } catch (_) {
            logSeguro('ERROR', 'registrar_mensaje', { resultado: 'error_red' });
            return { ok: false, codigo: 'ERROR_CONEXION', error: 'Error de conexión. Tus datos se conservaron; intenta nuevamente.' };
        }
    }

    async function listarMensajes(filtros) {
        var cli = obtenerCliente();
        if (!cli.cliente) return { ok: false, error: cli.error };
        var f = filtros || {};
        var res = await cli.cliente.rpc('fn_contacto_listar_mensajes', {
            p_estado: f.estado || null,
            p_busqueda: f.busqueda || null,
            p_limite: f.limite || 50
        });
        if (res.error) return { ok: false, error: res.error.message };
        if (!res.data || !res.data.ok) return { ok: false, codigo: res.data && res.data.codigo, error: (res.data && res.data.error) || 'No autorizado.' };
        return { ok: true, contadores: res.data.contadores, mensajes: res.data.mensajes || [] };
    }

    async function actualizarEstado(params) {
        var cli = obtenerCliente();
        if (!cli.cliente) return { ok: false, error: cli.error };
        var res = await cli.cliente.rpc('fn_contacto_actualizar_estado', {
            p_mensaje_id: params.mensajeId,
            p_nuevo_estado: params.nuevoEstado,
            p_version_esperada: params.versionEsperada != null ? params.versionEsperada : null
        });
        if (res.error) return { ok: false, error: res.error.message };
        if (!res.data || !res.data.ok) return { ok: false, codigo: res.data && res.data.codigo, error: (res.data && res.data.error) || 'No se pudo actualizar.' };
        return { ok: true, data: res.data };
    }

    async function obtenerRedesPublicas() {
        var cli = obtenerCliente();
        if (!cli.cliente) return { ok: false, redes: [] };
        var res = await cli.cliente.rpc('fn_redes_sociales_publicas');
        if (res.error || !res.data || !res.data.ok) return { ok: false, redes: [] };
        return { ok: true, redes: res.data.redes || [] };
    }

    async function listarRedesAdmin() {
        var cli = obtenerCliente();
        if (!cli.cliente) return { ok: false, error: cli.error };
        var res = await cli.cliente.rpc('fn_redes_sociales_admin_listar');
        if (res.error) return { ok: false, error: res.error.message };
        if (!res.data || !res.data.ok) return { ok: false, error: (res.data && res.data.error) || 'No autorizado.' };
        return { ok: true, redes: res.data.redes || [] };
    }

    async function guardarRedAdmin(params) {
        var cli = obtenerCliente();
        if (!cli.cliente) return { ok: false, error: cli.error };
        var res = await cli.cliente.rpc('fn_redes_sociales_admin_guardar', {
            p_red: params.red,
            p_url: params.url || null,
            p_habilitado: Boolean(params.habilitado),
            p_version_esperada: params.versionEsperada != null ? params.versionEsperada : null
        });
        if (res.error) return { ok: false, error: res.error.message };
        if (!res.data || !res.data.ok) return { ok: false, codigo: res.data && res.data.codigo, error: (res.data && res.data.error) || 'No se pudo guardar.' };
        return { ok: true, data: res.data };
    }

    function construirEnlaceWhatsApp(celular, nombre) {
        var digitos = String(celular || '').replace(/[^0-9]/g, '');
        if (!/^519[0-9]{8}$/.test(digitos)) return null;
        var saludo = 'Hola' + (nombre ? ' ' + String(nombre).trim() : '') + ', nos comunicamos de D\'Monster respecto a tu consulta.';
        return 'https://wa.me/' + digitos + '?text=' + encodeURIComponent(saludo);
    }

    function construirEnlaceMailto(correo, asunto) {
        var c = String(correo || '').trim();
        if (!c || c.indexOf('@') === -1) return null;
        var subj = 'Respuesta D\'Monster — ' + (asunto || 'Consulta');
        return 'mailto:' + encodeURIComponent(c) + '?subject=' + encodeURIComponent(subj);
    }

    async function renderizarRedesPublicas(contenedor) {
        if (!contenedor) return [];
        contenedor.textContent = '';
        var res = await obtenerRedesPublicas();
        var lista = (res.redes || []).filter(function (r) {
            return r && r.url && validarUrlRedSocial(r.red, r.url).valido;
        });
        if (!lista.length) {
            contenedor.style.display = 'none';
            return [];
        }
        contenedor.style.display = '';
        lista.forEach(function (r) {
            var a = document.createElement('a');
            a.href = r.url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = ETIQUETAS_REDES[r.red] || r.red;
            a.setAttribute('data-red', r.red);
            contenedor.appendChild(a);
        });
        return lista;
    }

    var api = {
        validarUrlRedSocial: validarUrlRedSocial,
        registrarMensaje: registrarMensaje,
        listarMensajes: listarMensajes,
        actualizarEstado: actualizarEstado,
        obtenerRedesPublicas: obtenerRedesPublicas,
        listarRedesAdmin: listarRedesAdmin,
        guardarRedAdmin: guardarRedAdmin,
        construirEnlaceWhatsApp: construirEnlaceWhatsApp,
        construirEnlaceMailto: construirEnlaceMailto,
        renderizarRedesPublicas: renderizarRedesPublicas
    };

    if (root && typeof root === 'object') {
        root.dm = root.dm || {};
        root.dm.contacto = api;
    }
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
