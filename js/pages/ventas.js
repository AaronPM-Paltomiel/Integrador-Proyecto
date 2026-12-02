var productosPOS = [];
var carritoPOS = [];
var pedidosClientes = [];
var graficoVentas = null;
var filtroPedidosActivo = 'todos';
var registrandoVentaPOS = false;

// ============================================================================
// GESTIÓN ROBUSTA DE IDEMPOTENCIA, EXCLUSIÓN MUTUA Y PERSISTENCIA (ETAPA 1)
// ============================================================================
// Nota de alcance de Web Locks API:
// Web Locks coordina exclusivamente contextos compatibles (pestañas/ventanas)
// del mismo origen y del mismo perfil de navegador. No provee exclusión entre
// dispositivos distintos ni perfiles/navegadores independientes (donde la
// protección final recae en clave_idempotencia UNIQUE + firma_operacion en BD).

var FORMATO_OP_POS_VERSION = 2;
var FIRMA_LOCAL_ALGORITMO = 'sha256-canonical-v1';
var PREFIJO_OP_V2 = 'dm_pos_op_v2::';
var PREFIJO_LOCK_POS = 'dm_pos_lock::';
var ROLES_POS_AUTORIZADOS = ['admin', 'supervisor', 'cajero'];
var METODOS_PAGO_VALIDOS = ['efectivo', 'tarjeta', 'yape', 'plin'];
var UUID_REGEX_POS = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
var MD5_HEX_REGEX_POS = /^[0-9a-fA-F]{32}$/;
var CLAVES_RESPUESTA_RPC_PERMITIDAS = new Set(['exito', 'venta_id', 'total', 'forma_pago', 'idempotente']);

// Respaldo en memoria ante fallo total de eliminación/escritura tras venta confirmada
var operacionConfirmadaPendienteLimpieza = null;

// Registro de ventas confirmadas por sesión (venta_id -> clave_idempotencia) para detectar
// respuestas HTTP 200 repetidas pertenecientes a otra operación dentro de la misma sesión.
var registroVentasConfirmadasMemoria = new Map();

function _obtenerClaveSesionVentasConfirmadas(usuarioId, env) {
    if (!usuarioId || !env?.envId) return null;
    return 'dm_pos_ventas_confirmadas::' + env.envId + '::' + String(usuarioId).trim();
}

function _obtenerClaveConfirmadaParaVentaId(ventaId, usuarioId, env) {
    if (typeof ventaId !== 'string' || !UUID_REGEX_POS.test(ventaId.trim())) return null;
    const vid = ventaId.trim().toLowerCase();
    const memKey = (env?.envId || '') + '::' + String(usuarioId || '').trim() + '::' + vid;
    if (registroVentasConfirmadasMemoria.has(memKey)) {
        return registroVentasConfirmadasMemoria.get(memKey);
    }
    const ssKey = _obtenerClaveSesionVentasConfirmadas(usuarioId, env);
    if (!ssKey) return null;
    try {
        const raw = sessionStorage.getItem(ssKey);
        if (!raw) return null;
        const mapa = JSON.parse(raw);
        if (mapa && typeof mapa === 'object' && typeof mapa[vid] === 'string') {
            return mapa[vid];
        }
    } catch (_) {}
    return null;
}

function _registrarVentaConfirmadaEnSesion(ventaId, claveIdempotencia, usuarioId, env) {
    if (typeof ventaId !== 'string' || !UUID_REGEX_POS.test(ventaId.trim()) || !claveIdempotencia) return;
    const vid = ventaId.trim().toLowerCase();
    const clave = String(claveIdempotencia).trim();
    const memKey = (env?.envId || '') + '::' + String(usuarioId || '').trim() + '::' + vid;
    registroVentasConfirmadasMemoria.set(memKey, clave);
    const ssKey = _obtenerClaveSesionVentasConfirmadas(usuarioId, env);
    if (!ssKey) return;
    try {
        let mapa = {};
        const raw = sessionStorage.getItem(ssKey);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) mapa = parsed;
        }
        mapa[vid] = clave;
        const keys = Object.keys(mapa);
        if (keys.length > 200) {
            for (const oldKey of keys.slice(0, keys.length - 200)) {
                delete mapa[oldKey];
            }
        }
        sessionStorage.setItem(ssKey, JSON.stringify(mapa));
    } catch (_) {}
}

// Aritmética monetaria exacta en centavos enteros (elimina errores de coma flotante IEEE-754)
function parsearMontoACentavos(valor) {
    if (valor === null || valor === undefined || valor === '' || typeof valor === 'boolean') {
        return null;
    }
    if (typeof valor === 'string') {
        const limpio = valor.trim();
        if (!/^-?\d+(?:\.\d{1,2})?$/.test(limpio)) return null;
        const negativo = limpio.startsWith('-');
        const sinSigno = negativo ? limpio.slice(1) : limpio;
        const partes = sinSigno.split('.');
        const entero = Number(partes[0]);
        const dec = Number(((partes[1] || '') + '00').slice(0, 2));
        const centavos = entero * 100 + dec;
        if (!Number.isSafeInteger(centavos)) return null;
        return negativo ? -centavos : centavos;
    }
    if (typeof valor === 'number') {
        if (!Number.isFinite(valor)) return null;
        const escalado = valor * 100;
        const redondeado = Math.round(escalado);
        if (!Number.isSafeInteger(redondeado) || Math.abs(escalado - redondeado) > 1e-5) {
            return null;
        }
        return redondeado;
    }
    return null;
}

function centavosAMonto(centavos) {
    if (!Number.isSafeInteger(centavos)) return 0;
    return Number((centavos / 100).toFixed(2));
}

function generarIdUnicoPOS(prefijo) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return prefijo ? (prefijo + '-' + crypto.randomUUID()) : crypto.randomUUID();
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        return prefijo ? (prefijo + '-' + hex) : hex;
    }
    return (prefijo || 'id') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
}

// Identificador único y revisión incremental del carrito u operación comercial actual
var carritoPOSId = generarIdUnicoPOS('cart');
var carritoPOSRevision = 0;

function reiniciarIdentidadCarritoPOS() {
    carritoPOSId = generarIdUnicoPOS('cart');
    carritoPOSRevision = 0;
    return carritoPOSId;
}

// Bloquear/desbloquear controles de edición del carrito mientras hay un envío POS en curso
function _actualizarControlesEdicionCarritoPOS(bloqueado) {
    const btnAgregar = document.getElementById('btn-agregar-carrito');
    if (btnAgregar) btnAgregar.disabled = Boolean(bloqueado);
    const botonesQuitar = document.querySelectorAll('#lista-carrito-pos button[data-pos-quitar="1"]');
    botonesQuitar.forEach((btn) => { btn.disabled = Boolean(bloqueado); });
}

// Comparación 1-a-1 de ítems actuales del carrito contra el payload inmutable de una operación confirmada
function _carritoCoincideConItemsOperacion(carritoActual, itemsOperacion) {
    if (!Array.isArray(carritoActual) || !Array.isArray(itemsOperacion)) return false;
    if (carritoActual.length !== itemsOperacion.length) return false;
    const usados = new Set();
    for (const itOp of itemsOperacion) {
        const idx = carritoActual.findIndex((c, i) => {
            if (usados.has(i)) return false;
            return (
                String(c.producto_id || '') === String(itOp.producto_id || '') &&
                String(c.variante_id || '') === String(itOp.variante_id || '') &&
                Number(c.cantidad) === Number(itOp.cantidad)
            );
        });
        if (idx === -1) return false;
        usados.add(idx);
    }
    return true;
}

// Identificador único de pestaña en sessionStorage
var POS_TAB_ID = (function () {
    try {
        let id = sessionStorage.getItem('dm_pos_tab_id');
        if (!id) {
            id = generarIdUnicoPOS('tab');
            sessionStorage.setItem('dm_pos_tab_id', id);
        }
        return id;
    } catch (_) {
        return generarIdUnicoPOS('tab');
    }
})();

// Fecha actual en zona horaria comercial de Perú (America/Lima), sin fallback a UTC
function obtenerFechaLimaPOS() {
    if (typeof window.dm?.ventas?.obtenerFechaPeru === 'function') {
        return window.dm.ventas.obtenerFechaPeru();
    }
    const partes = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Lima',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date());
    const get = (t) => (partes.find((p) => p.type === t) || {}).value || '';
    return [get('year'), get('month'), get('day')].join('-');
}

// Obtener descriptor canónico e inequívoco del entorno Supabase (fail-closed)
function obtenerEntornoSupabaseCanonico() {
    if (window.dm?.envError || !window.dm?.supabase || !window.dm?.env) {
        return null;
    }
    const env = window.dm.env;
    if (!env.envId || !env.canonicalOrigin || !env.entorno || !env.proyectoId) {
        return null;
    }
    return env;
}

// Construir el identificador legacy exacto (host + puerto) para migración sin split('_')
function obtenerIdEntornoLegacyExacto(env) {
    if (!env || !env.canonicalOrigin) return null;
    try {
        const parsed = new URL(env.canonicalOrigin);
        if (!parsed.hostname) return null;
        const hostPart = parsed.hostname.replace(/[^a-zA-Z0-9]/g, '_');
        const puertoExplicito = parsed.port && !((parsed.protocol === 'https:' && parsed.port === '443') || (parsed.protocol === 'http:' && parsed.port === '80'))
            ? ('_' + parsed.port)
            : '';
        return (hostPart + puertoExplicito).toLowerCase();
    } catch (_) {
        return null;
    }
}

// Clave única v2 en localStorage (sin colisiones ni split('_'))
function obtenerClaveStorageOperacionV2(usuarioId, envOpcional) {
    if (!usuarioId) return null;
    const env = envOpcional || obtenerEntornoSupabaseCanonico();
    if (!env) return null;
    return PREFIJO_OP_V2 + env.envId + '::' + String(usuarioId).trim();
}

// Nombre inequívoco del bloqueo exclusivo para Web Locks API
function obtenerNombreBloqueoPOS(usuarioId, envOpcional) {
    if (!usuarioId) return null;
    const env = envOpcional || obtenerEntornoSupabaseCanonico();
    if (!env) return null;
    return PREFIJO_LOCK_POS + env.envId + '::' + String(usuarioId).trim();
}

// Serialización JSON canónica estable (claves ordenadas recursivamente)
function serializarJsonCanonicoPOS(valor) {
    if (valor === null || typeof valor !== 'object') {
        return JSON.stringify(valor);
    }
    if (Array.isArray(valor)) {
        return '[' + valor.map((el) => serializarJsonCanonicoPOS(el)).join(',') + ']';
    }
    const claves = Object.keys(valor).sort();
    return '{' + claves.map((k) => JSON.stringify(k) + ':' + serializarJsonCanonicoPOS(valor[k])).join(',') + '}';
}

// Normalizar items exactamente en el formato enviado a fn_registrar_venta_pos
function normalizarItemsPayloadPOS(items) {
    if (!Array.isArray(items)) return [];
    return items.map((it) => ({
        producto_id: String(it.producto_id || '').trim(),
        variante_id: it.variante_id ? String(it.variante_id).trim() : null,
        cantidad: Number(it.cantidad)
    }));
}

// Firma local verificable SHA-256 sobre payload canónico.
// IMPORTANTE: Esta firma local (SHA-256) es independiente del hash MD5 de PostgreSQL
// (md5(jsonb_build_object(...)::TEXT)) porque PostgreSQL ordena claves JSONB por
// longitud y luego orden lexicográfico con formato propio. No se afirma equivalencia.
async function calcularFirmaLocalOperacion(payload) {
    const canonico = serializarJsonCanonicoPOS({
        p_origen: String(payload?.p_origen || '').trim(),
        p_forma_pago: String(payload?.p_forma_pago || '').trim().toLowerCase(),
        p_clave_idempotencia: String(payload?.p_clave_idempotencia || '').trim(),
        p_items: normalizarItemsPayloadPOS(payload?.p_items)
    });

    if (typeof crypto === 'undefined' || !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
        throw new Error('Web Crypto API (crypto.subtle.digest) no disponible para verificar firma local.');
    }

    const bytes = new TextEncoder().encode(canonico);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Mecanismo determinista de exclusión mutua entre pestañas mediante Web Locks API con ifAvailable: true
// - Elimina por completo heurísticas temporales (sin espera de 1500 ms).
// - Fail-closed si Web Locks no está disponible o fuera de contexto seguro.
// - Sin bloqueos falsos mediante localStorage ni IndexedDB.
async function ejecutarConBloqueoPOSExclusivo(usuarioId, operacionCallback) {
    if (!usuarioId) {
        return {
            adquirido: false,
            motivo: 'usuario_invalido',
            error: 'Se requiere un identificador de usuario válido para adquirir el bloqueo POS.'
        };
    }

    const env = obtenerEntornoSupabaseCanonico();
    if (!env) {
        const msg = window.dm?.envError || 'Configuración de Supabase no válida o ausente. Operación bloqueada (fail-closed).';
        mostrarAviso(msg, true);
        return {
            adquirido: false,
            motivo: 'entorno_invalido',
            error: msg
        };
    }

    const soporteWebLocks =
        typeof navigator !== 'undefined' &&
        navigator.locks &&
        typeof navigator.locks.request === 'function' &&
        (typeof window === 'undefined' || window.isSecureContext !== false);

    if (!soporteWebLocks) {
        const msg =
            'El navegador no admite Web Locks API o no se encuentra en un contexto seguro (HTTPS / localhost). ' +
            'Por seguridad contable, el registro de ventas queda bloqueado (fail-closed).';
        console.error('D\'Monster POS [FAIL-CLOSED]:', msg);
        mostrarAviso(msg, true);
        mostrarBannerEstadoBloqueo(
            'weblocks_no_disponible',
            '🔒 Bloqueo de seguridad: Web Locks no disponible',
            msg
        );
        return {
            adquirido: false,
            motivo: 'weblocks_no_disponible',
            error: msg
        };
    }

    const lockName = obtenerNombreBloqueoPOS(usuarioId, env);

    return await navigator.locks.request(
        lockName,
        { mode: 'exclusive', ifAvailable: true },
        async (lock) => {
            if (!lock) {
                const msg =
                    'Ya existe una operación POS en curso para tu usuario en otra pestaña o proceso de este navegador. ' +
                    'No se generó ninguna clave nueva ni se encoló un cobro automático. Espera a que finalice y verifica el historial.';
                mostrarAviso(msg, true);
                return {
                    adquirido: false,
                    motivo: 'bloqueo_ocupado',
                    error: msg
                };
            }

            const resultado = await operacionCallback(env);
            return {
                adquirido: true,
                resultado: resultado
            };
        }
    );
}

// Revalidar sesión real, usuario autenticado, rol activo y entorno DENTRO del bloqueo
async function _validarContextoDentroBloqueo(usuarioEsperadoId, envEsperadoId, opciones) {
    const exigirRolPOS = opciones?.exigirRolPOS !== false;
    const envActual = obtenerEntornoSupabaseCanonico();

    if (!envActual) {
        return {
            valido: false,
            motivo: 'entorno_invalido',
            error: window.dm?.envError || 'Configuración de entorno inválida o bloqueada.'
        };
    }

    if (envEsperadoId && envActual.envId !== envEsperadoId) {
        return {
            valido: false,
            motivo: 'entorno_cambiado',
            error: 'El entorno de Supabase cambió durante la operación. Operación abortada.'
        };
    }

    let userActual = null;
    try {
        const { data: userData, error: userErr } = await window.dm.supabase.auth.getUser();
        if (userErr) {
            const msg = String(userErr.message || '');
            const msgLow = msg.toLowerCase();
            if (msgLow.includes('failed to fetch') || msgLow.includes('network') || msgLow.includes('fetch')) {
                // Error de transporte al validar usuario: verificar al menos la sesión local para detectar cambio de usuario
                const sesLocal = await window.dm.auth.obtenerSesion();
                if (!sesLocal || !sesLocal.user) {
                    return { valido: false, motivo: 'sin_sesion', error: 'No existe una sesión activa.' };
                }
                if (String(sesLocal.user.id) !== String(usuarioEsperadoId)) {
                    return {
                        valido: false,
                        motivo: 'cambio_usuario',
                        error: 'La sesión cambió a otro usuario durante la operación. Operación cancelada.'
                    };
                }
                return {
                    valido: false,
                    motivo: 'error_red_sesion',
                    error: 'No se pudo revalidar la sesión con el servidor por un problema de conexión.'
                };
            }
            return {
                valido: false,
                motivo: 'sesion_invalida',
                error: 'La sesión no es válida o expiró (' + msg + ').'
            };
        }
        userActual = userData?.user || null;
    } catch (err) {
        return {
            valido: false,
            motivo: 'error_red_sesion',
            error: 'Error de conexión al revalidar la sesión: ' + (err?.message || 'Error de red')
        };
    }

    if (!userActual || !userActual.id) {
        return {
            valido: false,
            motivo: 'sin_sesion',
            error: 'No existe un usuario autenticado activo.'
        };
    }

    if (String(userActual.id) !== String(usuarioEsperadoId)) {
        return {
            valido: false,
            motivo: 'cambio_usuario',
            error: 'El usuario autenticado cambió durante la operación. Se canceló el envío para proteger el aislamiento entre cajeros.'
        };
    }

    const perfilFresco = (typeof window.dm.auth?.obtenerPerfil === 'function')
        ? await window.dm.auth.obtenerPerfil(true)
        : null;

    const tieneRolPOS = Boolean(
        perfilFresco &&
        String(perfilFresco.id) === String(usuarioEsperadoId) &&
        perfilFresco.activo === true &&
        ROLES_POS_AUTORIZADOS.includes(perfilFresco.rol)
    );

    if (exigirRolPOS && !tieneRolPOS) {
        return {
            valido: false,
            motivo: 'sin_permisos_pos',
            perfil: perfilFresco,
            env: envActual,
            error: 'Tu cuenta no cuenta con rol activo autorizado (cajero, supervisor o administrador) para operar el POS.'
        };
    }

    return {
        valido: true,
        usuarioId: userActual.id,
        perfil: perfilFresco,
        tieneRolPOS: tieneRolPOS,
        env: envActual
    };
}

// Validar estructura completa y firma SHA-256 de una operación v2
async function _validarEstructuraOperacionV2(op, usuarioId, env) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
        return { estado: 'operacion_corrupta', error: 'Registro almacenado no es un objeto JSON válido.' };
    }

    // Verificar pertenencia de usuario antes de todo (nunca eliminar registro ajeno)
    if (typeof op.usuario_id === 'string' && op.usuario_id.trim() !== '' && op.usuario_id.trim() !== String(usuarioId).trim()) {
        return {
            estado: 'operacion_otro_usuario',
            error: 'La operación almacenada pertenece a otro usuario.',
            op: op
        };
    }

    // Verificar pertenencia de entorno (nunca mezclar local y producción)
    if (
        (typeof op.entorno_id === 'string' && op.entorno_id.trim() !== '' && op.entorno_id !== env.envId) ||
        (typeof op.entorno_origen === 'string' && op.entorno_origen.trim() !== '' && op.entorno_origen !== env.canonicalOrigin)
    ) {
        return {
            estado: 'operacion_otro_entorno',
            error: 'La operación almacenada pertenece a otro entorno de Supabase.',
            op: op
        };
    }

    // Verificar campos obligatorios de versión 2 (sin contraseñas ni tokens)
    if (
        op.version !== FORMATO_OP_POS_VERSION ||
        typeof op.usuario_id !== 'string' || !op.usuario_id.trim() ||
        op.entorno_id !== env.envId ||
        op.entorno_origen !== env.canonicalOrigin ||
        typeof op.clave_idempotencia !== 'string' || !op.clave_idempotencia.trim() ||
        typeof op.carrito_id !== 'string' || !op.carrito_id.trim() ||
        typeof op.origen !== 'string' || !op.origen.trim() ||
        typeof op.forma_pago !== 'string' || !METODOS_PAGO_VALIDOS.includes(op.forma_pago) ||
        !op.payload || typeof op.payload !== 'object' ||
        !Array.isArray(op.payload.p_items) || op.payload.p_items.length === 0 ||
        op.payload.p_clave_idempotencia !== op.clave_idempotencia ||
        op.payload.p_origen !== op.origen ||
        op.payload.p_forma_pago !== op.forma_pago ||
        typeof op.firma_local !== 'string' || op.firma_local.length !== 64 ||
        typeof op.creado_en !== 'string' || !op.creado_en.trim() ||
        typeof op.estado !== 'string' || !op.estado.trim()
    ) {
        return {
            estado: 'operacion_corrupta',
            error: 'Estructura de operación persistida incompleta o inconsistente.',
            op: op
        };
    }

    // Recalcular firma local SHA-256 para comprobar integridad del payload
    try {
        const firmaEsperada = await calcularFirmaLocalOperacion(op.payload);
        if (firmaEsperada !== op.firma_local) {
            return {
                estado: 'operacion_corrupta',
                error: 'La firma local SHA-256 no coincide con el payload persistido.',
                op: op
            };
        }
    } catch (err) {
        return {
            estado: 'operacion_corrupta',
            error: 'No se pudo verificar la firma local: ' + (err?.message || 'Error criptográfico'),
            op: op
        };
    }

    return { estado: 'operacion_valida', op: op };
}

// Persistir operación v2 con verificación estricta de escritura y lectura (readback) dentro del bloqueo
async function _persistirOperacionConReadback(operacion, env) {
    if (!operacion || !operacion.usuario_id || !env) {
        return { ok: false, estado: 'error_escritura', error: 'Datos de operación o entorno inválidos.' };
    }

    const storageKey = obtenerClaveStorageOperacionV2(operacion.usuario_id, env);
    if (!storageKey) {
        return { ok: false, estado: 'error_escritura', error: 'No se pudo calcular la clave de almacenamiento.' };
    }

    let serializado;
    try {
        serializado = JSON.stringify(operacion);
    } catch (err) {
        return { ok: false, estado: 'error_escritura', error: 'No se pudo serializar la operación: ' + (err?.message || '') };
    }

    // 1. Escritura
    try {
        localStorage.setItem(storageKey, serializado);
    } catch (err) {
        const esQuota = err?.name === 'QuotaExceededError' || err?.code === 22 || err?.code === 1014;
        console.error('Error de escritura en localStorage:', err);
        return {
            ok: false,
            estado: 'error_escritura',
            esQuotaExceeded: esQuota,
            codigoError: err?.name || 'StorageWriteError',
            error: esQuota
                ? 'Almacenamiento local lleno (QuotaExceededError). No se enviará la venta para prevenir duplicados.'
                : ('Error de escritura en almacenamiento local: ' + (err?.message || 'Error desconocido'))
        };
    }

    // 2. Verificación de lectura (readback exacto + validación estructural y firma)
    let readback = null;
    try {
        readback = localStorage.getItem(storageKey);
    } catch (err) {
        console.error('Error de lectura en verificación readback:', err);
        return {
            ok: false,
            estado: 'error_lectura',
            motivo: 'readback_error_lectura',
            error: 'No se pudo verificar la lectura del almacenamiento local tras guardar: ' + (err?.message || '')
        };
    }

    if (readback !== serializado) {
        return {
            ok: false,
            estado: 'error_escritura',
            motivo: 'readback_fallido',
            error: 'Falló la verificación de lectura (readback) tras persistir la operación. Envío cancelado por seguridad.'
        };
    }

    try {
        const parsed = JSON.parse(readback);
        const validacion = await _validarEstructuraOperacionV2(parsed, operacion.usuario_id, env);
        if (validacion.estado !== 'operacion_valida') {
            return {
                ok: false,
                estado: 'error_escritura',
                motivo: 'readback_invalido',
                error: 'La verificación readback detectó un registro inválido: ' + (validacion.error || validacion.estado)
            };
        }
    } catch (err) {
        return {
            ok: false,
            estado: 'error_escritura',
            motivo: 'readback_parse_fallido',
            error: 'La lectura de verificación no devolvió JSON válido.'
        };
    }

    return { ok: true, estado: 'operacion_valida', storageKey: storageKey };
}

// Eliminar operación v2 únicamente si la clave coincide, con verificación explícita de borrado
function _eliminarOperacionConReadback(usuarioId, claveEsperada, env) {
    const storageKey = obtenerClaveStorageOperacionV2(usuarioId, env);
    if (!storageKey) {
        return { ok: false, estado: 'error_eliminacion', error: 'Entorno o usuario inválido al limpiar almacenamiento.' };
    }

    try {
        const raw = localStorage.getItem(storageKey);
        if (raw === null) {
            return { ok: true, yaInexistente: true };
        }

        if (claveEsperada) {
            let parsed = null;
            try {
                parsed = JSON.parse(raw);
            } catch (_) {
                return {
                    ok: false,
                    estado: 'error_eliminacion',
                    error: 'El registro en almacenamiento está corrupto; no se eliminó automáticamente.'
                };
            }
            if (!parsed || parsed.clave_idempotencia !== claveEsperada) {
                return {
                    ok: false,
                    estado: 'error_eliminacion',
                    error: 'La clave almacenada no coincide con la operación confirmada; se conservó por seguridad.'
                };
            }
        }

        localStorage.removeItem(storageKey);
        const verificacion = localStorage.getItem(storageKey);
        if (verificacion !== null) {
            return {
                ok: false,
                estado: 'error_eliminacion',
                error: 'La clave persistida permaneció en localStorage después de intentar eliminarla.'
            };
        }

        return { ok: true };
    } catch (err) {
        console.error('Error explícito al eliminar operación en localStorage:', err);
        return {
            ok: false,
            estado: 'error_eliminacion',
            codigoError: err?.name || 'StorageDeleteError',
            error: 'Error al eliminar la operación confirmada de localStorage: ' + (err?.message || 'Error desconocido')
        };
    }
}

// Convertir un registro legacy validado al formato v2
async function _construirOperacionV2DesdeLegacy(legacyOp, legacyKey, usuarioId, env) {
    const itemsNorm = normalizarItemsPayloadPOS(legacyOp.items || legacyOp.payload?.p_items);
    const origen = String(legacyOp.origen || legacyOp.payload?.p_origen || '').trim();
    const formaPago = String(legacyOp.forma_pago || legacyOp.payload?.p_forma_pago || '').trim().toLowerCase();
    const clave = String(legacyOp.clave_idempotencia || legacyOp.payload?.p_clave_idempotencia || '').trim();

    if (!clave || !origen || !METODOS_PAGO_VALIDOS.includes(formaPago) || itemsNorm.length === 0) {
        return null;
    }

    for (const it of itemsNorm) {
        if (!UUID_REGEX_POS.test(it.producto_id) || !Number.isInteger(it.cantidad) || it.cantidad <= 0) {
            return null;
        }
        if (it.variante_id !== null && !UUID_REGEX_POS.test(it.variante_id)) {
            return null;
        }
    }

    const payload = {
        p_origen: origen,
        p_items: itemsNorm,
        p_clave_idempotencia: clave,
        p_forma_pago: formaPago
    };
    const firmaLocal = await calcularFirmaLocalOperacion(payload);

    let creadoIso = new Date().toISOString();
    if (typeof legacyOp.creado_en === 'number' && Number.isFinite(legacyOp.creado_en)) {
        creadoIso = new Date(legacyOp.creado_en).toISOString();
    } else if (typeof legacyOp.creado_en === 'string' && legacyOp.creado_en.trim()) {
        creadoIso = legacyOp.creado_en.trim();
    }

    return {
        version: FORMATO_OP_POS_VERSION,
        entorno_id: env.envId,
        entorno_origen: env.canonicalOrigin,
        entorno_nombre: env.entorno,
        usuario_id: String(usuarioId).trim(),
        clave_idempotencia: clave,
        carrito_id: typeof legacyOp.carrito_id === 'string' && legacyOp.carrito_id.trim()
            ? legacyOp.carrito_id.trim()
            : ('legacy-' + clave),
        tab_id: typeof legacyOp.tab_id === 'string' ? legacyOp.tab_id : POS_TAB_ID,
        origen: origen,
        forma_pago: formaPago,
        total_estimado: (function () {
            const c = parsearMontoACentavos(legacyOp.total_estimado ?? legacyOp.total);
            return c !== null && c >= 0 ? centavosAMonto(c) : 0;
        })(),
        payload: payload,
        firma_local_algoritmo: FIRMA_LOCAL_ALGORITMO,
        firma_local: firmaLocal,
        creado_en: creadoIso,
        estado: 'resultado_incierto',
        intentos_envio: Number(legacyOp.intentos_envio || 1),
        hubo_resultado_incierto: true,
        venta_confirmada: null,
        migrada_desde: legacyKey,
        ultimo_evento: 'migrada_desde_legacy',
        ultimo_error: null
    };
}

// Migración segura y recuperable de operaciones legacy + lectura del estado v2 (SIEMPRE dentro del bloqueo)
// Nota: localStorage no provee transacciones atómicas entre múltiples claves.
// El protocolo copia primero a v2, verifica readback + SHA-256 y elimina la clave legacy
// solo después de confirmar la copia. Ante una interrupción entre escritura y borrado,
// la siguiente ejecución detecta la coincidencia de clave+firma y completa la limpieza.
async function _migrarYLeerEstadoOperacionInterna(usuarioId, env) {
    if (!usuarioId) {
        return { estado: 'operacion_otro_usuario', error: 'Usuario no identificado.' };
    }
    if (!env) {
        return { estado: 'operacion_otro_entorno', error: window.dm?.envError || 'Entorno Supabase no configurado.' };
    }

    // Si en esta sesión quedó una venta confirmada pendiente de limpieza en memoria
    if (
        operacionConfirmadaPendienteLimpieza &&
        operacionConfirmadaPendienteLimpieza.usuario_id === String(usuarioId).trim() &&
        operacionConfirmadaPendienteLimpieza.entorno_id === env.envId
    ) {
        const opPendienteMem = operacionConfirmadaPendienteLimpieza;
        const intentoBorrado = _eliminarOperacionConReadback(
            usuarioId,
            opPendienteMem.clave_idempotencia,
            env
        );
        if (!intentoBorrado.ok) {
            return {
                estado: 'operacion_valida',
                op: opPendienteMem,
                pendienteLimpieza: true,
                errorEliminacion: intentoBorrado.error
            };
        }
        operacionConfirmadaPendienteLimpieza = null;
        return {
            estado: 'limpieza_completada',
            op: opPendienteMem
        };
    }

    const uid = String(usuarioId).trim();
    const v2Key = obtenerClaveStorageOperacionV2(uid, env);
    const legacyEnvExacto = obtenerIdEntornoLegacyExacto(env);

    // 1. Leer clave actual v2 y enumerar claves legacy (capturando errores de lectura)
    let rawV2 = null;
    let todasLasClaves = [];
    try {
        rawV2 = localStorage.getItem(v2Key);
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k) todasLasClaves.push(k);
        }
    } catch (err) {
        return {
            estado: 'error_lectura',
            error: 'Error al leer localStorage: ' + (err?.message || 'Almacenamiento inaccesible'),
            storageKey: v2Key
        };
    }

    // Validar registro v2 existente (si lo hay)
    let estadoV2 = null;
    if (rawV2 !== null) {
        let parsedV2;
        try {
            parsedV2 = JSON.parse(rawV2);
        } catch (_) {
            return {
                estado: 'operacion_corrupta',
                error: 'El registro persistido en almacenamiento local contiene JSON inválido.',
                storageKey: v2Key
            };
        }
        estadoV2 = await _validarEstructuraOperacionV2(parsedV2, uid, env);
        if (estadoV2.estado !== 'operacion_valida') {
            return { ...estadoV2, storageKey: v2Key };
        }
    }

    // 2. Auditar claves legacy (sin utilizar split('_') para identificar entorno)
    const clavesLegacyCandidatas = todasLasClaves.filter(
        (k) => k.startsWith('dm_pos_operacion_') || k.startsWith('dm_pos_op_pendiente_')
    );

    const legacyValidosParaEsteContexto = [];
    const legacyConflictivosOAmbiguos = [];

    for (const k of clavesLegacyCandidatas) {
        let rawLegacy = null;
        try {
            rawLegacy = localStorage.getItem(k);
        } catch (err) {
            return {
                estado: 'error_lectura',
                error: 'Error al leer clave legacy ' + k + ': ' + (err?.message || ''),
                storageKey: k
            };
        }

        if (!rawLegacy) continue;

        let parsedLegacy = null;
        const sufijoExacto = legacyEnvExacto ? (legacyEnvExacto + '_' + uid) : null;
        const esClaveExactaDeUsuario = Boolean(
            (sufijoExacto && (k === 'dm_pos_operacion_' + sufijoExacto || k === 'dm_pos_op_pendiente_' + sufijoExacto)) ||
            k === 'dm_pos_operacion_default_' + uid ||
            k === 'dm_pos_op_pendiente_default_' + uid
        );
        try {
            parsedLegacy = JSON.parse(rawLegacy);
        } catch (_) {
            // Si la clave corresponde al usuario en este entorno o entorno ambiguo default, reportar sin borrar
            if (esClaveExactaDeUsuario) {
                legacyConflictivosOAmbiguos.push({
                    clave: k,
                    motivo: 'Clave legacy corrupta (JSON inválido) asociada a este usuario; retenida sin eliminar.'
                });
            }
            continue;
        }

        if (!parsedLegacy || typeof parsedLegacy !== 'object' || Array.isArray(parsedLegacy)) {
            if (esClaveExactaDeUsuario) {
                legacyConflictivosOAmbiguos.push({
                    clave: k,
                    motivo: 'Clave legacy con contenido JSON no estructurado para este usuario; retenida sin eliminar.'
                });
            }
            continue;
        }

        // Verificar usuario: si pertenece a otro usuario o carece de usuario verificable, NO migrar ni eliminar
        const legacyUid = typeof parsedLegacy.usuario_id === 'string' ? parsedLegacy.usuario_id.trim() : '';
        if (!legacyUid) {
            if (k.endsWith('_' + uid)) {
                legacyConflictivosOAmbiguos.push({
                    clave: k,
                    motivo: 'Operación legacy sin usuario_id verificable; retenida sin eliminar.'
                });
            }
            continue;
        }
        if (legacyUid !== uid) {
            // Pertenece a otro usuario: dejar completamente intacta
            continue;
        }

        // Verificar entorno de forma inequívoca (sin split('_') ni aceptar 'default' sin verificación)
        const envLegacy = typeof parsedLegacy.entorno_id === 'string' ? parsedLegacy.entorno_id.trim().toLowerCase() : '';
        const origenLegacy = typeof parsedLegacy.entorno_origen === 'string' ? parsedLegacy.entorno_origen.trim().toLowerCase() : '';

        const coincideEntorno =
            (origenLegacy && origenLegacy === env.canonicalOrigin.toLowerCase()) ||
            (envLegacy && envLegacy === env.envId.toLowerCase()) ||
            (envLegacy && legacyEnvExacto && envLegacy === legacyEnvExacto);

        if (!envLegacy && !origenLegacy) {
            legacyConflictivosOAmbiguos.push({
                clave: k,
                motivo: 'Operación legacy del usuario sin identificador de entorno verificable.'
            });
            continue;
        }

        if (envLegacy === 'default') {
            legacyConflictivosOAmbiguos.push({
                clave: k,
                motivo: 'Operación legacy con entorno ambiguo ("default"); requiere revisión manual.'
            });
            continue;
        }

        if (!coincideEntorno) {
            // Pertenece explícitamente a otro entorno verificado: NO tocar ni eliminar
            continue;
        }

        // Construir representación v2 para verificar estructura y payload
        const opV2Convertida = await _construirOperacionV2DesdeLegacy(parsedLegacy, k, uid, env);
        if (!opV2Convertida) {
            legacyConflictivosOAmbiguos.push({
                clave: k,
                motivo: 'Operación legacy con estructura o payload inválido.'
            });
            continue;
        }

        legacyValidosParaEsteContexto.push({
            legacyKey: k,
            opV2: opV2Convertida
        });
    }

    // Si existen claves legacy ambiguas/corruptas del mismo usuario, bloquear sin eliminarlas
    if (legacyConflictivosOAmbiguos.length > 0) {
        return {
            estado: 'migracion_ambigua_o_conflictiva',
            error: legacyConflictivosOAmbiguos.map((x) => x.motivo).join(' '),
            detalles: legacyConflictivosOAmbiguos
        };
    }

    // Si existen múltiples operaciones legacy válidas incompatibles, bloquear sin elegir arbitrariamente
    if (legacyValidosParaEsteContexto.length > 1) {
        const primero = legacyValidosParaEsteContexto[0].opV2;
        const todosIdenticos = legacyValidosParaEsteContexto.every(
            (x) => x.opV2.clave_idempotencia === primero.clave_idempotencia && x.opV2.firma_local === primero.firma_local
        );
        if (!todosIdenticos) {
            return {
                estado: 'migracion_ambigua_o_conflictiva',
                error: 'Se detectaron múltiples operaciones legacy incompatibles para este usuario y entorno. Se bloqueó el registro para revisión.',
                detalles: legacyValidosParaEsteContexto.map((x) => ({
                    clave: x.legacyKey,
                    clave_idempotencia: x.opV2.clave_idempotencia
                }))
            };
        }
    }

    // Si existe al menos una operación legacy válida para este usuario y entorno
    if (legacyValidosParaEsteContexto.length >= 1) {
        const candidato = legacyValidosParaEsteContexto[0];

        if (estadoV2 && estadoV2.estado === 'operacion_valida') {
            const actualV2 = estadoV2.op;
            const esMismaOperacion =
                actualV2.clave_idempotencia === candidato.opV2.clave_idempotencia &&
                actualV2.firma_local === candidato.opV2.firma_local;

            if (!esMismaOperacion) {
                // Conflicto entre operación actual v2 y legacy: NO sobrescribir ni borrar ninguna
                return {
                    estado: 'migracion_ambigua_o_conflictiva',
                    error: 'Conflicto entre una operación actual y una operación legacy con distinta clave o contenido. Requiere revisión.',
                    opActual: actualV2,
                    claveLegacy: candidato.legacyKey
                };
            }

            // Recuperación tras interrupción entre copia a v2 y borrado de legacy:
            // v2 ya pasó validación estructural + SHA-256; eliminar las claves legacy redundantes.
            for (const item of legacyValidosParaEsteContexto) {
                try {
                    localStorage.removeItem(item.legacyKey);
                    if (localStorage.getItem(item.legacyKey) !== null) {
                        return {
                            estado: 'error_eliminacion',
                            error: 'No se pudo completar la eliminación de la clave legacy tras recuperación: ' + item.legacyKey,
                            op: actualV2
                        };
                    }
                } catch (err) {
                    return {
                        estado: 'error_eliminacion',
                        error: 'Error al limpiar clave legacy tras interrupción: ' + (err?.message || ''),
                        op: actualV2
                    };
                }
            }

            return {
                estado: 'operacion_valida',
                op: actualV2,
                recuperadaDeInterrupcionLegacy: true
            };
        }

        // Migración estándar en 2 pasos (no atómica en localStorage, pero recuperable):
        // Paso 1: Copiar al formato v2 y verificar readback completo + SHA-256
        const resCopia = await _persistirOperacionConReadback(candidato.opV2, env);
        if (!resCopia.ok) {
            return {
                estado: resCopia.estado,
                error: 'No se pudo migrar la operación legacy al nuevo formato: ' + resCopia.error,
                claveLegacyConservada: candidato.legacyKey
            };
        }

        // Paso 2: Eliminar claves legacy ÚNICAMENTE tras verificar la copia v2
        for (const item of legacyValidosParaEsteContexto) {
            try {
                localStorage.removeItem(item.legacyKey);
                if (localStorage.getItem(item.legacyKey) !== null) {
                    return {
                        estado: 'error_eliminacion',
                        error: 'La operación se copió a v2 pero no pudo eliminarse la clave legacy: ' + item.legacyKey,
                        op: candidato.opV2
                    };
                }
            } catch (err) {
                return {
                    estado: 'error_eliminacion',
                    error: 'La operación se copió a v2 pero falló el borrado de la clave legacy: ' + (err?.message || ''),
                    op: candidato.opV2
                };
            }
        }

        return {
            estado: 'operacion_valida',
            op: candidato.opV2,
            migradaDesde: candidato.legacyKey
        };
    }

    // Sin legacy: devolver resultado de v2
    if (estadoV2 && estadoV2.estado === 'operacion_valida') {
        return estadoV2;
    }

    return { estado: 'operacion_inexistente' };
}

// Clasificación de respuestas del servidor alineada con respuestas reales de Fase 2
// y consciente del historial de la operación (primer intento vs reintento tras resultado incierto).
// NOTA: fn_registrar_venta_pos devuelve únicamente { exito, venta_id, total, forma_pago [, idempotente] }.
// Esta función NO afirma verificar clave_idempotencia, origen ni ítems desde la respuesta RPC porque la RPC
// no devuelve dichos campos; la correspondencia de venta_id con clave_idempotencia se comprueba por separado
// contra el registro de sesión y mediante consulta de solo lectura en public.ventas.
function clasificarRespuestaVenta(resultado, contextoOperacion) {
    const esReintento = Boolean(contextoOperacion?.esReintento);
    const huboInciertoPrevio = Boolean(contextoOperacion?.huboResultadoInciertoPrevio);
    const puedeEliminarEnRechazoDefinitivo = !esReintento && !huboInciertoPrevio;
    const formaPagoEsperada = typeof contextoOperacion?.formaPagoEsperada === 'string' && contextoOperacion.formaPagoEsperada.trim()
        ? contextoOperacion.formaPagoEsperada.trim().toLowerCase()
        : null;
    const claveEsperada = typeof contextoOperacion?.claveEsperada === 'string' && contextoOperacion.claveEsperada.trim()
        ? contextoOperacion.claveEsperada.trim()
        : null;
    const claveAsociadaPrevioVentaId = typeof contextoOperacion?.claveAsociadaPrevioVentaId === 'string' && contextoOperacion.claveAsociadaPrevioVentaId.trim()
        ? contextoOperacion.claveAsociadaPrevioVentaId.trim()
        : null;

    const httpStatus = typeof resultado?.httpStatus === 'number' ? resultado.httpStatus : null;
    const pgCode = resultado?.pgCode ? String(resultado.pgCode) : null;
    const fuente = resultado?.fuente || '';
    const data = resultado?.data || null;
    const errMsg = String(resultado?.error || data?.error || '').trim();

    // 1. Validación estricta de respuesta HTTP 2xx exitosa (coherencia estructural y contextual)
    if (
        fuente === 'rpc_ok' &&
        (httpStatus === null || (httpStatus >= 200 && httpStatus < 300)) &&
        !resultado?.error
    ) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'respuesta_inesperada',
                mensaje: 'Respuesta HTTP 200 con estructura inesperada (no es objeto JSON).'
            };
        }

        const clavesPresentes = Object.keys(data);
        const tieneClavesInesperadas = clavesPresentes.some((k) => !CLAVES_RESPUESTA_RPC_PERMITIDAS.has(k));
        if (tieneClavesInesperadas) {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'claves_inesperadas',
                mensaje: 'Respuesta HTTP 200 contiene campos inesperados ajenos al contrato de fn_registrar_venta_pos.'
            };
        }

        if (data.exito !== true) {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'exito_ausente_o_falso',
                mensaje: 'Respuesta HTTP 200 incompleta o sin bandera exito === true.'
            };
        }

        if (typeof data.venta_id !== 'string' || !UUID_REGEX_POS.test(data.venta_id.trim())) {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'uuid_invalido',
                mensaje: 'Respuesta HTTP 200 con venta_id ausente o UUID inválido.'
            };
        }

        const totalCentavosResp = parsearMontoACentavos(data.total);
        if (totalCentavosResp === null || totalCentavosResp < 0) {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'total_invalido',
                mensaje: 'Respuesta HTTP 200 con total inválido, no finito, negativo o fuera de precisión monetaria.'
            };
        }

        const formaPagoResp = typeof data.forma_pago === 'string' ? data.forma_pago.trim().toLowerCase() : '';
        if (!formaPagoResp || !METODOS_PAGO_VALIDOS.includes(formaPagoResp)) {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'forma_pago_invalida',
                mensaje: 'Respuesta HTTP 200 sin método de pago válido.'
            };
        }

        if (formaPagoEsperada && formaPagoResp !== formaPagoEsperada) {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'forma_pago_incoherente',
                mensaje: 'Respuesta HTTP 200 incoherente: método de pago devuelto (' + formaPagoResp + ') difiere del solicitado (' + formaPagoEsperada + ').'
            };
        }

        if (data.idempotente !== undefined && typeof data.idempotente !== 'boolean') {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'campo_idempotente_invalido',
                mensaje: 'Respuesta HTTP 200 con campo idempotente de tipo inválido.'
            };
        }

        if (claveEsperada && claveAsociadaPrevioVentaId && claveAsociadaPrevioVentaId !== claveEsperada) {
            return {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'venta_id_otra_operacion',
                mensaje: 'Respuesta HTTP 200 incoherente: el venta_id devuelto ya fue confirmado previamente para otra operación.'
            };
        }

        return {
            categoria: 'exito_confirmado',
            puedeEliminarOperacion: true,
            esIncierto: false,
            mensaje: 'Respuesta RPC estructuralmente válida y coherente con el método de pago solicitado.'
        };
    }

    // 2. Resultado incierto por transporte, timeout, abort, gateway 502/503/504 o respuesta inválida/incompleta
    if (
        fuente === 'transporte' ||
        fuente === 'respuesta_invalida' ||
        resultado?.esTimeoutOAbort === true ||
        httpStatus === 0 ||
        httpStatus === 408 ||
        httpStatus === 429 ||
        httpStatus === 502 ||
        httpStatus === 503 ||
        httpStatus === 504
    ) {
        return {
            categoria: 'resultado_incierto',
            puedeEliminarOperacion: false,
            esIncierto: true,
            mensaje: errMsg || 'Respuesta incompleta, inválida o interrupción de comunicación con el servidor.'
        };
    }

    // 3. Error interno del servidor (HTTP 5xx o excepciones WHEN OTHERS en PostgreSQL)
    if (
        (httpStatus !== null && httpStatus >= 500) ||
        errMsg === 'No se pudo registrar la venta en el servidor' ||
        errMsg === 'Se detecto un conflicto de unicidad'
    ) {
        return {
            categoria: 'error_interno',
            puedeEliminarOperacion: false,
            esIncierto: true,
            mensaje: errMsg || ('Error interno del servidor (HTTP ' + httpStatus + ').')
        };
    }

    // 4. Conflicto de idempotencia (mensajes exactos de fn_registrar_venta_pos)
    const mensajesConflictoExactos = [
        'La clave pertenece a otro usuario',
        'La clave ya fue utilizada con datos diferentes. No se modifico la venta original.',
        'La clave ya fue utilizada con otra operacion',
        'La clave ya existe, pero no tiene firma verificable. Se requiere revision manual.'
    ];
    if (mensajesConflictoExactos.includes(errMsg)) {
        return {
            categoria: 'conflicto_idempotencia',
            puedeEliminarOperacion: false,
            esIncierto: false,
            mensaje: errMsg
        };
    }

    // 5. Error de permisos (HTTP 401/403, PG 42501 o rechazo exacto de rol en RPC)
    if (
        httpStatus === 401 ||
        httpStatus === 403 ||
        pgCode === '42501' ||
        errMsg === 'Acceso denegado: se requiere rol de cajero, supervisor o administrador'
    ) {
        // Caso obligatorio: tras un intento incierto o reintento, NUNCA eliminar la operación
        // porque la venta original puede continuar registrada en PostgreSQL.
        return {
            categoria: 'error_permisos',
            puedeEliminarOperacion: puedeEliminarEnRechazoDefinitivo,
            esIncierto: !puedeEliminarEnRechazoDefinitivo,
            mensaje: errMsg || 'Acceso denegado por falta de permisos.'
        };
    }

    // 6. Rechazo de negocio determinista (validaciones previas al INSERT en fn_registrar_venta_pos)
    const rechazosNegocioExactos = [
        'La clave de idempotencia es obligatoria',
        'La clave supera 64 caracteres',
        'Metodo de pago invalido',
        'Origen de venta invalido',
        'La venta necesita al menos un producto',
        'Cantidad invalida en uno de los productos',
        'La cantidad debe ser mayor a cero',
        'Identificador de producto invalido',
        'Producto no disponible en la carta'
    ];
    const esRechazoNegocio =
        fuente === 'rpc_json_error' &&
        (
            rechazosNegocioExactos.includes(errMsg) ||
            errMsg.startsWith('Identificador de variante invalido para: ') ||
            errMsg.startsWith('Variante no disponible para: ')
        );

    if (esRechazoNegocio) {
        return {
            categoria: 'rechazo_negocio',
            puedeEliminarOperacion: puedeEliminarEnRechazoDefinitivo,
            esIncierto: !puedeEliminarEnRechazoDefinitivo,
            mensaje: errMsg
        };
    }

    // Cualquier otra respuesta no reconocida se trata conservadoramente como resultado incierto
    return {
        categoria: 'resultado_incierto',
        puedeEliminarOperacion: false,
        esIncierto: true,
        mensaje: errMsg || 'Respuesta inesperada del servidor; resultado incierto.'
    };
}

// Comprobación de solo lectura en public.ventas para verificar que el venta_id devuelto
// en HTTP 200 corresponde efectivamente a la clave_idempotencia, usuario, origen, forma_pago y total
// de la operación enviada (dado que fn_registrar_venta_pos no devuelve clave_idempotencia ni origen).
async function _verificarRespuestaExitosaContraServidor(ventaData, op, usuarioId, env) {
    if (!ventaData || !op || !usuarioId || !env) {
        return { coherente: false, motivo: 'Contexto insuficiente para verificar la respuesta en el servidor.' };
    }
    const ventaId = String(ventaData.venta_id || '').trim();
    const totalRespCentavos = parsearMontoACentavos(ventaData.total);
    if (!UUID_REGEX_POS.test(ventaId) || totalRespCentavos === null || totalRespCentavos < 0) {
        return { coherente: false, motivo: 'venta_id o total inválido en respuesta HTTP 200.' };
    }

    try {
        const { data, error } = await window.dm.supabase
            .from('ventas')
            .select('id, origen, total, forma_pago, clave_idempotencia, firma_operacion, registrado_por')
            .eq('id', ventaId);

        if (error) {
            return {
                coherente: false,
                motivo: 'No se pudo comprobar en el servidor la pertenencia del venta_id devuelto: ' + (error.message || 'Error de consulta')
            };
        }

        if (!Array.isArray(data) || data.length !== 1) {
            return {
                coherente: false,
                motivo: 'El venta_id devuelto en HTTP 200 no existe para este usuario o corresponde a otra operación inaccesible.'
            };
        }

        const row = data[0];
        if (String(row.clave_idempotencia || '') !== String(op.clave_idempotencia)) {
            return {
                coherente: false,
                motivo: 'Respuesta HTTP 200 incoherente: el venta_id devuelto pertenece a otra clave de idempotencia.'
            };
        }
        if (String(row.registrado_por || '') !== String(usuarioId)) {
            return {
                coherente: false,
                motivo: 'Respuesta HTTP 200 incoherente: el venta_id devuelto pertenece a otro usuario.'
            };
        }
        if (String(row.origen || '').trim() !== String(op.origen || '').trim()) {
            return {
                coherente: false,
                motivo: 'Respuesta HTTP 200 incoherente: el origen registrado en BD difiere del enviado.'
            };
        }
        if (String(row.forma_pago || '').trim().toLowerCase() !== String(op.forma_pago || '').trim().toLowerCase()) {
            return {
                coherente: false,
                motivo: 'Respuesta HTTP 200 incoherente: el método de pago registrado en BD difiere del enviado.'
            };
        }
        const totalDbCentavos = parsearMontoACentavos(row.total);
        if (totalDbCentavos === null || totalDbCentavos !== totalRespCentavos) {
            return {
                coherente: false,
                motivo: 'Respuesta HTTP 200 incoherente: el total devuelto difiere del total persistido en BD.'
            };
        }
        if (typeof row.firma_operacion !== 'string' || !MD5_HEX_REGEX_POS.test(row.firma_operacion.trim())) {
            return {
                coherente: false,
                motivo: 'La venta verificada en BD carece de firma_operacion válida.'
            };
        }

        return { coherente: true, ventaRow: row };
    } catch (err) {
        return {
            coherente: false,
            motivo: 'Error de comunicación al comprobar correspondencia del venta_id devuelto: ' + (err?.message || 'Error de red')
        };
    }
}

// Verificar correspondencia estricta entre la fila reconciliada en BD y la operación pendiente.
// NOTA IMPORTANTE DE AUDITORÍA:
// 1. Verificar firma_operacion con MD5_HEX_REGEX_POS demuestra únicamente que la fila tiene firma
//    no nula con formato MD5 de 32 hex; NO equivale a recalcular en cliente el md5(jsonb::text) de PostgreSQL.
// 2. El total estimado del navegador (op.total_estimado) NO es evidencia autoritativa del importe registrado:
//    si el precio de un producto cambió en PostgreSQL antes del registro, se valida la consistencia exacta
//    (en centavos enteros) entre cabecera y detalle_ventas y toda la identidad de ítems/variantes/cantidades,
//    aceptando el precio autoritativo del servidor sin generar falsos conflictos.
async function _verificarCorrespondenciaVentaReconciliada(ventaRow, op, usuarioId, env) {
    if (!ventaRow || typeof ventaRow !== 'object') {
        return { corresponde: false, motivo: 'Fila de venta ausente.' };
    }
    if (!env || op.entorno_id !== env.envId || op.entorno_origen !== env.canonicalOrigin) {
        return { corresponde: false, motivo: 'El entorno de la operación no coincide con el entorno activo.' };
    }
    if (String(ventaRow.registrado_por || '') !== String(usuarioId) || String(op.usuario_id) !== String(usuarioId)) {
        return { corresponde: false, motivo: 'El usuario propietario de la venta no coincide.' };
    }
    if (String(ventaRow.clave_idempotencia || '') !== String(op.clave_idempotencia)) {
        return { corresponde: false, motivo: 'La clave de idempotencia no coincide.' };
    }
    if (typeof ventaRow.id !== 'string' || !UUID_REGEX_POS.test(ventaRow.id)) {
        return { corresponde: false, motivo: 'Identificador de venta inválido.' };
    }
    if (typeof ventaRow.firma_operacion !== 'string' || !MD5_HEX_REGEX_POS.test(ventaRow.firma_operacion.trim())) {
        return { corresponde: false, motivo: 'La venta en el servidor carece de firma_operacion válida (MD5 32 hex).' };
    }
    if (String(ventaRow.origen || '').trim() !== String(op.origen || '').trim()) {
        return { corresponde: false, motivo: 'El origen de la venta en BD no coincide con la operación pendiente.' };
    }
    if (String(ventaRow.forma_pago || '').trim().toLowerCase() !== String(op.forma_pago || '').trim().toLowerCase()) {
        return { corresponde: false, motivo: 'El método de pago en BD no coincide con la operación pendiente.' };
    }

    const detalles = Array.isArray(ventaRow.detalle_ventas) ? ventaRow.detalle_ventas : null;
    const itemsOp = Array.isArray(op.payload?.p_items) ? op.payload.p_items : [];
    if (!detalles || detalles.length !== itemsOp.length) {
        return { corresponde: false, motivo: 'La cantidad de ítems en detalle_ventas no coincide con el payload original.' };
    }

    // Validación monetaria exacta en centavos enteros (0 centavos de tolerancia)
    const totalVentaCentavos = parsearMontoACentavos(ventaRow.total);
    if (totalVentaCentavos === null || totalVentaCentavos < 0) {
        return { corresponde: false, motivo: 'El total de la venta en BD no es un monto monetario válido.' };
    }

    let sumaDetallesCentavos = 0;
    for (const d of detalles) {
        const cant = Number(d?.cantidad);
        const precioCent = parsearMontoACentavos(d?.precio_unitario);
        const subCent = parsearMontoACentavos(d?.subtotal);
        if (!Number.isInteger(cant) || cant <= 0 || precioCent === null || precioCent < 0 || subCent === null || subCent < 0) {
            return { corresponde: false, motivo: 'Uno o más detalles en BD presentan cantidad, precio unitario o subtotal inválido.' };
        }
        if (precioCent * cant !== subCent) {
            return { corresponde: false, motivo: 'Inconsistencia monetaria en detalle_ventas: precio_unitario * cantidad !== subtotal.' };
        }
        sumaDetallesCentavos += subCent;
    }

    if (sumaDetallesCentavos !== totalVentaCentavos) {
        return { corresponde: false, motivo: 'El total de la cabecera en BD no coincide exactamente con la suma de subtotales de detalle_ventas.' };
    }

    // Resolver nombres esperados de variantes si hay variante_id en el payload
    const varianteIds = itemsOp.map((it) => it.variante_id).filter(Boolean);
    const mapaVarianteNombre = new Map();
    if (varianteIds.length > 0) {
        // 1. Buscar primero en catálogo en memoria
        for (const p of productosPOS || []) {
            for (const v of p.variantes_producto || []) {
                if (v && v.id) mapaVarianteNombre.set(String(v.id), String(v.nombre || ''));
            }
        }
        // 2. Completar desde BD si faltara alguna variante
        const faltantes = varianteIds.filter((vid) => !mapaVarianteNombre.has(String(vid)));
        if (faltantes.length > 0) {
            try {
                const { data: varsDb } = await window.dm.supabase
                    .from('variantes_producto')
                    .select('id, nombre')
                    .in('id', faltantes);
                for (const v of varsDb || []) {
                    mapaVarianteNombre.set(String(v.id), String(v.nombre || ''));
                }
            } catch (_) {
                // Si falla la consulta auxiliar, se mantiene verificación por producto_id + cantidad + presencia de variante
            }
        }
    }

    // Emparejamiento 1-a-1 (multiconjunto) entre payload original y detalle_ventas
    // Soporta variantes, productos repetidos y cantidades múltiples sin falsos rechazos.
    const usados = new Set();
    for (const item of itemsOp) {
        const idx = detalles.findIndex((det, i) => {
            if (usados.has(i)) return false;
            if (String(det.producto_id || '') !== String(item.producto_id)) return false;
            if (Number(det.cantidad) !== Number(item.cantidad)) return false;
            if (item.variante_id) {
                if (!det.variante) return false;
                const nombreEsperado = mapaVarianteNombre.get(String(item.variante_id));
                if (nombreEsperado && String(det.variante) !== nombreEsperado) return false;
            } else if (det.variante !== null && det.variante !== undefined && det.variante !== '') {
                return false;
            }
            return true;
        });

        if (idx === -1) {
            return {
                corresponde: false,
                motivo: 'Los productos, variantes o cantidades en detalle_ventas no corresponden con el payload original.'
            };
        }
        usados.add(idx);
    }

    // El total del servidor es autoritativo: registrar nota informativa si cambió el precio respecto al estimado
    const totalEstimadoCentavos = parsearMontoACentavos(op.total_estimado);
    const precioActualizadoServidor =
        totalEstimadoCentavos !== null &&
        totalEstimadoCentavos > 0 &&
        totalVentaCentavos !== totalEstimadoCentavos;

    return {
        corresponde: true,
        precioActualizadoServidor: precioActualizadoServidor,
        totalEstimadoCentavos: totalEstimadoCentavos,
        totalServidorCentavos: totalVentaCentavos
    };
}

// Función unificada de finalización interna de ventas confirmadas (siempre bajo bloqueo)
async function _finalizarVentaConfirmadaInterna(usuarioId, ventaData, opConfirmada, env, origenConfirmacion) {
    const totalServidorCentavos = parsearMontoACentavos(ventaData?.total);
    const totalEstimadoCentavos = parsearMontoACentavos(opConfirmada?.total_estimado);
    const totalMonto = totalServidorCentavos !== null
        ? centavosAMonto(totalServidorCentavos)
        : (totalEstimadoCentavos !== null ? centavosAMonto(totalEstimadoCentavos) : 0);
    const metodoPago = String(ventaData?.forma_pago || opConfirmada?.forma_pago || 'efectivo').trim().toUpperCase();
    const esIdempotente = ventaData?.idempotente ? ' [Idempotente]' : '';
    const etiquetaOrigen = origenConfirmacion === 'reconciliacion' ? ' [Reconciliada]' : esIdempotente;
    const notaCambioPrecio = (
        totalServidorCentavos !== null &&
        totalEstimadoCentavos !== null &&
        totalEstimadoCentavos > 0 &&
        totalServidorCentavos !== totalEstimadoCentavos
    )
        ? (' (precio vigente del servidor; estimado previo: ' + dinero(centavosAMonto(totalEstimadoCentavos)) + ')')
        : '';

    // Registrar correspondencia venta_id -> clave_idempotencia en la sesión
    const ventaIdConfirmada = ventaData?.venta_id || ventaData?.id || null;
    if (ventaIdConfirmada && opConfirmada?.clave_idempotencia) {
        _registrarVentaConfirmadaEnSesion(ventaIdConfirmada, opConfirmada.clave_idempotencia, usuarioId, env);
    }

    // 1. Limpiar carrito ÚNICAMENTE si coinciden su identidad (carritoPOSId), su revisión (carritoPOSRevision)
    //    y sus ítems exactos con la operación confirmada (evita perder productos agregados o modificados después)
    const mismoCarritoId = Boolean(opConfirmada && opConfirmada.carrito_id && carritoPOSId === opConfirmada.carrito_id);
    const mismaRevision = (
        opConfirmada?.carrito_revision === undefined ||
        opConfirmada?.carrito_revision === null ||
        carritoPOSRevision === opConfirmada.carrito_revision
    );
    const mismosItems = _carritoCoincideConItemsOperacion(carritoPOS, opConfirmada?.payload?.p_items);

    if (mismoCarritoId && mismaRevision && mismosItems) {
        carritoPOS = [];
        reiniciarIdentidadCarritoPOS();
        renderizarCarritoPOS();

        const radioEfectivo = document.querySelector('input[name="pos-metodo-pago"][value="efectivo"]');
        if (radioEfectivo) radioEfectivo.checked = true;
    } else if (carritoPOS.length > 0) {
        mostrarAviso(
            'Venta previa confirmada (' + dinero(totalMonto) + '). Tu carrito actual fue modificado o es distinto y se conservó intacto.',
            false
        );
    }

    // 2. Eliminar operación persistida verificando el borrado
    const resEliminacion = _eliminarOperacionConReadback(usuarioId, opConfirmada.clave_idempotencia, env);

    if (!resEliminacion.ok) {
        // NUNCA reportar la venta como fallida ni habilitar una nueva venta mientras falle la limpieza
        const opPendienteLimpieza = {
            ...opConfirmada,
            estado: 'confirmada_pendiente_limpieza',
            venta_confirmada: {
                venta_id: ventaIdConfirmada,
                total: totalMonto,
                forma_pago: metodoPago.toLowerCase()
            },
            ultimo_evento: 'confirmada_error_limpieza',
            ultimo_error: resEliminacion.error
        };
        operacionConfirmadaPendienteLimpieza = opPendienteLimpieza;
        try {
            localStorage.setItem(
                obtenerClaveStorageOperacionV2(usuarioId, env),
                JSON.stringify(opPendienteLimpieza)
            );
        } catch (_) {
            // Se conserva también en operacionConfirmadaPendienteLimpieza en memoria
        }

        mostrarAviso(
            'Venta CONFIRMADA por ' + dinero(totalMonto) + ' (' + metodoPago + ')' + etiquetaOrigen + notaCambioPrecio +
            ', pero falló la limpieza del almacenamiento local. No registres nuevas ventas hasta limpiar el estado.',
            true
        );
        await mostrarBannerReconciliacion(
            opPendienteLimpieza,
            'confirmada_pendiente_limpieza',
            resEliminacion.error
        );
    } else {
        operacionConfirmadaPendienteLimpieza = null;
        ocultarBannerReconciliacion();
        mostrarAviso(
            'Venta confirmada por ' + dinero(totalMonto) + ' (' + metodoPago + ')' + etiquetaOrigen + notaCambioPrecio + '.',
            false
        );
    }

    // 3. Actualizar historial, Mis Ventas e indicadores según el rol
    try {
        const perfilActual = (typeof window.dm.auth?.obtenerPerfil === 'function')
            ? await window.dm.auth.obtenerPerfil()
            : null;

        const rolActual = perfilActual?.rol;
        if (rolActual === 'admin' || rolActual === 'supervisor') {
            await Promise.allSettled([
                actualizarDashboard(),
                actualizarHistorial()
            ]);
        } else if (rolActual === 'cajero') {
            await cargarMisVentasCajero();
        }
    } catch (eActualizar) {
        console.warn('Error al refrescar listados tras confirmación:', eActualizar);
    }
}

// Ocultar banner de reconciliación / estados POS
function ocultarBannerReconciliacion() {
    const banner = obtenerElemento('banner-pos-reconciliacion');
    if (banner) {
        banner.style.display = 'none';
        banner.removeAttribute('data-pos-estado');
        banner.replaceChildren();
    }
}

// Mostrar banner visual diferenciado para bloqueos sin operación válida (storage corrupto, Web Locks, migración ambigua, etc.)
function mostrarBannerEstadoBloqueo(estadoCodigo, tituloTexto, detalleTexto, accionesOpcionales) {
    const banner = obtenerElemento('banner-pos-reconciliacion');
    if (!banner) return;

    banner.replaceChildren();
    banner.setAttribute('data-pos-estado', estadoCodigo);
    banner.style.borderLeft = '5px solid #dc3545';
    banner.style.background = '#f8d7da';
    banner.style.color = '#721c24';

    const titulo = crear('strong', '', tituloTexto);
    titulo.style.display = 'block';
    titulo.style.marginBottom = '6px';
    titulo.style.fontSize = '1.02rem';
    banner.appendChild(titulo);

    const desc = crear('p', '', detalleTexto);
    desc.style.margin = '4px 0 8px 0';
    desc.style.fontSize = '0.92rem';
    banner.appendChild(desc);

    if (Array.isArray(accionesOpcionales) && accionesOpcionales.length > 0) {
        const fila = crear('div');
        fila.style.display = 'flex';
        fila.style.gap = '10px';
        fila.style.flexWrap = 'wrap';
        accionesOpcionales.forEach((btn) => fila.appendChild(btn));
        banner.appendChild(fila);
    }

    banner.style.display = 'block';
}

// Mostrar banner de reconciliación diferenciando visualmente cada estado real
// NUNCA muestra "Tienes una venta registrada" cuando el estado es incierto.
async function mostrarBannerReconciliacion(op, tipoEstado, mensajeDetalle) {
    const banner = obtenerElemento('banner-pos-reconciliacion');
    if (!banner || !op) return;

    banner.replaceChildren();
    banner.setAttribute('data-pos-estado', tipoEstado || 'resultado_incierto');

    const estilos = {
        pendiente_confirmacion: { bg: '#fff3cd', border: '#e0a800', color: '#856404', titulo: '⏳ Operación pendiente de confirmación' },
        resultado_incierto: { bg: '#fff3cd', border: '#e0a800', color: '#856404', titulo: '⚠️ Operación con resultado incierto (sin confirmar)' },
        error_interno: { bg: '#fff3cd', border: '#d39e00', color: '#856404', titulo: '⚠️ Error interno del servidor — estado incierto' },
        conflicto_idempotencia: { bg: '#f8d7da', border: '#dc3545', color: '#721c24', titulo: '⛔ Conflicto de idempotencia detectado' },
        bloqueada_permisos: { bg: '#f3e8ff', border: '#6f42c1', color: '#3b1c6e', titulo: '🔒 Operación bloqueada por falta de permisos' },
        confirmada_pendiente_limpieza: { bg: '#d4edda', border: '#28a745', color: '#155724', titulo: '✅ Venta confirmada — pendiente de limpieza de almacenamiento local' },
        error_almacenamiento: { bg: '#f8d7da', border: '#dc3545', color: '#721c24', titulo: '💾 Error de almacenamiento local' }
    };

    const est = estilos[tipoEstado] || estilos.resultado_incierto;
    banner.style.background = est.bg;
    banner.style.borderLeft = '5px solid ' + est.border;
    banner.style.color = est.color;

    const titulo = crear('strong', '', est.titulo);
    titulo.style.display = 'block';
    titulo.style.marginBottom = '6px';
    titulo.style.fontSize = '1.05rem';
    banner.appendChild(titulo);

    const resumenOp =
        'Operación retenida (' + (op.origen || 'POS') +
        ', Pago: ' + String(op.forma_pago || 'efectivo').toUpperCase() +
        ', Monto estimado: ' + dinero(op.total_estimado ?? op.total) +
        ', Clave: ' + op.clave_idempotencia + '). ';

    let textoEstado = '';
    if (tipoEstado === 'confirmada_pendiente_limpieza') {
        textoEstado =
            'La venta YA FUE CONFIRMADA en el servidor (ID: ' + (op.venta_confirmada?.venta_id || 'verificado') + '), ' +
            'pero falló la eliminación del registro local (' + (mensajeDetalle || 'Error de almacenamiento') + '). ' +
            'No intentes cobrarla nuevamente; reintenta únicamente la limpieza local.';
    } else if (tipoEstado === 'conflicto_idempotencia') {
        textoEstado =
            'El servidor reportó un conflicto de clave/firma: ' + (mensajeDetalle || 'Conflicto detectado') + '. ' +
            'La operación permanece retenida y requiere revisión administrativa.';
    } else if (tipoEstado === 'bloqueada_permisos') {
        textoEstado =
            'No cuentas con permisos activos para completar o verificar esta operación (' + (mensajeDetalle || 'Acceso denegado') + '). ' +
            'La venta original pudo haberse registrado antes del cambio de permisos; no se eliminará ni se generará una clave nueva.';
    } else {
        textoEstado =
            'El estado de esta operación en el servidor todavía NO está confirmado' +
            (mensajeDetalle ? (': ' + mensajeDetalle) : '') + '. ' +
            'Por seguridad contable no se descarta ni se genera una nueva clave.';
    }

    const desc = crear('p', '', resumenOp + textoEstado);
    desc.style.margin = '4px 0 10px 0';
    desc.style.fontSize = '0.92rem';
    banner.appendChild(desc);

    const filaBotones = crear('div');
    filaBotones.style.display = 'flex';
    filaBotones.style.gap = '10px';
    filaBotones.style.flexWrap = 'wrap';
    filaBotones.style.alignItems = 'center';

    if (tipoEstado === 'confirmada_pendiente_limpieza') {
        const btnLimpiar = crear('button', 'btn-vender', '🧹 Reintentar limpieza local');
        btnLimpiar.type = 'button';
        btnLimpiar.id = 'btn-pos-reintentar-limpieza';
        btnLimpiar.style.backgroundColor = '#28a745';
        btnLimpiar.style.padding = '8px 14px';
        btnLimpiar.style.fontSize = '0.9rem';
        btnLimpiar.onclick = async function () {
            btnLimpiar.disabled = true;
            try {
                await reconciliarOperacionPendiente(op.usuario_id, op);
            } finally {
                btnLimpiar.disabled = false;
            }
        };
        filaBotones.appendChild(btnLimpiar);
    } else {
        // Botón 1: Reintentar con exactamente la misma clave y payload inmutable
        const btnReintentar = crear('button', 'btn-vender', '🔄 Reintentar con misma clave');
        btnReintentar.type = 'button';
        btnReintentar.id = 'btn-pos-reintentar';
        btnReintentar.style.backgroundColor = '#28a745';
        btnReintentar.style.padding = '8px 14px';
        btnReintentar.style.fontSize = '0.9rem';
        btnReintentar.onclick = async function () {
            btnReintentar.disabled = true;
            btnReintentar.textContent = 'Reintentando...';
            try {
                await reintentarOperacionPendiente(op);
            } finally {
                btnReintentar.disabled = false;
                btnReintentar.textContent = '🔄 Reintentar con misma clave';
            }
        };
        filaBotones.appendChild(btnReintentar);

        // Botón 2: Reconciliar contra la base de datos (solo lectura)
        const btnComprobar = crear('button', 'btn-vender', '🔍 Comprobar en servidor');
        btnComprobar.type = 'button';
        btnComprobar.id = 'btn-pos-comprobar';
        btnComprobar.style.backgroundColor = '#007bff';
        btnComprobar.style.padding = '8px 14px';
        btnComprobar.style.fontSize = '0.9rem';
        btnComprobar.onclick = async function () {
            btnComprobar.disabled = true;
            btnComprobar.textContent = 'Consultando...';
            try {
                await reconciliarOperacionPendiente(op.usuario_id, op);
            } finally {
                btnComprobar.disabled = false;
                btnComprobar.textContent = '🔍 Comprobar en servidor';
            }
        };
        filaBotones.appendChild(btnComprobar);
    }

    banner.appendChild(filaBotones);

    const boxInstrucciones = crear('div');
    boxInstrucciones.style.marginTop = '12px';
    boxInstrucciones.style.padding = '10px 14px';
    boxInstrucciones.style.background = '#f8f9fa';
    boxInstrucciones.style.border = '1px solid #d6d8db';
    boxInstrucciones.style.borderRadius = '4px';
    boxInstrucciones.style.fontSize = '0.86rem';
    boxInstrucciones.style.color = '#383d41';

    const strongTitle = crear('strong', '', '📋 Protocolo de Seguridad Contable:');
    strongTitle.style.display = 'block';
    strongTitle.style.marginBottom = '4px';
    boxInstrucciones.appendChild(strongTitle);

    const textoInstrucciones = crear(
        'p',
        '',
        'Esta operación no expira automáticamente y no dispone de descarte manual para evitar cobros duplicados. ' +
        'Si el estado continúa sin resolverse, solicita a un Supervisor o Administrador revisar el historial antes de volver a cobrar.'
    );
    textoInstrucciones.style.margin = '0';
    boxInstrucciones.appendChild(textoInstrucciones);

    banner.appendChild(boxInstrucciones);
    banner.style.display = 'block';
}

// Mostrar estado de almacenamiento anómalo (corrupto, otro usuario, otro entorno, migración ambigua, error lectura/escritura)
function _mostrarBloqueoEstadoStorage(estadoOp) {
    const mapa = {
        operacion_corrupta: ['💾 Operación persistida corrupta', estadoOp.error || 'El registro local está dañado. Se bloqueó el POS por seguridad.'],
        operacion_otro_usuario: ['🔒 Operación de otro usuario en este terminal', estadoOp.error || 'Existe una operación perteneciente a otro usuario.'],
        operacion_otro_entorno: ['🌐 Operación de otro entorno Supabase', estadoOp.error || 'Existe una operación de otro entorno. Verifique configuración.'],
        error_lectura: ['💾 Error de lectura de almacenamiento local', estadoOp.error || 'No se pudo leer localStorage.'],
        error_escritura: ['💾 Error de escritura en almacenamiento local', estadoOp.error || 'No se pudo guardar en localStorage.'],
        error_eliminacion: ['💾 Error al eliminar registro de almacenamiento local', estadoOp.error || 'No se pudo limpiar la clave en localStorage.'],
        migracion_ambigua_o_conflictiva: ['⚠️ Migración legacy ambigua o conflictiva', estadoOp.error || 'Se detectaron registros legacy incompatibles. Requiere revisión manual.']
    };
    const [titulo, detalle] = mapa[estadoOp.estado] || ['⚠️ Bloqueo de almacenamiento POS', estadoOp.error || estadoOp.estado];
    mostrarAviso(titulo + ': ' + detalle, true);
    mostrarBannerEstadoBloqueo(estadoOp.estado, titulo, detalle);
}

// Función interna de reconciliación (ASUME bloqueo Web Locks ya adquirido)
async function _reconciliarOperacionPendienteInterna(usuarioId, opExistente, env) {
    const contexto = await _validarContextoDentroBloqueo(usuarioId, env.envId, { exigirRolPOS: false });
    if (!contexto.valido) {
        mostrarAviso(contexto.error, true);
        if (contexto.motivo === 'cambio_usuario') {
            mostrarBannerEstadoBloqueo('operacion_otro_usuario', '🔒 Cambio de usuario detectado', contexto.error);
        }
        return { estado: contexto.motivo, error: contexto.error };
    }

    const estadoOp = await _migrarYLeerEstadoOperacionInterna(usuarioId, env);
    if (estadoOp.estado === 'limpieza_completada') {
        ocultarBannerReconciliacion();
        mostrarAviso('Limpieza de almacenamiento completada. La venta ya estaba confirmada.', false);
        return { estado: 'limpieza_completada' };
    }
    if (estadoOp.estado === 'operacion_inexistente') {
        ocultarBannerReconciliacion();
        return { estado: 'operacion_inexistente' };
    }
    if (estadoOp.estado !== 'operacion_valida') {
        _mostrarBloqueoEstadoStorage(estadoOp);
        return estadoOp;
    }

    const op = estadoOp.op;

    // Caso 1: Venta ya confirmada previamente, pero pendiente de limpieza de localStorage
    if (op.estado === 'confirmada_pendiente_limpieza') {
        const resDel = _eliminarOperacionConReadback(usuarioId, op.clave_idempotencia, env);
        if (resDel.ok) {
            operacionConfirmadaPendienteLimpieza = null;
            ocultarBannerReconciliacion();
            mostrarAviso('Limpieza de almacenamiento completada. La venta ya estaba confirmada.', false);
            return { estado: 'limpieza_completada' };
        }
        await mostrarBannerReconciliacion(op, 'confirmada_pendiente_limpieza', resDel.error);
        return { estado: 'error_eliminacion', error: resDel.error };
    }

    // Caso 2: El usuario ya no tiene rol POS activo -> RLS ocultaría filas existentes; bloquear sin borrar
    if (!contexto.tieneRolPOS) {
        const opBloq = {
            ...op,
            estado: 'bloqueada_permisos',
            hubo_resultado_incierto: true,
            ultimo_evento: 'reconciliacion_sin_permisos',
            ultimo_error: 'El usuario perdió el rol POS activo; RLS impide verificar si la venta existe.'
        };
        await _persistirOperacionConReadback(opBloq, env);
        await mostrarBannerReconciliacion(opBloq, 'bloqueada_permisos', opBloq.ultimo_error);
        return { estado: 'bloqueada_permisos', op: opBloq };
    }

    // Caso 3: Consulta de solo lectura contra public.ventas + detalle_ventas por clave_idempotencia
    try {
        const { data, error } = await window.dm.supabase
            .from('ventas')
            .select(`
                id,
                origen,
                total,
                forma_pago,
                clave_idempotencia,
                firma_operacion,
                registrado_por,
                fecha,
                hora,
                creado_en,
                detalle_ventas (
                    producto_id,
                    nombre_producto,
                    variante,
                    cantidad,
                    precio_unitario,
                    subtotal
                )
            `)
            .eq('clave_idempotencia', op.clave_idempotencia)
            .eq('registrado_por', usuarioId);

        if (error) {
            const msg = error.message || 'Error al consultar el servidor.';
            const esPermiso = error.code === '42501';
            const tipo = esPermiso ? 'bloqueada_permisos' : 'resultado_incierto';
            const opAct = {
                ...op,
                estado: tipo,
                hubo_resultado_incierto: true,
                ultimo_evento: 'error_reconciliacion',
                ultimo_error: msg
            };
            await _persistirOperacionConReadback(opAct, env);
            await mostrarBannerReconciliacion(opAct, tipo, msg);
            return { estado: tipo, error: msg };
        }

        // Array vacío NO prueba inexistencia (RLS o transacción en curso) -> mantener retenida
        if (!Array.isArray(data) || data.length === 0) {
            const msgVacio =
                'La consulta no encontró registros visibles (array vacío). Esto no garantiza que la venta no exista ' +
                '(puede estar en proceso o filtrada por RLS). La operación permanece retenida.';
            const tipoMostrar = op.estado === 'conflicto_idempotencia'
                ? 'conflicto_idempotencia'
                : (op.estado === 'bloqueada_permisos' ? 'bloqueada_permisos' : 'pendiente_confirmacion');
            await mostrarBannerReconciliacion(op, tipoMostrar, msgVacio);
            return { estado: 'no_encontrada_conservada', op: op };
        }

        if (data.length > 1) {
            const msgDup = 'Se devolvió más de una fila para la misma clave de idempotencia. Requiere revisión administrativa.';
            const opConf = { ...op, estado: 'conflicto_idempotencia', ultimo_error: msgDup };
            await _persistirOperacionConReadback(opConf, env);
            await mostrarBannerReconciliacion(opConf, 'conflicto_idempotencia', msgDup);
            return { estado: 'conflicto_idempotencia', error: msgDup };
        }

        // Verificar correspondencia completa (usuario, entorno, clave, firma, origen, forma_pago, total y detalles)
        const ventaRow = data[0];
        const verificacion = await _verificarCorrespondenciaVentaReconciliada(ventaRow, op, usuarioId, env);

        if (!verificacion.corresponde) {
            const opConf = {
                ...op,
                estado: 'conflicto_idempotencia',
                ultimo_evento: 'reconciliacion_discrepancia',
                ultimo_error: verificacion.motivo
            };
            await _persistirOperacionConReadback(opConf, env);
            await mostrarBannerReconciliacion(opConf, 'conflicto_idempotencia', verificacion.motivo);
            return { estado: 'conflicto_idempotencia', error: verificacion.motivo };
        }

        // Evidencia verificada de correspondencia completa -> finalizar venta de forma unificada
        await _finalizarVentaConfirmadaInterna(usuarioId, ventaRow, op, env, 'reconciliacion');
        return {
            estado: 'confirmada_por_reconciliacion',
            venta_id: ventaRow.id,
            precioActualizadoServidor: Boolean(verificacion.precioActualizadoServidor)
        };

    } catch (err) {
        const msg = err?.message || 'Error de comunicación al reconciliar.';
        const opAct = { ...op, estado: 'resultado_incierto', hubo_resultado_incierto: true, ultimo_error: msg };
        await _persistirOperacionConReadback(opAct, env);
        await mostrarBannerReconciliacion(opAct, 'resultado_incierto', msg);
        return { estado: 'resultado_incierto', error: msg };
    }
}

// Reconciliar operación pendiente (función pública que adquiere Web Lock con ifAvailable: true)
async function reconciliarOperacionPendiente(usuarioId, opExistente) {
    if (!usuarioId) return null;
    return await ejecutarConBloqueoPOSExclusivo(usuarioId, async (env) => {
        return await _reconciliarOperacionPendienteInterna(usuarioId, opExistente, env);
    });
}

// Inicialización segura al cargar dashboard (bajo Web Lock: migra legacy y reconcilia sin reenvío automático)
async function inicializarEstadoPOSPendiente(usuarioId) {
    if (!usuarioId) return null;
    return await ejecutarConBloqueoPOSExclusivo(usuarioId, async (env) => {
        const estadoOp = await _migrarYLeerEstadoOperacionInterna(usuarioId, env);
        if (estadoOp.estado === 'operacion_inexistente') {
            ocultarBannerReconciliacion();
            return estadoOp;
        }
        if (estadoOp.estado !== 'operacion_valida') {
            _mostrarBloqueoEstadoStorage(estadoOp);
            return estadoOp;
        }
        // Solo reconciliación de lectura (NUNCA reenvío automático de RPC al recargar)
        return await _reconciliarOperacionPendienteInterna(usuarioId, estadoOp.op, env);
    });
}

// Función interna de reintento seguro (ASUME Web Lock ya adquirido; usa payload inmutable guardado)
async function _reintentarOperacionPendienteInterna(opSolicitada, env) {
    if (!opSolicitada || !opSolicitada.usuario_id) {
        return { estado: 'error_parametros' };
    }

    const usuarioId = opSolicitada.usuario_id;
    const contexto = await _validarContextoDentroBloqueo(usuarioId, env.envId, { exigirRolPOS: false });
    if (!contexto.valido) {
        mostrarAviso(contexto.error, true);
        if (contexto.motivo === 'cambio_usuario') {
            mostrarBannerEstadoBloqueo('operacion_otro_usuario', '🔒 Cambio de usuario detectado', contexto.error);
        }
        return { estado: contexto.motivo, error: contexto.error };
    }

    const estadoOp = await _migrarYLeerEstadoOperacionInterna(usuarioId, env);
    if (estadoOp.estado === 'operacion_inexistente') {
        ocultarBannerReconciliacion();
        mostrarAviso('La operación pendiente ya fue resuelta.', false);
        return { estado: 'operacion_inexistente' };
    }
    if (estadoOp.estado !== 'operacion_valida') {
        _mostrarBloqueoEstadoStorage(estadoOp);
        return estadoOp;
    }

    const opActual = estadoOp.op;
    if (opActual.estado === 'confirmada_pendiente_limpieza') {
        return await _reconciliarOperacionPendienteInterna(usuarioId, opActual, env);
    }

    // Si cambió la operación activa en almacenamiento, reconciliar internamente SIN re-adquirir bloqueo
    if (opSolicitada.clave_idempotencia && opActual.clave_idempotencia !== opSolicitada.clave_idempotencia) {
        return await _reconciliarOperacionPendienteInterna(usuarioId, opActual, env);
    }

    // Actualizar intento en almacenamiento antes de disparar el reintento
    const opEnCurso = {
        ...opActual,
        estado: 'envio_en_curso',
        intentos_envio: Number(opActual.intentos_envio || 0) + 1,
        ultimo_evento: 'reintento_en_curso'
    };
    const resPre = await _persistirOperacionConReadback(opEnCurso, env);
    if (!resPre.ok) {
        _mostrarBloqueoEstadoStorage(resPre);
        return resPre;
    }

    // Reintentar con EXACTAMENTE el payload inmutable almacenado (jamás reconstruir desde carritoPOS)
    const payload = opEnCurso.payload;
    const resultado = await window.dm.ventas.registrarVentaPOS(
        payload.p_origen,
        payload.p_items,
        payload.p_clave_idempotencia,
        payload.p_forma_pago
    );

    let clasificacion = clasificarRespuestaVenta(resultado, {
        esReintento: true,
        huboResultadoInciertoPrevio: Boolean(opActual.hubo_resultado_incierto) || Number(opActual.intentos_envio || 0) > 0,
        formaPagoEsperada: payload.p_forma_pago,
        claveEsperada: payload.p_clave_idempotencia,
        claveAsociadaPrevioVentaId: _obtenerClaveConfirmadaParaVentaId(resultado?.data?.venta_id, usuarioId, env)
    });

    if (clasificacion.categoria === 'exito_confirmado') {
        const verifServidor = await _verificarRespuestaExitosaContraServidor(resultado.data, opEnCurso, usuarioId, env);
        if (verifServidor.coherente) {
            await _finalizarVentaConfirmadaInterna(usuarioId, resultado.data, opEnCurso, env, 'reintento');
            return { estado: 'exito_confirmado', data: resultado.data };
        }
        clasificacion = {
            categoria: 'resultado_incierto',
            puedeEliminarOperacion: false,
            esIncierto: true,
            motivoIncoherencia: 'respuesta_no_corresponde_operacion',
            mensaje: verifServidor.motivo
        };
    }

    // En un reintento, NUNCA eliminar automáticamente la operación ante rechazo/permisos/conflicto/incierto
    const nuevoEstado =
        clasificacion.categoria === 'conflicto_idempotencia' ? 'conflicto_idempotencia' :
        clasificacion.categoria === 'error_permisos' ? 'bloqueada_permisos' :
        clasificacion.categoria === 'error_interno' ? 'error_interno' :
        'resultado_incierto';

    const opRetenida = {
        ...opEnCurso,
        estado: nuevoEstado,
        hubo_resultado_incierto: true,
        ultimo_evento: 'reintento_' + clasificacion.categoria,
        ultimo_error: clasificacion.mensaje
    };
    await _persistirOperacionConReadback(opRetenida, env);

    mostrarAviso(
        'No se confirmó el reintento (' + clasificacion.categoria + '): ' + clasificacion.mensaje +
        '. La operación permanece retenida con su clave original.',
        true
    );
    await mostrarBannerReconciliacion(opRetenida, nuevoEstado, clasificacion.mensaje);
    return { estado: nuevoEstado, clasificacion: clasificacion, op: opRetenida };
}

// Reintentar operación pendiente (función pública que adquiere Web Lock con ifAvailable: true)
async function reintentarOperacionPendiente(op) {
    if (!op || !op.usuario_id) return null;
    return await ejecutarConBloqueoPOSExclusivo(op.usuario_id, async (env) => {
        return await _reintentarOperacionPendienteInterna(op, env);
    });
}

// FUNCIONES GENERALES

function obtenerElemento(id) {
    return document.getElementById(id);
}

function numero(valor) {
    return Number(valor || 0);
}

function dinero(valor) {
    return 'S/ ' + numero(valor).toFixed(2);
}

function fechaVisible(fecha) {
    if (!fecha) return '-';

    const d = new Date(fecha);

    if (Number.isNaN(d.getTime())) return '-';

    return d.toLocaleDateString('es-PE', {
        timeZone: 'America/Lima',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
    });
}

function horaVisible(fecha) {
    if (!fecha) return '-';

    const d = new Date(fecha);

    if (Number.isNaN(d.getTime())) return '-';

    return d.toLocaleTimeString('es-PE', {
        timeZone: 'America/Lima',
        hour: '2-digit',
        minute: '2-digit'
    });
}

function horaSQL(valor) {
    return typeof valor === 'string'
        ? valor.slice(0, 5)
        : '-';
}

function badgeMetodoPago(formaPago) {
    const span = crear('span', 'badge-pago');
    const valor = (formaPago && typeof formaPago === 'string')
        ? formaPago.toLowerCase().trim()
        : 'no_especificado';

    const estilos = {
        efectivo: { texto: '💵 Efectivo', clase: 'badge-pago-efectivo' },
        tarjeta:  { texto: '💳 Tarjeta',  clase: 'badge-pago-tarjeta' },
        yape:     { texto: '📱 Yape',     clase: 'badge-pago-yape' },
        plin:     { texto: '📱 Plin',     clase: 'badge-pago-plin' }
    };

    const config = estilos[valor] || { texto: '⚠️ No especificado', clase: 'badge-pago-no-especificado' };
    span.classList.add(config.clase);
    span.textContent = config.texto;
    return span;
}

function crear(tag, clase, texto) {
    const elemento = document.createElement(tag);

    if (clase) {
        elemento.className = clase;
    }

    if (texto !== undefined && texto !== null) {
        elemento.textContent = String(texto);
    }

    return elemento;
}

function mostrarAviso(mensaje, esError = false) {
    let aviso = obtenerElemento('aviso-dashboard');

    if (!aviso) {
        aviso = crear('div');
        aviso.id = 'aviso-dashboard';
        aviso.setAttribute('role', 'status');

        aviso.style.padding = '10px 14px';
        aviso.style.marginBottom = '14px';
        aviso.style.borderRadius = '7px';

        const contenido =
            document.querySelector('.main-content') ||
            document.body;

        contenido.insertBefore(aviso, contenido.firstChild);
    }

    aviso.textContent = mensaje;
    aviso.style.display = mensaje ? 'block' : 'none';

    aviso.style.background = esError
        ? '#ffe5e9'
        : '#eaf7ed';

    aviso.style.color = esError
        ? '#a52235'
        : '#14552a';
}

function mostrarFecha() {
    const elemento = obtenerElemento('fecha-actual');

    if (!elemento) return;

    const texto = new Date().toLocaleDateString('es-PE', {
        timeZone: 'America/Lima',
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
    });

    elemento.textContent =
        texto.charAt(0).toUpperCase() + texto.slice(1);
}


// CARGAR PRODUCTOS DESDE SUPABASE

async function cargarProductosPOS() {
    const selector = obtenerElemento('select-plato');

    if (!selector) return;

    const resultado =
        await window.dm.productos.obtenerParaPOS();

    if (resultado.error) {
        mostrarAviso(
            'No se pudo cargar el catalogo: ' + resultado.error,
            true
        );
        return;
    }

    productosPOS = resultado.data || [];

    selector.replaceChildren();

    productosPOS.forEach(function (producto) {
        const opcion = crear('option');

        opcion.value = producto.id;

        opcion.textContent =
            producto.nombre +
            (
                producto.tiene_variantes
                    ? ' (elegir opcion)'
                    : ' - ' + dinero(producto.precio_base)
            );

        selector.appendChild(opcion);
    });

    if (productosPOS.length === 0) {
        selector.appendChild(
            new Option('No hay productos disponibles', '')
        );
    }

    let contenedorVariante =
        obtenerElemento('contenedor-variante-pos');

    if (!contenedorVariante) {
        contenedorVariante = crear('div', 'campo');

        contenedorVariante.id = 'contenedor-variante-pos';
        contenedorVariante.style.marginTop = '10px';

        const etiqueta = crear(
            'label',
            '',
            'Opcion o tamaño:'
        );

        etiqueta.htmlFor = 'select-variante-pos';

        const selectVariante = crear('select');

        selectVariante.id = 'select-variante-pos';
        selectVariante.style.width = '100%';
        selectVariante.style.padding = '8px';

        contenedorVariante.append(
            etiqueta,
            selectVariante
        );

        selector.parentElement.appendChild(
            contenedorVariante
        );
    }

    selector.addEventListener(
        'change',
        mostrarVariantesPOS
    );

    mostrarVariantesPOS();
}


//  MOSTRAR VARIANTES DE PRODUCTOS

function mostrarVariantesPOS() {
    const selector = obtenerElemento('select-plato');

    const contenedor =
        obtenerElemento('contenedor-variante-pos');

    const varianteSelect =
        obtenerElemento('select-variante-pos');

    if (!selector || !contenedor || !varianteSelect) {
        return;
    }

    const producto = productosPOS.find(
        p => p.id === selector.value
    );

    varianteSelect.replaceChildren();

    if (!producto || !producto.tiene_variantes) {
        contenedor.style.display = 'none';
        return;
    }

    contenedor.style.display = 'block';

    const variantes = (
        producto.variantes_producto || []
    )
    .filter(v => v.activo === true)
    .sort((a, b) =>
        numero(a.precio) - numero(b.precio)
    );

    if (variantes.length === 0) {
        varianteSelect.appendChild(
            new Option('Sin variantes disponibles', '')
        );
        return;
    }

    variantes.forEach(function (variante) {
        const opcion = crear('option');

        opcion.value = variante.id;

        opcion.textContent =
            (
                variante.nombre ||
                variante.valor ||
                'Opcion'
            ) +
            ' - ' +
            dinero(variante.precio);

        varianteSelect.appendChild(opcion);
    });
}


// AGREGAR PRODUCTOS AL CARRITO POS

function agregarAlCarritoPOS() {
    if (registrandoVentaPOS) {
        mostrarAviso('Hay un cobro POS en curso. Espera a que finalice antes de modificar el carrito.', true);
        return;
    }

    const selector = obtenerElemento('select-plato');

    const cantidadInput =
        obtenerElemento('input-cantidad');

    if (!selector || !cantidadInput) return;

    const producto = productosPOS.find(
        p => p.id === selector.value
    );

    const cantidad = Number(cantidadInput.value);

    if (
        !producto ||
        !Number.isInteger(cantidad) ||
        cantidad < 1 ||
        cantidad > 50
    ) {
        alert(
            'Selecciona un producto y una cantidad valida entre 1 y 50.'
        );
        return;
    }

    let variante = null;

    if (producto.tiene_variantes) {
        const seleccion =
            obtenerElemento('select-variante-pos')?.value;

        variante = (
            producto.variantes_producto || []
        ).find(
            v =>
                v.id === seleccion &&
                v.activo === true
        );

        if (!variante) {
            alert(
                'Selecciona una variante disponible para este producto.'
            );
            return;
        }
    }

    const precio = numero(
        variante
            ? variante.precio
            : producto.precio_base
    );

    const nombre =
        producto.nombre +
        (
            variante
                ? ' (' +
                    (variante.nombre || variante.valor) +
                    ')'
                : ''
        );

    const estabaVacio = carritoPOS.length === 0;
    if (estabaVacio) {
        reiniciarIdentidadCarritoPOS();
    }

    const existente = carritoPOS.find(item =>
        item.producto_id === producto.id &&
        item.variante_id === (
            variante ? variante.id : null
        )
    );

    if (existente) {
        if (existente.cantidad + cantidad > 50) {
            alert(
                'La cantidad maxima por producto es 50.'
            );
            return;
        }

        existente.cantidad += cantidad;

        const precioCentExist = parsearMontoACentavos(existente.precio);
        existente.subtotal = precioCentExist !== null
            ? centavosAMonto(precioCentExist * existente.cantidad)
            : Number((existente.cantidad * existente.precio).toFixed(2));

    } else {
        const precioCentNuevo = parsearMontoACentavos(precio);
        carritoPOS.push({
            producto_id: producto.id,
            variante_id: variante ? variante.id : null,
            nombre: nombre,
            precio: precio,
            cantidad: cantidad,
            subtotal: precioCentNuevo !== null
                ? centavosAMonto(precioCentNuevo * cantidad)
                : Number((precio * cantidad).toFixed(2))
        });
    }

    carritoPOSRevision += 1;
    cantidadInput.value = '1';

    renderizarCarritoPOS();
}


// MOSTRAR CARRITO POS

function renderizarCarritoPOS() {
    const contenedor = obtenerElemento('carrito-pos');
    const lista = obtenerElemento('lista-carrito-pos');
    const totalElemento = obtenerElemento('total-carrito-pos');

    if (!contenedor || !lista || !totalElemento) {
        return;
    }

    contenedor.style.display =
        carritoPOS.length ? 'block' : 'none';

    lista.replaceChildren();

    carritoPOS.forEach(function (item, indice) {
        const li = crear('li');

        li.style.display = 'flex';
        li.style.justifyContent = 'space-between';
        li.style.alignItems = 'center';
        li.style.gap = '10px';
        li.style.padding = '8px 0';
        li.style.borderBottom = '1px dashed #ccc';

        li.appendChild(
            crear(
                'span',
                '',
                item.cantidad + 'x ' + item.nombre
            )
        );

        const derecha = crear('span');

        derecha.appendChild(
            document.createTextNode(
                dinero(item.subtotal) + ' '
            )
        );

        const boton = crear('button', '', '✖');

        boton.type = 'button';
        boton.title = 'Quitar producto';
        boton.setAttribute('data-pos-quitar', '1');
        if (registrandoVentaPOS) boton.disabled = true;

        boton.style.cssText =
            'background:none;' +
            'border:0;' +
            'color:#dc3545;' +
            'cursor:pointer;' +
            'font-weight:bold;';

        boton.addEventListener(
            'click',
            function () {
                quitarDelCarritoPOS(indice);
            }
        );

        derecha.appendChild(boton);
        li.appendChild(derecha);
        lista.appendChild(li);
    });

    const totalCentavos = carritoPOS.reduce(
        (suma, item) => suma + (parsearMontoACentavos(item.subtotal) ?? Math.round(Number(item.subtotal || 0) * 100)),
        0
    );
    const total = centavosAMonto(totalCentavos);

    totalElemento.textContent = dinero(total);
}

function quitarDelCarritoPOS(indice) {
    if (registrandoVentaPOS) {
        mostrarAviso('Hay un cobro POS en curso. Espera a que finalice antes de modificar el carrito.', true);
        return;
    }
    if (indice < 0 || indice >= carritoPOS.length) return;
    carritoPOS.splice(indice, 1);
    if (carritoPOS.length === 0) {
        reiniciarIdentidadCarritoPOS();
    } else {
        carritoPOSRevision += 1;
    }
    renderizarCarritoPOS();
}



    // REGISTRAR VENTA POS EN SUPABASE
    // Función interna (ASUME Web Lock ya adquirido por registrarVentaCompletaPOS)
    async function _registrarVentaPOSInterna(usuarioInicialId, envInicial, datosVenta) {
        const { origen, formaPago, items, total, carritoId, carritoRevision } = datosVenta;

        // 1. Revalidar sesión real, usuario, rol y entorno DENTRO del bloqueo
        const contexto = await _validarContextoDentroBloqueo(usuarioInicialId, envInicial.envId, { exigirRolPOS: true });
        if (!contexto.valido) {
            mostrarAviso(contexto.error, true);
            if (contexto.motivo === 'cambio_usuario') {
                mostrarBannerEstadoBloqueo('operacion_otro_usuario', '🔒 Cambio de usuario detectado', contexto.error);
            } else if (contexto.motivo === 'sin_permisos_pos') {
                mostrarBannerEstadoBloqueo('bloqueada_permisos', '🔒 Permisos insuficientes para registrar ventas', contexto.error);
            }
            return { estado: contexto.motivo, error: contexto.error };
        }

        const usuarioId = contexto.usuarioId;
        const envActual = contexto.env;

        // 2. Migrar claves legacy (si las hubiera) y verificar operación persistida DENTRO del bloqueo
        let estadoOp = await _migrarYLeerEstadoOperacionInterna(usuarioId, envActual);
        if (estadoOp.estado === 'limpieza_completada') {
            ocultarBannerReconciliacion();
            estadoOp = await _migrarYLeerEstadoOperacionInterna(usuarioId, envActual);
        }

        if (estadoOp.estado !== 'operacion_inexistente') {
            if (estadoOp.estado === 'operacion_valida') {
                const opActiva = estadoOp.op;
                if (opActiva.estado === 'confirmada_pendiente_limpieza') {
                    mostrarAviso(
                        'Existe una venta ya confirmada pendiente de limpieza local. Limpia ese estado antes de cobrar nuevamente.',
                        true
                    );
                    await mostrarBannerReconciliacion(
                        opActiva,
                        'confirmada_pendiente_limpieza',
                        opActiva.ultimo_error || 'Limpieza de almacenamiento pendiente'
                    );
                    return { estado: 'confirmada_pendiente_limpieza', op: opActiva };
                }

                const tabInfo = (opActiva.tab_id && opActiva.tab_id !== POS_TAB_ID)
                    ? ' (iniciada en otra pestaña del navegador)'
                    : '';

                mostrarAviso(
                    'Existe una operación previa pendiente de confirmación' + tabInfo + '. ' +
                    'Por seguridad contable no se generó ninguna clave nueva. Debes comprobar o reintentar la operación anterior.',
                    true
                );
                const tipoBanner =
                    opActiva.estado === 'conflicto_idempotencia' ? 'conflicto_idempotencia' :
                    opActiva.estado === 'bloqueada_permisos' ? 'bloqueada_permisos' :
                    'pendiente_confirmacion';
                await mostrarBannerReconciliacion(opActiva, tipoBanner, opActiva.ultimo_error || 'Operación pendiente sin resolver');
                return { estado: 'bloqueada_por_pendiente', op: opActiva };
            }

            _mostrarBloqueoEstadoStorage(estadoOp);
            return estadoOp;
        }

        // 3. Construir operación inmutable v2 con firma local SHA-256 antes del primer envío
        const claveUnica = generarIdUnicoPOS('pos');
        const itemsNorm = normalizarItemsPayloadPOS(items);
        const payloadInmutable = {
            p_origen: String(origen).trim(),
            p_items: itemsNorm,
            p_clave_idempotencia: claveUnica,
            p_forma_pago: formaPago
        };

        let firmaLocal;
        try {
            firmaLocal = await calcularFirmaLocalOperacion(payloadInmutable);
        } catch (errFirma) {
            const msgFirma = 'No se pudo generar la firma local SHA-256 de la operación: ' + (errFirma?.message || '');
            mostrarAviso(msgFirma, true);
            return { estado: 'error_firma_local', error: msgFirma };
        }

        const opNueva = {
            version: FORMATO_OP_POS_VERSION,
            entorno_id: envActual.envId,
            entorno_origen: envActual.canonicalOrigin,
            entorno_nombre: envActual.entorno,
            usuario_id: usuarioId,
            clave_idempotencia: claveUnica,
            carrito_id: carritoId,
            carrito_revision: Number.isInteger(carritoRevision) ? carritoRevision : 0,
            tab_id: POS_TAB_ID,
            origen: payloadInmutable.p_origen,
            forma_pago: payloadInmutable.p_forma_pago,
            total_estimado: Number(total),
            payload: payloadInmutable,
            firma_local_algoritmo: FIRMA_LOCAL_ALGORITMO,
            firma_local: firmaLocal,
            creado_en: new Date().toISOString(),
            estado: 'pendiente_envio',
            intentos_envio: 0,
            hubo_resultado_incierto: false,
            venta_confirmada: null,
            ultimo_evento: 'persistida_previo_rpc',
            ultimo_error: null
        };

        // 4. Persistir y verificar readback ANTES de invocar la primera RPC
        const resPersist = await _persistirOperacionConReadback(opNueva, envActual);
        if (!resPersist.ok) {
            _mostrarBloqueoEstadoStorage(resPersist);
            return resPersist;
        }

        // Hook opcional exclusivo para pruebas controladas en entorno LOCAL (bloqueado en producción)
        if (
            envActual &&
            envActual.entorno === 'local' &&
            window.dm?.env?.entorno === 'local' &&
            typeof window.__dmPosAntesDeRpc === 'function'
        ) {
            const continuar = await window.__dmPosAntesDeRpc(opNueva);
            if (continuar === false) {
                return { estado: 'interrumpida_previo_rpc', op: opNueva };
            }
        }

        // 5. Marcar intento en curso antes del envío HTTP
        const opEnCurso = {
            ...opNueva,
            estado: 'envio_en_curso',
            intentos_envio: 1,
            ultimo_evento: 'rpc_enviada'
        };
        const resEnCurso = await _persistirOperacionConReadback(opEnCurso, envActual);
        if (!resEnCurso.ok) {
            _mostrarBloqueoEstadoStorage(resEnCurso);
            return resEnCurso;
        }

        // 6. Enviar exactamente el payload inmutable persistido
        const resultado = await window.dm.ventas.registrarVentaPOS(
            payloadInmutable.p_origen,
            payloadInmutable.p_items,
            payloadInmutable.p_clave_idempotencia,
            payloadInmutable.p_forma_pago
        );

        // 7. Clasificar respuesta real del servidor (primer intento, sin incertidumbre previa)
        let clasificacion = clasificarRespuestaVenta(resultado, {
            esReintento: false,
            huboResultadoInciertoPrevio: false,
            formaPagoEsperada: payloadInmutable.p_forma_pago,
            claveEsperada: payloadInmutable.p_clave_idempotencia,
            claveAsociadaPrevioVentaId: _obtenerClaveConfirmadaParaVentaId(resultado?.data?.venta_id, usuarioId, envActual)
        });

        if (clasificacion.categoria === 'exito_confirmado') {
            const verifServidor = await _verificarRespuestaExitosaContraServidor(resultado.data, opEnCurso, usuarioId, envActual);
            if (verifServidor.coherente) {
                await _finalizarVentaConfirmadaInterna(usuarioId, resultado.data, opEnCurso, envActual, 'primera_respuesta');
                return { estado: 'exito_confirmado', data: resultado.data };
            }
            clasificacion = {
                categoria: 'resultado_incierto',
                puedeEliminarOperacion: false,
                esIncierto: true,
                motivoIncoherencia: 'respuesta_no_corresponde_operacion',
                mensaje: verifServidor.motivo
            };
        }

        // Rechazo definitivo determinista en PRIMER intento (antes de INSERT en PostgreSQL)
        if (
            (clasificacion.categoria === 'rechazo_negocio' || clasificacion.categoria === 'error_permisos') &&
            clasificacion.puedeEliminarOperacion === true
        ) {
            const resDel = _eliminarOperacionConReadback(usuarioId, opEnCurso.clave_idempotencia, envActual);
            if (!resDel.ok) {
                _mostrarBloqueoEstadoStorage(resDel);
                return resDel;
            }
            ocultarBannerReconciliacion();
            mostrarAviso('Operación rechazada por el servidor: ' + clasificacion.mensaje, true);
            return { estado: clasificacion.categoria, clasificacion: clasificacion };
        }

        // Resultado incierto, error interno o conflicto de idempotencia -> conservar operación y mostrar banner
        const estadoFinalRetenido =
            clasificacion.categoria === 'conflicto_idempotencia' ? 'conflicto_idempotencia' :
            clasificacion.categoria === 'error_permisos' ? 'bloqueada_permisos' :
            clasificacion.categoria === 'error_interno' ? 'error_interno' :
            'resultado_incierto';

        const opRetenida = {
            ...opEnCurso,
            estado: estadoFinalRetenido,
            hubo_resultado_incierto: true,
            ultimo_evento: 'primer_intento_' + clasificacion.categoria,
            ultimo_error: clasificacion.mensaje
        };
        await _persistirOperacionConReadback(opRetenida, envActual);

        mostrarAviso(
            'No se pudo confirmar la venta (' + clasificacion.categoria + '): ' + clasificacion.mensaje +
            '. La operación quedó retenida con su clave original; comprueba el servidor o reintenta.',
            true
        );
        await mostrarBannerReconciliacion(opRetenida, estadoFinalRetenido, clasificacion.mensaje);
        return { estado: estadoFinalRetenido, clasificacion: clasificacion, op: opRetenida };
    }

    // Función pública de registro POS (adquiere Web Lock exclusivo con ifAvailable: true)
    async function registrarVentaCompletaPOS() {

        if (registrandoVentaPOS || carritoPOS.length === 0) {
            return { estado: 'ignorado_doble_clic_o_vacio' };
        }

        const envInicial = obtenerEntornoSupabaseCanonico();
        if (!envInicial) {
            const msg = window.dm?.envError || 'Configuración de entorno de Supabase inválida o ausente.';
            mostrarAviso(msg, true);
            mostrarBannerEstadoBloqueo('entorno_invalido', '🌐 Configuración de entorno bloqueada', msg);
            return { estado: 'entorno_invalido', error: msg };
        }

        const boton = obtenerElemento('btn-vender-todo');
        const origen = obtenerElemento('select-mesa')?.value || 'Para Llevar';
        const radioPago = document.querySelector('input[name="pos-metodo-pago"]:checked');
        const formaPago = (radioPago?.value || 'efectivo').trim().toLowerCase();

        const items = carritoPOS.map((item) => ({
            producto_id: item.producto_id,
            variante_id: item.variante_id || null,
            cantidad: item.cantidad
        }));

        const totalCentavos = carritoPOS.reduce(
            (suma, item) => suma + (parsearMontoACentavos(item.subtotal) ?? Math.round(Number(item.subtotal || 0) * 100)),
            0
        );
        const total = centavosAMonto(totalCentavos);
        const carritoIdActual = carritoPOSId;
        const carritoRevisionActual = carritoPOSRevision;

        const etiquetasPago = {
            efectivo: 'Efectivo',
            tarjeta: 'Tarjeta',
            yape: 'Yape',
            plin: 'Plin'
        };
        const pagoTexto = etiquetasPago[formaPago] || formaPago;

        const confirmar = confirm(
            '¿Registrar la venta de ' +
            dinero(total) +
            ' para ' +
            origen +
            ' con pago en ' +
            pagoTexto +
            '?'
        );

        if (!confirmar) return { estado: 'cancelado_usuario' };

        registrandoVentaPOS = true;
        if (boton) boton.disabled = true;
        _actualizarControlesEdicionCarritoPOS(true);

        try {
            // Identificar usuario inicial (se volverá a revalidar estrictamente DENTRO del bloqueo)
            const sesionInicial = (typeof window.dm.auth?.obtenerSesion === 'function')
                ? await window.dm.auth.obtenerSesion()
                : null;

            const usuarioInicialId = sesionInicial?.user?.id || null;
            if (!usuarioInicialId) {
                mostrarAviso('Tu sesión no es válida para registrar ventas.', true);
                return { estado: 'sin_sesion' };
            }

            // Exclusión determinista entre pestañas con Web Locks API (ifAvailable: true, sin espera 1500ms)
            return await ejecutarConBloqueoPOSExclusivo(usuarioInicialId, async () => {
                return await _registrarVentaPOSInterna(usuarioInicialId, envInicial, {
                    origen: origen,
                    formaPago: formaPago,
                    items: items,
                    total: total,
                    carritoId: carritoIdActual,
                    carritoRevision: carritoRevisionActual
                });
            });

        } catch (error) {
            console.error('ERROR REAL AL REGISTRAR VENTA POS:', error);
            mostrarAviso(
                'No se pudo confirmar la venta: ' +
                (error?.message || 'Error desconocido') +
                '. Comprueba el estado en el servidor antes de reintentar.',
                true
            );
            return { estado: 'error_inesperado', error: error?.message };

        } finally {
            registrandoVentaPOS = false;
            if (boton) boton.disabled = false;
            _actualizarControlesEdicionCarritoPOS(false);
        }
    }



// CONTROL DE VISIBILIDAD SEGÚN ROL

function alternarVisibilidad(id, visible, displayOriginal = null) {
    const el = obtenerElemento(id);
    if (!el) return;

    if (visible) {
        el.classList.remove('oculto-por-rol');
        if (displayOriginal) {
            el.style.display = displayOriginal;
        } else {
            el.style.removeProperty('display');
        }
    } else {
        el.classList.add('oculto-por-rol');
        el.style.display = 'none';
    }
}

function aplicarVisibilidadPorRol(perfil) {
    if (!perfil || perfil.activo !== true) return;

    const rol = perfil.rol;
    const esAdmin = rol === 'admin';
    const esSupervisor = rol === 'supervisor';
    const esCajero = rol === 'cajero';
    const esCocina = rol === 'cocina';

    // Permisos por sección
    const puedeVerEstadisticas = esAdmin || esSupervisor;
    const puedeUsarPOS = esAdmin || esSupervisor || esCajero;
    const puedeVerPedidos = esAdmin || esSupervisor;
    const puedeVerHistorial = esAdmin || esSupervisor;
    const puedeGestionarCarta = esAdmin;
    const puedeGestionarPersonal = esAdmin;
    const puedeVerMisVentas = esCajero;

    // Secciones principales (respetando sus estilos originales de layout)
    alternarVisibilidad('seccion-estadisticas', puedeVerEstadisticas, 'grid');
    alternarVisibilidad('seccion-pos', puedeUsarPOS, 'block');
    alternarVisibilidad('seccion-mis-ventas', false);
    alternarVisibilidad('seccion-graficos', puedeVerEstadisticas, 'grid');
    alternarVisibilidad('seccion-pedidos', puedeVerPedidos, 'block');
    alternarVisibilidad('seccion-cocina-aviso', esCocina, 'block');

    // Enlaces de navegación en el menú lateral
    alternarVisibilidad('enlace-pedidos', puedeVerPedidos);
    alternarVisibilidad('enlace-historial', puedeVerHistorial);
    alternarVisibilidad('enlace-carta', puedeGestionarCarta);
    alternarVisibilidad('enlace-personal', puedeGestionarPersonal);
    alternarVisibilidad('enlace-mis-ventas', puedeVerMisVentas);

    // Ajustar encabezados y títulos según el rol
    const titulo = obtenerElemento('titulo-dashboard');
    const textoMenu = obtenerElemento('texto-enlace-dashboard');
    const enlaceDashboard = obtenerElemento('enlace-dashboard');

    if (esCajero) {
        if (titulo) titulo.textContent = 'Punto de Venta';
        if (textoMenu) textoMenu.textContent = 'Punto de Venta';
        if (enlaceDashboard) {
            enlaceDashboard.setAttribute('href', '#seccion-pos');
            enlaceDashboard.classList.add('activo');
        }
        const enlaceMisVentas = obtenerElemento('enlace-mis-ventas');
        if (enlaceMisVentas) {
            enlaceMisVentas.classList.remove('activo');
        }
    } else if (esCocina) {
        if (titulo) titulo.textContent = 'Panel de Cocina';
        if (textoMenu) textoMenu.textContent = 'Cocina';
        if (enlaceDashboard) enlaceDashboard.setAttribute('href', '#seccion-cocina-aviso');
    } else if (esSupervisor) {
        if (titulo) titulo.textContent = 'Panel de Supervisión';
        if (textoMenu) textoMenu.textContent = 'Resumen de Ventas';
        if (enlaceDashboard) enlaceDashboard.setAttribute('href', 'dashboard.html');
    } else {
        // Administrador
        if (titulo) titulo.textContent = 'Panel de Ventas (Punto de Venta)';
        if (textoMenu) textoMenu.textContent = 'Resumen de Ventas';
        if (enlaceDashboard) enlaceDashboard.setAttribute('href', 'dashboard.html');
    }

    // Información del usuario en el sidebar
    const elNombre = obtenerElemento('sidebar-rol-nombre');
    const elBadge = obtenerElemento('sidebar-rol-badge');

    const etiquetasRol = {
        admin: 'Administrador',
        supervisor: 'Supervisor',
        cajero: 'Cajero',
        cocina: 'Cocina'
    };

    if (elNombre) {
        elNombre.textContent = perfil.nombre || etiquetasRol[rol] || 'Panel';
    }

    if (elBadge) {
        elBadge.textContent = (etiquetasRol[rol] || rol).toUpperCase();
    }
}


// SECCIÓN «MIS VENTAS» (ROL CAJERO)

function mostrarVistaCajero(vista) {
    const enlacePOS = obtenerElemento('enlace-dashboard');
    const enlaceMisVentas = obtenerElemento('enlace-mis-ventas');
    const titulo = obtenerElemento('titulo-dashboard');

    if (vista === 'mis-ventas') {
        alternarVisibilidad('seccion-pos', false);
        alternarVisibilidad('seccion-mis-ventas', true, 'block');

        if (enlacePOS) enlacePOS.classList.remove('activo');
        if (enlaceMisVentas) enlaceMisVentas.classList.add('activo');
        if (titulo) titulo.textContent = 'Mis Ventas';

        cargarMisVentasCajero();
    } else {
        // Vista Punto de Venta
        alternarVisibilidad('seccion-mis-ventas', false);
        alternarVisibilidad('seccion-pos', true, 'block');

        if (enlaceMisVentas) enlaceMisVentas.classList.remove('activo');
        if (enlacePOS) enlacePOS.classList.add('activo');
        if (titulo) titulo.textContent = 'Punto de Venta';
    }
}

async function cargarMisVentasCajero() {
    const cuerpo = obtenerElemento('tabla-mis-ventas-cuerpo');
    const totalCantidadEl = obtenerElemento('cajero-total-ventas');
    const totalMontoEl = obtenerElemento('cajero-monto-acumulado');

    if (!cuerpo) return;

    try {
        let ventas = [];
        const { data, error } = await window.dm.supabase.rpc(
            'fn_mis_ventas_cajero'
        );

        // 1. Si la RPC devolvió una respuesta con error explícito de autorización,
        // NUNCA debemos ejecutar la consulta de respaldo para eludir la seguridad.
        if (data && typeof data === 'object' && !Array.isArray(data) && data.error) {
            console.warn('Acceso denegado por fn_mis_ventas_cajero:', data.error);
            cuerpo.replaceChildren();
            const trErr = crear('tr');
            const tdErr = crear(
                'td',
                '',
                'No autorizado para consultar ventas: ' + data.error
            );
            tdErr.colSpan = 5;
            tdErr.style.textAlign = 'center';
            tdErr.style.color = '#dc3545';
            trErr.appendChild(tdErr);
            cuerpo.appendChild(trErr);
            return;
        }

        if (!error && Array.isArray(data)) {
            ventas = data;
        } else {
            // 2. Consulta de respaldo estrictamente segura y aislada por usuario
            const perfil = (typeof window.dm.auth?.obtenerPerfil === 'function')
                ? await window.dm.auth.obtenerPerfil()
                : null;

            if (!perfil || !perfil.id || perfil.activo !== true || !['admin', 'supervisor', 'cajero'].includes(perfil.rol)) {
                console.error('Consulta de respaldo abortada: Usuario no autenticado o sin rol autorizado.');
                cuerpo.replaceChildren();
                const trErr = crear('tr');
                const tdErr = crear(
                    'td',
                    '',
                    'Acceso denegado: se requiere sesión activa con rol de cajero, supervisor o administrador.'
                );
                tdErr.colSpan = 5;
                tdErr.style.textAlign = 'center';
                tdErr.style.color = '#dc3545';
                trErr.appendChild(tdErr);
                cuerpo.appendChild(trErr);
                return;
            }

            const hoy = obtenerFechaLimaPOS();

            // Filtro explícito por usuario autenticado (perfil.id) y fecha (hoy) en America/Lima
            // (aplica incluso si el usuario posee permisos de supervisor o administrador)
            const respFallback = await window.dm.supabase
                .from('ventas')
                .select('id, origen, forma_pago, total, fecha, hora, creado_en')
                .eq('fecha', hoy)
                .eq('registrado_por', perfil.id)
                .order('hora', { ascending: false });

            if (respFallback.error) {
                console.error('Error al consultar mis ventas en fallback:', error || respFallback.error);
                cuerpo.replaceChildren();
                const trErr = crear('tr');
                const tdErr = crear(
                    'td',
                    '',
                    'No se pudieron cargar tus ventas: ' + ((error || respFallback.error).message || 'Error de conexión')
                );
                tdErr.colSpan = 5;
                tdErr.style.textAlign = 'center';
                tdErr.style.color = '#dc3545';
                trErr.appendChild(tdErr);
                cuerpo.appendChild(trErr);
                return;
            }

            ventas = (respFallback.data || []).map(v => ({
                ...v,
                forma_pago: v.forma_pago || 'no_especificado'
            }));
        }

        // Calcular cantidad de ventas y monto acumulado
        const cantidadVentas = ventas.length;
        const montoAcumulado = ventas.reduce(function (suma, v) {
            return suma + numero(v.total);
        }, 0);

        if (totalCantidadEl) {
            totalCantidadEl.textContent = String(cantidadVentas);
        }

        if (totalMontoEl) {
            totalMontoEl.textContent = dinero(montoAcumulado);
        }

        cuerpo.replaceChildren();

        if (ventas.length === 0) {
            const trVacio = crear('tr');
            const tdVacio = crear(
                'td',
                '',
                'Aún no has registrado ninguna venta.'
            );
            tdVacio.colSpan = 5;
            tdVacio.style.textAlign = 'center';
            tdVacio.style.color = '#777';
            trVacio.appendChild(tdVacio);
            cuerpo.appendChild(trVacio);
            return;
        }

        ventas.forEach(function (v) {
            const tr = crear('tr');

            const fVisible = v.fecha
                ? (typeof v.fecha === 'string' && v.fecha.length === 10 ? v.fecha : fechaVisible(v.fecha))
                : '-';
            const hVisible = horaSQL(v.hora);
            const orig = v.origen || 'Para Llevar';
            const tot = dinero(v.total);

            const tdFecha = crear('td', '', fVisible);
            const tdHora = crear('td', '', hVisible);
            const tdOrigen = crear('td', '', orig);
            const tdPago = crear('td');
            tdPago.appendChild(badgeMetodoPago(v.forma_pago));
            const tdTotal = crear('td', '', tot);
            tdTotal.style.fontWeight = 'bold';
            tdTotal.style.color = '#1a1a2e';

            tr.appendChild(tdFecha);
            tr.appendChild(tdHora);
            tr.appendChild(tdOrigen);
            tr.appendChild(tdPago);
            tr.appendChild(tdTotal);

            cuerpo.appendChild(tr);
        });

    } catch (err) {
        console.error('Error inesperado al cargar mis ventas:', err);
        cuerpo.replaceChildren();
        const trErr = crear('tr');
        const tdErr = crear('td', '', 'Error de conexión al cargar mis ventas.');
        tdErr.colSpan = 5;
        tdErr.style.textAlign = 'center';
        tdErr.style.color = '#dc3545';
        trErr.appendChild(tdErr);
        cuerpo.appendChild(trErr);
    }
}


// SECCIÓN «PANEL DE COCINA» (ROL COCINA)

let comandasCocina = [];
let cargandoComandasCocina = false;
let procesandoEstadoPrep = false;

function actualizarContadoresCocina(comandas) {
    const arr = Array.isArray(comandas) ? comandas : [];
    let pendientes = 0;
    let enPrep = 0;
    let listos = 0;

    arr.forEach(function (c) {
        const est = c.estado_preparacion || 'Pendiente';
        if (est === 'En preparación') {
            enPrep++;
        } else if (est === 'Listo') {
            listos++;
        } else {
            pendientes++;
        }
    });

    const elPendientes = obtenerElemento('contador-cocina-pendientes');
    const elEnPrep = obtenerElemento('contador-cocina-en-prep');
    const elListos = obtenerElemento('contador-cocina-listos');
    const elTotal = obtenerElemento('contador-comandas-cocina');

    if (elPendientes) elPendientes.textContent = String(pendientes);
    if (elEnPrep) elEnPrep.textContent = String(enPrep);
    if (elListos) elListos.textContent = String(listos);
    if (elTotal) elTotal.textContent = String(arr.length);
}

async function cargarComandasCocina() {
    const contenedor = obtenerElemento('lista-comandas-cocina');
    const mensajeEstado = obtenerElemento('cocina-mensaje-estado');

    if (!contenedor) return;

    if (cargandoComandasCocina) return;
    cargandoComandasCocina = true;

    if (mensajeEstado) {
        mensajeEstado.style.display = 'none';
        mensajeEstado.className = 'cocina-mensaje-estado';
        mensajeEstado.textContent = '';
    }

    try {
        const respuesta = await window.dm.pedidos.obtenerComandasCocina();

        if (respuesta.error) {
            console.error('Error al consultar comandas de cocina:', respuesta.error);

            if (mensajeEstado) {
                mensajeEstado.style.display = 'block';
                mensajeEstado.className = 'cocina-mensaje-estado error';
                mensajeEstado.textContent = 'No se pudieron consultar las comandas: ' + respuesta.error;
            }

            if (comandasCocina.length === 0) {
                contenedor.replaceChildren();
                const cajaError = crear('div', 'cocina-sin-comandas');
                cajaError.appendChild(crear('p', '', '⚠️ Ocurrió un error al cargar las comandas.'));
                const sub = crear('p', 'cocina-sin-comandas-sub', 'Verifica tu conexión y presiona «Actualizar».');
                cajaError.appendChild(sub);
                contenedor.appendChild(cajaError);
            }
            return;
        }

        const todasComandas = respuesta.data || [];

        // Requisito: Mostrar únicamente las comandas que correspondan a pedidos comercialmente pendientes
        comandasCocina = todasComandas.filter(function (comanda) {
            return comanda.estado_pedido === 'Pendiente';
        });

        // Actualizar contadores separados (Pendiente, En preparación, Listo)
        actualizarContadoresCocina(comandasCocina);

        renderizarComandasCocina(comandasCocina);

    } catch (error) {
        console.error('Error inesperado al cargar comandas:', error);

        if (mensajeEstado) {
            mensajeEstado.style.display = 'block';
            mensajeEstado.className = 'cocina-mensaje-estado error';
            mensajeEstado.textContent = 'Error de conexión al cargar comandas.';
        }
    } finally {
        cargandoComandasCocina = false;
    }
}

function renderizarComandasCocina(comandas) {
    const contenedor = obtenerElemento('lista-comandas-cocina');
    if (!contenedor) return;

    contenedor.replaceChildren();

    // Requisito: Mensaje cuando no hay pedidos
    if (!comandas || comandas.length === 0) {
        const cajaVacia = crear('div', 'cocina-sin-comandas');
        cajaVacia.appendChild(
            crear('p', '', '👨‍🍳 No hay comandas pendientes en este momento.')
        );
        cajaVacia.appendChild(
            crear(
                'p',
                'cocina-sin-comandas-sub',
                'Los nuevos pedidos web aparecerán aquí automáticamente.'
            )
        );
        contenedor.appendChild(cajaVacia);
        return;
    }

    comandas.forEach(function (comanda) {
        contenedor.appendChild(crearTarjetaComandaCocina(comanda));
    });
}

function crearTarjetaComandaCocina(comanda) {
    const estadoPrep = comanda.estado_preparacion || 'Pendiente';
    let clasePrep = 'estado-prep-pendiente';
    let badgeTexto = '🟡 Pendiente';
    let badgeClase = 'badge-prep-pendiente';

    if (estadoPrep === 'En preparación') {
        clasePrep = 'estado-prep-en-preparacion';
        badgeTexto = '🔵 En preparación';
        badgeClase = 'badge-prep-en-preparacion';
    } else if (estadoPrep === 'Listo') {
        clasePrep = 'estado-prep-listo';
        badgeTexto = '🟢 Listo';
        badgeClase = 'badge-prep-listo';
    }

    const tarjeta = crear('article', 'tarjeta-comanda ' + clasePrep);
    tarjeta.dataset.pedidoId = comanda.id || '';
    tarjeta.dataset.estadoPrep = estadoPrep;

    // 1. Cabecera de la comanda
    const cabecera = crear('header', 'comanda-cabecera');

    const infoPedido = crear('div');
    const tipo = crear(
        'span',
        'comanda-tipo',
        comanda.tipo_pedido || 'Delivery Web'
    );
    const numero = crear(
        'strong',
        'comanda-numero',
        'Pedido #' + (comanda.numero_pedido || 'S/N')
    );
    infoPedido.append(tipo, numero);

    const meta = crear('div', 'comanda-meta');
    const hora = crear(
        'span',
        'comanda-hora',
        '⏰ ' + (comanda.hora_pedido || horaSQL(comanda.creado_en) || 'Hora desc.')
    );
    const badge = crear(
        'span',
        'comanda-estado-badge ' + badgeClase,
        badgeTexto
    );
    meta.append(hora, badge);

    cabecera.append(infoPedido, meta);
    tarjeta.appendChild(cabecera);

    // 2. Cuerpo con lista de platillos a preparar
    const cuerpo = crear('div', 'comanda-cuerpo');

    const tituloPlatillos = crear(
        'h4',
        'comanda-seccion-titulo',
        'Platillos a preparar:'
    );
    cuerpo.appendChild(tituloPlatillos);

    const lista = crear('ul', 'comanda-lista-platillos');
    let totalItems = 0;

    const platillos = Array.isArray(comanda.platillos) ? comanda.platillos : [];

    platillos.forEach(function (platillo) {
        const itemLi = crear('li', 'comanda-item-platillo');

        const cantidad = Number(platillo.cantidad) || 1;
        totalItems += cantidad;

        const cantSpan = crear(
            'span',
            'comanda-item-cantidad',
            cantidad + 'x'
        );

        const detalleDiv = crear('div', 'comanda-item-detalle');
        const nombreSpan = crear(
            'span',
            'comanda-item-nombre',
            platillo.nombre_producto || 'Plato'
        );
        detalleDiv.appendChild(nombreSpan);

        if (
            platillo.variante &&
            platillo.variante !== 'Estandar' &&
            platillo.variante !== 'Estándar'
        ) {
            const varianteSpan = crear(
                'span',
                'comanda-item-variante',
                'Opción: ' + platillo.variante
            );
            detalleDiv.appendChild(varianteSpan);
        }

        itemLi.append(cantSpan, detalleDiv);
        lista.appendChild(itemLi);
    });

    if (platillos.length === 0) {
        const vacioLi = crear(
            'li',
            'comanda-item-platillo',
            'Sin detalle de platillos.'
        );
        lista.appendChild(vacioLi);
    }

    cuerpo.appendChild(lista);

    // 3. Observaciones / notas de preparación (si existen y no están vacías)
    const notas = comanda.notas_preparacion;
    if (
        notas &&
        notas !== '(sin notas de preparación)' &&
        notas.trim() !== ''
    ) {
        const cajaNotas = crear('div', 'comanda-notas');
        const tituloNotas = crear('strong', '', '📝 Observaciones: ');
        const textoNotas = document.createTextNode(notas);
        cajaNotas.append(tituloNotas, textoNotas);
        cuerpo.appendChild(cajaNotas);
    }

    tarjeta.appendChild(cuerpo);

    // 4. Pie de comanda: resumen de cantidades y acciones de preparación
    const pie = crear('footer', 'comanda-pie');
    const totalSpan = crear(
        'span',
        'comanda-total-items',
        totalItems + (totalItems === 1 ? ' platillo' : ' platillos')
    );

    const cajaAcciones = crear('div', 'comanda-acciones');

    if (estadoPrep === 'Pendiente') {
        const btnIniciar = crear('button', 'btn-iniciar-prep', '▶ Iniciar preparación');
        btnIniciar.type = 'button';
        btnIniciar.title = 'Comenzar la preparación de este pedido en cocina';
        btnIniciar.addEventListener('click', function () {
            cambiarEstadoPreparacion(comanda.id, 'En preparación', btnIniciar);
        });
        cajaAcciones.appendChild(btnIniciar);
    } else if (estadoPrep === 'En preparación') {
        const btnListo = crear('button', 'btn-marcar-listo', '✅ Marcar como listo');
        btnListo.type = 'button';
        btnListo.title = 'Marcar pedido como preparado y listo para despacho';
        btnListo.addEventListener('click', function () {
            cambiarEstadoPreparacion(comanda.id, 'Listo', btnListo);
        });
        cajaAcciones.appendChild(btnListo);
    } else if (estadoPrep === 'Listo') {
        const avisoListo = crear('span', 'comanda-listo-aviso', '✅ Listo para despacho');
        cajaAcciones.appendChild(avisoListo);
    }

    pie.append(totalSpan, cajaAcciones);
    tarjeta.appendChild(pie);

    return tarjeta;
}

async function cambiarEstadoPreparacion(pedidoId, nuevoEstado, boton) {
    if (!pedidoId || !nuevoEstado) return;

    if (procesandoEstadoPrep) {
        return;
    }

    const mensajeConfirmacion = nuevoEstado === 'En preparación'
        ? '¿Confirmas iniciar la preparación de este pedido?'
        : '¿Confirmas que este pedido está terminado y LISTO para despacho?';

    if (!window.confirm(mensajeConfirmacion)) {
        return;
    }

    procesandoEstadoPrep = true;
    const textoOriginal = boton ? boton.textContent : '';
    if (boton) {
        boton.disabled = true;
        boton.textContent = '⏳ Guardando...';
    }

    const mensajeEstado = obtenerElemento('cocina-mensaje-estado');
    if (mensajeEstado) {
        mensajeEstado.style.display = 'none';
        mensajeEstado.className = 'cocina-mensaje-estado';
        mensajeEstado.textContent = '';
    }

    try {
        const res = await window.dm.pedidos.actualizarEstadoPreparacion(pedidoId, nuevoEstado);

        if (res.error) {
            console.error('Error al actualizar estado de preparación:', res.error);
            alert('No se pudo actualizar el estado de preparación: ' + res.error);

            if (mensajeEstado) {
                mensajeEstado.style.display = 'block';
                mensajeEstado.className = 'cocina-mensaje-estado error';
                mensajeEstado.textContent = 'Error: ' + res.error;
            }

            if (boton) {
                boton.disabled = false;
                boton.textContent = textoOriginal;
            }
            return;
        }

        // Actualizar localmente el pedido en la lista en memoria
        const idx = comandasCocina.findIndex(function (c) {
            return c.id === pedidoId;
        });
        if (idx !== -1) {
            comandasCocina[idx].estado_preparacion = nuevoEstado;
        }

        // Actualizar contadores y volver a renderizar sin recargar toda la página
        actualizarContadoresCocina(comandasCocina);
        renderizarComandasCocina(comandasCocina);

        if (mensajeEstado) {
            mensajeEstado.style.display = 'block';
            mensajeEstado.className = 'cocina-mensaje-estado exito';
            mensajeEstado.textContent = 'Estado de preparación actualizado a «' + nuevoEstado + '» correctamente.';
            setTimeout(function () {
                if (mensajeEstado && mensajeEstado.className.includes('exito')) {
                    mensajeEstado.style.display = 'none';
                }
            }, 3500);
        }

    } catch (err) {
        console.error('Error de red al actualizar estado:', err);
        alert('Error de conexión al actualizar el estado de preparación.');
        if (boton) {
            boton.disabled = false;
            boton.textContent = textoOriginal;
        }
    } finally {
        procesandoEstadoPrep = false;
    }
}


// ACTUALIZAR KPI DEL DASHBOARD

async function actualizarDashboard() {
    const perfil = await window.dm.auth.obtenerPerfil();
    if (!perfil || !['admin', 'supervisor'].includes(perfil.rol)) {
        return;
    }

    if (
        !obtenerElemento('kpi-ventas-hoy') &&
        !obtenerElemento('graficoVentas')
    ) {
        return;
    }

    const [estadisticas, ventas] =
        await Promise.all([
            window.dm.ventas.obtenerEstadisticasDashboard(),
            window.dm.ventas.obtenerVentasHoy()
        ]);

    if (
        estadisticas.error ||
        ventas.error
    ) {
        mostrarAviso(
            'No se pudieron cargar las ventas desde Supabase: ' +
            (
                estadisticas.error ||
                ventas.error
            ),
            true
        );
        return;
    }

    const datos = estadisticas.data || {};

    const total = numero(datos.ventas_hoy);

    const meta = numero(datos.meta_diaria) || 500;

    const porcentaje = Math.min(
        100,
        (total / meta) * 100
    );

    const ventasHoy =
        obtenerElemento('kpi-ventas-hoy');

    if (ventasHoy) {
        ventasHoy.textContent = dinero(total);
    }

    const barra = obtenerElemento('barra-meta');

    if (barra) {
        barra.style.width = porcentaje + '%';

        barra.style.backgroundColor =
            porcentaje >= 100
                ? '#28a745'
                : '#007bff';
    }

    const textoMeta =
        obtenerElemento('texto-meta');

    if (textoMeta) {
        textoMeta.textContent =
            porcentaje >= 100
                ? '¡Meta diaria superada!'
                : porcentaje.toFixed(1) +
                  '% completado';

        textoMeta.style.color =
            porcentaje >= 100
                ? '#28a745'
                : '#666';
    }

    const estrella =
        obtenerElemento('kpi-plato-estrella');

    if (estrella) {
        estrella.textContent =
            datos.plato_estrella || '-';
    }

    renderizarGrafico(
        datos.ultimos_7_dias || []
    );

    renderizarTabla(
        ventas.data || []
    );

    actualizarContadorPendientes();
}


// GRAFICO DE LOS ULTIMOS 7 DIAS

function renderizarGrafico(dias) {
    const canvas =
        obtenerElemento('graficoVentas');

    if (
        !canvas ||
        typeof Chart === 'undefined'
    ) {
        return;
    }

    const etiquetas = dias.map(function (dia) {
        const fecha = new Date(
            dia.fecha + 'T12:00:00Z'
        );

        return fecha.toLocaleDateString(
            'es-PE',
            {
                weekday: 'short',
                timeZone: 'America/Lima'
            }
        );
    });

    const valores = dias.map(
        dia => numero(dia.total)
    );

    if (graficoVentas) {
        graficoVentas.destroy();
    }

    graficoVentas = new Chart(
        canvas.getContext('2d'),
        {
            type: 'bar',

            data: {
                labels: etiquetas,

                datasets: [{
                    label: 'Ingresos Totales (S/)',
                    data: valores,
                    backgroundColor: '#e94560',
                    borderRadius: 5
                }]
            },

            options: {
                responsive: true,

                scales: {
                    y: {
                        beginAtZero: true,

                        title: {
                            display: true,
                            text: 'Soles (S/)'
                        }
                    }
                }
            }
        }
    );
}



// ULTIMAS TRANSACCIONES DE HOY

function renderizarTabla(ventas) {
    const cuerpo =
        obtenerElemento('tabla-ventas-cuerpo');

    if (!cuerpo) return;

    cuerpo.replaceChildren();

    let filas = 0;

    ventas.forEach(function (venta) {
        (
            venta.detalle_ventas || []
        ).forEach(function (detalle) {
            const tr = crear('tr');

            [
                horaSQL(venta.hora),
                detalle.nombre_producto,
                detalle.cantidad,
                dinero(detalle.subtotal)
            ].forEach(function (valor) {
                tr.appendChild(
                    crear('td', '', valor)
                );
            });

            cuerpo.appendChild(tr);
            filas++;
        });
    });

    if (!filas) {
        const tr = crear('tr');

        const td = crear(
            'td',
            '',
            'No hay ventas registradas hoy.'
        );

        td.colSpan = 4;
        td.style.textAlign = 'center';

        tr.appendChild(td);

        cuerpo.appendChild(tr);
    }
}


// CARGAR PEDIDOS DESDE SUPABASE

async function cargarPedidos() {
    const contenedor = obtenerElemento('lista-pedidos');

    if (!contenedor) return;

    function mostrarError(mensaje) {
        pedidosClientes = [];
        contenedor.textContent = mensaje;
        actualizarContadorPendientes();
    }

    try {
        const perfil = await window.dm.auth.obtenerPerfil(true);

        if (
            !perfil ||
            perfil.activo !== true ||
            !['admin', 'supervisor', 'cajero'].includes(perfil.rol)
        ) {
            mostrarError(
                'No tienes autorización para consultar los pedidos.'
            );
            return;
        }

        if (
            typeof window.dm?.pedidos?.obtenerPedidos !== 'function'
        ) {
            mostrarError(
                'El servicio de pedidos no está disponible.'
            );
            return;
        }

        const resultado =
            await window.dm.pedidos.obtenerPedidos('todos');

        if (
            !resultado ||
            resultado.error ||
            !Array.isArray(resultado.data)
        ) {
            mostrarError(
                'No se pudieron cargar los pedidos.'
            );

            mostrarAviso(
                'No se pudieron cargar los pedidos: ' +
                (resultado?.error || 'Respuesta no válida del servicio.'),
                true
            );

            return;
        }

        pedidosClientes = resultado.data;

        renderizarPedidos(filtroPedidosActivo);

        actualizarContadorPendientes();

    } catch (error) {
        mostrarError(
            'Ocurrió un error al consultar los pedidos.'
        );

        console.error(
            'Error al cargar pedidos:',
            error
        );
    }
}


// CONTADOR DE PEDIDOS PENDIENTES

function actualizarContadorPendientes() {
    const elemento =
        obtenerElemento('contador-pendientes');

    if (!elemento) return;

    const cantidad =
        pedidosClientes.filter(
            pedido =>
                pedido.estado === 'Pendiente'
        ).length;

    elemento.textContent = String(cantidad);

    elemento.style.display =
        cantidad ? 'inline-block' : 'none';
}


// FILTRAR PEDIDOS

function renderizarPedidos(filtro) {
    const contenedor =
        obtenerElemento('lista-pedidos');

    if (!contenedor) return;

    filtroPedidosActivo = filtro;

    contenedor.replaceChildren();

    const estados = {
        pendientes: 'Pendiente',
        despachados: 'Despachado',
        'no-concretados': 'No concretado'
    };

    const elegidos =
        filtro === 'todos'
            ? pedidosClientes
            : pedidosClientes.filter(
                pedido =>
                    pedido.estado === estados[filtro]
            );

    if (!elegidos.length) {
        contenedor.appendChild(
            crear(
                'p',
                'sin-pedidos',
                'No hay pedidos en esta categoría.'
            )
        );
        return;
    }

    elegidos.forEach(function (pedido) {
        contenedor.appendChild(
            crearTarjetaPedido(pedido)
        );
    });
}


// CREAR TARJETA DE PEDIDO

function crearTarjetaPedido(pedido) {
    const card = crear(
        'div',
        'tarjeta-pedido'
    );

    const cabecera = crear(
        'div',
        'pedido-cabecera'
    );

    const titulo = crear('div');

    titulo.appendChild(
        crear(
            'strong',
            'pedido-id',
            'Pedido ' + pedido.numero_pedido
        )
    );

    titulo.appendChild(
        crear(
            'span',
            'pedido-fecha',
            fechaVisible(pedido.creado_en) +
            ' - ' +
            horaVisible(pedido.creado_en)
        )
    );

    cabecera.appendChild(titulo);

    const clase =
        pedido.estado === 'Despachado'
            ? 'estado-despachado'
            : pedido.estado === 'No concretado'
                ? 'estado-no-concretado'
                : 'estado-pendiente';

    cabecera.appendChild(
        crear(
            'span',
            'badge-estado ' + clase,
            pedido.estado
        )
    );

    card.appendChild(cabecera);

    const info = crear(
        'div',
        'pedido-info-grid'
    );

    const cliente = crear(
        'div',
        'pedido-cliente'
    );

    cliente.appendChild(
        crear('h4', '', 'Datos del Cliente')
    );

    [
        ['Nombre', pedido.cliente_nombre],
        ['Teléfono', pedido.cliente_telefono],
        ['Distrito', pedido.cliente_distrito],
        ['Dirección', pedido.cliente_direccion],
        ['Pago', pedido.forma_pago]
    ].forEach(function (campo) {
        const p = crear('p');

        p.appendChild(
            crear(
                'strong',
                '',
                campo[0] + ': '
            )
        );

        p.appendChild(
            document.createTextNode(
                campo[1] || '-'
            )
        );

        cliente.appendChild(p);
    });

    info.appendChild(cliente);

    const productos = crear(
        'div',
        'pedido-productos'
    );

    productos.appendChild(
        crear('h4', '', 'Productos')
    );

    const lista = crear('ul');

    (
        pedido.detalle_pedidos || []
    ).forEach(function (detalle) {
        lista.appendChild(
            crear(
                'li',
                '',
                detalle.nombre_producto +
                ' x' +
                detalle.cantidad +
                ' = ' +
                dinero(detalle.subtotal)
            )
        );
    });

    productos.appendChild(lista);

    info.appendChild(productos);

    card.appendChild(info);

    if (pedido.notas) {
        const notas = crear(
            'div',
            'pedido-notas'
        );

        notas.appendChild(
            crear(
                'strong',
                '',
                'Notas: '
            )
        );

        notas.appendChild(
            document.createTextNode(
                pedido.notas
            )
        );

        card.appendChild(notas);
    }

    const pie = crear(
        'div',
        'pedido-pie'
    );

    pie.appendChild(
        crear(
            'div',
            'pedido-total',
            'TOTAL: ' + dinero(pedido.total)
        )
    );

    const acciones = crear(
        'div',
        'pedido-acciones'
    );

    if (pedido.estado === 'Pendiente') {
        const despachar = crear(
            'button',
            'btn-despachar',
            '✅ Se despachó con éxito'
        );

        despachar.type = 'button';

        despachar.addEventListener(
            'click',
            function () {
                procesarPedido(
                    pedido,
                    'despachar'
                );
            }
        );

        const noConcretar = crear(
            'button',
            'btn-no-concretado',
            '❌ No se concretó la venta'
        );

        noConcretar.type = 'button';

        noConcretar.addEventListener(
            'click',
            function () {
                procesarPedido(
                    pedido,
                    'no-concretar'
                );
            }
        );

        acciones.append(
            despachar,
            noConcretar
        );

    } else {
        const texto =
            pedido.estado === 'Despachado'
                ? '✅ Despachado'
                : '❌ No concretado';

        acciones.appendChild(
            crear(
                'span',
                'badge-resuelto',
                texto +
                ' el ' +
                fechaVisible(
                    pedido.fecha_resolucion
                )
            )
        );
    }

    pie.appendChild(acciones);

    card.appendChild(pie);

    return card;
}



// DESPACHAR O NO CONCRETAR PEDIDOS

async function procesarPedido(pedido, accion) {
    const esDespacho = accion === 'despachar';

    const mensaje = esDespacho
        ? '¿Confirmar despacho y registrar una venta?'
        : '¿Marcar como no concretado, sin registrar venta?';

    const confirmar = confirm(
        mensaje +
        '\nPedido: ' + pedido.numero_pedido +
        '\nTotal: ' + dinero(pedido.total)
    );

    if (!confirmar) return;

    const botones = document.querySelectorAll(
        '.btn-despachar, .btn-no-concretado'
    );

    botones.forEach(boton => {
        boton.disabled = true;
    });

    let operacionConfirmada = false;

    try {
        // 1. Ejecutar la operación en Supabase
        const respuesta = esDespacho
            ? await window.dm.pedidos.despacharPedido(pedido.id)
            : await window.dm.pedidos.noConcretarPedido(pedido.id);

        if (respuesta.error || !respuesta.data?.exito) {
            mostrarAviso(
                'No se pudo confirmar el pedido: ' +
                (respuesta.error || 'Respuesta no válida') +
                '. Comprueba su estado antes de reintentar.',
                true
            );
            return;
        }

        operacionConfirmada = true;

        // 2. Mostrar confirmación de la operación
        mostrarAviso(
            esDespacho
                ? 'Pedido despachado y venta registrada en Supabase.'
                : 'Pedido marcado como no concretado.'
        );

        // 3. Actualizar la interfaz por separado
        const actualizaciones = await Promise.allSettled([
            cargarPedidos(),
            actualizarDashboard(),
            actualizarHistorial()
        ]);

        const erroresActualizacion = actualizaciones.filter(
            resultado => resultado.status === 'rejected'
        );

        if (erroresActualizacion.length > 0) {
            console.error(
                'Error al actualizar la interfaz:',
                erroresActualizacion
            );

            mostrarAviso(
                'El pedido se procesó correctamente, pero ' +
                'algunas secciones no se actualizaron. ' +
                'Recarga la página para ver los cambios.',
                true
            );
        }

    } catch (error) {
        console.error(
            'ERROR REAL AL PROCESAR PEDIDO:',
            error
        );

        mostrarAviso(
            operacionConfirmada
                ? 'El pedido fue procesado, pero ocurrió ' +
                  'un error al actualizar la pantalla.'
                : 'No se pudo confirmar el estado del pedido. ' +
                  'Comprueba su estado antes de reintentar.',
            true
        );

    } finally {
        botones.forEach(boton => {
            boton.disabled = false;
        });
    }
}



// HISTORIAL DE VENTAS SUPABASE

async function actualizarHistorial() {
    const perfil = await window.dm.auth.obtenerPerfil();
    if (!perfil || !['admin', 'supervisor'].includes(perfil.rol)) {
        return;
    }

    const cuerpo =
        obtenerElemento('cuerpo-historial');

    if (!cuerpo) return;

    const filtroFecha =
        obtenerElemento('filtro-fecha-historial')?.value ||
        null;

    const filtroPago =
        obtenerElemento('filtro-metodo-pago-historial')?.value ||
        null;

    const resultado =
        await window.dm.ventas.obtenerHistorial(
            filtroFecha,
            filtroPago
        );

    if (resultado.error) {
        mostrarAviso(
            'No se pudo cargar el historial: ' +
            resultado.error,
            true
        );
        return;
    }

    renderizarHistorialDatos(
        resultado.data || []
    );
}

function renderizarHistorialDatos(ventas) {
    const cuerpo =
        obtenerElemento('cuerpo-historial');

    const total =
        obtenerElemento('total-historial-filtro');

    if (!cuerpo || !total) return;

    cuerpo.replaceChildren();

    const totalVentas =
        window.dm.ventas.calcularTotalHistorial(
            ventas
        );

    total.textContent = dinero(totalVentas);

    let filas = 0;

    ventas.forEach(function (venta) {
        (
            venta.detalle_ventas || []
        ).forEach(function (detalle) {
            const tr = crear('tr');

            const tdFecha = crear('td', '', venta.fecha || '-');
            const tdHora = crear('td', '', horaSQL(venta.hora));
            const tdOrigen = crear('td', '', venta.origen || '-');
            const tdPago = crear('td');
            tdPago.appendChild(badgeMetodoPago(venta.forma_pago));
            const tdPlato = crear('td', '', detalle.nombre_producto);
            const tdCantidad = crear('td', '', detalle.cantidad);
            const tdSubtotal = crear('td', '', dinero(detalle.subtotal));

            tr.appendChild(tdFecha);
            tr.appendChild(tdHora);
            tr.appendChild(tdOrigen);
            tr.appendChild(tdPago);
            tr.appendChild(tdPlato);
            tr.appendChild(tdCantidad);
            tr.appendChild(tdSubtotal);

            cuerpo.appendChild(tr);

            filas++;
        });
    });

    if (!filas) {
        const tr = crear('tr');

        const td = crear(
            'td',
            '',
            'No se encontraron ventas para los filtros seleccionados.'
        );

        td.colSpan = 7;
        td.style.textAlign = 'center';

        tr.appendChild(td);

        cuerpo.appendChild(tr);
    }
}


// COMPATIBILIDAD CON HISTORIAL.HTML

async function renderizarHistorial(fechaFiltro) {
    const campo =
        obtenerElemento('filtro-fecha-historial');

    if (
        campo &&
        typeof fechaFiltro === 'string'
    ) {
        campo.value = fechaFiltro;
    }

    await actualizarHistorial();
}


// REFRESCAR INFORMACION SEGUN ROL

async function refrescarDatos() {
    const perfil = await window.dm.auth.obtenerPerfil();
    if (!perfil || perfil.activo !== true) return;

    const rol = perfil.rol;

    if (rol === 'admin' || rol === 'supervisor') {
        const tareas = [
            cargarPedidos(),
            actualizarDashboard()
        ];

        if (obtenerElemento('cuerpo-historial')) {
            tareas.push(actualizarHistorial());
        }

        await Promise.all(tareas);
    } else if (rol === 'cajero') {
        // El cajero solo mantiene al día el catálogo de productos POS
        await cargarProductosPOS();

        // Si la sección Mis Ventas está activa, refrescar su listado
        const seccionMisVentas = obtenerElemento('seccion-mis-ventas');
        if (
            seccionMisVentas &&
            seccionMisVentas.style.display !== 'none' &&
            !seccionMisVentas.classList.contains('oculto-por-rol')
        ) {
            await cargarMisVentasCajero();
        }
    } else if (rol === 'cocina') {
        await cargarComandasCocina();
    }
}


// CONFIGURAR BOTONES Y FILTROS

function configurarEventos() {
    obtenerElemento('btn-agregar-carrito')
        ?.addEventListener(
            'click',
            agregarAlCarritoPOS
        );

    obtenerElemento('btn-vender-todo')
        ?.addEventListener(
            'click',
            registrarVentaCompletaPOS
        );

    document.querySelectorAll(
        '.btn-filtro'
    ).forEach(function (boton) {
        boton.addEventListener(
            'click',
            function () {
                document.querySelectorAll(
                    '.btn-filtro'
                ).forEach(function (b) {
                    b.classList.remove(
                        'filtro-activo'
                    );
                });

                boton.classList.add(
                    'filtro-activo'
                );

                renderizarPedidos(
                    boton.dataset.filtro || 'todos'
                );
            }
        );
    });

    obtenerElemento('filtro-fecha-historial')
        ?.addEventListener(
            'change',
            actualizarHistorial
        );

    obtenerElemento('filtro-metodo-pago-historial')
        ?.addEventListener(
            'change',
            actualizarHistorial
        );

    obtenerElemento('btn-limpiar-filtro')
        ?.addEventListener(
            'click',
            function () {
                const campoFecha = obtenerElemento(
                    'filtro-fecha-historial'
                );
                if (campoFecha) {
                    campoFecha.value = '';
                }

                const campoPago = obtenerElemento(
                    'filtro-metodo-pago-historial'
                );
                if (campoPago) {
                    campoPago.value = '';
                }

                actualizarHistorial();
            }
        );

    // Navegación del cajero entre Punto de Venta y Mis Ventas
    obtenerElemento('enlace-mis-ventas')
        ?.addEventListener('click', function (e) {
            e.preventDefault();
            mostrarVistaCajero('mis-ventas');
        });

    obtenerElemento('enlace-dashboard')
        ?.addEventListener('click', function (e) {
            if (this.getAttribute('href') === '#seccion-pos') {
                e.preventDefault();
                mostrarVistaCajero('pos');
            }
        });

    obtenerElemento('btn-refrescar-mis-ventas')
        ?.addEventListener('click', function () {
            cargarMisVentasCajero();
        });

    // Botón de refrescar comandas para el área de cocina
    obtenerElemento('btn-actualizar-cocina')
        ?.addEventListener('click', async function () {
            const btn = this;
            btn.disabled = true;
            btn.textContent = '⏳ Actualizando...';
            try {
                await cargarComandasCocina();
            } finally {
                btn.disabled = false;
                btn.textContent = '🔄 Actualizar';
            }
        });
}
// Exponer interfaz pública POS para diagnóstico y pruebas E2E
window.dm = window.dm || {};
window.dm.pos = Object.freeze({
    FORMATO_VERSION: FORMATO_OP_POS_VERSION,
    FIRMA_ALGORITMO: FIRMA_LOCAL_ALGORITMO,
    obtenerEntornoCanonico: obtenerEntornoSupabaseCanonico,
    obtenerClaveStorageV2: obtenerClaveStorageOperacionV2,
    obtenerNombreBloqueo: obtenerNombreBloqueoPOS,
    obtenerCarritoId: function () { return carritoPOSId; },
    obtenerCarritoRevision: function () { return carritoPOSRevision; },
    obtenerCarritoItems: function () { return carritoPOS.slice(); },
    reiniciarIdentidadCarrito: reiniciarIdentidadCarritoPOS,
    calcularFirmaLocal: calcularFirmaLocalOperacion,
    parsearMontoACentavos: parsearMontoACentavos,
    centavosAMonto: centavosAMonto,
    clasificarRespuestaVenta: clasificarRespuestaVenta,
    verificarCorrespondenciaVenta: _verificarCorrespondenciaVentaReconciliada,
    registrarVentaCompletaPOS: registrarVentaCompletaPOS,
    reconciliarOperacionPendiente: reconciliarOperacionPendiente,
    reintentarOperacionPendiente: reintentarOperacionPendiente,
    inicializarEstadoPOSPendiente: inicializarEstadoPOSPendiente,
    cargarMisVentasCajero: cargarMisVentasCajero
});

// INICIALIZAR MODULOS ADMINISTRATIVOS

document.addEventListener(
    'DOMContentLoaded',
    async function () {

        const pagina = window.location.pathname;

        const esDashboard =
            pagina === '/pages/admin/dashboard.html';

        const esPOS =
            pagina === '/pages/admin/pos.html';

        const esCocina =
            pagina === '/pages/admin/cocina.html';

        const esPedidos =
            pagina === '/pages/admin/pedidos-web.html';

        const esHistorial =
            pagina === '/pages/admin/historial.html';

        if (
            !esDashboard &&
            !esPOS &&
            !esCocina &&
            !esPedidos &&
            !esHistorial
        ) {
            return;
        }

        // Verificar entorno de Supabase

        if (
            window.dm?.envError ||
            !window.dm?.supabase ||
            !window.dm?.env
        ) {

            const mensaje =
                window.dm?.envError ||
                'Configuracion de Supabase no disponible.';

            mostrarAviso(mensaje, true);

            return;
        }

        // Verificar autenticacion

        if (!window.dm?.auth) {

            mostrarAviso(
                'No se pudo cargar el modulo de autenticacion.',
                true
            );

            return;
        }

        try {

            const autorizado =
                await window.dm.auth.protegerPagina();

            if (!autorizado) {
                return;
            }

            const perfil =
                await window.dm.auth.obtenerPerfil(true);

            if (
                !perfil ||
                perfil.activo !== true
            ) {

                mostrarAviso(
                    'Tu cuenta no tiene acceso activo.',
                    true
                );

                return;
            }

            const rol = perfil.rol;

            // Verificar dependencias segun la pagina

            const dependencias = [];

            if (esDashboard || esHistorial) {
                dependencias.push('ventas');
            }

            if (esPOS) {
                dependencias.push(
                    'productos',
                    'ventas'
                );
            }

            if (esPedidos) {
                dependencias.push('pedidos');
            }

            const faltantes = dependencias.filter(
                nombre => !window.dm[nombre]
            );

            if (faltantes.length > 0) {

                mostrarAviso(
                    'Faltan servicios JavaScript: ' +
                    faltantes.join(', '),
                    true
                );

                return;
            }

            // Inicializar exclusivamente el modulo actual

            if (esDashboard) {

                if (!['admin', 'supervisor'].includes(rol)) {
                    return;
                }

                alternarVisibilidad(
                    'seccion-estadisticas',
                    true,
                    'grid'
                );

                alternarVisibilidad(
                    'seccion-graficos',
                    true,
                    'grid'
                );

                await actualizarDashboard();
            }

            // Punto de venta

            if (esPOS) {

                if (
                    !['admin', 'supervisor', 'cajero']
                        .includes(rol)
                ) {
                    return;
                }

                alternarVisibilidad(
                    'seccion-pos',
                    true,
                    'block'
                );

                configurarEventos();

                await cargarProductosPOS();

                await inicializarEstadoPOSPendiente(
                    perfil.id
                );

                if (
                    rol === 'cajero' &&
                    obtenerElemento('seccion-mis-ventas')
                ) {
                    await cargarMisVentasCajero();
                }
            }

            // Cocina

            if (esCocina) {

                if (
                    !['admin', 'supervisor', 'cocina']
                        .includes(rol)
                ) {
                    return;
                }

                alternarVisibilidad(
                    'seccion-cocina-aviso',
                    true,
                    'block'
                );

                // La cola unificada es responsabilidad
                // del controlador mesas-comandas.js

            }

            // Pedidos por la web

            if (esPedidos) {

                if (
                    !['admin', 'supervisor', 'cajero']
                        .includes(rol)
                ) {
                    return;
                }

                alternarVisibilidad(
                    'seccion-pedidos',
                    true,
                    'block'
                );

                configurarEventos();

                await cargarPedidos();
            }

            // Historial de ventas

            if (esHistorial) {

                if (!['admin', 'supervisor'].includes(rol)) {
                    return;
                }

                configurarEventos();

                await actualizarHistorial();
            }

            mostrarFecha();

            document.body.classList.remove(
                'auth-pendiente'
            );

            console.info(
                "D'Monster - Modulo inicializado:",
                pagina,
                'Rol:',
                rol
            );

            // Actualizacion periodica por modulo

            if (esDashboard || esPedidos) {

                setInterval(
                    async function () {

                        if (
                            document.visibilityState !==
                            'visible'
                        ) {
                            return;
                        }

                        try {

                            const perfilActual =
                                await window.dm.auth
                                    .obtenerPerfil(true);

                            if (
                                !perfilActual ||
                                perfilActual.activo !== true ||
                                perfilActual.id !== perfil.id ||
                                perfilActual.rol !== rol
                            ) {

                                await window.dm.auth
                                    .protegerPagina();

                                return;
                            }

                            if (esDashboard) {
                                await actualizarDashboard();
                            }

                            if (esPedidos) {
                                await cargarPedidos();
                            }

                        } catch (error) {

                            console.error(
                                'Error al actualizar modulo:',
                                error
                            );
                        }
                    },
                    45000
                );
            }

        } catch (error) {

            console.error(
                'Error al inicializar modulo:',
                pagina,
                error
            );

            mostrarAviso(
                'No se pudo iniciar el modulo: ' +
                (error?.message || 'Error desconocido'),
                true
            );
        }
    }
);