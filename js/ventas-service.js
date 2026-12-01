window.dm = window.dm || {};
window.dm.ventas = (function () {

    const sb = window.dm.supabase;

    // Obtener fecha actual de Peru en formato YYYY-MM-DD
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

    // Registrar una venta desde el punto de venta con clave de idempotencia obligatoria y método de pago
    async function registrarVentaPOS(origen, items, claveIdempotencia = null, formaPago = 'efectivo') {
        try {
            // Toda venta POS debe contar obligatoriamente con clave de idempotencia.
            // Si el llamador no suministró una, se autogenera un identificador único seguro.
            let clave = claveIdempotencia;
            if (!clave || typeof clave !== 'string' || clave.trim() === '') {
                clave = (typeof crypto !== 'undefined' && crypto.randomUUID)
                    ? crypto.randomUUID()
                    : ('pos-' + Date.now() + '-' + Math.random().toString(36).substring(2, 12));
            }

            const metodoPago = (formaPago && typeof formaPago === 'string')
                ? formaPago.trim().toLowerCase()
                : 'efectivo';

            const parametros = {
                p_origen: origen,
                p_items: items,
                p_clave_idempotencia: clave.trim(),
                p_forma_pago: metodoPago
            };

            // 1. Intentar registrar con la nueva firma de 4 parámetros (con método de pago)
            let { data, error } = await sb.rpc(
                'fn_registrar_venta_pos',
                parametros
            );

            // 2. Si la base de datos remota aún no ha ejecutado la migración 20261130_07_metodos_pago_pos.sql,
            // PostgREST responderá con PGRST202 (función de 4 parámetros no encontrada en el schema cache).
            // En ese caso, ejecutamos de inmediato la llamada en modo de compatibilidad con los 3 parámetros
            // originales para garantizar que el punto de venta nunca se interrumpa.
            if (error && (error.code === 'PGRST202' || error.message?.includes('p_forma_pago'))) {
                console.warn(
                    'Aviso: La base de datos aún no tiene aplicada la migración 20261130_07_metodos_pago_pos.sql. ' +
                    'Ejecutando venta en modo compatibilidad transitoria.'
                );

                const parametrosLegacy = {
                    p_origen: origen,
                    p_items: items,
                    p_clave_idempotencia: clave.trim()
                };

                const respLegacy = await sb.rpc(
                    'fn_registrar_venta_pos',
                    parametrosLegacy
                );

                data = respLegacy.data;
                error = respLegacy.error;

                if (data && !data.error) {
                    data.forma_pago = metodoPago;
                    data.migracion_pendiente = true;
                }
            }

            if (error) {
                console.error('Error al registrar venta:', error);
                return { error: error.message };
            }

            if (data && data.error) {
                return { error: data.error };
            }

            return { data };

        } catch (e) {
            console.error('Error de conexion:', e);
            return { error: 'Error al registrar la venta.' };
        }
    }

    // Obtener ventas del dia actual en Peru
    async function obtenerVentasHoy() {
        try {
            const hoy = obtenerFechaPeru();

            console.log('Fecha consultada en Peru:', hoy);

            let { data, error } = await sb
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

            // Modo compatibilidad: si la columna forma_pago no existe aún en la base de datos (error 42703)
            if (error && (error.code === '42703' || error.message?.includes('forma_pago'))) {
                console.warn('Aviso: Columna forma_pago pendiente de migración en Supabase. Consultando ventas sin forma_pago.');
                const respFallback = await sb
                    .from('ventas')
                    .select(`
                        id,
                        origen,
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

                data = (respFallback.data || []).map(v => ({ ...v, forma_pago: null }));
                error = respFallback.error;
            }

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
    // KPIs, plato estrella y grafico de los ultimos 7 dias
    async function obtenerEstadisticasDashboard() {
        try {
            const { data, error } = await sb.rpc(
                'fn_estadisticas_dashboard'
            );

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

            return {
                error: 'Error al cargar estadisticas.'
            };
        }
    }

    // Obtener historial completo de ventas
    // Permite filtrar por fecha y/o forma de pago o consultar todas
    async function obtenerHistorial(fechaFiltro = null, formaPagoFiltro = null) {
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

            // Aplicar filtro de fecha solamente si se selecciono una fecha
            if (fechaFiltro) {
                query = query.eq('fecha', fechaFiltro);
            }

            // Aplicar filtro de método de pago si se especificó
            if (formaPagoFiltro && formaPagoFiltro !== 'todos') {
                const pagoLimpio = String(formaPagoFiltro).trim().toLowerCase();
                if (pagoLimpio === 'no_especificado') {
                    query = query.or('forma_pago.is.null,forma_pago.eq.no_especificado');
                } else {
                    query = query.eq('forma_pago', pagoLimpio);
                }
            }

            let { data, error } = await query;

            // Modo compatibilidad: si la columna forma_pago no existe aún en la base de datos (error 42703)
            if (error && (error.code === '42703' || error.message?.includes('forma_pago'))) {
                console.warn('Aviso: Columna forma_pago pendiente de migración en Supabase. Consultando historial sin forma_pago.');
                let queryFallback = sb
                    .from('ventas')
                    .select(`
                        id,
                        origen,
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
                    queryFallback = queryFallback.eq('fecha', fechaFiltro);
                }

                const respFallback = await queryFallback;
                error = respFallback.error;
                data = (respFallback.data || []).map(v => ({ ...v, forma_pago: null }));

                // Si se solicitó un método específico (salvo no_especificado) y la columna no existe en BD,
                // significa que aún no hay ventas registradas con dicho método en la base de datos
                if (formaPagoFiltro && formaPagoFiltro !== 'todos' && formaPagoFiltro !== 'no_especificado') {
                    data = [];
                }
            }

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

    // Calcular el total de las ventas del historial
    function calcularTotalHistorial(ventas) {
        return (ventas || []).reduce(function (acumulado, venta) {
            return acumulado + parseFloat(venta.total || 0);
        }, 0);
    }

    // Calcular el plato mas vendido
    function calcularPlatoEstrella(ventas) {
        const conteo = {};

        (ventas || []).forEach(function (venta) {
            (venta.detalle_ventas || []).forEach(function (detalle) {

                const nombre = detalle.nombre_producto;
                const cantidad = Number(detalle.cantidad) || 0;

                if (!nombre) {
                    return;
                }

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

    // Funciones disponibles para las paginas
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
