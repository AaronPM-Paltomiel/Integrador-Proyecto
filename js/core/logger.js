// =============================================================================
// D'Monster - Logger Estructurado en Navegador (Bloque Academico 1 - Fase M1)
//
// Namespace publico: window.dm.logger
//
// Caracteristicas:
// - Registros JSON estructurados con niveles INFO, WARN y ERROR.
// - Timestamp ISO 8601, entorno, modulo, evento, resultado, duracion_ms,
//   correlacion_id y error_codigo.
// - Sanitizacion estricta y lista permitida (allowlist) de campos:
//   jamas registra JWTs, contrasenas, API keys, telefonos, correos, PII
//   ni payloads completos.
// - Buffer circular en memoria (sin localStorage ni red) y deduplicacion
//   de eventos repetidos en ventana corta.
// - Aislamiento total de errores: un fallo del logger nunca interrumpe
//   autenticacion, pedidos ni ventas.

(function () {
    'use strict';

    window.dm = window.dm || {};

    var NIVELES = Object.freeze({
        INFO: 10,
        WARN: 20,
        ERROR: 30
    });

    var NOMBRES_NIVEL = Object.freeze(['INFO', 'WARN', 'ERROR']);
    var MAX_BUFFER_HARD = 500;
    var DEFAULT_MAX_BUFFER = 200;
    var DEFAULT_DEDUP_MS = 1500;
    var MAX_STRING_LEN = 220;

    // Lista permitida estricta para `detalles`
    var ALLOWLIST_DETALLES = Object.freeze({
        proyecto_id: true,
        origen: true,
        forma_pago: true,
        http_status: true,
        pg_code: true,
        fuente: true,
        es_timeout_o_abort: true,
        filtro_estado: true,
        total_registros: true,
        pendientes: true,
        items_cantidad: true,
        rol: true,
        activo: true,
        cache_hit: true,
        forzar_refresco: true,
        nuevo_estado: true,
        origen_tipo: true,
        idempotente: true,
        motivo: true,
        entorno_detectado: true,
        origen_http: true,
        mensaje_seguro: true
    });

    // Claves sensibles prohibidas aunque aparezcan anidadas o en errores
    var CLAVES_PROHIBIDAS_RE = /^(password|pass|clave|secret|token|access_token|refresh_token|authorization|apikey|api_key|jwt|email|correo|telefono|phone|celular|cliente_nombre|cliente_telefono|cliente_direccion|cliente_distrito|direccion|notas|items|productos|p_items|p_productos|payload|body)$/i;

    var estado = {
        nivelMinimo: 'INFO',
        maxBuffer: DEFAULT_MAX_BUFFER,
        dedupVentanaMs: DEFAULT_DEDUP_MS,
        buffer: [],
        ultimasHuellas: new Map(),
        duplicadosOmitidos: 0,
        erroresInternos: 0,
        totalEmitidos: 0
    };

    function ahoraMs() {
        try {
            if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
                return performance.now();
            }
        } catch (_) {
            // Ignorar
        }
        return Date.now();
    }

    function obtenerEntornoSeguro() {
        try {
            var dm = window.dm || {};
            if (dm.env && typeof dm.env.entorno === 'string' && dm.env.entorno.trim() !== '') {
                return dm.env.entorno.trim().toLowerCase();
            }
            if (window.DM_ENV && typeof window.DM_ENV.ENTORNO === 'string' && window.DM_ENV.ENTORNO.trim() !== '') {
                return window.DM_ENV.ENTORNO.trim().toLowerCase();
            }
        } catch (_) {
            // Ignorar
        }
        return 'desconocido';
    }

    function normalizarNivel(nivel) {
        if (typeof nivel !== 'string') return null;
        var up = nivel.trim().toUpperCase();
        return Object.prototype.hasOwnProperty.call(NIVELES, up) ? up : null;
    }

    function sanitizarTexto(valor, maxLen) {
        if (valor === null || valor === undefined) return null;
        var txt = String(valor);
        // Redactar JWTs (header.payload.signature)
        txt = txt.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[JWT_REDACTADO]');
        // Redactar claves Supabase (publishable / secret)
        txt = txt.replace(/sb_(?:secret|publishable)_[A-Za-z0-9_-]+/gi, '[API_KEY_REDACTADA]');
        // Redactar encabezados Bearer
        txt = txt.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [TOKEN_REDACTADO]');
        // Redactar credenciales embebidas en URL
        txt = txt.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/g, '$1[CREDENCIALES_REDACTADAS]@');
        // Redactar correos electronicos
        txt = txt.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL_REDACTADO]');
        // Redactar telefonos (7 a 15 digitos, sin afectar UUIDs ni sufijos tecnicos con guiones)
        txt = txt.replace(/(^|[\s:;,(])(\+?\d[\d\s-]{6,14}\d)(?=$|[\s.,;)])/g, function (match, pref, num) {
            var digitos = num.replace(/\D/g, '');
            return (digitos.length >= 7 && digitos.length <= 15) ? (pref + '[TELEFONO_REDACTADO]') : match;
        });
        txt = txt.replace(/[\r\n\t]+/g, ' ').trim();
        var limite = typeof maxLen === 'number' && maxLen > 16 ? maxLen : MAX_STRING_LEN;
        if (txt.length > limite) {
            txt = txt.slice(0, limite - 3) + '...';
        }
        return txt;
    }

    function sanitizarIdentificador(valor, maxLen) {
        if (valor === null || valor === undefined) return null;
        var limpio = sanitizarTexto(valor, maxLen || 80);
        if (!limpio) return null;
        if (limpio.indexOf('[JWT_REDACTADO]') !== -1 || limpio.indexOf('[API_KEY_REDACTADA]') !== -1) {
            return null;
        }
        return limpio;
    }

    function sanitizarErrorTecnico(err, codigoExplicito) {
        var codigo = null;
        var mensaje = null;
        try {
            if (codigoExplicito !== undefined && codigoExplicito !== null && String(codigoExplicito).trim() !== '') {
                codigo = sanitizarIdentificador(String(codigoExplicito), 64);
            }
            if (err && typeof err === 'object') {
                if (!codigo) {
                    var cand = err.code || err.pgCode || err.httpStatus || err.status || err.name;
                    if (cand !== undefined && cand !== null && String(cand).trim() !== '') {
                        codigo = sanitizarIdentificador(String(cand), 64);
                    }
                }
                if (typeof err.message === 'string' && err.message.trim() !== '') {
                    mensaje = sanitizarTexto(err.message, 180);
                }
            } else if (typeof err === 'string' && err.trim() !== '') {
                mensaje = sanitizarTexto(err, 180);
            }
        } catch (_) {
            // Ignorar
        }
        return {
            error_codigo: codigo,
            mensaje_seguro: mensaje
        };
    }

    function sanitizarDetalles(detallesRaw) {
        if (!detallesRaw || typeof detallesRaw !== 'object' || Array.isArray(detallesRaw)) {
            return null;
        }
        var limpio = {};
        var count = 0;
        var keys = Object.keys(detallesRaw);
        for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            if (!Object.prototype.hasOwnProperty.call(ALLOWLIST_DETALLES, k)) continue;
            if (CLAVES_PROHIBIDAS_RE.test(k)) continue;
            var v = detallesRaw[k];
            if (v === undefined || v === null) continue;
            if (typeof v === 'boolean') {
                limpio[k] = v;
                count++;
            } else if (typeof v === 'number' && Number.isFinite(v)) {
                limpio[k] = v;
                count++;
            } else if (typeof v === 'string') {
                var s = sanitizarTexto(v, 140);
                if (s !== null && s !== '') {
                    limpio[k] = s;
                    count++;
                }
            }
        }
        return count > 0 ? limpio : null;
    }

    function limpiarHuellasAntiguas(ahoraEpoch) {
        if (estado.ultimasHuellas.size <= 100) return;
        estado.ultimasHuellas.forEach(function (ts, key) {
            if ((ahoraEpoch - ts) > (estado.dedupVentanaMs * 2)) {
                estado.ultimasHuellas.delete(key);
            }
        });
    }

    function emitirConsola(nivel, jsonStr) {
        if (typeof console === 'undefined') return;
        if (nivel === 'ERROR' && typeof console.error === 'function') {
            console.error(jsonStr);
        } else if (nivel === 'WARN' && typeof console.warn === 'function') {
            console.warn(jsonStr);
        } else if (typeof console.info === 'function') {
            console.info(jsonStr);
        } else if (typeof console.log === 'function') {
            console.log(jsonStr);
        }
    }

    function configurar(opciones) {
        try {
            var opts = opciones || {};
            if (opts.nivelMinimo !== undefined) {
                var lvl = normalizarNivel(opts.nivelMinimo);
                if (lvl) estado.nivelMinimo = lvl;
            }
            if (typeof opts.maxBuffer === 'number' && Number.isInteger(opts.maxBuffer) && opts.maxBuffer >= 10) {
                estado.maxBuffer = Math.min(opts.maxBuffer, MAX_BUFFER_HARD);
                if (estado.buffer.length > estado.maxBuffer) {
                    estado.buffer = estado.buffer.slice(estado.buffer.length - estado.maxBuffer);
                }
            }
            if (typeof opts.dedupVentanaMs === 'number' && Number.isFinite(opts.dedupVentanaMs) && opts.dedupVentanaMs >= 0) {
                estado.dedupVentanaMs = Math.min(opts.dedupVentanaMs, 30000);
            }
            return {
                ok: true,
                nivelMinimo: estado.nivelMinimo,
                maxBuffer: estado.maxBuffer,
                dedupVentanaMs: estado.dedupVentanaMs
            };
        } catch (_) {
            estado.erroresInternos++;
            return { ok: false };
        }
    }

    function registrar(entrada) {
        try {
            var e = entrada || {};
            var nivel = normalizarNivel(e.nivel) || 'INFO';
            if (NIVELES[nivel] < NIVELES[estado.nivelMinimo]) {
                return { emitido: false, motivo: 'nivel_filtrado' };
            }

            var modulo = sanitizarIdentificador(e.modulo || 'app', 48) || 'app';
            var evento = sanitizarIdentificador(e.evento || 'evento', 64) || 'evento';
            var resultado = sanitizarIdentificador(e.resultado || (nivel === 'ERROR' ? 'error_tecnico' : 'ok'), 48) || 'ok';
            var correlacionId = sanitizarIdentificador(e.correlacionId !== undefined ? e.correlacionId : e.correlacion_id, 80);

            var errInfo = sanitizarErrorTecnico(e.error, e.errorCodigo !== undefined ? e.errorCodigo : e.error_codigo);
            var detallesObj = sanitizarDetalles(e.detalles);
            if (errInfo.mensaje_seguro && (!detallesObj || !detallesObj.mensaje_seguro)) {
                detallesObj = detallesObj || {};
                detallesObj.mensaje_seguro = errInfo.mensaje_seguro;
            }

            var duracionMs = null;
            var durRaw = e.duracionMs !== undefined ? e.duracionMs : e.duracion_ms;
            if (typeof durRaw === 'number' && Number.isFinite(durRaw) && durRaw >= 0) {
                duracionMs = Math.round(durRaw * 100) / 100;
            }

            var ahoraEpoch = Date.now();
            if (estado.dedupVentanaMs > 0) {
                var huella = [
                    nivel,
                    modulo,
                    evento,
                    resultado,
                    correlacionId || '',
                    errInfo.error_codigo || '',
                    detallesObj && detallesObj.mensaje_seguro ? detallesObj.mensaje_seguro : ''
                ].join('|');
                var prevTs = estado.ultimasHuellas.get(huella);
                if (typeof prevTs === 'number' && (ahoraEpoch - prevTs) < estado.dedupVentanaMs) {
                    estado.duplicadosOmitidos++;
                    return { emitido: false, motivo: 'duplicado' };
                }
                estado.ultimasHuellas.set(huella, ahoraEpoch);
                limpiarHuellasAntiguas(ahoraEpoch);
            }

            var registro = {
                timestamp: new Date(ahoraEpoch).toISOString(),
                nivel: nivel,
                entorno: obtenerEntornoSeguro(),
                modulo: modulo,
                evento: evento,
                resultado: resultado,
                duracion_ms: duracionMs,
                correlacion_id: correlacionId,
                error_codigo: errInfo.error_codigo
            };
            if (detallesObj) {
                registro.detalles = detallesObj;
            }

            var jsonStr = JSON.stringify(registro);

            if (estado.buffer.length >= estado.maxBuffer) {
                estado.buffer.shift();
            }
            estado.buffer.push(registro);
            estado.totalEmitidos++;

            emitirConsola(nivel, jsonStr);
            return { emitido: true, registro: registro };
        } catch (_) {
            estado.erroresInternos++;
            return { emitido: false, motivo: 'error_interno_logger' };
        }
    }

    function info(modulo, evento, datos) {
        var d = datos && typeof datos === 'object' ? Object.assign({}, datos, { nivel: 'INFO', modulo: modulo, evento: evento }) : { nivel: 'INFO', modulo: modulo, evento: evento };
        return registrar(d);
    }

    function warn(modulo, evento, datos) {
        var d = datos && typeof datos === 'object' ? Object.assign({}, datos, { nivel: 'WARN', modulo: modulo, evento: evento }) : { nivel: 'WARN', modulo: modulo, evento: evento };
        return registrar(d);
    }

    function error(modulo, evento, datos) {
        var d = datos && typeof datos === 'object' ? Object.assign({}, datos, { nivel: 'ERROR', modulo: modulo, evento: evento }) : { nivel: 'ERROR', modulo: modulo, evento: evento };
        return registrar(d);
    }

    function iniciarMedicion() {
        var inicio = ahoraMs();
        return function finalizar() {
            var fin = ahoraMs();
            var diff = fin - inicio;
            return diff >= 0 ? Math.round(diff * 100) / 100 : 0;
        };
    }

    function crearCorrelacionId(prefijo) {
        try {
            var p = sanitizarIdentificador(prefijo || 'dm', 16) || 'dm';
            p = p.replace(/[^a-zA-Z0-9_-]/g, '');
            var rand = '';
            if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
                rand = crypto.randomUUID().slice(0, 8);
            } else {
                rand = Math.random().toString(36).slice(2, 10);
            }
            return p + '-' + Date.now().toString(36) + '-' + rand;
        } catch (_) {
            return 'dm-' + Date.now().toString(36);
        }
    }

    function obtenerRegistros(filtros) {
        try {
            var f = filtros || {};
            var nivel = f.nivel ? normalizarNivel(f.nivel) : null;
            var modulo = f.modulo ? String(f.modulo).trim() : null;
            var lista = estado.buffer.filter(function (r) {
                if (nivel && r.nivel !== nivel) return false;
                if (modulo && r.modulo !== modulo) return false;
                return true;
            });
            if (typeof f.limite === 'number' && f.limite > 0 && lista.length > f.limite) {
                lista = lista.slice(lista.length - f.limite);
            }
            return lista.map(function (r) {
                return Object.assign({}, r, r.detalles ? { detalles: Object.assign({}, r.detalles) } : {});
            });
        } catch (_) {
            estado.erroresInternos++;
            return [];
        }
    }

    function obtenerEstadisticas() {
        var conteo = { INFO: 0, WARN: 0, ERROR: 0 };
        for (var i = 0; i < estado.buffer.length; i++) {
            var n = estado.buffer[i].nivel;
            if (Object.prototype.hasOwnProperty.call(conteo, n)) conteo[n]++;
        }
        return {
            nivelMinimo: estado.nivelMinimo,
            maxBuffer: estado.maxBuffer,
            enBuffer: estado.buffer.length,
            totalEmitidos: estado.totalEmitidos,
            duplicadosOmitidos: estado.duplicadosOmitidos,
            erroresInternos: estado.erroresInternos,
            porNivel: conteo
        };
    }

    function exportarEvidencias(opciones) {
        try {
            var opts = opciones || {};
            var registros = obtenerRegistros({
                nivel: opts.nivel,
                modulo: opts.modulo,
                limite: typeof opts.limite === 'number' ? opts.limite : estado.maxBuffer
            });
            var paquete = {
                formato: 'dmonster-logs-m1-v1',
                generado_en: new Date().toISOString(),
                entorno: obtenerEntornoSeguro(),
                nota_arquitectura: 'Logs locales de navegador en memoria (no equivale a monitoreo centralizado de servidor).',
                estadisticas: obtenerEstadisticas(),
                registros: registros
            };
            var json = JSON.stringify(paquete, null, 2);

            if (opts.descargar === true && typeof document !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
                try {
                    var blob = new Blob([json], { type: 'application/json' });
                    var url = URL.createObjectURL(blob);
                    var a = document.createElement('a');
                    a.href = url;
                    a.download = 'dmonster-logs-m1-' + obtenerEntornoSeguro() + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
                } catch (_) {
                    estado.erroresInternos++;
                }
            }

            return { ok: true, paquete: paquete, json: json };
        } catch (_) {
            estado.erroresInternos++;
            return { ok: false, paquete: null, json: null };
        }
    }

    function limpiarBuffer() {
        try {
            estado.buffer = [];
            estado.ultimasHuellas.clear();
            return true;
        } catch (_) {
            estado.erroresInternos++;
            return false;
        }
    }

    // Permitir configurar nivel inicial opcional desde DM_ENV.LOG_LEVEL si existe
    try {
        if (window.DM_ENV && typeof window.DM_ENV.LOG_LEVEL === 'string') {
            configurar({ nivelMinimo: window.DM_ENV.LOG_LEVEL });
        }
    } catch (_) {
        // Ignorar
    }

    window.dm.logger = Object.freeze({
        NIVELES: Object.freeze(NOMBRES_NIVEL),
        configurar: configurar,
        registrar: registrar,
        info: info,
        warn: warn,
        error: error,
        iniciarMedicion: iniciarMedicion,
        crearCorrelacionId: crearCorrelacionId,
        obtenerRegistros: obtenerRegistros,
        obtenerEstadisticas: obtenerEstadisticas,
        exportarEvidencias: exportarEvidencias,
        limpiarBuffer: limpiarBuffer
    });
})();
