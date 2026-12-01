var productosPOS = [];
var carritoPOS = [];
var pedidosClientes = [];
var graficoVentas = null;
var filtroPedidosActivo = 'todos';
var registrandoVentaPOS = false;

// ============================================================================
// GESTIÓN ROBUSTA DE IDEMPOTENCIA, EXCLUSIÓN MUTUA Y PERSISTENCIA (ETAPA 1)
// ============================================================================

// Identificador único de pestaña en sessionStorage
var POS_TAB_ID = (function () {
    try {
        let id = sessionStorage.getItem('dm_pos_tab_id');
        if (!id) {
            id = (typeof crypto !== 'undefined' && crypto.randomUUID)
                ? crypto.randomUUID()
                : ('tab-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10));
            sessionStorage.setItem('dm_pos_tab_id', id);
        }
        return id;
    } catch (e) {
        return 'tab-' + Date.now();
    }
})();

// Obtener identificador del entorno Supabase distinguiendo host y puerto
function obtenerEntornoSupabase() {
    const url = window.dm?.supabase?.supabaseUrl;
    if (!url || typeof url !== 'string' || !url.trim()) {
        return null;
    }
    try {
        const parsed = new URL(url);
        if (!parsed.hostname) return null;
        const hostPart = parsed.hostname.replace(/[^a-zA-Z0-9]/g, '_');
        const portPart = parsed.port ? ('_' + parsed.port) : '';
        return (hostPart + portPart).toLowerCase();
    } catch (e) {
        return null;
    }
}

// Claves de versiones anteriores para compatibilidad sin pérdida de datos
function obtenerClavesStorageLegacy(usuarioId, envActual) {
    const uid = String(usuarioId).trim();
    const envHostSolo = envActual ? envActual.split('_')[0] : '';
    return [
        'dm_pos_op_pendiente_' + envActual + '_' + uid,
        'dm_pos_operacion_default_' + uid,
        'dm_pos_op_pendiente_default_' + uid,
        'dm_pos_operacion_' + envHostSolo + '_' + uid,
        'dm_pos_op_pendiente_' + envHostSolo + '_' + uid
    ].filter((k, idx, arr) => arr.indexOf(k) === idx);
}

// Clave única en localStorage asociada al entorno y al usuario autenticado
function obtenerClaveStorageIdempotencia(usuarioId) {
    if (!usuarioId) return null;
    const env = obtenerEntornoSupabase();
    if (!env) return null;
    return 'dm_pos_operacion_' + env + '_' + String(usuarioId).trim();
}

// Nombre del bloqueo exclusivo para Web Locks API
function obtenerNombreBloqueoPOS(usuarioId) {
    if (!usuarioId) return null;
    const env = obtenerEntornoSupabase();
    if (!env) return null;
    return 'dm_pos_lock_' + env + '_' + String(usuarioId).trim();
}

// Mecanismo de exclusión mutua atómica exclusivo mediante Web Locks API
async function ejecutarConBloqueoPOS(usuarioId, operacionCallback) {
    if (!usuarioId) {
        throw new Error('Se requiere un identificador de usuario válido para adquirir el bloqueo POS.');
    }

    const env = obtenerEntornoSupabase();
    if (!env) {
        const msg = 'Configuración de Supabase no válida o ausente. No se puede adquirir el bloqueo del terminal.';
        mostrarAviso(msg, true);
        throw new Error(msg);
    }

    // Comprobar soporte nativo de Web Locks API y contexto seguro (HTTPS / localhost)
    const soporteWebLocks = typeof navigator !== 'undefined' &&
        navigator.locks &&
        typeof navigator.locks.request === 'function' &&
        (typeof window === 'undefined' || window.isSecureContext !== false);

    if (!soporteWebLocks) {
        const msg = 'El navegador no admite Web Locks API o no se encuentra en un contexto seguro (HTTPS / localhost). ' +
            'Por seguridad contable para evitar ventas simultáneas duplicadas, se ha bloqueado el registro de ventas en este terminal.';
        console.error(msg);
        mostrarAviso(msg, true);
        throw new Error(msg);
    }

    const lockName = obtenerNombreBloqueoPOS(usuarioId);
    return await navigator.locks.request(lockName, { mode: 'exclusive' }, async (lock) => {
        return await operacionCallback();
    });
}

// Guardar operación en localStorage con verificación de lectura (readback)
function guardarOperacionPersistente(operacion) {
    if (!operacion || !operacion.usuario_id) return false;
    const storageKey = obtenerClaveStorageIdempotencia(operacion.usuario_id);
    if (!storageKey) return false;

    try {
        const serializado = JSON.stringify(operacion);
        localStorage.setItem(storageKey, serializado);
        const verificacion = localStorage.getItem(storageKey);
        return verificacion === serializado;
    } catch (err) {
        console.error('Error al persistir operacion en localStorage:', err);
        return false;
    }
}

// Obtener estado detallado del almacenamiento persistente distinguiendo las 4 condiciones
function obtenerEstadoOperacionPersistida(usuarioId) {
    if (!usuarioId) return { estado: 'sin_operacion' };

    const env = obtenerEntornoSupabase();
    if (!env) {
        return { estado: 'error_entorno', mensaje: 'Configuración de Supabase no válida o ausente' };
    }

    const storageKey = obtenerClaveStorageIdempotencia(usuarioId);
    let raw = null;
    let claveOrigen = storageKey;

    try {
        raw = localStorage.getItem(storageKey);

        // Si no se encontró en la clave actual, buscar claves de versiones anteriores
        if (!raw) {
            const clavesLegacy = obtenerClavesStorageLegacy(usuarioId, env);
            for (const k of clavesLegacy) {
                const val = localStorage.getItem(k);
                if (val) {
                    raw = val;
                    claveOrigen = k;
                    break;
                }
            }
        }
    } catch (e) {
        return {
            estado: 'error_almacenamiento',
            error: e?.message || 'Error de lectura en localStorage',
            storageKey: storageKey
        };
    }

    if (!raw) {
        return { estado: 'sin_operacion' };
    }

    let op = null;
    try {
        op = JSON.parse(raw);
    } catch (eParse) {
        return {
            estado: 'datos_corruptos',
            error: 'Formato JSON no válido en almacenamiento',
            raw: raw,
            storageKey: claveOrigen
        };
    }

    // Validar estructura y consistencia
    if (
        !op ||
        typeof op !== 'object' ||
        !op.clave_idempotencia ||
        typeof op.clave_idempotencia !== 'string' ||
        !op.usuario_id ||
        !op.firma_operacion
    ) {
        return {
            estado: 'datos_corruptos',
            error: 'Estructura de datos incompleta o inconsistente',
            op: op,
            raw: raw,
            storageKey: claveOrigen
        };
    }

    // Validar pertenencia al usuario actual
    if (String(op.usuario_id).trim() !== String(usuarioId).trim()) {
        return {
            estado: 'usuario_invalido',
            error: 'La operación almacenada pertenece a otro usuario',
            op: op,
            storageKey: claveOrigen
        };
    }

    // Validar pertenencia al entorno actual
    if (op.entorno_id && op.entorno_id !== env) {
        return {
            estado: 'entorno_invalido',
            error: 'La operación almacenada pertenece a otro entorno de Supabase',
            op: op,
            storageKey: claveOrigen
        };
    }

    // Si provino de una clave legacy, migrarla a la clave actual
    if (claveOrigen !== storageKey) {
        try {
            op.entorno_id = env;
            localStorage.setItem(storageKey, JSON.stringify(op));
            localStorage.removeItem(claveOrigen);
        } catch (eMigrate) {
            console.warn('No se pudo migrar la clave legacy de almacenamiento:', eMigrate);
        }
    }

    return {
        estado: 'valida',
        op: op
    };
}

// Helper para compatibilidad: retorna el objeto op si es válido, o null si no hay operación
function obtenerOperacionPersistida(usuarioId) {
    const res = obtenerEstadoOperacionPersistida(usuarioId);
    return res.estado === 'valida' ? res.op : null;
}

// Limpiar operación persistida ÚNICAMENTE si coincide con la clave esperada
function limpiarOperacionPersistida(usuarioId, claveEsperada) {
    if (!usuarioId) return;
    const storageKey = obtenerClaveStorageIdempotencia(usuarioId);
    if (!storageKey) return;

    try {
        if (claveEsperada) {
            const raw = localStorage.getItem(storageKey);
            if (raw) {
                const op = JSON.parse(raw);
                if (op && op.clave_idempotencia !== claveEsperada) {
                    console.warn(
                        'D\'Monster POS: Se impidió eliminar una operación en almacenamiento porque su clave no coincide con la confirmada.',
                        { esperada: claveEsperada, actual: op?.clave_idempotencia }
                    );
                    return;
                }
            }
        }
        localStorage.removeItem(storageKey);
    } catch (err) {
        console.error('Error al limpiar operacion en localStorage:', err);
    }
}

// Verificar si el carrito actual coincide con los items de una operación
function carritoCorrespondeAOperacion(carritoActual, itemsOperacion) {
    if (!carritoActual || !itemsOperacion) return false;
    if (carritoActual.length !== itemsOperacion.length) return false;

    for (let i = 0; i < itemsOperacion.length; i++) {
        const itOp = itemsOperacion[i];
        const itCar = carritoActual[i];
        if (
            String(itCar.producto_id) !== String(itOp.producto_id) ||
            String(itCar.variante_id || '') !== String(itOp.variante_id || '') ||
            Number(itCar.cantidad) !== Number(itOp.cantidad)
        ) {
            return false;
        }
    }
    return true;
}

// Clasificar respuestas y errores de la RPC para distinguir definitivos de inciertos
function clasificarErrorVenta(resultado) {
    const errStr = String(resultado?.error || resultado?.data?.error || '').trim();
    const errLower = errStr.toLowerCase();

    // 1. Conflicto de idempotencia
    if (errLower.includes('conflicto de idempotencia') || errLower.includes('firma')) {
        return {
            tipo: 'conflicto_idempotencia',
            esDefinitivo: false,
            mensaje: errStr || 'Conflicto de idempotencia detectado en el servidor'
        };
    }

    // 2. Errores definitivos de validación o autorización del backend
    if (
        errLower.includes('acceso denegado') ||
        errLower.includes('no autorizado') ||
        errLower.includes('stock insuficiente') ||
        errLower.includes('producto no encontrado') ||
        errLower.includes('producto inactivo') ||
        errLower.includes('la cantidad') ||
        errLower.includes('metodo de pago') ||
        errLower.includes('no es valido') ||
        errLower.includes('items vacios') ||
        errLower.includes('no pertenece al producto')
    ) {
        return {
            tipo: 'error_validacion_servidor',
            esDefinitivo: true,
            mensaje: errStr
        };
    }

    // 3. Errores de transporte, timeout o resultado incierto
    return {
        tipo: 'error_incierto',
        esDefinitivo: false,
        mensaje: errStr || 'Error de red o respuesta incierta'
    };
}

// Función unificada de finalización interna de ventas confirmadas (se ejecuta bajo bloqueo)
async function _finalizarVentaConfirmadaInterna(usuarioId, ventaData, claveConfirmada, itemsOperacion, opConfirmada) {
    // 1. Limpieza de la operación persistida únicamente si coincide la clave
    limpiarOperacionPersistida(usuarioId, claveConfirmada);

    // 2. Limpieza del carrito únicamente si corresponde a la operación confirmada
    if (carritoCorrespondeAOperacion(carritoPOS, itemsOperacion)) {
        carritoPOS = [];
        renderizarCarritoPOS();

        // 3. Restablecimiento del método de pago a efectivo por defecto
        const radioEfectivo = document.querySelector('input[name="pos-metodo-pago"][value="efectivo"]');
        if (radioEfectivo) radioEfectivo.checked = true;
    } else if (carritoPOS.length > 0) {
        mostrarAviso('Venta previa confirmada. Tu carrito actual contiene nuevos productos; verifica antes de cobrar.', false);
    }

    // 4. Ocultamiento del banner cuando ya no exista una operación pendiente
    const estadoRestante = obtenerEstadoOperacionPersistida(usuarioId);
    if (estadoRestante.estado === 'sin_operacion') {
        ocultarBannerReconciliacion();
    }

    // 5. Notificación clara al usuario
    const totalMonto = ventaData?.total || opConfirmada?.total || 0;
    const metodoPago = (ventaData?.forma_pago || opConfirmada?.forma_pago || 'efectivo').toUpperCase();
    const esIdempotente = ventaData?.idempotente ? ' [Idempotente]' : '';
    mostrarAviso(
        'Venta confirmada exitosamente en Supabase por ' + dinero(totalMonto) + ' (' + metodoPago + ')' + esIdempotente,
        false
    );

    // 6. Actualización de Mis Ventas, historial y dashboard según el rol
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
            const seccionMisVentas = obtenerElemento('seccion-mis-ventas');
            if (
                seccionMisVentas &&
                seccionMisVentas.style.display !== 'none' &&
                !seccionMisVentas.classList.contains('oculto-por-rol')
            ) {
                await cargarMisVentasCajero();
            }
        }
    } catch (eActualizar) {
        console.warn('Error al refrescar listados tras confirmación:', eActualizar);
    }
}

// Ocultar banner de reconciliación
function ocultarBannerReconciliacion() {
    const banner = obtenerElemento('banner-pos-reconciliacion');
    if (banner) {
        banner.style.display = 'none';
        banner.replaceChildren();
    }
}

// Mostrar banner de reconciliación interactivo con acciones seguras (sin botones de descarte inseguro)
async function mostrarBannerReconciliacion(op, tipo, mensajeDetalle) {
    const banner = obtenerElemento('banner-pos-reconciliacion');
    if (!banner || !op) return;

    banner.replaceChildren();

    const titulo = crear('strong', '', '⚠️ Operación pendiente de confirmación detectada');
    titulo.style.display = 'block';
    titulo.style.marginBottom = '6px';
    titulo.style.fontSize = '1.05rem';
    banner.appendChild(titulo);

    let descTexto = 'Tienes una venta registrada (' + (op.origen || 'POS') +
        ', Pago: ' + (op.forma_pago || 'efectivo').toUpperCase() +
        ', Total: ' + dinero(op.total) + ') ';

    if (tipo === 'error_incierto' || tipo === 'error_conexion') {
        descTexto += 'cuya confirmación no pudo verificarse por problemas de red o respuesta incierta: ' + (mensajeDetalle || 'Respuesta incierta') + '.';
    } else if (tipo === 'conflicto_idempotencia') {
        descTexto += 'que presenta un conflicto de clave en el servidor: ' + (mensajeDetalle || 'Conflicto') + '.';
    } else {
        descTexto += 'cuyo estado continúa siendo incierto en el servidor.';
    }

    const desc = crear('p', '', descTexto);
    desc.style.margin = '4px 0 10px 0';
    desc.style.fontSize = '0.92rem';
    banner.appendChild(desc);

    const filaBotones = crear('div');
    filaBotones.style.display = 'flex';
    filaBotones.style.gap = '10px';
    filaBotones.style.flexWrap = 'wrap';
    filaBotones.style.alignItems = 'center';

    // Botón 1: Reintentar envío con exactamente la misma clave y mismos datos
    const btnReintentar = crear('button', 'btn-vender', '🔄 Reintentar confirmación');
    btnReintentar.type = 'button';
    btnReintentar.style.backgroundColor = '#28a745';
    btnReintentar.style.padding = '8px 14px';
    btnReintentar.style.fontSize = '0.9rem';
    btnReintentar.onclick = async function () {
        btnReintentar.disabled = true;
        btnReintentar.textContent = 'Enviando...';
        try {
            await reintentarOperacionPendiente(op);
        } finally {
            btnReintentar.disabled = false;
            btnReintentar.textContent = '🔄 Reintentar confirmación';
        }
    };
    filaBotones.appendChild(btnReintentar);

    // Botón 2: Comprobar nuevamente el estado en Supabase
    const btnComprobar = crear('button', 'btn-vender', '🔍 Comprobar en servidor');
    btnComprobar.type = 'button';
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

    banner.appendChild(filaBotones);

    // Instrucciones de revisión administrativa cuando la situación no puede resolverse automáticamente
    const boxInstrucciones = crear('div');
    boxInstrucciones.style.marginTop = '12px';
    boxInstrucciones.style.padding = '10px 14px';
    boxInstrucciones.style.background = '#f8f9fa';
    boxInstrucciones.style.border = '1px solid #d6d8db';
    boxInstrucciones.style.borderRadius = '4px';
    boxInstrucciones.style.fontSize = '0.86rem';
    boxInstrucciones.style.color = '#383d41';

    const strongTitle = crear('strong', '', '📋 Protocolo de Revisión Administrativa:');
    strongTitle.style.display = 'block';
    strongTitle.style.marginBottom = '4px';
    boxInstrucciones.appendChild(strongTitle);

    const textoInstrucciones = crear(
        'p',
        '',
        'Por seguridad contable, esta operación permanecerá retenida en este terminal hasta que se confirme ' +
        'inequívocamente su estado. No se permite descartar operaciones con resultado incierto. Si la venta no ' +
        'figura en el servidor tras comprobar y la confirmación no puede reintentarse, solicite a un Supervisor ' +
        'o Administrador que verifique el Historial de Ventas antes de realizar cualquier cobro adicional.'
    );
    textoInstrucciones.style.margin = '0';
    boxInstrucciones.appendChild(textoInstrucciones);

    banner.appendChild(boxInstrucciones);
    banner.style.display = 'block';
}

// Función interna de reconciliación (asume que el bloqueo YA fue adquirido por el llamador)
async function _reconciliarOperacionPendienteInterna(usuarioId, opExistente) {
    if (!usuarioId) return;

    // Re-leer estado del almacenamiento dentro del bloqueo
    const estadoOp = obtenerEstadoOperacionPersistida(usuarioId);
    if (estadoOp.estado !== 'valida') {
        if (estadoOp.estado === 'sin_operacion') {
            ocultarBannerReconciliacion();
            return;
        }
        mostrarAviso('Almacenamiento no apto para reconciliación: ' + (estadoOp.error || estadoOp.estado), true);
        return;
    }

    const op = estadoOp.op;
    if (opExistente && opExistente.clave_idempotencia && opExistente.clave_idempotencia !== op.clave_idempotencia) {
        console.warn('La clave proporcionada no coincide con la operación activa en almacenamiento.');
    }

    try {
        const { data, error } = await window.dm.supabase
            .from('ventas')
            .select('id, total, forma_pago, fecha, hora, clave_idempotencia, creado_en')
            .eq('clave_idempotencia', op.clave_idempotencia)
            .eq('registrado_por', usuarioId)
            .maybeSingle();

        if (error) {
            console.warn('Error al reconciliar venta pendiente con Supabase:', error);
            await mostrarBannerReconciliacion(op, 'error_incierto', error.message);
            return;
        }

        if (data && data.id) {
            // Venta asentada previamente en Supabase: evidencia inequívoca de resolución
            await _finalizarVentaConfirmadaInterna(
                usuarioId,
                data,
                op.clave_idempotencia,
                op.items,
                op
            );
            return;
        }

        // Si data es null: El resultado sigue siendo incierto (no se asume terminada ni se descarta)
        await mostrarBannerReconciliacion(op, 'no_confirmada', 'La venta aún no figura en el servidor');

    } catch (err) {
        console.error('Error inesperado al reconciliar:', err);
        await mostrarBannerReconciliacion(op, 'error_incierto', err.message);
    }
}

// Reconciliar estado con Supabase (función pública que adquiere el bloqueo exclusivo)
async function reconciliarOperacionPendiente(usuarioId, opExistente) {
    if (!usuarioId) return;
    return await ejecutarConBloqueoPOS(usuarioId, async () => {
        return await _reconciliarOperacionPendienteInterna(usuarioId, opExistente);
    });
}

// Función interna de reintento (asume que el bloqueo YA fue adquirido por el llamador)
async function _reintentarOperacionPendienteInterna(op) {
    if (!op || !op.clave_idempotencia || !op.usuario_id) return;

    // Re-leer estado del almacenamiento dentro del bloqueo
    const estadoOp = obtenerEstadoOperacionPersistida(op.usuario_id);
    if (estadoOp.estado !== 'valida') {
        if (estadoOp.estado === 'sin_operacion') {
            ocultarBannerReconciliacion();
            mostrarAviso('La operación pendiente ya no se encuentra en almacenamiento.', false);
            return;
        }
        mostrarAviso('Almacenamiento no apto para reintento: ' + (estadoOp.error || estadoOp.estado), true);
        return;
    }

    const opActual = estadoOp.op;
    if (opActual.clave_idempotencia !== op.clave_idempotencia) {
        console.warn('La operación en almacenamiento cambió antes del reintento.');
        // LLAMADA INTERNA SIN RE-ADQUISICIÓN DE BLOQUEO (PREVIENE DEADLOCK):
        await _reconciliarOperacionPendienteInterna(op.usuario_id, opActual);
        return;
    }

    try {
        const resultado = await window.dm.ventas.registrarVentaPOS(
            opActual.origen,
            opActual.items,
            opActual.clave_idempotencia,
            opActual.forma_pago
        );

        if (resultado.error || !resultado.data?.exito) {
            const clasificacion = clasificarErrorVenta(resultado);

            if (clasificacion.esDefinitivo) {
                mostrarAviso('Rechazo definitivo al reintentar: ' + clasificacion.mensaje, true);
                limpiarOperacionPersistida(opActual.usuario_id, opActual.clave_idempotencia);
                ocultarBannerReconciliacion();
                return;
            }

            mostrarAviso(
                'No se pudo confirmar el reintento: ' + clasificacion.mensaje +
                '. La operación sigue retenida para evitar cobros dobles.',
                true
            );
            await mostrarBannerReconciliacion(opActual, clasificacion.tipo, clasificacion.mensaje);
            return;
        }

        // Confirmación exitosa obtenida inequívocamente del servidor
        await _finalizarVentaConfirmadaInterna(
            opActual.usuario_id,
            resultado.data,
            opActual.clave_idempotencia,
            opActual.items,
            opActual
        );

    } catch (err) {
        console.error('Error al reintentar operacion pendiente:', err);
        mostrarAviso('Error de red al reintentar la venta: ' + (err.message || 'Error de transporte'), true);
        await mostrarBannerReconciliacion(opActual, 'error_incierto', err.message);
    }
}

// Reintentar envío seguro (función pública que adquiere el bloqueo exclusivo)
async function reintentarOperacionPendiente(op) {
    if (!op || !op.usuario_id) return;
    return await ejecutarConBloqueoPOS(op.usuario_id, async () => {
        return await _reintentarOperacionPendienteInterna(op);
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

        existente.subtotal =
            existente.cantidad * existente.precio;

    } else {
        carritoPOS.push({
            producto_id: producto.id,
            variante_id: variante ? variante.id : null,
            nombre: nombre,
            precio: precio,
            cantidad: cantidad,
            subtotal: precio * cantidad
        });
    }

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

    const total = carritoPOS.reduce(
        (suma, item) => suma + item.subtotal,
        0
    );

    totalElemento.textContent = dinero(total);
}

function quitarDelCarritoPOS(indice) {
    carritoPOS.splice(indice, 1);
    renderizarCarritoPOS();
}



    // REGISTRAR VENTA POS EN SUPABASE
    // Admin, Supervisor y Cajero

    async function registrarVentaCompletaPOS() {

        if (
            registrandoVentaPOS ||
            carritoPOS.length === 0
        ) {
            return;
        }

        const boton = obtenerElemento('btn-vender-todo');

        const origen =
            obtenerElemento('select-mesa')?.value ||
            'Para Llevar';

        const radioPago = document.querySelector('input[name="pos-metodo-pago"]:checked');
        const formaPago = (radioPago?.value || 'efectivo').trim().toLowerCase();

        const items = carritoPOS.map(item => ({
            producto_id: item.producto_id,
            variante_id: item.variante_id,
            cantidad: item.cantidad
        }));

        const total = carritoPOS.reduce(
            (suma, item) => suma + item.subtotal,
            0
        );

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

        if (!confirmar) return;

        registrandoVentaPOS = true;

        if (boton) {
            boton.disabled = true;
        }

        let ventaConfirmada = false;

        try {
            // 0. Validar sesión y perfil del cajero
            const perfil = (typeof window.dm.auth?.obtenerPerfil === 'function')
                ? await window.dm.auth.obtenerPerfil()
                : null;

            if (!perfil || !perfil.id || perfil.activo !== true) {
                mostrarAviso('Tu sesión no es válida para registrar ventas.', true);
                registrandoVentaPOS = false;
                if (boton) boton.disabled = false;
                return;
            }

            const firmaActual = JSON.stringify({
                origen,
                formaPago,
                items
            });

            const inicioEsperaBloqueo = Date.now();

            // EJECUCIÓN ATÓMICA CON EXCLUSIÓN MUTUA ENTRE PESTAÑAS (Web Locks API)
            await ejecutarConBloqueoPOS(perfil.id, async () => {
                const tiempoEsperaMs = Date.now() - inicioEsperaBloqueo;

                // 1. Verificar estado detallado del almacenamiento persistente
                const estadoOp = obtenerEstadoOperacionPersistida(perfil.id);

                if (estadoOp.estado === 'error_almacenamiento' || estadoOp.estado === 'datos_corruptos') {
                    mostrarAviso(
                        'Error en almacenamiento local: ' + (estadoOp.error || 'datos corruptos') +
                        '. Por seguridad contable, se bloqueó el registro de ventas para evitar duplicados.',
                        true
                    );
                    return;
                }

                if (estadoOp.estado === 'error_entorno') {
                    mostrarAviso('Error de configuración de Supabase: ' + estadoOp.mensaje, true);
                    return;
                }

                if (estadoOp.estado === 'usuario_invalido') {
                    mostrarAviso(
                        'Existe una operación en este terminal perteneciente a otro usuario. Cierre sesión e ingrese con el usuario correspondiente.',
                        true
                    );
                    return;
                }

                if (estadoOp.estado === 'entorno_invalido') {
                    mostrarAviso(
                        'Existe una operación de otro entorno de Supabase en este terminal. Verifique la conexión.',
                        true
                    );
                    return;
                }

                if (estadoOp.estado === 'valida') {
                    const opActiva = estadoOp.op;
                    const tabInfo = (opActiva.tab_id && opActiva.tab_id !== POS_TAB_ID)
                        ? ' (iniciada en otra pestaña del navegador)'
                        : '';

                    mostrarAviso(
                        'Existe una venta previa pendiente de confirmación' + tabInfo + '. ' +
                        'Por seguridad contable no se puede generar una nueva clave. Debes resolver o reintentar la operación anterior.',
                        true
                    );
                    await mostrarBannerReconciliacion(opActiva, 'pendiente_servidor', 'Operación pendiente en servidor');
                    return;
                }

                // 2. Si la acción de cobro estuvo esperando el bloqueo (ej. otra pestaña estuvo cobrando),
                // verificar si el estado quedó obsoleto antes de enviar automáticamente
                if (tiempoEsperaMs > 1500) {
                    const reconfirmar = confirm(
                        'ATENCIÓN:\nSe procesó otra operación en este terminal mientras esta venta esperaba el turno de cobro.\n\n' +
                        '¿Deseas confirmar explícitamente el cobro de este carrito por ' + dinero(total) + ' para ' + origen + ' con ' + pagoTexto + '?'
                    );
                    if (!reconfirmar) {
                        mostrarAviso('Cobro cancelado por el usuario tras espera de turno.', false);
                        return;
                    }
                }

                // 3. Generar nueva operación con clave de idempotencia única
                const claveUnica = (typeof crypto !== 'undefined' && crypto.randomUUID)
                    ? crypto.randomUUID()
                    : ('pos-' + Date.now() + '-' + Math.random().toString(36).substring(2, 12));

                const envActual = obtenerEntornoSupabase();
                const opActiva = {
                    clave_idempotencia: claveUnica,
                    usuario_id: perfil.id,
                    entorno_id: envActual,
                    tab_id: POS_TAB_ID,
                    origen: origen,
                    forma_pago: formaPago,
                    items: items,
                    firma_operacion: firmaActual,
                    total: total,
                    creado_en: Date.now(),
                    estado: 'pendiente_confirmacion'
                };

                // 4. PERSISTIR OPERACIÓN EN LOCALSTORAGE ANTES DE ENVIAR (CON VERIFICACIÓN READBACK)
                const persistido = guardarOperacionPersistente(opActiva);
                if (!persistido) {
                    mostrarAviso(
                        'No se pudo asegurar la persistencia local de la transacción en este navegador ' +
                        '(almacenamiento lleno, deshabilitado o en modo incógnito restrictivo). ' +
                        'Para evitar cobros duplicados por fallos de conexión, se canceló el envío.',
                        true
                    );
                    return;
                }

                // 5. Registrar venta mediante RPC con método de pago y clave persistida
                const resultado =
                    await window.dm.ventas.registrarVentaPOS(
                        origen,
                        items,
                        opActiva.clave_idempotencia,
                        formaPago
                    );

                // 6. Comprobar respuesta de Supabase
                if (
                    resultado.error ||
                    !resultado.data?.exito
                ) {
                    const clasificacion = clasificarErrorVenta(resultado);

                    if (clasificacion.esDefinitivo) {
                        mostrarAviso('Rechazo del servidor: ' + clasificacion.mensaje, true);
                        limpiarOperacionPersistida(perfil.id, opActiva.clave_idempotencia);
                        ocultarBannerReconciliacion();
                        return;
                    }

                    mostrarAviso(
                        'No se pudo confirmar la venta: ' + clasificacion.mensaje +
                        '. La transacción quedó retenida con su clave original. Comprueba su estado o reintenta.',
                        true
                    );

                    await mostrarBannerReconciliacion(opActiva, clasificacion.tipo, clasificacion.mensaje);
                    return;
                }

                // 7. Venta confirmada inequívocamente por el servidor
                ventaConfirmada = true;
                await _finalizarVentaConfirmadaInterna(
                    perfil.id,
                    resultado.data,
                    opActiva.clave_idempotencia,
                    items,
                    opActiva
                );
            });

        } catch (error) {

            console.error(
                'ERROR REAL AL REGISTRAR VENTA POS:',
                error
            );

            if (ventaConfirmada) {

                mostrarAviso(
                    'La venta se registró correctamente, ' +
                    'pero ocurrió un problema al actualizar ' +
                    'la pantalla.',
                    true
                );

            } else {

                // Conservar clave si el resultado es incierto
                mostrarAviso(
                    'No se pudo confirmar la venta: ' +
                    (error?.message || 'Error desconocido') +
                    '. Comprueba el historial antes de reintentar.',
                    true
                );
            }

        } finally {

            registrandoVentaPOS = false;

            if (boton) {
                boton.disabled = false;
            }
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

            const hoy = (typeof window.dm.ventas?.obtenerFechaPeru === 'function')
                ? window.dm.ventas.obtenerFechaPeru()
                : new Date().toISOString().slice(0, 10);

            // Filtro explícito por usuario autenticado (perfil.id) y fecha (hoy) en America/Lima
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
    const perfil = await window.dm.auth.obtenerPerfil();
    if (!perfil || !['admin', 'supervisor'].includes(perfil.rol)) {
        return;
    }

    const contenedor =
        obtenerElemento('lista-pedidos');

    if (!contenedor) return;

    const resultado =
        await window.dm.pedidos.obtenerPedidos(
            'todos'
        );

    if (resultado.error) {
        mostrarAviso(
            'No se pudieron cargar los pedidos: ' +
            resultado.error,
            true
        );
        return;
    }

    pedidosClientes =
        resultado.data || [];

    renderizarPedidos(
        filtroPedidosActivo
    );

    actualizarContadorPendientes();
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
// INICIALIZAR DASHBOARD SEGUN ROL
document.addEventListener(
    'DOMContentLoaded',
    async function () {

         // 1. Comprobar módulos disponibles
        if (
            !window.dm?.auth ||
            !window.dm?.productos ||
            !window.dm?.pedidos ||
            !window.dm?.ventas
        ) {
            mostrarAviso(
                'Faltan módulos JavaScript de D\'Monster para conectar Supabase.',
                true
            );
            return;
        }

        try {
            // 2. Validar sesión y acceso laboral
            const autorizado =
                await window.dm.auth.protegerPagina();

            if (!autorizado) return;

            // 3. Obtener perfil actualizado
            const perfil =
                await window.dm.auth.obtenerPerfil(true);

            if (!perfil || perfil.activo !== true) {
                mostrarAviso(
                    'Tu cuenta no tiene acceso activo al panel.',
                    true
                );
                return;
            }

            const rolActual = perfil.rol;

            console.log(
                'D\'Monster - Rol autenticado:',
                rolActual
            );

            // 4. Aplicar visibilidad según rol
            aplicarVisibilidadPorRol(perfil);

            // 5. Activar botones y eventos una sola vez
            configurarEventos();

            console.log(
                'D\'Monster - Eventos del POS configurados'
            );

            // 6. Mostrar interfaz autorizada
            document.body.classList.remove(
                'auth-pendiente'
            );

            // 7. Mostrar fecha actual
            mostrarFecha();

            // 8. Cargar datos según permisos
            if (
                rolActual === 'admin' ||
                rolActual === 'supervisor'
            ) {
                await Promise.all([
                    cargarProductosPOS(),
                    refrescarDatos()
                ]);

            } else if (rolActual === 'cajero') {
                // Cajero: únicamente catálogo POS
                await cargarProductosPOS();

            } else if (rolActual === 'cocina') {
                // Cocina: consultar comandas pendientes
                await cargarComandasCocina();
            }

            // 8.1 Reconciliar operaciones POS pendientes de confirmación si existen
            if (
                rolActual === 'admin' ||
                rolActual === 'supervisor' ||
                rolActual === 'cajero'
            ) {
                const estadoOp = obtenerEstadoOperacionPersistida(perfil.id);
                if (estadoOp.estado === 'valida') {
                    console.warn(
                        'D\'Monster POS - Operación pendiente detectada en almacenamiento local:',
                        estadoOp.op.clave_idempotencia
                    );
                    await reconciliarOperacionPendiente(perfil.id, estadoOp.op);
                } else if (estadoOp.estado === 'error_almacenamiento' || estadoOp.estado === 'datos_corruptos') {
                    console.error('D\'Monster POS - Inconsistencia en almacenamiento al iniciar:', estadoOp.error);
                    mostrarAviso(
                        'Se detectó una inconsistencia en el almacenamiento local (' + (estadoOp.error || '') + '). ' +
                        'Por seguridad contable, el registro de nuevas ventas se encuentra retenido.',
                        true
                    );
                }
            }

            // 9. Actualizaciones automáticas
            if (
                rolActual === 'admin' ||
                rolActual === 'supervisor'
            ) {
                setInterval(function () {
                    if (
                        document.visibilityState === 'visible' &&
                        !registrandoVentaPOS
                    ) {
                        refrescarDatos().catch(function (error) {
                            console.error(
                                'Error al refrescar dashboard:',
                                error
                            );
                        });
                    }
                }, 45000);
            } else if (rolActual === 'cocina') {
                // Actualización automática para cocina cada 30 segundos
                setInterval(function () {
                    if (document.visibilityState === 'visible') {
                        cargarComandasCocina().catch(function (error) {
                            console.error(
                                'Error al refrescar comandas de cocina:',
                                error
                            );
                        });
                    }
                }, 30000);
            }

        } catch (error) {
            console.error(
                'ERROR AL INICIALIZAR DASHBOARD:',
                error
            );

            mostrarAviso(
                'No se pudo iniciar el panel: ' +
                (error?.message || 'Error desconocido'),
                true
            );
        }
    }
);
