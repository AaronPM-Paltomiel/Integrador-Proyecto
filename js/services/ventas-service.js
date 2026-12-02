window.dm = window.dm || {};
window.dm.ventas = (function () {

    function obtenerCliente() {
        return window.dm && window.dm.supabase ? window.dm.supabase : null;
    }

    function registrarLogVentas(nivel, evento, datos) {
        try {
            var lg = window.dm && window.dm.logger;
            if (lg && typeof lg.registrar === 'function') {
                lg.registrar(Object.assign({ nivel: nivel, modulo: 'ventas-service', evento: evento }, datos || {}));
            }
        } catch (_) {
            // Un fallo del logger nunca debe interrumpir ventas
        }
    }

    function iniciarCronoVentas() {
        try {
            var lg = window.dm && window.dm.logger;
            if (lg && typeof lg.iniciarMedicion === 'function') return lg.iniciarMedicion();
        } catch (_) {
            // Ignorar
        }
        return function () { return null; };
    }

    // Obtener fecha actual de Peru en formato YYYY-MM-DD (America/Lima)
    function obtenerFechaPeru() {
        const partes = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Lima',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(new Date());

        function obtenerParte(tipo) {
            const parte = partes.find(function (p) {
                return p.type === tipo;
            });

            return parte ? parte.value : '';
        }

        return [
            obtenerParte('year'),
            obtenerParte('month'),
            obtenerParte('day')
        ].join('-');
    }

    // Registrar una venta POS preservando metadatos reales de HTTP, PostgREST, PostgreSQL y transporte
    async function registrarVentaPOS(origen, items, claveIdempotencia, formaPago) {
        const fin = iniciarCronoVentas();
        const corrId = (typeof claveIdempotencia === 'string' && claveIdempotencia.trim() !== '') ? claveIdempotencia.trim() : null;
        const itemsCantidad = Array.isArray(items) ? items.length : 0;
        const sb = obtenerCliente();
        if (!sb) {
            registrarLogVentas('ERROR', 'registrar_venta_pos', {
                resultado: 'bloqueado',
                duracionMs: fin(),
                correlacionId: corrId,
                errorCodigo: 'CONFIGURACION_BLOQUEADA',
                error: window.dm?.envError || 'Cliente Supabase bloqueado por configuracion invalida o ausente.',
                detalles: { origen: origen || null, items_cantidad: itemsCantidad, fuente: 'configuracion_bloqueada' }
            });
            return {
                data: null,
                error: window.dm?.envError || 'Cliente Supabase bloqueado por configuracion invalida o ausente.',
                httpStatus: null,
                pgCode: null,
                fuente: 'configuracion_bloqueada',
                errorNombre: 'ConfigError',
                esTimeoutOAbort: false
            };
        }

        if (!claveIdempotencia || typeof claveIdempotencia !== 'string' || claveIdempotencia.trim() === '') {
            registrarLogVentas('WARN', 'registrar_venta_pos', {
                resultado: 'rechazo',
                duracionMs: fin(),
                errorCodigo: 'CLAVE_IDEMPOTENCIA_REQUERIDA',
                detalles: { origen: origen || null, items_cantidad: itemsCantidad, fuente: 'validacion_cliente' }
            });
            return {
                data: null,
                error: 'La clave de idempotencia es obligatoria',
                httpStatus: null,
                pgCode: null,
                fuente: 'validacion_cliente',
                errorNombre: 'ValidationError',
                esTimeoutOAbort: false
            };
        }

        const metodoPago = (typeof formaPago === 'string' && formaPago.trim() !== '')
            ? formaPago.trim().toLowerCase()
            : 'efectivo';

        const parametros = {
            p_origen: origen,
            p_items: items,
            p_clave_idempotencia: claveIdempotencia.trim(),
            p_forma_pago: metodoPago
        };

        try {
            const resp = await sb.rpc('fn_registrar_venta_pos', parametros);
            const httpStatus = (typeof resp?.status === 'number') ? resp.status : null;
            const rpcError = resp?.error || null;
            const rpcData = resp?.data;

            if (rpcError) {
                const msg = String(rpcError.message || 'Error de comunicacion con el servidor');
                const code = rpcError.code ? String(rpcError.code) : null;
                const nombreErr = rpcError.name ? String(rpcError.name) : null;
                const msgLower = msg.toLowerCase();
                const esAbort = nombreErr === 'AbortError' || msgLower.includes('abort') || msgLower.includes('timeout');
                const esParseJson =
                    nombreErr === 'SyntaxError' ||
                    msgLower.includes('json') ||
                    msgLower.includes('unexpected token') ||
                    msgLower.includes('unexpected end');
                const esRed =
                    httpStatus === 0 ||
                    httpStatus === null ||
                    msgLower.includes('failed to fetch') ||
                    msgLower.includes('networkerror') ||
                    msgLower.includes('load failed') ||
                    msgLower.includes('fetch failed');

                let fuente = 'postgrest_http_error';
                if (esAbort || esRed) {
                    fuente = 'transporte';
                } else if (esParseJson) {
                    fuente = 'respuesta_invalida';
                }

                console.error('Error al registrar venta POS:', {
                    httpStatus,
                    pgCode: code,
                    fuente,
                    message: msg
                });
                registrarLogVentas('ERROR', 'registrar_venta_pos', {
                    resultado: (fuente === 'transporte' || fuente === 'respuesta_invalida') ? 'incierto' : 'error_tecnico',
                    duracionMs: fin(),
                    correlacionId: corrId,
                    errorCodigo: code || (httpStatus !== null ? String(httpStatus) : fuente.toUpperCase()),
                    error: msg,
                    detalles: {
                        origen: origen || null,
                        forma_pago: metodoPago,
                        http_status: httpStatus,
                        pg_code: code,
                        fuente: fuente,
                        es_timeout_o_abort: esAbort,
                        items_cantidad: itemsCantidad
                    }
                });

                return {
                    data: null,
                    error: msg,
                    httpStatus: httpStatus,
                    pgCode: code,
                    fuente: fuente,
                    errorNombre: nombreErr,
                    esTimeoutOAbort: esAbort
                };
            }

            // Respuesta HTTP 2xx pero vacia, nula o sin estructura de objeto JSON
            if (!rpcData || typeof rpcData !== 'object' || Array.isArray(rpcData)) {
                registrarLogVentas('ERROR', 'registrar_venta_pos', {
                    resultado: 'incierto',
                    duracionMs: fin(),
                    correlacionId: corrId,
                    errorCodigo: 'INVALID_RESPONSE_SHAPE',
                    detalles: {
                        origen: origen || null,
                        forma_pago: metodoPago,
                        http_status: httpStatus,
                        fuente: 'respuesta_invalida',
                        items_cantidad: itemsCantidad
                    }
                });
                return {
                    data: null,
                    error: 'Respuesta vacia o con formato inesperado del servidor.',
                    httpStatus: httpStatus,
                    pgCode: null,
                    fuente: 'respuesta_invalida',
                    errorNombre: 'InvalidResponseShape',
                    esTimeoutOAbort: false
                };
            }

            if (typeof rpcData.error === 'string' && rpcData.error.trim() !== '') {
                registrarLogVentas('WARN', 'registrar_venta_pos', {
                    resultado: 'rechazo',
                    duracionMs: fin(),
                    correlacionId: corrId,
                    errorCodigo: 'RPC_JSON_ERROR',
                    error: rpcData.error.trim(),
                    detalles: {
                        origen: origen || null,
                        forma_pago: metodoPago,
                        http_status: httpStatus,
                        fuente: 'rpc_json_error',
                        items_cantidad: itemsCantidad
                    }
                });
                return {
                    data: rpcData,
                    error: rpcData.error.trim(),
                    httpStatus: httpStatus,
                    pgCode: null,
                    fuente: 'rpc_json_error',
                    errorNombre: null,
                    esTimeoutOAbort: false
                };
            }

            registrarLogVentas('INFO', 'registrar_venta_pos', {
                resultado: 'exito',
                duracionMs: fin(),
                correlacionId: corrId,
                detalles: {
                    origen: origen || null,
                    forma_pago: metodoPago,
                    http_status: httpStatus,
                    fuente: 'rpc_ok',
                    idempotente: rpcData.idempotente === true,
                    items_cantidad: itemsCantidad
                }
            });

            return {
                data: rpcData,
                error: null,
                httpStatus: httpStatus,
                pgCode: null,
                fuente: 'rpc_ok',
                errorNombre: null,
                esTimeoutOAbort: false
            };

        } catch (e) {
            const nombreErr = e?.name ? String(e.name) : 'Error';
            const msg = String(e?.message || 'Error de comunicacion al registrar la venta.');
            const esAbort = nombreErr === 'AbortError' || msg.toLowerCase().includes('timeout');
            const esParseJson = nombreErr === 'SyntaxError' || msg.toLowerCase().includes('json');

            console.error('Excepcion de transporte al registrar venta POS:', e);
            registrarLogVentas('ERROR', 'registrar_venta_pos', {
                resultado: 'incierto',
                duracionMs: fin(),
                correlacionId: corrId,
                errorCodigo: nombreErr || 'TRANSPORTE_EXCEPCION',
                error: msg,
                detalles: {
                    origen: origen || null,
                    forma_pago: metodoPago,
                    fuente: esParseJson ? 'respuesta_invalida' : 'transporte',
                    es_timeout_o_abort: esAbort,
                    items_cantidad: itemsCantidad
                }
            });

            return {
                data: null,
                error: msg,
                httpStatus: null,
                pgCode: null,
                fuente: esParseJson ? 'respuesta_invalida' : 'transporte',
                errorNombre: nombreErr,
                esTimeoutOAbort: esAbort
            };
        }
    }

    // Obtener ventas del dia actual en Peru
    async function obtenerVentasHoy() {
        const sb = obtenerCliente();
        if (!sb) {
            return {
                error: window.dm?.envError || 'Cliente Supabase bloqueado.',
                data: []
            };
        }

        try {
            const hoy = obtenerFechaPeru();

            const { data, error } = await sb
                .from('ventas')
                .select(`
                    id,
                    origen,
                    forma_pago,
                    total,
                    fecha,
                    hora,
                    creado_en,
                    detalle_ventas (
                        nombre_producto,
                        variante,
                        cantidad,
                        precio_unitario,
                        subtotal
                    )
                `)
                .eq('fecha', hoy)
                .order('hora', { ascending: false });

            if (error) {
                console.error('Error al obtener ventas de hoy:', error);
                return {
                    error: error.message,
                    data: []
                };
            }

            return {
                data: data || []
            };

        } catch (e) {
            console.error('Error de conexion:', e);
            return {
                error: 'Error de conexion',
                data: []
            };
        }
    }

    // Obtener estadisticas del dashboard
    async function obtenerEstadisticasDashboard() {
        const sb = obtenerCliente();
        if (!sb) {
            return { error: window.dm?.envError || 'Cliente Supabase bloqueado.' };
        }

        try {
            const { data, error } = await sb.rpc('fn_estadisticas_dashboard');

            if (error) {
                console.error('Error al cargar estadisticas:', error);
                return { error: error.message };
            }

            if (data && data.error) {
                return { error: data.error };
            }

            return { data };

        } catch (e) {
            console.error('Error de conexion:', e);
            return { error: 'Error al cargar estadisticas.' };
        }
    }

    // Obtener historial completo de ventas (con filtro por fecha y forma de pago)
    async function obtenerHistorial(fechaFiltro = null, formaPagoFiltro = null) {
        const sb = obtenerCliente();
        if (!sb) {
            return {
                error: window.dm?.envError || 'Cliente Supabase bloqueado.',
                data: []
            };
        }

        try {
            let query = sb
                .from('ventas')
                .select(`
                    id,
                    origen,
                    forma_pago,
                    total,
                    fecha,
                    hora,
                    pedido_origen,
                    detalle_ventas (
                        nombre_producto,
                        variante,
                        cantidad,
                        precio_unitario,
                        subtotal
                    )
                `)
                .order('fecha', { ascending: false })
                .order('hora', { ascending: false });

            if (fechaFiltro) {
                query = query.eq('fecha', fechaFiltro);
            }

            if (formaPagoFiltro && formaPagoFiltro !== 'todos') {
                const pagoLimpio = String(formaPagoFiltro).trim().toLowerCase();
                if (pagoLimpio === 'no_especificado') {
                    query = query.or('forma_pago.is.null,forma_pago.eq.no_especificado');
                } else {
                    query = query.eq('forma_pago', pagoLimpio);
                }
            }

            const { data, error } = await query;

            if (error) {
                console.error('Error al obtener historial:', error);
                return {
                    error: error.message,
                    data: []
                };
            }

            return {
                data: data || []
            };

        } catch (e) {
            console.error('Error de conexion:', e);
            return {
                error: 'Error de conexion',
                data: []
            };
        }
    }

    // Calcular el total de las ventas del historial en centavos enteros para evitar deriva de coma flotante
    function calcularTotalHistorial(ventas) {
        const totalCentavos = (ventas || []).reduce(function (acumulado, venta) {
            const num = parseFloat(venta.total || 0);
            if (!Number.isFinite(num)) return acumulado;
            return acumulado + Math.round(num * 100);
        }, 0);
        return Number((totalCentavos / 100).toFixed(2));
    }

    // Calcular el plato mas vendido
    function calcularPlatoEstrella(ventas) {
        const conteo = {};

        (ventas || []).forEach(function (venta) {
            (venta.detalle_ventas || []).forEach(function (detalle) {
                const nombre = detalle.nombre_producto;
                const cantidad = Number(detalle.cantidad) || 0;

                if (!nombre) return;
                conteo[nombre] = (conteo[nombre] || 0) + cantidad;
            });
        });

        let maximo = 0;
        let platoEstrella = '-';

        Object.keys(conteo).forEach(function (nombre) {
            if (conteo[nombre] > maximo) {
                maximo = conteo[nombre];
                platoEstrella = nombre;
            }
        });

        return platoEstrella;
    }

    return {
        registrarVentaPOS,
        obtenerVentasHoy,
        obtenerEstadisticasDashboard,
        obtenerHistorial,
        calcularTotalHistorial,
        calcularPlatoEstrella,
        obtenerFechaPeru
    };

})();
