/**
 * D'Monster — Etapa 3, Fase 2: Servicio Frontend de Pagos Digitales (Yape / Plin)
 * Encapsula las 8 RPC de Migración 13 y Supabase Storage (Migración 14).
 * Sin almacenamiento de comprobantes/secretos en localStorage ni URLs firmadas en logs.
 */
(function (global) {
    'use strict';

    var BUCKET_QR = 'qr-pagos';
    var BUCKET_COMPROBANTES = 'comprobantes-pagos';
    var MAX_QR_BYTES = 2 * 1024 * 1024;
    var MAX_COMP_BYTES = 5 * 1024 * 1024;
    var MIME_QR = ['image/png', 'image/jpeg', 'image/webp'];
    var MIME_COMP = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

    function sb() {
        return global.dm && global.dm.supabase ? global.dm.supabase : null;
    }

    function logSeguro(nivel, evento, msg, ctx) {
        try {
            if (global.dm && global.dm.logger && typeof global.dm.logger[nivel] === 'function') {
                global.dm.logger[nivel](evento, msg, ctx || {});
            }
        } catch (_) {}
    }

    function uuidSeguro() {
        if (global.crypto && typeof global.crypto.randomUUID === 'function') {
            return global.crypto.randomUUID();
        }
        return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    async function validarMagicBytes(file) {
        var buf = await file.slice(0, 12).arrayBuffer();
        var b = new Uint8Array(buf);
        var esPng = b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47;
        var esJpg = b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
        var esWebp = b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
                     b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
        var esPdf = b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;
        if (esPng) return 'image/png';
        if (esJpg) return 'image/jpeg';
        if (esWebp) return 'image/webp';
        if (esPdf) return 'application/pdf';
        return null;
    }

    function extPorMime(mime) {
        if (mime === 'image/png') return 'png';
        if (mime === 'image/jpeg') return 'jpg';
        if (mime === 'image/webp') return 'webp';
        if (mime === 'application/pdf') return 'pdf';
        return 'bin';
    }

    async function invocarRpc(nombre, params) {
        var cliente = sb();
        if (!cliente) {
            return { ok: false, error: 'Cliente Supabase no disponible.', data: null };
        }
        try {
            var r = await cliente.rpc(nombre, params || {});
            if (r.error) {
                return { ok: false, error: r.error.message || 'Error en RPC ' + nombre, codigo: r.error.code || null, data: null };
            }
            if (r.data && r.data.error) {
                return { ok: false, error: r.data.error, codigo: r.data.codigo || 'RECHAZO_NEGOCIO', data: r.data };
            }
            return { ok: true, error: null, data: r.data };
        } catch (err) {
            return { ok: false, error: (err && err.message) || 'Error de conexión.', codigo: 'ERROR_RED', data: null };
        }
    }

    function obtenerUrlQrPublica(referenciaQr) {
        if (!referenciaQr) return '';
        if (/^https?:\/\//i.test(referenciaQr) || referenciaQr.startsWith('assets/')) {
            return referenciaQr;
        }
        var cliente = sb();
        if (!cliente || !cliente.storage) return referenciaQr;
        var pub = cliente.storage.from(BUCKET_QR).getPublicUrl(referenciaQr);
        return (pub && pub.data && pub.data.publicUrl) ? pub.data.publicUrl : referenciaQr;
    }

    async function subirImagenQr(metodoPago, file) {
        var met = String(metodoPago || '').toLowerCase().trim();
        if (met !== 'yape' && met !== 'plin') {
            return { ok: false, error: 'Método inválido para QR.' };
        }
        if (!file || typeof file.slice !== 'function') {
            return { ok: false, error: 'Archivo de imagen inválido.' };
        }
        if (file.size > MAX_QR_BYTES) {
            return { ok: false, error: 'La imagen QR supera el límite de 2 MB.' };
        }
        var mimeReal = await validarMagicBytes(file);
        if (!mimeReal || MIME_QR.indexOf(mimeReal) === -1) {
            return { ok: false, error: 'Formato de imagen QR no permitido (use PNG, JPEG o WebP real).' };
        }
        var cliente = sb();
        if (!cliente || !cliente.storage) return { ok: false, error: 'Storage no disponible.' };
        var pathObj = met + '/' + uuidSeguro() + '.' + extPorMime(mimeReal);
        var up = await cliente.storage.from(BUCKET_QR).upload(pathObj, file, {
            contentType: mimeReal,
            upsert: false
        });
        if (up.error) {
            return { ok: false, error: up.error.message || 'No se pudo subir la imagen QR.' };
        }
        logSeguro('info', 'QR_IMAGEN_SUBIDA', 'Imagen QR cargada en Storage', { metodo: met });
        return { ok: true, path: pathObj, publicUrl: obtenerUrlQrPublica(pathObj) };
    }

    async function subirComprobantePrivado(file) {
        if (!file || typeof file.slice !== 'function') {
            return { ok: false, error: 'Archivo de comprobante inválido.' };
        }
        if (file.size > MAX_COMP_BYTES) {
            return { ok: false, error: 'El comprobante supera el límite de 5 MB.' };
        }
        var mimeReal = await validarMagicBytes(file);
        if (!mimeReal || MIME_COMP.indexOf(mimeReal) === -1) {
            return { ok: false, error: 'Formato de comprobante no permitido (PNG, JPEG, WebP o PDF).' };
        }
        var cliente = sb();
        if (!cliente || !cliente.storage) return { ok: false, error: 'Storage no disponible.' };
        var authRes = await cliente.auth.getUser();
        var uid = authRes && authRes.data && authRes.data.user ? authRes.data.user.id : null;
        if (!uid) return { ok: false, error: 'Sesión no autenticada para subir comprobante.' };
        var pathObj = uid + '/' + uuidSeguro() + '.' + extPorMime(mimeReal);
        var up = await cliente.storage.from(BUCKET_COMPROBANTES).upload(pathObj, file, {
            contentType: mimeReal,
            upsert: false
        });
        if (up.error) {
            return { ok: false, error: up.error.message || 'No se pudo subir el comprobante privado.' };
        }
        return { ok: true, path: pathObj };
    }

    async function obtenerUrlFirmadaComprobante(pathObj, segundos) {
        if (!pathObj) return { ok: false, error: 'Sin ruta de comprobante.' };
        var cliente = sb();
        if (!cliente || !cliente.storage) return { ok: false, error: 'Storage no disponible.' };
        var r = await cliente.storage.from(BUCKET_COMPROBANTES).createSignedUrl(pathObj, segundos || 120);
        if (r.error || !r.data || !r.data.signedUrl) {
            return { ok: false, error: (r.error && r.error.message) || 'No se pudo generar enlace temporal.' };
        }
        return { ok: true, signedUrl: r.data.signedUrl };
    }

    var api = {
        BUCKET_QR: BUCKET_QR,
        BUCKET_COMPROBANTES: BUCKET_COMPROBANTES,
        obtenerUrlQrPublica: obtenerUrlQrPublica,
        subirImagenQr: subirImagenQr,
        subirComprobantePrivado: subirComprobantePrivado,
        obtenerUrlFirmadaComprobante: obtenerUrlFirmadaComprobante,
        consultarQrsActivos: function () {
            return invocarRpc('fn_qr_consultar_activos', {});
        },
        configurarQrAdmin: function (p) {
            return invocarRpc('fn_admin_configurar_qr_pago', {
                p_metodo_pago: p.metodoPago,
                p_nombre_destinatario: p.nombreDestinatario,
                p_referencia_qr: p.referenciaQr,
                p_activo: Boolean(p.activo),
                p_version_esperada: Number(p.versionEsperada)
            });
        },
        registrarSolicitud: function (p) {
            return invocarRpc('fn_pago_digital_registrar_solicitud', {
                p_origen_tipo: p.origenTipo,
                p_metodo_pago: p.metodoPago,
                p_clave_idempotencia: p.claveIdempotencia || ('pd-' + uuidSeguro()),
                p_comanda_id: p.comandaId || null,
                p_pedido_id: p.pedidoId || null,
                p_clave_operacion_origen: p.claveOperacionOrigen || null,
                p_importe_pos: p.importePos !== undefined ? p.importePos : null,
                p_numero_operacion: p.numeroOperacion || null,
                p_comprobante_path: p.comprobantePath || null
            });
        },
        listarPendientes: function (estado) {
            return invocarRpc('fn_pago_digital_listar_pendientes', {
                p_estado: estado === undefined ? 'pendiente_validacion' : estado
            });
        },
        consultarSolicitud: function (p) {
            return invocarRpc('fn_pago_digital_consultar_solicitud', {
                p_solicitud_id: p.solicitudId || null,
                p_comanda_id: p.comandaId || null,
                p_clave_operacion_origen: p.claveOperacionOrigen || null
            });
        },
        aprobarSolicitud: function (p) {
            return invocarRpc('fn_pago_digital_aprobar', {
                p_solicitud_id: p.solicitudId,
                p_version_esperada: Number(p.versionEsperada),
                p_observacion: p.observacion || null
            });
        },
        rechazarSolicitud: function (p) {
            return invocarRpc('fn_pago_digital_rechazar', {
                p_solicitud_id: p.solicitudId,
                p_motivo: p.motivo,
                p_version_esperada: Number(p.versionEsperada)
            });
        },
        cancelarSolicitud: function (p) {
            return invocarRpc('fn_pago_digital_cancelar', {
                p_solicitud_id: p.solicitudId,
                p_motivo: p.motivo,
                p_version_esperada: Number(p.versionEsperada)
            });
        }
    };

    global.dm = global.dm || {};
    global.dm.pagosDigitales = Object.freeze(api);
})(window);
