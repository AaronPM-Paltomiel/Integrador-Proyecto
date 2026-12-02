// =============================================================================
// D'Monster — Servicio de Pedidos Web y Puente Seguro de Cocina Unificada
//
// Namespace publico: window.dm.pedidos
//
// Responsabilidades y limites de dominio (Etapa 1 + Etapa 2 Fase 5):
// - Dominio 1 (Pedidos web / delivery):
//     crearPedido, obtenerPedidos, contarPendientes, despacharPedido,
//     noConcretarPedido, obtenerComandasCocina, actualizarEstadoPreparacion.
//     Mantiene compatibilidad integra con pedidos-web.js, ventas.js,
//     pedidos.html e historial.html.
// - Dominio 2 (Cocina unificada: delivery_web + lote_comanda):
//     obtenerColaUnificadaCocina, actualizarEstadoCocinaUnificado,
//     marcarLoteComandaEntregado, confirmarAvisoAnulacionLote.
//     Separa estrictamente origen_tipo ('delivery_web' vs 'lote_comanda'),
//     nunca mezcla IDs entre tablas ni llama RPC de delivery para lotes de
//     comanda, ni expone datos financieros o PII en cocina.
// - Fail-closed: obtiene window.dm.supabase dinamicamente en cada llamada y
//   rechaza operar si window.dm.envError esta activo o el cliente falta.
// - Cero mutaciones ni llamadas RPC al cargar el archivo.
// =============================================================================

window.dm = window.dm || {};
window.dm.pedidos = (function () {
    'use strict';

    var UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    var ORIGENES_COCINA = Object.freeze({
        DELIVERY_WEB: 'delivery_web',
        LOTE_COMANDA: 'lote_comanda'
    });
    var ESTADOS_COCINA_DESTINO = Object.freeze(['En preparación', 'Listo']);

    function registrarLogPedidos(nivel, evento, datos) {
        try {
            var lg = window.dm && window.dm.logger;
            if (lg && typeof lg.registrar === 'function') {
                lg.registrar(Object.assign({ nivel: nivel, modulo: 'pedidos-service', evento: evento }, datos || {}));
            }
        } catch (_) {
            // Un fallo del logger nunca debe interrumpir pedidos
        }
    }

    function iniciarCronoPedidos() {
        try {
            var lg = window.dm && window.dm.logger;
            if (lg && typeof lg.iniciarMedicion === 'function') return lg.iniciarMedicion();
        } catch (_) {
            // Ignorar
        }
        return function () { return null; };
    }

    function crearCorrPedidos(prefijo) {
        try {
            var lg = window.dm && window.dm.logger;
            if (lg && typeof lg.crearCorrelacionId === 'function') return lg.crearCorrelacionId(prefijo || 'ped');
        } catch (_) {
            // Ignorar
        }
        return null;
    }

    function obtenerCliente() {
        var dm = window.dm || {};
        if (dm.envError) {
            return {
                cliente: null,
                error: 'Entorno bloqueado (fail-closed): ' + String(dm.envError.message || dm.envError)
            };
        }
        if (!dm.supabase || typeof dm.supabase.rpc !== 'function') {
            return {
                cliente: null,
                error: 'Cliente Supabase no disponible (entorno no inicializado o bloqueado).'
            };
        }
        return { cliente: dm.supabase, error: null };
    }

    function obtenerServicioComandas() {
        var dm = window.dm || {};
        return dm.mesasComandasService || null;
    }

    function esUuidValido(valor) {
        return typeof valor === 'string' && UUID_REGEX.test(valor.trim());
    }

    function normalizarUuid(valor) {
        if (!esUuidValido(valor)) return null;
        return valor.trim().toLowerCase();
    }

    // -------------------------------------------------------------------------
    // Dominio 1: Pedidos Web / Delivery (compatibilidad total Etapa 1)
    // -------------------------------------------------------------------------

    // Crear un pedido nuevo (desde la web publica)
    // Llama a la funcion SECURITY DEFINER del servidor.
    // Los precios se validan en PostgreSQL, no en el cliente.
    async function crearPedido(datosPedido) {
        var fin = iniciarCronoPedidos();
        var corrId = crearCorrPedidos('ped');
        var cli = obtenerCliente();
        if (!cli.cliente) {
            registrarLogPedidos('ERROR', 'crear_pedido', { resultado: 'bloqueado', duracionMs: fin(), correlacionId: corrId, errorCodigo: 'ENTORNO_BLOQUEADO', error: cli.error });
            return { error: cli.error };
        }
        if (!datosPedido || typeof datosPedido !== 'object') {
            registrarLogPedidos('WARN', 'crear_pedido', { resultado: 'rechazo', duracionMs: fin(), correlacionId: corrId, errorCodigo: 'VALIDACION_PEDIDO' });
            return { error: 'Datos de pedido invalidos.' };
        }

        var itemsCount = Array.isArray(datosPedido.productos) ? datosPedido.productos.length : 0;
        var formaPago = typeof datosPedido.forma_pago === 'string' ? datosPedido.forma_pago.trim().toLowerCase() : null;

        try {
            var res = await cli.cliente.rpc('fn_crear_pedido_web_seguro', {
                p_cliente_nombre:    datosPedido.cliente_nombre,
                p_cliente_telefono:  datosPedido.cliente_telefono,
                p_cliente_distrito:  datosPedido.cliente_distrito,
                p_cliente_direccion: datosPedido.cliente_direccion,
                p_forma_pago:        datosPedido.forma_pago,
                p_notas:             datosPedido.notas || '',
                p_productos:         datosPedido.productos
            });
            // Conservar token de autorizacion en sessionStorage (recuperacion F5, sin logs ni URLs)
            if (!res.error && res.data && res.data.pedido_id && res.data.pago_token) {
                try {
                    sessionStorage.setItem('dm_web_pago_tok_' + res.data.pedido_id, res.data.pago_token);
                } catch (_) {}
            }

            if (res.error) {
                registrarLogPedidos('ERROR', 'crear_pedido', {
                    resultado: 'error_tecnico',
                    duracionMs: fin(),
                    correlacionId: corrId,
                    errorCodigo: res.error.code || res.status || 'RPC_ERROR',
                    error: res.error.message,
                    detalles: { forma_pago: formaPago, items_cantidad: itemsCount }
                });
                return { error: res.error.message };
            }
            if (res.data && res.data.error) {
                registrarLogPedidos('WARN', 'crear_pedido', {
                    resultado: 'rechazo',
                    duracionMs: fin(),
                    correlacionId: corrId,
                    errorCodigo: 'RECHAZO_NEGOCIO',
                    error: res.data.error,
                    detalles: { forma_pago: formaPago, items_cantidad: itemsCount }
                });
                return { error: res.data.error };
            }
            registrarLogPedidos('INFO', 'crear_pedido', {
                resultado: 'exito',
                duracionMs: fin(),
                correlacionId: (res.data && res.data.id) ? String(res.data.id) : corrId,
                detalles: { forma_pago: formaPago, items_cantidad: itemsCount }
            });
            return { data: res.data };
        } catch (e) {
            registrarLogPedidos('ERROR', 'crear_pedido', {
                resultado: 'error_tecnico',
                duracionMs: fin(),
                correlacionId: corrId,
                errorCodigo: 'TRANSPORTE_EXCEPCION',
                error: e,
                detalles: { forma_pago: formaPago, items_cantidad: itemsCount }
            });
            return { error: 'Error de conexión al enviar el pedido.' };
        }
    }

    // Obtener todos los pedidos web (solo admin/supervisor segun RLS)
    // Incluye los detalles de productos.
    async function obtenerPedidos(filtroEstado) {
        var cli = obtenerCliente();
        if (!cli.cliente) return { error: cli.error, data: [] };

        try {
            var query = cli.cliente
                .from('pedidos')
                .select(
                    'id, numero_pedido, cliente_nombre, cliente_telefono, ' +
                    'cliente_distrito, cliente_direccion, forma_pago, ' +
                    'notas, total, estado, creado_en, fecha_resolucion, ' +
                    'detalle_pedidos (id, nombre_producto, variante, cantidad, precio_unitario, subtotal)'
                )
                .order('creado_en', { ascending: false });

            if (filtroEstado && filtroEstado !== 'todos') {
                var estadoMap = {
                    'pendientes':     'Pendiente',
                    'despachados':    'Despachado',
                    'no-concretados': 'No concretado'
                };
                query = query.eq('estado', estadoMap[filtroEstado] || filtroEstado);
            }

            var res = await query;
            if (res.error) return { error: res.error.message, data: [] };
            return { data: res.data || [] };
        } catch (e) {
            return { error: 'Error de conexion', data: [] };
        }
    }

    // Obtener conteo de pedidos web pendientes (para el badge)
    async function contarPendientes() {
        var cli = obtenerCliente();
        if (!cli.cliente) return 0;

        try {
            var res = await cli.cliente
                .from('pedidos')
                .select('id', { count: 'exact', head: true })
                .eq('estado', 'Pendiente');

            if (res.error) return 0;
            return res.count || 0;
        } catch (e) {
            return 0;
        }
    }

    // Despachar un pedido web (solo supervisor/admin)
    // Llama a fn_despachar_pedido en PostgreSQL.
    // Esto genera la venta automaticamente.
    async function despacharPedido(pedidoId) {
        var fin = iniciarCronoPedidos();
        var cli = obtenerCliente();
        if (!cli.cliente) {
            registrarLogPedidos('ERROR', 'despachar_pedido', { resultado: 'bloqueado', duracionMs: fin(), errorCodigo: 'ENTORNO_BLOQUEADO', error: cli.error });
            return { error: cli.error };
        }
        var pid = normalizarUuid(pedidoId);
        if (!pid) {
            registrarLogPedidos('WARN', 'despachar_pedido', { resultado: 'rechazo', duracionMs: fin(), errorCodigo: 'UUID_INVALIDO' });
            return { error: 'pedidoId debe ser un UUID valido.' };
        }

        try {
            var res = await cli.cliente.rpc('fn_despachar_pedido', {
                p_pedido_id: pid
            });

            if (res.error) {
                registrarLogPedidos('ERROR', 'despachar_pedido', { resultado: 'error_tecnico', duracionMs: fin(), correlacionId: pid, errorCodigo: res.error.code || 'RPC_ERROR', error: res.error.message });
                return { error: res.error.message };
            }
            if (res.data && res.data.error) {
                registrarLogPedidos('WARN', 'despachar_pedido', { resultado: 'rechazo', duracionMs: fin(), correlacionId: pid, errorCodigo: 'RECHAZO_NEGOCIO', error: res.data.error });
                return { error: res.data.error };
            }
            registrarLogPedidos('INFO', 'despachar_pedido', { resultado: 'exito', duracionMs: fin(), correlacionId: pid });
            return { data: res.data };
        } catch (e) {
            registrarLogPedidos('ERROR', 'despachar_pedido', { resultado: 'error_tecnico', duracionMs: fin(), correlacionId: pid, errorCodigo: 'TRANSPORTE_EXCEPCION', error: e });
            return { error: 'Error al despachar el pedido.' };
        }
    }

    // Marcar pedido web como no concretado (solo supervisor/admin)
    async function noConcretarPedido(pedidoId) {
        var fin = iniciarCronoPedidos();
        var cli = obtenerCliente();
        if (!cli.cliente) {
            registrarLogPedidos('ERROR', 'no_concretar_pedido', { resultado: 'bloqueado', duracionMs: fin(), errorCodigo: 'ENTORNO_BLOQUEADO', error: cli.error });
            return { error: cli.error };
        }
        var pid = normalizarUuid(pedidoId);
        if (!pid) {
            registrarLogPedidos('WARN', 'no_concretar_pedido', { resultado: 'rechazo', duracionMs: fin(), errorCodigo: 'UUID_INVALIDO' });
            return { error: 'pedidoId debe ser un UUID valido.' };
        }

        try {
            var res = await cli.cliente.rpc('fn_no_concretar_pedido', {
                p_pedido_id: pid
            });

            if (res.error) {
                registrarLogPedidos('ERROR', 'no_concretar_pedido', { resultado: 'error_tecnico', duracionMs: fin(), correlacionId: pid, errorCodigo: res.error.code || 'RPC_ERROR', error: res.error.message });
                return { error: res.error.message };
            }
            if (res.data && res.data.error) {
                registrarLogPedidos('WARN', 'no_concretar_pedido', { resultado: 'rechazo', duracionMs: fin(), correlacionId: pid, errorCodigo: 'RECHAZO_NEGOCIO', error: res.data.error });
                return { error: res.data.error };
            }
            registrarLogPedidos('INFO', 'no_concretar_pedido', { resultado: 'exito', duracionMs: fin(), correlacionId: pid });
            return { data: res.data };
        } catch (e) {
            registrarLogPedidos('ERROR', 'no_concretar_pedido', { resultado: 'error_tecnico', duracionMs: fin(), correlacionId: pid, errorCodigo: 'TRANSPORTE_EXCEPCION', error: e });
            return { error: 'Error al actualizar el pedido.' };
        }
    }

    // Obtener comandas de cocina legacy de pedidos web (roles: cocina, supervisor, admin)
    // Llama exclusivamente a fn_pedidos_cocina (dominio delivery web).
    // Solo expone datos de preparacion de alimentos, sin datos financieros ni privados.
    async function obtenerComandasCocina() {
        var cli = obtenerCliente();
        if (!cli.cliente) return { error: cli.error, data: [] };

        try {
            var res = await cli.cliente.rpc('fn_pedidos_cocina');

            if (res.error) {
                console.error('Error al consultar comandas:', res.error);
                return { error: res.error.message, data: [] };
            }

            if (res.data && res.data.error) {
                return { error: res.data.error, data: [] };
            }

            return { data: (res.data && res.data.data) ? res.data.data : [] };
        } catch (e) {
            console.error('Error de conexion al consultar comandas:', e);
            return { error: 'Error de conexion al consultar comandas.', data: [] };
        }
    }

    // Actualizar estado de preparacion de un PEDIDO WEB en cocina (legacy Etapa 1)
    // Llama exclusivamente a fn_actualizar_estado_preparacion (NO usar para lote_comanda!).
    // Transiciones: 'Pendiente' -> 'En preparación' -> 'Listo'
    async function actualizarEstadoPreparacion(pedidoId, nuevoEstado) {
        var cli = obtenerCliente();
        if (!cli.cliente) return { error: cli.error };

        if (pedidoId && typeof pedidoId === 'object') {
            return { error: 'actualizarEstadoPreparacion solo acepta UUID de pedido web; use actualizarEstadoCocinaUnificado para origen_tipo explicito.' };
        }
        var pid = normalizarUuid(pedidoId);
        if (!pid) return { error: 'pedidoId debe ser un UUID valido de pedido web.' };
        if (ESTADOS_COCINA_DESTINO.indexOf(nuevoEstado) === -1) {
            return { error: 'Estado de preparacion invalido. Valores permitidos: En preparación, Listo.' };
        }

        try {
            var res = await cli.cliente.rpc(
                'fn_actualizar_estado_preparacion',
                {
                    p_pedido_id: pid,
                    p_nuevo_estado: nuevoEstado
                }
            );

            if (res.error) {
                console.error('Error al actualizar estado de preparación:', res.error);
                return { error: res.error.message };
            }

            if (res.data && res.data.error) {
                return { error: res.data.error };
            }

            return { data: res.data };
        } catch (e) {
            console.error('Error de conexión al actualizar estado de preparación:', e);
            return { error: 'Error de conexión al actualizar el pedido.' };
        }
    }

    // -------------------------------------------------------------------------
    // Dominio 2: Cocina Unificada (delivery_web + lote_comanda separados)
    // -------------------------------------------------------------------------

    function separarItemsCocina(items) {
        var lista = Array.isArray(items) ? items : [];
        var lotesComanda = [];
        var pedidosDelivery = [];
        for (var i = 0; i < lista.length; i++) {
            var it = lista[i];
            if (!it || typeof it !== 'object') continue;
            if (it.origen_tipo === ORIGENES_COCINA.LOTE_COMANDA) {
                lotesComanda.push(it);
            } else if (it.origen_tipo === ORIGENES_COCINA.DELIVERY_WEB) {
                pedidosDelivery.push(it);
            }
        }
        return {
            lotesComanda: Object.freeze(lotesComanda),
            pedidosDelivery: Object.freeze(pedidosDelivery)
        };
    }

    // Consulta cola unificada de cocina via fn_cocina_obtener_cola
    // Devuelve lista completa + separacion limpia entre lotes de comanda y pedidos delivery.
    async function obtenerColaUnificadaCocina(opciones) {
        var svc = obtenerServicioComandas();
        if (svc && typeof svc.obtenerColaCocina === 'function') {
            var resSvc = await svc.obtenerColaCocina(opciones);
            if (!resSvc.ok || resSvc.obsoleta) return resSvc;
            var sep = separarItemsCocina(resSvc.items);
            return Object.assign({}, resSvc, {
                lotesComanda: sep.lotesComanda,
                pedidosDelivery: sep.pedidosDelivery
            });
        }

        var cli = obtenerCliente();
        if (!cli.cliente) {
            return { ok: false, estado: 'RECHAZO_NEGOCIO', error: cli.error, items: [], lotesComanda: [], pedidosDelivery: [] };
        }
        try {
            var r = await cli.cliente.rpc('fn_cocina_obtener_cola');
            if (r.error) {
                return { ok: false, estado: 'RESULTADO_INCIERTO', error: r.error.message, items: [], lotesComanda: [], pedidosDelivery: [] };
            }
            if (!r.data || r.data.exito !== true || !Array.isArray(r.data.data)) {
                return {
                    ok: false,
                    estado: (r.data && r.data.error) ? 'RECHAZO_NEGOCIO' : 'RESULTADO_INCIERTO',
                    error: (r.data && r.data.error) ? r.data.error : 'Respuesta invalida de fn_cocina_obtener_cola.',
                    items: [],
                    lotesComanda: [],
                    pedidosDelivery: []
                };
            }
            var sep2 = separarItemsCocina(r.data.data);
            return {
                ok: true,
                estado: 'EXITO_CONFIRMADO',
                soloLectura: r.data.solo_lectura === true,
                items: r.data.data,
                lotesComanda: sep2.lotesComanda,
                pedidosDelivery: sep2.pedidosDelivery,
                error: null
            };
        } catch (e) {
            return { ok: false, estado: 'RESULTADO_INCIERTO', error: 'Error de conexion al consultar cola unificada de cocina.', items: [], lotesComanda: [], pedidosDelivery: [] };
        }
    }

    // Actualiza estado de preparacion exigiendo origen_tipo explicito ('delivery_web' | 'lote_comanda')
    // Jamas redirige un lote_comanda a fn_actualizar_estado_preparacion.
    async function actualizarEstadoCocinaUnificado(params) {
        var p = params || {};
        var origenTipo = p.origenTipo !== undefined ? p.origenTipo : p.origen_tipo;
        var origenId = p.origenId !== undefined ? p.origenId : p.origen_id;
        var nuevoEstado = p.nuevoEstado !== undefined ? p.nuevoEstado : p.nuevo_estado;

        if (origenTipo !== ORIGENES_COCINA.DELIVERY_WEB && origenTipo !== ORIGENES_COCINA.LOTE_COMANDA) {
            return {
                ok: false,
                estado: 'RECHAZO_NEGOCIO',
                codigo: 'ORIGEN_COCINA_INVALIDO',
                error: 'Debe indicar origenTipo explicito: "delivery_web" o "lote_comanda".'
            };
        }

        var svc = obtenerServicioComandas();
        if (svc && typeof svc.actualizarEstadoCocina === 'function') {
            return await svc.actualizarEstadoCocina({
                origenTipo: origenTipo,
                origenId: origenId,
                nuevoEstado: nuevoEstado
            });
        }

        var cli = obtenerCliente();
        if (!cli.cliente) return { ok: false, estado: 'RECHAZO_NEGOCIO', error: cli.error };
        var oid = normalizarUuid(origenId);
        if (!oid) return { ok: false, estado: 'RECHAZO_NEGOCIO', error: 'origenId debe ser un UUID valido.' };
        if (ESTADOS_COCINA_DESTINO.indexOf(nuevoEstado) === -1) {
            return { ok: false, estado: 'RECHAZO_NEGOCIO', error: 'nuevoEstado invalido (permitidos: En preparación, Listo).' };
        }
        try {
            var r = await cli.cliente.rpc('fn_cocina_actualizar_estado', {
                p_origen_tipo: origenTipo,
                p_origen_id: oid,
                p_nuevo_estado: nuevoEstado
            });
            if (r.error) return { ok: false, estado: 'RESULTADO_INCIERTO', error: r.error.message };
            if (!r.data || r.data.exito !== true) {
                return { ok: false, estado: 'RECHAZO_NEGOCIO', error: (r.data && r.data.error) || 'Error al actualizar estado en cocina.' };
            }
            return { ok: true, estado: 'EXITO_CONFIRMADO', data: r.data, error: null };
        } catch (e) {
            return { ok: false, estado: 'RESULTADO_INCIERTO', error: 'Error de conexion al actualizar estado de cocina.' };
        }
    }

    // Marcar un lote de comanda Listo como entregado (solo dominio lote_comanda, idempotente)
    async function marcarLoteComandaEntregado(params) {
        var p = params || {};
        if (p.origenTipo && p.origenTipo !== ORIGENES_COCINA.LOTE_COMANDA) {
            return {
                ok: false,
                estado: 'RECHAZO_NEGOCIO',
                codigo: 'DOMINIO_INCOMPATIBLE',
                error: 'marcarLoteComandaEntregado aplica exclusivamente a lote_comanda; los pedidos delivery_web se despachan mediante despacharPedido.'
            };
        }
        var svc = obtenerServicioComandas();
        if (!svc || typeof svc.marcarLoteEntregado !== 'function') {
            return {
                ok: false,
                estado: 'CONTRATO_INCOMPATIBLE',
                error: 'mesasComandasService no cargado; se requiere para ejecutar fn_cocina_marcar_lote_entregado con idempotencia y bloqueo.'
            };
        }
        return await svc.marcarLoteEntregado({
            loteId: p.loteId !== undefined ? p.loteId : p.lote_id,
            claveIdempotencia: p.claveIdempotencia
        });
    }

    // Confirmar aviso de anulacion/cancelacion en lote de comanda (solo dominio lote_comanda, nunca retroactivo)
    async function confirmarAvisoAnulacionLote(params) {
        var p = params || {};
        if (p.origenTipo && p.origenTipo !== ORIGENES_COCINA.LOTE_COMANDA) {
            return {
                ok: false,
                estado: 'RECHAZO_NEGOCIO',
                codigo: 'DOMINIO_INCOMPATIBLE',
                error: 'confirmarAvisoAnulacionLote aplica exclusivamente a lote_comanda.'
            };
        }
        var svc = obtenerServicioComandas();
        if (!svc || typeof svc.confirmarAvisoAnulacionCocina !== 'function') {
            return {
                ok: false,
                estado: 'CONTRATO_INCOMPATIBLE',
                error: 'mesasComandasService no cargado; se requiere para ejecutar fn_cocina_confirmar_aviso_anulacion con idempotencia.'
            };
        }
        return await svc.confirmarAvisoAnulacionCocina({
            loteId: p.loteId !== undefined ? p.loteId : p.lote_id,
            detalleIds: p.detalleIds !== undefined ? p.detalleIds : p.detalle_ids,
            confirmarCancelacionLote: p.confirmarCancelacionLote !== undefined ? p.confirmarCancelacionLote : p.confirmar_cancelacion_lote,
            claveIdempotencia: p.claveIdempotencia
        });
    }

    return Object.freeze({
        // Constantes de separacion de dominio
        ORIGENES_COCINA: ORIGENES_COCINA,
        ESTADOS_COCINA_DESTINO: ESTADOS_COCINA_DESTINO,

        // Dominio 1: Pedidos web / delivery (Etapa 1 intacto)
        crearPedido: crearPedido,
        obtenerPedidos: obtenerPedidos,
        contarPendientes: contarPendientes,
        despacharPedido: despacharPedido,
        noConcretarPedido: noConcretarPedido,
        obtenerComandasCocina: obtenerComandasCocina,
        actualizarEstadoPreparacion: actualizarEstadoPreparacion,

        // Dominio 2: Cocina unificada (Etapa 2 Fase 5)
        obtenerColaUnificadaCocina: obtenerColaUnificadaCocina,
        actualizarEstadoCocinaUnificado: actualizarEstadoCocinaUnificado,
        marcarLoteComandaEntregado: marcarLoteComandaEntregado,
        confirmarAvisoAnulacionLote: confirmarAvisoAnulacionLote
    });
})();
