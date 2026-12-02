/**
 * D'Monster — Etapa 2, Fase 6A + 6B: Interfaz de Gestión de Mesas y Comandas
 *
 * Responsabilidades:
 * - Fase 6A: Visualización dinámica de las 10 mesas desde Supabase (`listarMesasEstado`),
 *   estados operativos reales, prevención de doble apertura, consulta de comanda activa,
 *   control de lecturas sin recarga de página y banner explícito de reconciliación/reintento.
 * - Fase 6B: Apertura de comanda (`abrirComanda`), selector de productos/variantes de la carta,
 *   gestión de borradores (`agregarItemComanda`, `editarBorrador`, `retirarBorrador`),
 *   separación estricta entre Borradores y Enviados a Cocina (solo lectura), y envío por lotes
 *   (`crearSnapshotEnvioCocina` + `enviarACocina`).
 * - Compatibilidad POS Etapa 1: Si `bloquear_venta_directa_mesas === true`, deshabilita
 *   las opciones `Mesa 1..10` en `#select-mesa` manteniendo `Para Llevar` intacto.
 *
 * Alcance: NO implementa Fase 6C (cobro/liberación) ni Fase 6D (Vistas completas de Cocina/Admin).
 */
(function (global) {
    'use strict';

    var ROLES_SALON = ['admin', 'supervisor', 'cajero'];

    var estadoUI = {
        inicializado: false,
        rolActual: null,
        usuarioId: null,
        puedeOperarSalon: false,
        bloquearVentaDirectaMesas: null,
        flagVersionFila: null,
        mesas: [],
        paraLlevarActivas: [],
        colaCocina: [],
        cartaProductos: [],
        comandaActivaId: null,
        snapshotComanda: null,
        operacionEnCurso: false,
        cargandoMesas: false,
        cargandoComanda: false,
        ultimaActualizacionMesas: null,
        controladorLecturas: null
    };

    function obtenerServicio() {
        return global.dm && global.dm.mesasComandasService
            ? global.dm.mesasComandasService
            : null;
    }

    function logEvento(nivel, evento, detalle, contexto) {
        try {
            if (global.dm && global.dm.logger && typeof global.dm.logger[nivel] === 'function') {
                global.dm.logger[nivel](evento, detalle, contexto || {});
            }
        } catch (_) {
            // No bloquear la UI si el logger falla
        }
    }

    function generarClave(prefijo) {
        var rnd = (global.crypto && typeof global.crypto.randomUUID === 'function')
            ? global.crypto.randomUUID()
            : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
        return (prefijo || 'ui') + '-' + rnd;
    }

    function escaparHtml(texto) {
        if (texto === null || texto === undefined) return '';
        return String(texto)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatearMoneda(valor) {
        var n = Number(valor);
        if (!Number.isFinite(n)) n = 0;
        return 'S/ ' + n.toFixed(2);
    }

    function el(id) {
        return document.getElementById(id);
    }

    function describirEstadoMesa(estadoOp) {
        switch (estadoOp) {
            case 'disponible':
                return { etiqueta: 'Disponible', clase: 'estado-disponible', icono: '🟢' };
            case 'ocupada':
                return { etiqueta: 'Ocupada', clase: 'estado-ocupada', icono: '🟠' };
            case 'pendiente_cobro':
                return { etiqueta: 'Cuenta Solicitada', clase: 'estado-cuenta-solicitada', icono: '🔵' };
            case 'pagada_por_liberar':
                return { etiqueta: 'Pagada (Por Liberar)', clase: 'estado-pagada-liberar', icono: '🟣' };
            case 'inactiva':
                return { etiqueta: 'Deshabilitada', clase: 'estado-inactiva', icono: '⛔' };
            default:
                return { etiqueta: String(estadoOp || 'Desconocido'), clase: 'estado-inactiva', icono: '⚪' };
        }
    }

    function describirEstadoItem(estadoItem) {
        switch (estadoItem) {
            case 'borrador':
                return { etiqueta: 'Borrador', clase: 'badge-item-borrador' };
            case 'enviado_cocina':
                return { etiqueta: 'Enviado a Cocina', clase: 'badge-item-enviado' };
            case 'en_preparacion':
                return { etiqueta: 'En Preparación', clase: 'badge-item-prep' };
            case 'listo':
                return { etiqueta: 'Listo', clase: 'badge-item-listo' };
            case 'anulado':
                return { etiqueta: 'Anulado', clase: 'badge-item-anulado' };
            default:
                return { etiqueta: String(estadoItem || ''), clase: 'badge-item-enviado' };
        }
    }

    function describirEstadoComanda(estado) {
        switch (estado) {
            case 'abierta':
                return { etiqueta: 'Abierta', clase: 'badge-comanda-abierta' };
            case 'cuenta_solicitada':
                return { etiqueta: 'Cuenta Solicitada', clase: 'badge-comanda-cuenta' };
            case 'pagada':
                return { etiqueta: 'Pagada', clase: 'badge-comanda-pagada' };
            case 'cancelada':
                return { etiqueta: 'Cancelada', clase: 'badge-comanda-cancelada' };
            default:
                return { etiqueta: String(estado || ''), clase: 'badge-comanda-abierta' };
        }
    }

    function mostrarBannerErrorMesas(mensaje, codigo) {
        var box = el('mesas-banner-error');
        if (!box) return;
        if (!mensaje) {
            box.style.display = 'none';
            box.innerHTML = '';
            return;
        }
        var prefijo = codigo ? '[' + escaparHtml(codigo) + '] ' : '';
        box.style.display = 'flex';
        box.innerHTML =
            '<span>⚠️ ' + prefijo + escaparHtml(mensaje) + '</span>' +
            '<button type="button" class="btn-mesa-secundario btn-sm" id="btn-reintentar-carga-mesas">Reintentar</button>';
        var btn = el('btn-reintentar-carga-mesas');
        if (btn) {
            btn.addEventListener('click', function () {
                cargarEstadoMesas();
            });
        }
    }

    function mostrarFeedbackComanda(tipo, mensaje) {
        var box = el('comanda-feedback');
        if (!box) return;
        if (!mensaje) {
            box.style.display = 'none';
            box.className = 'comanda-feedback';
            box.textContent = '';
            return;
        }
        box.style.display = 'block';
        box.className = 'comanda-feedback feedback-' + (tipo || 'info');
        box.textContent = mensaje;
    }

    function actualizarEstadoBotones() {
        var ocupado = estadoUI.operacionEnCurso;
        var seccion = el('seccion-mesas-comandas');
        if (!seccion) return;
        var botones = seccion.querySelectorAll('button[data-accion-mutacion="true"]');
        for (var i = 0; i < botones.length; i++) {
            if (ocupado) {
                botones[i].dataset.prevDisabled = botones[i].disabled ? '1' : '0';
                botones[i].disabled = true;
            } else if (botones[i].dataset.bloqueadoPorEstado !== '1') {
                botones[i].disabled = false;
            }
        }
    }

    async function detectarPerfilActual() {
        var supa = global.dm && global.dm.supabase ? global.dm.supabase : global.supabaseClient;
        if (!supa || !supa.auth) {
            return { rol: null, userId: null };
        }
        try {
            if (global.dm && global.dm.auth && typeof global.dm.auth.obtenerPerfil === 'function') {
                var p = await global.dm.auth.obtenerPerfil();
                if (p && p.activo === true) {
                    return { rol: p.rol, userId: p.id || null };
                }
            }
            var authRes = await supa.auth.getUser();
            var user = authRes && authRes.data ? authRes.data.user : null;
            if (!user) return { rol: null, userId: null };

            var profRes = await supa
                .from('profiles')
                .select('id, rol, activo')
                .eq('id', user.id)
                .single();
            if (profRes && profRes.data && profRes.data.activo === true) {
                return { rol: profRes.data.rol, userId: user.id };
            }
            return { rol: null, userId: user.id };
        } catch (err) {
            logEvento('warn', 'UI_MESAS_PERFIL_ERROR', 'No se pudo consultar perfil en mesasComandasUI', { error: err && err.message });
            return { rol: null, userId: null };
        }
    }

    function aplicarVisibilidadSeccionMesas() {
        var enlace = el('enlace-mesas-comandas');
        var seccion = el('seccion-mesas-comandas');
        var visible = estadoUI.puedeOperarSalon === true;

        if (enlace) {
            if (visible) {
                enlace.classList.remove('oculto-por-rol');
                enlace.style.display = '';
            } else {
                enlace.classList.add('oculto-por-rol');
                enlace.style.display = 'none';
            }
        }
        if (seccion) {
            if (visible) {
                seccion.classList.remove('oculto-por-rol');
                seccion.style.display = 'block';
            } else {
                seccion.classList.add('oculto-por-rol');
                seccion.style.display = 'none';
            }
        }
    }

    function aplicarPoliticaSelectMesaPOS(bloqueado) {
        var selectMesa = el('select-mesa');
        if (!selectMesa) return;

        var opciones = selectMesa.options;
        for (var i = 0; i < opciones.length; i++) {
            var opt = opciones[i];
            if (opt.value && opt.value !== 'Para Llevar') {
                opt.disabled = bloqueado === true;
            }
        }

        if (bloqueado === true && selectMesa.value && selectMesa.value !== 'Para Llevar') {
            selectMesa.value = 'Para Llevar';
        }

        var avisoId = 'aviso-pos-mesas-bloqueadas';
        var aviso = el(avisoId);
        if (bloqueado === true) {
            if (!aviso) {
                aviso = document.createElement('p');
                aviso.id = avisoId;
                aviso.className = 'aviso-pos-mesas-bloqueadas';
                selectMesa.insertAdjacentElement('afterend', aviso);
            }
            aviso.innerHTML = 'ℹ️ Venta directa por mesa desactivada. Para mesas usa <a href="#seccion-mesas-comandas">Mesas y Comandas</a>; el POS rápido continúa disponible para <strong>Para Llevar</strong>.';
            aviso.style.display = 'block';
        } else if (aviso) {
            aviso.style.display = 'none';
        }
    }

    async function sincronizarConfiguracionModuloMesas() {
        var supa = global.dm && global.dm.supabase ? global.dm.supabase : global.supabaseClient;
        if (supa) {
            try {
                var q = await supa
                    .from('configuracion_operativa')
                    .select('valor_booleano')
                    .eq('clave', 'bloquear_venta_directa_mesas')
                    .single();
                if (q && q.data && typeof q.data.valor_booleano === 'boolean') {
                    estadoUI.bloquearVentaDirectaMesas = q.data.valor_booleano === true;
                    aplicarPoliticaSelectMesaPOS(estadoUI.bloquearVentaDirectaMesas);
                    return;
                }
            } catch (_) {
                // Respaldo con RPC si aplica
            }
        }
        var svc = obtenerServicio();
        if (!svc) return;
        var res = await svc.consultarConfiguracionModuloMesas({
            controlador: estadoUI.controladorLecturas
        });
        if (!res || res.obsoleta) return;
        if (res.ok && res.data) {
            estadoUI.bloquearVentaDirectaMesas = res.data.valor_booleano === true;
            aplicarPoliticaSelectMesaPOS(estadoUI.bloquearVentaDirectaMesas);
        }
    }

    async function cargarCartaProductos() {
        if (!global.dm || !global.dm.productos || typeof global.dm.productos.obtenerCarta !== 'function') {
            return;
        }
        var res = await global.dm.productos.obtenerCarta();
        if (res && !res.error && Array.isArray(res.data)) {
            estadoUI.cartaProductos = res.data.filter(function (p) {
                return p && p.disponible === true;
            });
            poblarSelectorProductos();
        }
    }

    function poblarSelectorProductos() {
        var selProd = el('select-producto-comanda');
        if (!selProd) return;

        var valorPrevio = selProd.value;
        selProd.innerHTML = '<option value="">-- Seleccionar platillo --</option>';

        for (var i = 0; i < estadoUI.cartaProductos.length; i++) {
            var p = estadoUI.cartaProductos[i];
            var opt = document.createElement('option');
            opt.value = p.id;
            var variantesActivas = Array.isArray(p.variantes_producto)
                ? p.variantes_producto.filter(function (v) { return v && v.activo !== false; })
                : [];
            var precioBase = p.precio_base !== undefined && p.precio_base !== null ? p.precio_base : p.precio;
            var precioTexto = variantesActivas.length > 0
                ? 'desde ' + formatearMoneda(variantesActivas[0].precio)
                : formatearMoneda(precioBase);
            opt.textContent = p.nombre + ' (' + precioTexto + ')';
            selProd.appendChild(opt);
        }

        if (valorPrevio) {
            selProd.value = valorPrevio;
        }
        poblarSelectorVariantes();
    }

    function poblarSelectorVariantes() {
        var selProd = el('select-producto-comanda');
        var selVar = el('select-variante-comanda');
        if (!selProd || !selVar) return;

        var prodId = selProd.value;
        var producto = estadoUI.cartaProductos.find(function (p) { return p.id === prodId; }) || null;
        var variantes = (producto && Array.isArray(producto.variantes_producto))
            ? producto.variantes_producto.filter(function (v) { return v && v.activo !== false; })
            : [];

        selVar.innerHTML = '';
        if (!producto) {
            selVar.innerHTML = '<option value="">Seleccione un platillo</option>';
            selVar.disabled = true;
            return;
        }

        var precioBase = producto.precio_base !== undefined && producto.precio_base !== null ? producto.precio_base : producto.precio;
        if (variantes.length === 0) {
            selVar.innerHTML = '<option value="">Estándar (' + formatearMoneda(precioBase) + ')</option>';
            selVar.disabled = true;
            return;
        }

        selVar.disabled = false;
        for (var i = 0; i < variantes.length; i++) {
            var v = variantes[i];
            var opt = document.createElement('option');
            opt.value = v.id;
            var etiquetaVar = v.nombre || v.valor || v.nombre_variante || 'Estándar';
            opt.textContent = etiquetaVar + ' — ' + formatearMoneda(v.precio);
            selVar.appendChild(opt);
        }
    }

    async function renderizarBannerPendientes() {
        var box = el('mesas-banner-pendientes');
        var svc = obtenerServicio();
        if (!box || !svc || typeof svc.listarOperacionesPendientes !== 'function') return;

        var resPend = await svc.listarOperacionesPendientes();
        var pendientes = (resPend && resPend.ok && Array.isArray(resPend.operaciones)) ? resPend.operaciones : [];
        if (pendientes.length === 0) {
            box.style.display = 'none';
            box.innerHTML = '';
            return;
        }

        var html = '<div class="pendientes-cabecera">' +
            '<strong>⚠️ Operaciones con resultado incierto (' + pendientes.length + ')</strong>' +
            '<span>No se realizan reintentos automáticos. Verifica el estado real en el servidor antes de repetir la acción.</span>' +
            '</div><div class="pendientes-lista">';

        for (var i = 0; i < pendientes.length; i++) {
            var op = pendientes[i];
            var claveOp = op.clave_idempotencia || op.claveIdempotencia || '';
            var nombreOp = op.accion || op.operacion || op.rpc || 'Operación';
            var estadoOp = op.estado_operacion || op.estado || 'PENDIENTE';
            html += '<div class="pendiente-item" data-clave="' + escaparHtml(claveOp) + '">' +
                '<div class="pendiente-info">' +
                '<strong>' + escaparHtml(nombreOp) + '</strong> ' +
                '<span class="pendiente-estado-badge">' + escaparHtml(estadoOp) + '</span>' +
                '<small>Clave: <code>' + escaparHtml(claveOp) + '</code></small>' +
                '</div>' +
                '<div class="pendiente-acciones">' +
                '<button type="button" class="btn-mesa-secundario btn-sm" data-reconciliar="' + escaparHtml(claveOp) + '" data-accion-mutacion="true">Verificar Estado</button>' +
                '<button type="button" class="btn-mesa-primario btn-sm" data-reintentar="' + escaparHtml(claveOp) + '" data-accion-mutacion="true">Reintentar</button>' +
                '</div>' +
                '</div>';
        }
        html += '</div>';

        box.style.display = 'block';
        box.innerHTML = html;
        actualizarEstadoBotones();
    }

    function renderizarResumenMesas() {
        var resumenEl = el('mesas-resumen-contadores');
        if (!resumenEl) return;

        var disp = 0;
        var ocup = 0;
        var cuenta = 0;
        var liberar = 0;

        for (var i = 0; i < estadoUI.mesas.length; i++) {
            var e = estadoUI.mesas[i].estado_operativo;
            if (e === 'disponible') disp++;
            else if (e === 'ocupada') ocup++;
            else if (e === 'pendiente_cobro') cuenta++;
            else if (e === 'pagada_por_liberar') liberar++;
        }

        resumenEl.innerHTML =
            '<span class="mesa-contador c-disp">🟢 Disponibles: <strong>' + disp + '</strong></span>' +
            '<span class="mesa-contador c-ocup">🟠 Ocupadas: <strong>' + ocup + '</strong></span>' +
            '<span class="mesa-contador c-cuenta">🔵 Cuenta Solicitada: <strong>' + cuenta + '</strong></span>' +
            '<span class="mesa-contador c-liberar">🟣 Por Liberar: <strong>' + liberar + '</strong></span>';
    }

    function renderizarGridMesas() {
        var grid = el('grid-mesas-estado');
        if (!grid) return;

        renderizarResumenMesas();
        renderizarBannerPendientes();

        if (estadoUI.mesas.length === 0) {
            grid.innerHTML = '<div class="mesas-vacio">No hay mesas registradas o no se pudo cargar el salón.</div>';
            return;
        }

        var html = '';
        for (var i = 0; i < estadoUI.mesas.length; i++) {
            var m = estadoUI.mesas[i];
            var desc = describirEstadoMesa(m.estado_operativo);
            var c = m.comanda_activa || null;
            var seleccionada = c && estadoUI.comandaActivaId === c.id;

            html += '<article class="tarjeta-mesa ' + desc.clase + (seleccionada ? ' mesa-seleccionada' : '') + '" ' +
                'data-mesa-id="' + escaparHtml(m.id) + '" ' +
                'data-mesa-numero="' + escaparHtml(m.numero) + '" ' +
                'data-estado="' + escaparHtml(m.estado_operativo) + '">';

            html += '<header class="tarjeta-mesa-cabecera">' +
                '<div>' +
                '<h3>' + escaparHtml(m.nombre || ('Mesa ' + m.numero)) + '</h3>' +
                '<span class="mesa-meta">' + escaparHtml(m.codigo) + ' · ' + escaparHtml(m.zona || 'Salón') + ' · Cap. ' + escaparHtml(m.capacidad) + '</span>' +
                '</div>' +
                '<span class="badge-estado-mesa ' + desc.clase + '">' + desc.icono + ' ' + escaparHtml(desc.etiqueta) + '</span>' +
                '</header>';

            html += '<div class="tarjeta-mesa-cuerpo">';
            if (m.estado_operativo === 'disponible') {
                html += '<p class="mesa-detalle-texto">Mesa libre y lista para abrir una nueva comanda.</p>';
            } else if (m.estado_operativo === 'inactiva') {
                html += '<p class="mesa-detalle-texto">Mesa deshabilitada administrativamente.</p>';
            } else if (c) {
                html += '<div class="mesa-comanda-resumen">' +
                    '<p><strong>Comanda:</strong> ' + escaparHtml(c.codigo_comanda) + '</p>' +
                    '<p><strong>Acumulado:</strong> ' + formatearMoneda(c.total_acumulado) + '</p>' +
                    '<p><strong>Ítems activos:</strong> ' + escaparHtml(c.items_activos) +
                    (Number(c.items_borrador) > 0 ? ' <span class="mesa-tag-borrador">(' + escaparHtml(c.items_borrador) + ' borrador)</span>' : '') +
                    '</p>';
                if (c.referencia_cliente) {
                    html += '<p><strong>Ref.:</strong> ' + escaparHtml(c.referencia_cliente) + '</p>';
                }
                if (m.estado_operativo === 'ocupada') {
                    html += '<p class="mesa-aviso-ocupacion">🔒 Mesa ocupada: no se permite abrir otra comanda.</p>';
                } else if (m.estado_operativo === 'pendiente_cobro') {
                    html += '<p class="mesa-aviso-ocupacion">🧾 Cuenta solicitada (cobro en Fase 6C).</p>';
                } else if (m.estado_operativo === 'pagada_por_liberar') {
                    html += '<p class="mesa-aviso-ocupacion">✅ Pagada, pendiente de liberación (Fase 6C).</p>';
                }
                html += '</div>';
            }
            html += '</div>';

            html += '<footer class="tarjeta-mesa-acciones">';
            if (m.estado_operativo === 'disponible') {
                html += '<button type="button" class="btn-mesa-primario" data-abrir-mesa="' + escaparHtml(m.id) + '" data-accion-mutacion="true">➕ Abrir Comanda</button>';
            } else if (c && m.estado_operativo !== 'inactiva') {
                html += '<button type="button" class="btn-mesa-consultar" data-consultar-comanda="' + escaparHtml(c.id) + '">📋 Consultar Comanda</button>';
            } else {
                html += '<button type="button" class="btn-mesa-deshabilitado" disabled data-bloqueado-por-estado="1">No disponible</button>';
            }
            html += '</footer>';

            html += '</article>';
        }

        grid.innerHTML = html;
        actualizarEstadoBotones();
    }

    function renderizarPanelComanda() {
        var panel = el('panel-comanda-activa');
        if (!panel) return;

        var snap = estadoUI.snapshotComanda;
        if (!snap || !snap.comanda) {
            panel.style.display = 'none';
            return;
        }

        panel.style.display = 'block';
        var comanda = snap.comanda;
        var items = Array.isArray(snap.items) ? snap.items : [];
        var lotes = Array.isArray(snap.lotes) ? snap.lotes : [];
        var resumen = snap.resumen || {};
        var esAbierta = comanda.estado === 'abierta';
        var descComanda = describirEstadoComanda(comanda.estado);

        var mapaLotes = {};
        for (var l = 0; l < lotes.length; l++) {
            mapaLotes[lotes[l].id] = lotes[l];
        }

        var borradores = items.filter(function (it) { return it.estado_item === 'borrador'; });
        var enviados = items.filter(function (it) { return it.estado_item !== 'borrador' && it.estado_item !== 'anulado'; });
        var anulados = items.filter(function (it) { return it.estado_item === 'anulado'; });

        var etiquetaOrigen = comanda.tipo_servicio === 'para_llevar'
            ? 'Para Llevar'
            : (comanda.mesa_nombre || 'Mesa');
        el('comanda-titulo-mesa').textContent = etiquetaOrigen + ' — ' + (comanda.codigo_comanda || '');
        var badgeEstado = el('comanda-badge-estado');
        if (badgeEstado) {
            badgeEstado.textContent = descComanda.etiqueta;
            badgeEstado.className = 'badge-estado-comanda ' + descComanda.clase;
        }
        var refEl = el('comanda-referencia-texto');
        if (refEl) {
            refEl.textContent = comanda.referencia_cliente ? ('Referencia: ' + comanda.referencia_cliente) : 'Sin referencia adicional';
        }

        el('comanda-total-acumulado').textContent = formatearMoneda(resumen.total_acumulado || 0);
        el('comanda-count-borradores').textContent = String(borradores.length);
        el('comanda-count-enviados').textContent = String(enviados.length);

        var formAgregar = el('form-agregar-item-comanda');
        var avisoSoloLectura = el('comanda-aviso-no-abierta');
        if (formAgregar) {
            formAgregar.style.display = esAbierta ? 'grid' : 'none';
        }
        if (avisoSoloLectura) {
            avisoSoloLectura.style.display = esAbierta ? 'none' : 'block';
            if (!esAbierta) {
                avisoSoloLectura.textContent = 'Esta comanda está en estado "' + descComanda.etiqueta + '". No admite nuevos ítems ni edición de borradores.';
            }
        }

        // Sub-panel Borradores (editables)
        var listaBorradoresEl = el('lista-items-borrador');
        if (listaBorradoresEl) {
            if (borradores.length === 0) {
                listaBorradoresEl.innerHTML = '<p class="comanda-lista-vacia">No hay ítems en borrador. Agrega platillos desde el selector superior.</p>';
            } else {
                var htmlB = '';
                for (var i = 0; i < borradores.length; i++) {
                    var b = borradores[i];
                    htmlB += '<div class="item-comanda-fila item-borrador" data-detalle-id="' + escaparHtml(b.id) + '" data-version="' + escaparHtml(b.version_fila) + '">' +
                        '<div class="item-comanda-info">' +
                        '<strong>' + escaparHtml(b.nombre_producto_snapshot) + '</strong>' +
                        (b.variante_snapshot ? ' <span class="item-variante">' + escaparHtml(b.variante_snapshot) + '</span>' : '') +
                        '<div class="item-precios">P.U.: ' + formatearMoneda(b.precio_unitario_snapshot) + ' · Subtotal: <strong>' + formatearMoneda(b.subtotal_snapshot) + '</strong></div>' +
                        (b.observaciones ? '<div class="item-obs">📝 ' + escaparHtml(b.observaciones) + '</div>' : '') +
                        '</div>' +
                        '<div class="item-comanda-controles">' +
                        '<input type="number" min="1" max="50" class="input-qty-borrador" value="' + escaparHtml(b.cantidad) + '" ' + (esAbierta ? '' : 'disabled') + ' aria-label="Cantidad">' +
                        '<button type="button" class="btn-mesa-secundario btn-sm" data-guardar-borrador="' + escaparHtml(b.id) + '" data-version="' + escaparHtml(b.version_fila) + '" data-accion-mutacion="true"' + (esAbierta ? '' : ' disabled data-bloqueado-por-estado="1"') + '>Guardar</button>' +
                        '<button type="button" class="btn-mesa-peligro btn-sm" data-retirar-borrador="' + escaparHtml(b.id) + '" data-version="' + escaparHtml(b.version_fila) + '" data-accion-mutacion="true"' + (esAbierta ? '' : ' disabled data-bloqueado-por-estado="1"') + '>Retirar</button>' +
                        '</div>' +
                        '</div>';
                }
                listaBorradoresEl.innerHTML = htmlB;
            }
        }

        // Botón Enviar a Cocina
        var btnEnviar = el('btn-enviar-cocina');
        if (btnEnviar) {
            btnEnviar.textContent = '🍳 Enviar Borradores a Cocina (' + borradores.length + ')';
            var bloqueadoEnvio = !esAbierta || borradores.length === 0;
            btnEnviar.dataset.bloqueadoPorEstado = bloqueadoEnvio ? '1' : '0';
            btnEnviar.disabled = bloqueadoEnvio || estadoUI.operacionEnCurso;
        }

        // Sub-panel Enviados a Cocina (solo lectura; anulación según rol)
        var puedeAnularEnviados = esAbierta && (estadoUI.rolActual === 'admin' || estadoUI.rolActual === 'supervisor');
        var listaEnviadosEl = el('lista-items-enviados');
        if (listaEnviadosEl) {
            if (enviados.length === 0 && anulados.length === 0) {
                listaEnviadosEl.innerHTML = '<p class="comanda-lista-vacia">Aún no se han enviado ítems a cocina en esta comanda.</p>';
            } else {
                var htmlE = '';
                var lotesListosSinRetirar = lotes.filter(function (lt) {
                    return lt.estado_preparacion === 'Listo' && !lt.retirado_en;
                });
                if (lotesListosSinRetirar.length > 0) {
                    htmlE += '<div class="salon-lotes-listos" style="margin-bottom:10px;">';
                    for (var ll = 0; ll < lotesListosSinRetirar.length; ll++) {
                        var ltReady = lotesListosSinRetirar[ll];
                        htmlE += '<div class="salon-chip-item">' +
                            '<span>🟢 <strong>Lote #' + escaparHtml(ltReady.numero_lote) + ' Listo en cocina</strong></span>' +
                            '<button type="button" class="btn-mesa-enviar-cocina btn-sm" data-marcar-entregado="' + escaparHtml(ltReady.id) + '" data-accion-mutacion="true">🍽️ Marcar Entregado</button>' +
                            '</div>';
                    }
                    htmlE += '</div>';
                }
                for (var j = 0; j < enviados.length; j++) {
                    var ev = enviados[j];
                    var descEv = describirEstadoItem(ev.estado_item);
                    var lote = ev.lote_cocina_id ? mapaLotes[ev.lote_cocina_id] : null;
                    var loteTxt = lote ? ('Lote #' + lote.numero_lote + ' (' + lote.estado_preparacion + ')') : 'Enviado';
                    htmlE += '<div class="item-comanda-fila item-enviado" data-detalle-id="' + escaparHtml(ev.id) + '" data-version="' + escaparHtml(ev.version_fila) + '">' +
                        '<div class="item-comanda-info">' +
                        '<strong>' + escaparHtml(ev.cantidad) + 'x ' + escaparHtml(ev.nombre_producto_snapshot) + '</strong>' +
                        (ev.variante_snapshot ? ' <span class="item-variante">' + escaparHtml(ev.variante_snapshot) + '</span>' : '') +
                        '<div class="item-precios">P.U.: ' + formatearMoneda(ev.precio_unitario_snapshot) + ' · Subtotal: <strong>' + formatearMoneda(ev.subtotal_snapshot) + '</strong></div>' +
                        (ev.observaciones ? '<div class="item-obs">📝 ' + escaparHtml(ev.observaciones) + '</div>' : '') +
                        (puedeAnularEnviados
                            ? '<div class="item-anulacion-inline">' +
                              '<input type="text" class="input-motivo-anulacion" placeholder="Motivo anulación" maxlength="100">' +
                              '<button type="button" class="btn-mesa-peligro btn-sm" data-anular-enviado="' + escaparHtml(ev.id) + '" data-version="' + escaparHtml(ev.version_fila) + '" data-accion-mutacion="true">Anular</button>' +
                              '</div>'
                            : '') +
                        '</div>' +
                        '<div class="item-comanda-badges">' +
                        '<span class="badge-lote-cocina">' + escaparHtml(loteTxt) + '</span>' +
                        '<span class="badge-estado-item ' + descEv.clase + '">' + escaparHtml(descEv.etiqueta) + '</span>' +
                        '</div>' +
                        '</div>';
                }
                for (var k = 0; k < anulados.length; k++) {
                    var an = anulados[k];
                    htmlE += '<div class="item-comanda-fila item-anulado" data-detalle-id="' + escaparHtml(an.id) + '">' +
                        '<div class="item-comanda-info">' +
                        '<strong>' + escaparHtml(an.cantidad) + 'x ' + escaparHtml(an.nombre_producto_snapshot) + '</strong>' +
                        (an.motivo_anulacion ? '<div class="item-obs">Motivo: ' + escaparHtml(an.motivo_anulacion) + '</div>' : '') +
                        '</div>' +
                        '<div class="item-comanda-badges">' +
                        '<span class="badge-estado-item badge-item-anulado">Anulado</span>' +
                        '</div>' +
                        '</div>';
                }
                listaEnviadosEl.innerHTML = htmlE;
            }
        }

        renderizarSeccionCuentaCobro(comanda, resumen, snap.venta || null, borradores);
        actualizarEstadoBotones();
    }

    async function renderizarSeccionCuentaCobro(comanda, resumen, venta, borradores) {
        var panelCC = el('panel-cuenta-cobro-comanda');
        if (!panelCC) return;

        var estadoTxt = el('cuenta-cobro-estado-texto');
        var bloqueAbierta = el('cuenta-cobro-acciones-abierta');
        var bloqueCuenta = el('cuenta-cobro-acciones-cuenta');
        var bloquePagada = el('cuenta-cobro-acciones-pagada');

        if (bloqueAbierta) bloqueAbierta.style.display = 'none';
        if (bloqueCuenta) bloqueCuenta.style.display = 'none';
        if (bloquePagada) bloquePagada.style.display = 'none';

        if (!comanda || comanda.estado === 'cancelada') {
            if (estadoTxt) estadoTxt.textContent = 'Comanda cancelada' + (comanda && comanda.motivo_cancelacion ? ': ' + comanda.motivo_cancelacion : '');
            return;
        }

        if (comanda.estado === 'abierta') {
            if (estadoTxt) estadoTxt.textContent = 'Comanda abierta';
            if (bloqueAbierta) bloqueAbierta.style.display = 'flex';
            var btnSol = el('btn-solicitar-cuenta');
            if (btnSol) {
                var sinCobrables = borradores.length > 0 || Number(resumen.total_acumulado || 0) <= 0;
                btnSol.dataset.bloqueadoPorEstado = sinCobrables ? '1' : '0';
                btnSol.disabled = sinCobrables || estadoUI.operacionEnCurso;
            }
            var btnCan = el('btn-cancelar-comanda');
            if (btnCan) {
                var puedeCancelar = (estadoUI.rolActual === 'admin' || estadoUI.rolActual === 'supervisor') || !comanda.hubo_envios_cocina;
                btnCan.dataset.bloqueadoPorEstado = puedeCancelar ? '0' : '1';
                btnCan.disabled = !puedeCancelar || estadoUI.operacionEnCurso;
            }
            return;
        }

        if (comanda.estado === 'cuenta_solicitada') {
            if (estadoTxt) estadoTxt.textContent = 'Cuenta solicitada — lista para cobro';
            if (bloqueCuenta) bloqueCuenta.style.display = 'flex';
            var impEl = el('cobro-importe-definitivo');
            if (impEl) impEl.textContent = formatearMoneda(resumen.total_acumulado || 0);
            var firmaEl = el('cobro-firma-resumen');
            if (firmaEl) firmaEl.textContent = 'Versión ' + comanda.version_fila + ' · Firma ' + String(resumen.firma_cuenta || '').slice(0, 12) + '…';

            var wrapCocina = el('wrap-confirmar-cocina-cobro');
            var chkCocina = el('chk-confirmar-cocina-pendiente');
            if (wrapCocina && chkCocina) {
                var reqCocina = Boolean(resumen.requiere_confirmacion_cocina);
                wrapCocina.style.display = reqCocina ? 'flex' : 'none';
                if (!reqCocina) chkCocina.checked = false;
            }

            // Verificar si existe cobro incierto pendiente para esta comanda
            var cobroIncierto = false;
            var svc = obtenerServicio();
            if (svc && typeof svc.listarOperacionesPendientes === 'function') {
                var resPend = await svc.listarOperacionesPendientes();
                var ops = (resPend && resPend.ok && Array.isArray(resPend.operaciones)) ? resPend.operaciones : [];
                cobroIncierto = ops.some(function (op) {
                    return op.accion === 'cerrar_y_cobrar_comanda' && op.entidad_id === comanda.id;
                });
            }
            var avisoInc = el('aviso-cobro-incierto-bloqueado');
            var btnCobrar = el('btn-cobrar-comanda');
            if (avisoInc) {
                avisoInc.style.display = cobroIncierto ? 'block' : 'none';
                if (cobroIncierto) {
                    avisoInc.textContent = '⚠️ Existe un cobro con resultado incierto pendiente de reconciliación para esta comanda. Verifica su estado en el banner superior antes de intentar otro cobro.';
                }
            }
            if (btnCobrar) {
                var blq = cobroIncierto || Number(resumen.total_acumulado || 0) <= 0;
                btnCobrar.dataset.bloqueadoPorEstado = blq ? '1' : '0';
                btnCobrar.disabled = blq || estadoUI.operacionEnCurso;
            }
            return;
        }

        if (comanda.estado === 'pagada') {
            if (estadoTxt) estadoTxt.textContent = comanda.mesa_liberada_en ? 'Pagada y mesa liberada' : 'Pagada — pendiente de liberación';
            if (bloquePagada) bloquePagada.style.display = 'flex';
            var confEl = el('comanda-cobro-confirmado');
            if (confEl) {
                var montoTxt = formatearMoneda(comanda.total_final || (venta && venta.total) || resumen.total_acumulado || 0);
                var fpTxt = comanda.forma_pago || (venta && venta.forma_pago) || 'N/A';
                var ventaTxt = venta && venta.id ? (' · Venta ID: ' + venta.id) : '';
                confEl.textContent = '✅ Cobro confirmado (' + fpTxt + ') por ' + montoTxt + ventaTxt + '.';
            }
            var btnLib = el('btn-liberar-mesa');
            if (btnLib) {
                var yaLiberada = Boolean(comanda.mesa_liberada_en) || !comanda.mesa_id;
                btnLib.style.display = yaLiberada ? 'none' : 'inline-block';
                btnLib.dataset.bloqueadoPorEstado = yaLiberada ? '1' : '0';
                btnLib.disabled = yaLiberada || estadoUI.operacionEnCurso;
            }
        }
    }

    async function cargarEstadoMesas(opciones) {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon) return null;

        var cargaEl = el('mesas-estado-carga');
        if (cargaEl) cargaEl.style.display = 'inline-block';
        estadoUI.cargandoMesas = true;
        mostrarBannerErrorMesas(null);

        try {
            var res = await svc.listarMesasEstado({
                controlador: estadoUI.controladorLecturas
            });
            if (!res || res.obsoleta) return res;

            if (!res.ok || !res.data) {
                mostrarBannerErrorMesas((res && res.error) || 'No se pudo cargar el estado de las mesas.', res && res.codigo);
                return res;
            }

            estadoUI.mesas = Array.isArray(res.data.mesas) ? res.data.mesas : [];
            estadoUI.paraLlevarActivas = Array.isArray(res.data.para_llevar_activas) ? res.data.para_llevar_activas : [];
            estadoUI.ultimaActualizacionMesas = res.consultadoEn || new Date().toISOString();
            var actEl = el('mesas-ultima-actualizacion');
            if (actEl) {
                actEl.textContent = 'Actualizado: ' + new Date(estadoUI.ultimaActualizacionMesas).toLocaleTimeString();
            }

            await sincronizarConfiguracionModuloMesas();
            renderizarGridMesas();
            renderizarParaLlevarActivas();
            await cargarColaCocinaUnificada();
            if (estadoUI.rolActual === 'admin') {
                await sincronizarPanelAdminMesas();
            }

            if (!opciones || !opciones.silencioso) {
                logEvento('info', 'UI_MESAS_CARGADAS', 'Estado de mesas actualizado en UI', { total: estadoUI.mesas.length });
            }
            return res;
        } finally {
            estadoUI.cargandoMesas = false;
            if (cargaEl) cargaEl.style.display = 'none';
        }
    }

    async function cargarComandaActiva(comandaId) {
        var svc = obtenerServicio();
        if (!svc || !comandaId || !estadoUI.puedeOperarSalon) return null;

        estadoUI.cargandoComanda = true;
        estadoUI.comandaActivaId = comandaId;
        var res = await svc.obtenerComandaDetalle(comandaId, {
            controlador: estadoUI.controladorLecturas
        });
        estadoUI.cargandoComanda = false;

        if (!res || res.obsoleta) return res;
        if (!res.ok || !res.snapshot) {
            mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo obtener el detalle de la comanda.');
            return res;
        }

        estadoUI.snapshotComanda = res.snapshot;
        renderizarGridMesas();
        renderizarPanelComanda();
        return res;
    }

    async function manejarAbrirMesa(mesaId) {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;

        var mesa = estadoUI.mesas.find(function (m) { return m.id === mesaId; });
        if (!mesa || mesa.estado_operativo !== 'disponible') {
            mostrarBannerErrorMesas('La mesa seleccionada no está disponible para abrir una nueva comanda.', 'MESA_NO_DISPONIBLE');
            return;
        }

        var refInput = el('input-referencia-nueva-mesa');
        var referencia = refInput ? refInput.value.trim() : '';

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarBannerErrorMesas(null);
        mostrarFeedbackComanda(null);

        try {
            var res = await svc.abrirComanda({
                tipoServicio: 'mesa',
                mesaId: mesaId,
                referenciaCliente: referencia || null,
                claveIdempotencia: generarClave('ui-abrir')
            });

            if (res && res.ok && res.data && res.data.comanda_id) {
                if (refInput) refInput.value = '';
                logEvento('info', 'UI_COMANDA_ABIERTA', 'Comanda abierta desde UI', {
                    mesaId: mesaId,
                    comandaId: res.data.comanda_id
                });
                await cargarEstadoMesas({ silencioso: true });
                await cargarComandaActiva(res.data.comanda_id);
                mostrarFeedbackComanda('ok', 'Comanda abierta correctamente en ' + (mesa.nombre || 'la mesa') + '.');
            } else {
                var msg = (res && res.error) || 'No se pudo abrir la comanda.';
                mostrarBannerErrorMesas(msg, res && res.codigo);
                renderizarBannerPendientes();
                await cargarEstadoMesas({ silencioso: true });
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarAgregarItem(e) {
        if (e) e.preventDefault();
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var comandaId = estadoUI.snapshotComanda.comanda.id;
        var prodId = el('select-producto-comanda') ? el('select-producto-comanda').value : '';
        var selVar = el('select-variante-comanda');
        var varId = (selVar && !selVar.disabled && selVar.value) ? selVar.value : null;
        var cant = Number(el('input-cantidad-comanda') ? el('input-cantidad-comanda').value : 1);
        var obs = el('input-observaciones-comanda') ? el('input-observaciones-comanda').value.trim() : '';

        if (!prodId) {
            mostrarFeedbackComanda('error', 'Selecciona un platillo antes de agregarlo al borrador.');
            return;
        }
        if (!Number.isInteger(cant) || cant < 1) {
            mostrarFeedbackComanda('error', 'La cantidad debe ser un entero mayor o igual a 1.');
            return;
        }

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda(null);

        try {
            var res = await svc.agregarItemComanda({
                comandaId: comandaId,
                productoId: prodId,
                varianteId: varId,
                cantidad: cant,
                observaciones: obs || null,
                claveIdempotencia: generarClave('ui-add')
            });

            if (res && res.ok) {
                if (el('input-cantidad-comanda')) el('input-cantidad-comanda').value = '1';
                if (el('input-observaciones-comanda')) el('input-observaciones-comanda').value = '';
                await cargarComandaActiva(comandaId);
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackComanda('ok', 'Platillo agregado a borradores.');
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo agregar el platillo.');
                renderizarBannerPendientes();
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarGuardarBorrador(detalleId, versionEsperada, nuevaCantidad) {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var cant = Number(nuevaCantidad);
        if (!Number.isInteger(cant) || cant < 1) {
            mostrarFeedbackComanda('error', 'La cantidad debe ser al menos 1 (usa Retirar para eliminar).');
            return;
        }

        var comandaId = estadoUI.snapshotComanda.comanda.id;
        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda(null);

        try {
            var res = await svc.editarBorrador({
                detalleId: detalleId,
                cantidad: cant,
                versionEsperada: Number(versionEsperada),
                claveIdempotencia: generarClave('ui-edit')
            });

            if (res && res.ok) {
                await cargarComandaActiva(comandaId);
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackComanda('ok', 'Cantidad de borrador actualizada.');
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo actualizar el borrador.');
                renderizarBannerPendientes();
                await cargarComandaActiva(comandaId);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarRetirarBorrador(detalleId, versionEsperada) {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var comandaId = estadoUI.snapshotComanda.comanda.id;
        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda(null);

        try {
            var res = await svc.retirarBorrador({
                detalleId: detalleId,
                versionEsperada: Number(versionEsperada),
                claveIdempotencia: generarClave('ui-del')
            });

            if (res && res.ok) {
                await cargarComandaActiva(comandaId);
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackComanda('ok', 'Ítem retirado del borrador.');
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo retirar el ítem.');
                renderizarBannerPendientes();
                await cargarComandaActiva(comandaId);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarEnviarCocina() {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var comandaId = estadoUI.snapshotComanda.comanda.id;
        var snapAuth = svc.crearSnapshotEnvioCocina(estadoUI.snapshotComanda);
        if (!snapAuth || !snapAuth.ok) {
            mostrarFeedbackComanda('error', (snapAuth && snapAuth.error) || 'No hay borradores válidos para enviar a cocina.');
            return;
        }

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda('info', 'Enviando lote a cocina...');

        try {
            var res = await svc.enviarACocina({
                comandaId: comandaId,
                snapshotAutorizado: snapAuth.snapshot,
                claveIdempotencia: generarClave('ui-env')
            });

            if (res && res.ok) {
                logEvento('info', 'UI_ENVIO_COCINA_OK', 'Borradores enviados a cocina desde UI', {
                    comandaId: comandaId,
                    loteId: res.data && res.data.lote_id,
                    items: res.data && res.data.items_enviados
                });
                await cargarComandaActiva(comandaId);
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackComanda('ok', 'Lote enviado a cocina correctamente.');
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo enviar el lote a cocina.');
                renderizarBannerPendientes();
                await cargarEstadoMesas({ silencioso: true });
                await cargarComandaActiva(comandaId);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarSolicitarCuenta() {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var comanda = estadoUI.snapshotComanda.comanda;
        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda('info', 'Solicitando cuenta en servidor...');

        try {
            var res = await svc.solicitarCuenta({
                comandaId: comanda.id,
                versionEsperada: comanda.version_fila,
                claveIdempotencia: generarClave('ui-cuenta')
            });
            if (res && res.ok) {
                logEvento('info', 'UI_CUENTA_SOLICITADA', 'Cuenta solicitada desde UI', { comandaId: comanda.id });
                await cargarComandaActiva(comanda.id);
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackComanda('ok', 'Cuenta solicitada. Selecciona el método de pago para cobrar.');
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo solicitar la cuenta.');
                await renderizarBannerPendientes();
                await cargarComandaActiva(comanda.id);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarReabrirCuenta() {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var comanda = estadoUI.snapshotComanda.comanda;
        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda('info', 'Reabriendo cuenta...');

        try {
            var res = await svc.reabrirCuenta({
                comandaId: comanda.id,
                versionEsperada: comanda.version_fila,
                claveIdempotencia: generarClave('ui-reabrir')
            });
            if (res && res.ok) {
                logEvento('info', 'UI_CUENTA_REABIERTA', 'Cuenta reabierta desde UI', { comandaId: comanda.id });
                await cargarComandaActiva(comanda.id);
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackComanda('ok', 'Cuenta reabierta; ya puedes agregar o editar borradores.');
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo reabrir la cuenta.');
                await renderizarBannerPendientes();
                await cargarComandaActiva(comanda.id);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarCobrarComanda() {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var comandaId = estadoUI.snapshotComanda.comanda.id;
        var radioPago = document.querySelector('input[name="metodo_pago_comanda"]:checked');
        var formaPago = radioPago ? radioPago.value : 'Efectivo';
        var chkCocina = el('chk-confirmar-cocina-pendiente');
        var confirmarCocina = Boolean(chkCocina && chkCocina.checked);

        var snapCobro = svc.crearSnapshotCobro(estadoUI.snapshotComanda);
        if (!snapCobro || !snapCobro.ok) {
            mostrarFeedbackComanda('error', (snapCobro && snapCobro.error) || 'No se pudo preparar el snapshot de cobro.');
            return;
        }

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda('info', 'Procesando cobro definitivo en servidor...');

        try {
            var res = await svc.cerrarYCobrarComanda({
                snapshotAutorizado: snapCobro.snapshot,
                formaPago: formaPago,
                confirmarCocinaPendiente: confirmarCocina,
                claveIdempotencia: generarClave('ui-cobro')
            });
            if (res && res.ok) {
                logEvento('info', 'UI_COBRO_CONFIRMADO', 'Comanda cobrada desde UI', {
                    comandaId: comandaId,
                    formaPago: formaPago,
                    ventaId: res.data && res.data.venta_id
                });
                await cargarComandaActiva(comandaId);
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackComanda('ok', 'Cobro confirmado correctamente. Puedes liberar la mesa cuando el cliente se retire.');
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo completar el cobro.');
                await renderizarBannerPendientes();
                await cargarComandaActiva(comandaId);
                await cargarEstadoMesas({ silencioso: true });
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarLiberarMesa() {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var comanda = estadoUI.snapshotComanda.comanda;
        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda('info', 'Liberando mesa...');

        try {
            var res = await svc.liberarMesa({
                comandaId: comanda.id,
                mesaId: comanda.mesa_id,
                claveIdempotencia: generarClave('ui-liberar')
            });
            if (res && res.ok) {
                logEvento('info', 'UI_MESA_LIBERADA', 'Mesa liberada manualmente desde UI', {
                    comandaId: comanda.id,
                    mesaId: comanda.mesa_id
                });
                estadoUI.comandaActivaId = null;
                estadoUI.snapshotComanda = null;
                await cargarEstadoMesas({ silencioso: true });
                renderizarPanelComanda();
                mostrarBannerErrorMesas(null);
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo liberar la mesa.');
                await renderizarBannerPendientes();
                await cargarEstadoMesas({ silencioso: true });
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarCancelarComanda() {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var comanda = estadoUI.snapshotComanda.comanda;
        var motivoInput = el('input-motivo-cancelacion');
        var motivo = motivoInput ? motivoInput.value.trim() : '';
        if (motivo.length < 3) {
            mostrarFeedbackComanda('error', 'Ingresa un motivo de cancelación de al menos 3 caracteres.');
            return;
        }

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda('info', 'Cancelando comanda...');

        try {
            var res = await svc.cancelarComanda({
                comandaId: comanda.id,
                motivo: motivo,
                versionEsperada: comanda.version_fila,
                claveIdempotencia: generarClave('ui-cancelar')
            });
            if (res && res.ok) {
                if (motivoInput) motivoInput.value = '';
                logEvento('info', 'UI_COMANDA_CANCELADA', 'Comanda cancelada desde UI', { comandaId: comanda.id });
                estadoUI.comandaActivaId = null;
                estadoUI.snapshotComanda = null;
                await cargarEstadoMesas({ silencioso: true });
                renderizarPanelComanda();
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo cancelar la comanda.');
                await renderizarBannerPendientes();
                await cargarComandaActiva(comanda.id);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarAnularItemEnviado(detalleId, versionEsperada, motivo) {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;
        if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda) return;

        var mot = String(motivo || '').trim();
        if (mot.length < 3) {
            mostrarFeedbackComanda('error', 'Ingresa un motivo de anulación de al menos 3 caracteres.');
            return;
        }

        var comandaId = estadoUI.snapshotComanda.comanda.id;
        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackComanda('info', 'Anulando ítem enviado...');

        try {
            var res = await svc.anularItemEnviado({
                detalleId: detalleId,
                comandaId: comandaId,
                motivo: mot,
                versionEsperada: Number(versionEsperada),
                claveIdempotencia: generarClave('ui-anular')
            });
            if (res && res.ok) {
                await cargarComandaActiva(comandaId);
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackComanda('ok', 'Ítem anulado correctamente (se generó aviso para cocina).');
            } else {
                mostrarFeedbackComanda('error', (res && res.error) || 'No se pudo anular el ítem.');
                await renderizarBannerPendientes();
                await cargarComandaActiva(comandaId);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarPendienteAccion(tipo, clave) {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarBannerErrorMesas(null);

        try {
            var res = tipo === 'reconciliar'
                ? await svc.reconciliarOperacionPendiente(clave)
                : await svc.reintentarOperacionPendiente(clave);

            logEvento('info', 'UI_RECONCILIACION_MANUAL', 'Acción manual sobre operación pendiente', {
                tipo: tipo,
                clave: clave,
                ok: Boolean(res && res.ok),
                estado: res && res.estado
            });

            await cargarEstadoMesas({ silencioso: true });
            if (estadoUI.comandaActivaId) {
                await cargarComandaActiva(estadoUI.comandaActivaId);
            }
            if (res && res.ok) {
                mostrarFeedbackComanda('ok', 'Operación verificada/completada correctamente en el servidor.');
            } else {
                mostrarBannerErrorMesas((res && res.error) || 'La operación sigue pendiente o fue rechazada.', res && res.codigo);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    function vincularEventos() {
        var btnRefrescarMesas = el('btn-refrescar-mesas');
        if (btnRefrescarMesas) {
            btnRefrescarMesas.addEventListener('click', function () {
                cargarEstadoMesas();
            });
        }

        var btnRefrescarComanda = el('btn-refrescar-comanda');
        if (btnRefrescarComanda) {
            btnRefrescarComanda.addEventListener('click', function () {
                if (estadoUI.comandaActivaId) {
                    cargarComandaActiva(estadoUI.comandaActivaId);
                }
            });
        }

        var btnCerrarPanel = el('btn-cerrar-panel-comanda');
        if (btnCerrarPanel) {
            btnCerrarPanel.addEventListener('click', function () {
                estadoUI.comandaActivaId = null;
                estadoUI.snapshotComanda = null;
                renderizarGridMesas();
                renderizarPanelComanda();
            });
        }

        var grid = el('grid-mesas-estado');
        if (grid) {
            grid.addEventListener('click', function (ev) {
                var btnAbrir = ev.target.closest('[data-abrir-mesa]');
                if (btnAbrir) {
                    manejarAbrirMesa(btnAbrir.getAttribute('data-abrir-mesa'));
                    return;
                }
                var btnConsultar = ev.target.closest('[data-consultar-comanda]');
                if (btnConsultar) {
                    cargarComandaActiva(btnConsultar.getAttribute('data-consultar-comanda'));
                }
            });
        }

        var bannerPendientes = el('mesas-banner-pendientes');
        if (bannerPendientes) {
            bannerPendientes.addEventListener('click', function (ev) {
                var btnRec = ev.target.closest('[data-reconciliar]');
                if (btnRec) {
                    manejarPendienteAccion('reconciliar', btnRec.getAttribute('data-reconciliar'));
                    return;
                }
                var btnReint = ev.target.closest('[data-reintentar]');
                if (btnReint) {
                    manejarPendienteAccion('reintentar', btnReint.getAttribute('data-reintentar'));
                }
            });
        }

        var selProd = el('select-producto-comanda');
        if (selProd) {
            selProd.addEventListener('change', poblarSelectorVariantes);
        }

        var formAgregar = el('form-agregar-item-comanda');
        if (formAgregar) {
            formAgregar.addEventListener('submit', manejarAgregarItem);
        }

        var listaBorradores = el('lista-items-borrador');
        if (listaBorradores) {
            listaBorradores.addEventListener('click', function (ev) {
                var btnGuardar = ev.target.closest('[data-guardar-borrador]');
                if (btnGuardar) {
                    var fila = btnGuardar.closest('.item-comanda-fila');
                    var inputQty = fila ? fila.querySelector('.input-qty-borrador') : null;
                    manejarGuardarBorrador(
                        btnGuardar.getAttribute('data-guardar-borrador'),
                        btnGuardar.getAttribute('data-version'),
                        inputQty ? inputQty.value : 1
                    );
                    return;
                }
                var btnRetirar = ev.target.closest('[data-retirar-borrador]');
                if (btnRetirar) {
                    manejarRetirarBorrador(
                        btnRetirar.getAttribute('data-retirar-borrador'),
                        btnRetirar.getAttribute('data-version')
                    );
                }
            });
        }

        var btnEnviar = el('btn-enviar-cocina');
        if (btnEnviar) {
            btnEnviar.addEventListener('click', manejarEnviarCocina);
        }

        var listaEnviados = el('lista-items-enviados');
        if (listaEnviados) {
            listaEnviados.addEventListener('click', function (ev) {
                var btnAnular = ev.target.closest('[data-anular-enviado]');
                if (btnAnular) {
                    var fila = btnAnular.closest('.item-comanda-fila');
                    var inputMot = fila ? fila.querySelector('.input-motivo-anulacion') : null;
                    manejarAnularItemEnviado(
                        btnAnular.getAttribute('data-anular-enviado'),
                        btnAnular.getAttribute('data-version'),
                        inputMot ? inputMot.value : ''
                    );
                    return;
                }
                var btnEntregado = ev.target.closest('[data-marcar-entregado]');
                if (btnEntregado) {
                    manejarMarcarLoteEntregado(btnEntregado.getAttribute('data-marcar-entregado'));
                }
            });
        }

        var btnSolCuenta = el('btn-solicitar-cuenta');
        if (btnSolCuenta) btnSolCuenta.addEventListener('click', manejarSolicitarCuenta);

        var btnReabrir = el('btn-reabrir-cuenta');
        if (btnReabrir) btnReabrir.addEventListener('click', manejarReabrirCuenta);

        var btnCobrar = el('btn-cobrar-comanda');
        if (btnCobrar) btnCobrar.addEventListener('click', manejarCobrarComanda);

        var grupoPago = el('grupo-pago-comanda');
        if (grupoPago) {
            grupoPago.addEventListener('change', function () {
                var r = document.querySelector('input[name="metodo_pago_comanda"]:checked');
                var esDig = r && (r.value === 'Yape' || r.value === 'Plin');
                var btnVal = el('btn-validar-pago-digital-comanda');
                if (btnVal) btnVal.style.display = esDig ? 'inline-block' : 'none';
            });
        }

        var btnValDig = el('btn-validar-pago-digital-comanda');
        if (btnValDig) {
            btnValDig.addEventListener('click', function () {
                if (!estadoUI.snapshotComanda || !estadoUI.snapshotComanda.comanda || !global.dm.pagosDigitalesUI) return;
                var cmd = estadoUI.snapshotComanda.comanda;
                var res = estadoUI.snapshotComanda.resumen || {};
                var r = document.querySelector('input[name="metodo_pago_comanda"]:checked');
                var met = r ? r.value.toLowerCase() : 'yape';
                global.dm.pagosDigitalesUI.abrirModalPago({
                    origenTipo: cmd.tipo_servicio === 'para_llevar' ? 'comanda_para_llevar' : 'comanda_salon',
                    metodoPago: met,
                    comandaId: cmd.id,
                    importe: Number(res.total_acumulado || 0),
                    etiquetaOrigen: (cmd.tipo_servicio === 'para_llevar' ? 'Para Llevar' : (cmd.mesa_nombre || 'Mesa')) + ' — ' + cmd.codigo_comanda
                });
            });
        }

        var btnLiberar = el('btn-liberar-mesa');
        if (btnLiberar) btnLiberar.addEventListener('click', manejarLiberarMesa);

        var btnCancelar = el('btn-cancelar-comanda');
        if (btnCancelar) btnCancelar.addEventListener('click', manejarCancelarComanda);

        var btnParaLlevar = el('btn-abrir-para-llevar-comanda');
        if (btnParaLlevar) btnParaLlevar.addEventListener('click', manejarAbrirParaLlevar);

        var listaParaLlevar = el('lista-salon-para-llevar');
        if (listaParaLlevar) {
            listaParaLlevar.addEventListener('click', function (ev) {
                var btnCons = ev.target.closest('[data-consultar-comanda]');
                if (btnCons) {
                    cargarComandaActiva(btnCons.getAttribute('data-consultar-comanda'));
                }
            });
        }

        var listaLotesListos = el('lista-salon-lotes-listos');
        if (listaLotesListos) {
            listaLotesListos.addEventListener('click', function (ev) {
                var btnEnt = ev.target.closest('[data-marcar-entregado]');
                if (btnEnt) {
                    manejarMarcarLoteEntregado(btnEnt.getAttribute('data-marcar-entregado'));
                }
            });
        }

        var formAdminMesa = el('form-admin-mesa');
        if (formAdminMesa) formAdminMesa.addEventListener('submit', manejarGuardarMesaAdmin);

        var btnAdminNueva = el('btn-admin-nueva-mesa');
        if (btnAdminNueva) btnAdminNueva.addEventListener('click', limpiarFormularioAdminMesa);

        var btnToggleFlag = el('btn-toggle-flag-mesas');
        if (btnToggleFlag) btnToggleFlag.addEventListener('click', manejarToggleFlagMesas);

        var tablaAdmin = el('admin-mesas-tabla-contenedor');
        if (tablaAdmin) {
            tablaAdmin.addEventListener('click', function (ev) {
                var btnEdit = ev.target.closest('[data-admin-editar-mesa]');
                if (btnEdit) {
                    cargarMesaEnFormularioAdmin(btnEdit.getAttribute('data-admin-editar-mesa'));
                    return;
                }
                var btnToggleAct = ev.target.closest('[data-admin-toggle-mesa]');
                if (btnToggleAct) {
                    manejarToggleActivaMesaAdmin(btnToggleAct.getAttribute('data-admin-toggle-mesa'));
                }
            });
        }

        var enlaceNav = el('enlace-mesas-comandas');
        if (enlaceNav) {
            enlaceNav.addEventListener('click', function () {
                cargarEstadoMesas({ silencioso: true });
            });
        }
    }

    function vincularEventosCocina() {
        var listaCocina = el('lista-cola-cocina-unificada');
        if (listaCocina) {
            listaCocina.addEventListener('click', function (ev) {
                var btnEstado = ev.target.closest('[data-cocina-estado]');
                if (btnEstado) {
                    manejarActualizarEstadoCocina(
                        btnEstado.getAttribute('data-origen-tipo'),
                        btnEstado.getAttribute('data-origen-id'),
                        btnEstado.getAttribute('data-cocina-estado')
                    );
                    return;
                }
                var btnConfirmarAviso = ev.target.closest('[data-confirmar-aviso-lote]');
                if (btnConfirmarAviso) {
                    var loteId = btnConfirmarAviso.getAttribute('data-confirmar-aviso-lote');
                    var esCancelLote = btnConfirmarAviso.getAttribute('data-cancelacion-lote') === '1';
                    var idsStr = btnConfirmarAviso.getAttribute('data-detalle-ids') || '';
                    var detalleIds = idsStr ? idsStr.split(',').filter(Boolean) : null;
                    manejarConfirmarAvisoCocina(loteId, detalleIds, esCancelLote);
                }
            });
        }

        var btnActCocina = el('btn-actualizar-cocina');
        if (btnActCocina) {
            btnActCocina.addEventListener('click', function () {
                cargarColaCocinaUnificada();
            });
        }
    }

    function renderizarParaLlevarActivas() {
        var wrap = el('salon-para-llevar-contenedor');
        var lista = el('lista-salon-para-llevar');
        if (!wrap || !lista) return;

        if (!estadoUI.paraLlevarActivas || estadoUI.paraLlevarActivas.length === 0) {
            wrap.style.display = 'none';
            lista.innerHTML = '';
            return;
        }
        wrap.style.display = 'block';
        var html = '';
        for (var i = 0; i < estadoUI.paraLlevarActivas.length; i++) {
            var c = estadoUI.paraLlevarActivas[i];
            html += '<div class="salon-chip-item">' +
                '<span><strong>' + escaparHtml(c.codigo_comanda) + '</strong>' +
                (c.referencia_cliente ? ' · ' + escaparHtml(c.referencia_cliente) : '') +
                ' · ' + formatearMoneda(c.total_acumulado) + '</span>' +
                '<button type="button" class="btn-mesa-consultar btn-sm" data-consultar-comanda="' + escaparHtml(c.id) + '">Consultar</button>' +
                '</div>';
        }
        lista.innerHTML = html;
    }

    async function manejarAbrirParaLlevar() {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;

        var refInput = el('input-referencia-nueva-mesa');
        var referencia = refInput ? refInput.value.trim() : '';

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarBannerErrorMesas(null);

        try {
            var res = await svc.abrirComanda({
                tipoServicio: 'para_llevar',
                referenciaCliente: referencia || 'Para Llevar Salón',
                claveIdempotencia: generarClave('ui-pl')
            });
            if (res && res.ok && res.data && res.data.comanda_id) {
                if (refInput) refInput.value = '';
                await cargarEstadoMesas({ silencioso: true });
                await cargarComandaActiva(res.data.comanda_id);
                mostrarFeedbackComanda('ok', 'Comanda Para Llevar abierta; agrega platillos y envíalos a cocina.');
            } else {
                mostrarBannerErrorMesas((res && res.error) || 'No se pudo abrir comanda Para Llevar.', res && res.codigo);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    function mostrarFeedbackCocinaUnificada(tipo, msg) {
        var box = el('cocina-unificada-feedback');
        if (!box) return;
        if (!msg) {
            box.style.display = 'none';
            box.textContent = '';
            return;
        }
        box.style.display = 'block';
        box.className = 'comanda-feedback feedback-' + (tipo || 'info');
        box.textContent = msg;
    }

    async function cargarColaCocinaUnificada() {
        var svc = obtenerServicio();
        if (!svc) return null;
        if (estadoUI.rolActual !== 'cocina' && estadoUI.rolActual !== 'supervisor' && estadoUI.rolActual !== 'admin') {
            return null;
        }

        var res = await svc.obtenerColaCocina({ controlador: estadoUI.controladorLecturas });
        if (!res || res.obsoleta || !res.ok) return res;

        estadoUI.colaCocina = Array.isArray(res.items) ? res.items : [];
        renderizarColaCocinaUnificada(res.soloLectura === true);
        renderizarLotesListosSalon();
        return res;
    }

    function renderizarLotesListosSalon() {
        var wrap = el('salon-lotes-listos-contenedor');
        var lista = el('lista-salon-lotes-listos');
        if (!wrap || !lista || !estadoUI.puedeOperarSalon) return;

        var listos = estadoUI.colaCocina.filter(function (elCola) {
            return elCola.origen_tipo === 'lote_comanda' &&
                elCola.estado_preparacion === 'Listo' &&
                !elCola.retirado_en &&
                !elCola.aviso_cancelacion_pendiente;
        });
        if (listos.length === 0) {
            wrap.style.display = 'none';
            lista.innerHTML = '';
            return;
        }
        wrap.style.display = 'block';
        var html = '';
        for (var i = 0; i < listos.length; i++) {
            var it = listos[i];
            html += '<div class="salon-chip-item">' +
                '<span>🟢 <strong>' + escaparHtml(it.etiqueta_origen || it.codigo) + '</strong> · Lote #' + escaparHtml(it.numero_lote) + ' (' + escaparHtml(it.platillos.length) + ' platillos)</span>' +
                '<button type="button" class="btn-mesa-enviar-cocina btn-sm" data-marcar-entregado="' + escaparHtml(it.lote_id) + '" data-accion-mutacion="true">🍽️ Marcar Entregado</button>' +
                '</div>';
        }
        lista.innerHTML = html;
        actualizarEstadoBotones();
    }

    function renderizarColaCocinaUnificada(soloLectura) {
        var cont = el('lista-cola-cocina-unificada');
        var cnt = el('cocina-unificada-contador');
        if (!cont) return;

        var items = estadoUI.colaCocina || [];
        if (cnt) cnt.textContent = items.length + (items.length === 1 ? ' elemento' : ' elementos');

        // Sincronizar contadores superiores del panel de cocina con la cola unificada (OBS-8C-02)
        var nPend = 0, nPrep = 0, nListo = 0;
        for (var cIdx = 0; cIdx < items.length; cIdx++) {
            var estC = items[cIdx].estado_preparacion;
            if (estC === 'Pendiente') nPend++;
            else if (estC === 'En preparación') nPrep++;
            else if (estC === 'Listo') nListo++;
        }
        if (el('contador-cocina-pendientes')) el('contador-cocina-pendientes').textContent = String(nPend);
        if (el('contador-cocina-en-prep')) el('contador-cocina-en-prep').textContent = String(nPrep);
        if (el('contador-cocina-listos')) el('contador-cocina-listos').textContent = String(nListo);
        if (el('contador-comandas-cocina')) el('contador-comandas-cocina').textContent = String(items.length);

        if (items.length === 0) {
            cont.innerHTML = '<div class="cocina-sin-comandas"><p>No hay lotes ni pedidos pendientes en la cola unificada.</p></div>';
            return;
        }

        var esCocinaRol = estadoUI.rolActual === 'cocina';
        var html = '';
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            var esLote = it.origen_tipo === 'lote_comanda';
            var clasePrep = it.estado_preparacion === 'Listo'
                ? 'estado-prep-listo'
                : (it.estado_preparacion === 'En preparación' ? 'estado-prep-en-preparacion' : 'estado-prep-pendiente');
            var badgePrep = it.estado_preparacion === 'Listo'
                ? 'badge-prep-listo'
                : (it.estado_preparacion === 'En preparación' ? 'badge-prep-en-preparacion' : 'badge-prep-pendiente');

            var avisosAnul = Array.isArray(it.avisos_anulacion) ? it.avisos_anulacion : [];
            var detalleIdsAnulados = avisosAnul.map(function (a) { return a.detalle_id; }).filter(Boolean);

            html += '<article class="tarjeta-comanda ' + clasePrep + '" data-origen-tipo="' + escaparHtml(it.origen_tipo) + '" data-origen-id="' + escaparHtml(it.origen_id) + '">' +
                '<div class="comanda-cabecera">' +
                '<div>' +
                '<span class="comanda-codigo">' + (esLote ? '🪑 ' : '🛵 ') + escaparHtml(it.etiqueta_origen || it.codigo) + '</span>' +
                '<span class="comanda-hora">' + escaparHtml(it.codigo) + (esLote ? (' · Lote #' + escaparHtml(it.numero_lote)) : '') + ' · ' + escaparHtml(it.hora || '') + '</span>' +
                '</div>' +
                '<span class="comanda-estado-badge ' + badgePrep + '">' + escaparHtml(it.estado_preparacion) + '</span>' +
                '</div>' +
                '<div class="comanda-cuerpo">' +
                '<ul class="comanda-platillos">';

            for (var j = 0; j < (it.platillos || []).length; j++) {
                var pl = it.platillos[j];
                html += '<li>' +
                    '<span class="comanda-qty">' + escaparHtml(pl.cantidad) + 'x</span>' +
                    '<div class="comanda-item-detalle">' +
                    '<span class="comanda-item-nombre">' + escaparHtml(pl.nombre || pl.nombre_producto) + '</span>' +
                    (pl.variante ? '<span class="comanda-item-variante">' + escaparHtml(pl.variante) + '</span>' : '') +
                    (pl.observaciones ? '<div class="item-obs">📝 ' + escaparHtml(pl.observaciones) + '</div>' : '') +
                    '</div></li>';
            }
            html += '</ul>';

            if (it.aviso_cancelacion_pendiente || avisosAnul.length > 0) {
                html += '<div class="aviso-cocina-anulacion">' +
                    '<strong>⚠️ Aviso de anulación/cancelación:</strong> ' +
                    (it.aviso_cancelacion_pendiente ? 'Lote cancelado. ' : '') +
                    avisosAnul.map(function (a) { return escaparHtml(a.cantidad + 'x ' + (a.nombre_producto || '') + ' (' + (a.motivo_anulacion || '') + ')'); }).join('; ') +
                    (esCocinaRol && !soloLectura && esLote
                        ? ' <button type="button" class="btn-mesa-peligro btn-sm" data-confirmar-aviso-lote="' + escaparHtml(it.lote_id) + '" data-cancelacion-lote="' + (it.aviso_cancelacion_pendiente ? '1' : '0') + '" data-detalle-ids="' + escaparHtml(detalleIdsAnulados.join(',')) + '" data-accion-mutacion="true">✓ Confirmar Aviso</button>'
                        : '') +
                    '</div>';
            }
            html += '</div>';

            html += '<div class="comanda-pie">' +
                '<span class="comanda-total-items">' + escaparHtml(it.tipo_servicio || '') + '</span>' +
                '<div class="comanda-acciones">';
            if (esCocinaRol && !soloLectura && !it.aviso_cancelacion_pendiente) {
                if (it.estado_preparacion === 'Pendiente') {
                    html += '<button type="button" class="btn-iniciar-prep" data-origen-tipo="' + escaparHtml(it.origen_tipo) + '" data-origen-id="' + escaparHtml(it.origen_id) + '" data-cocina-estado="En preparación" data-accion-mutacion="true">🔥 Iniciar Preparación</button>';
                } else if (it.estado_preparacion === 'En preparación') {
                    html += '<button type="button" class="btn-marcar-listo" data-origen-tipo="' + escaparHtml(it.origen_tipo) + '" data-origen-id="' + escaparHtml(it.origen_id) + '" data-cocina-estado="Listo" data-accion-mutacion="true">✅ Marcar Listo</button>';
                } else if (it.estado_preparacion === 'Listo') {
                    html += '<span class="comanda-listo-aviso">' + (it.retirado_en ? 'Entregado' : 'Listo para entregar') + '</span>';
                }
            }
            html += '</div></div></article>';
        }
        cont.innerHTML = html;
        actualizarEstadoBotones();
    }

    async function manejarActualizarEstadoCocina(origenTipo, origenId, nuevoEstado) {
        var svc = obtenerServicio();
        if (!svc || estadoUI.operacionEnCurso) return;

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackCocinaUnificada('info', 'Actualizando estado a "' + nuevoEstado + '"...');

        try {
            var res = await svc.actualizarEstadoCocina({
                origenTipo: origenTipo,
                origenId: origenId,
                nuevoEstado: nuevoEstado
            });
            if (res && res.ok) {
                await cargarColaCocinaUnificada();
                mostrarFeedbackCocinaUnificada('ok', 'Estado actualizado a "' + nuevoEstado + '".');
            } else {
                mostrarFeedbackCocinaUnificada('error', (res && res.error) || 'No se pudo actualizar el estado en cocina.');
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarConfirmarAvisoCocina(loteId, detalleIds, confirmarCancelacionLote) {
        var svc = obtenerServicio();
        if (!svc || estadoUI.operacionEnCurso) return;

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        try {
            var res = await svc.confirmarAvisoAnulacionCocina({
                loteId: loteId,
                detalleIds: detalleIds,
                confirmarCancelacionLote: confirmarCancelacionLote,
                claveIdempotencia: generarClave('ui-aviso')
            });
            if (res && res.ok) {
                await cargarColaCocinaUnificada();
                mostrarFeedbackCocinaUnificada('ok', 'Aviso de anulación confirmado.');
            } else {
                mostrarFeedbackCocinaUnificada('error', (res && res.error) || 'No se pudo confirmar el aviso.');
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarMarcarLoteEntregado(loteId) {
        var svc = obtenerServicio();
        if (!svc || !estadoUI.puedeOperarSalon || estadoUI.operacionEnCurso) return;

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        try {
            var res = await svc.marcarLoteEntregado({
                loteId: loteId,
                claveIdempotencia: generarClave('ui-ent')
            });
            if (res && res.ok) {
                await cargarEstadoMesas({ silencioso: true });
                if (estadoUI.comandaActivaId) await cargarComandaActiva(estadoUI.comandaActivaId);
            } else {
                mostrarBannerErrorMesas((res && res.error) || 'No se pudo marcar el lote como entregado.', res && res.codigo);
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    // --- FASE 6D: ADMINISTRACIÓN DE MESAS (SOLO ADMIN) ---
    function mostrarFeedbackAdmin(tipo, msg) {
        var box = el('admin-mesas-feedback');
        if (!box) return;
        if (!msg) {
            box.style.display = 'none';
            box.textContent = '';
            return;
        }
        box.style.display = 'block';
        box.className = 'comanda-feedback feedback-' + (tipo || 'info');
        box.textContent = msg;
    }

    async function sincronizarPanelAdminMesas() {
        var panel = el('panel-admin-mesas');
        if (!panel) return;
        if (estadoUI.rolActual !== 'admin') {
            panel.style.display = 'none';
            return;
        }
        panel.style.display = 'block';

        var svc = obtenerServicio();
        if (svc) {
            var cfg = await svc.consultarConfiguracionModuloMesas({ controlador: estadoUI.controladorLecturas });
            if (cfg && cfg.ok && cfg.data) {
                estadoUI.bloquearVentaDirectaMesas = cfg.data.valor_booleano === true;
                estadoUI.flagVersionFila = cfg.data.version_fila;
                var flagTxt = el('admin-flag-estado-texto');
                if (flagTxt) {
                    flagTxt.textContent = 'Bloqueo POS mesas: ' + (estadoUI.bloquearVentaDirectaMesas ? 'ACTIVADO (v' + cfg.data.version_fila + ')' : 'DESACTIVADO (v' + cfg.data.version_fila + ')');
                }
            }
        }
        renderizarTablaAdminMesas();
    }

    function renderizarTablaAdminMesas() {
        var cont = el('admin-mesas-tabla-contenedor');
        if (!cont) return;

        var html = '<table class="tabla-admin-mesas"><thead><tr>' +
            '<th>N°</th><th>Nombre</th><th>Zona</th><th>Cap.</th><th>Estado</th><th>Versión</th><th>Acciones</th>' +
            '</tr></thead><tbody>';
        for (var i = 0; i < estadoUI.mesas.length; i++) {
            var m = estadoUI.mesas[i];
            html += '<tr>' +
                '<td>' + escaparHtml(m.numero) + '</td>' +
                '<td>' + escaparHtml(m.nombre) + '</td>' +
                '<td>' + escaparHtml(m.zona) + '</td>' +
                '<td>' + escaparHtml(m.capacidad) + '</td>' +
                '<td>' + (m.activa ? 'Activa (' + escaparHtml(m.estado_operativo) + ')' : 'Inactiva') + '</td>' +
                '<td>v' + escaparHtml(m.version_fila) + '</td>' +
                '<td class="admin-acciones-celda">' +
                '<button type="button" class="btn-mesa-secundario btn-sm" data-admin-editar-mesa="' + escaparHtml(m.id) + '">Editar</button> ' +
                '<button type="button" class="btn-mesa-peligro btn-sm" data-admin-toggle-mesa="' + escaparHtml(m.id) + '" data-accion-mutacion="true">' + (m.activa ? 'Desactivar' : 'Activar') + '</button>' +
                '</td></tr>';
        }
        html += '</tbody></table>';
        cont.innerHTML = html;
        actualizarEstadoBotones();
    }

    function cargarMesaEnFormularioAdmin(mesaId) {
        var m = estadoUI.mesas.find(function (x) { return x.id === mesaId; });
        if (!m) return;
        el('admin-mesa-id').value = m.id;
        el('admin-mesa-version').value = m.version_fila;
        el('admin-mesa-numero').value = m.numero;
        el('admin-mesa-nombre').value = m.nombre;
        el('admin-mesa-capacidad').value = m.capacidad;
        el('admin-mesa-zona').value = m.zona || 'Salón';
        el('admin-mesa-orden').value = m.orden || m.numero;
        el('admin-mesa-activa').checked = m.activa === true;
        mostrarFeedbackAdmin('info', 'Editando ' + m.nombre + ' (v' + m.version_fila + ').');
    }

    function limpiarFormularioAdminMesa() {
        el('admin-mesa-id').value = '';
        el('admin-mesa-version').value = '';
        el('admin-mesa-numero').value = '';
        el('admin-mesa-nombre').value = '';
        el('admin-mesa-capacidad').value = '4';
        el('admin-mesa-zona').value = 'Salón';
        el('admin-mesa-orden').value = String(estadoUI.mesas.length + 1);
        el('admin-mesa-activa').checked = true;
        mostrarFeedbackAdmin(null);
    }

    async function manejarGuardarMesaAdmin(e) {
        if (e) e.preventDefault();
        var svc = obtenerServicio();
        if (!svc || estadoUI.rolActual !== 'admin' || estadoUI.operacionEnCurso) return;

        var mesaId = el('admin-mesa-id').value.trim() || null;
        var version = el('admin-mesa-version').value ? Number(el('admin-mesa-version').value) : null;

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackAdmin('info', 'Guardando mesa en servidor...');

        try {
            var res = await svc.guardarMesaAdmin({
                mesaId: mesaId,
                numero: Number(el('admin-mesa-numero').value),
                nombre: el('admin-mesa-nombre').value.trim(),
                capacidad: Number(el('admin-mesa-capacidad').value),
                zona: el('admin-mesa-zona').value.trim(),
                orden: Number(el('admin-mesa-orden').value),
                activa: el('admin-mesa-activa').checked,
                versionEsperada: version
            });
            if (res && res.ok) {
                limpiarFormularioAdminMesa();
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackAdmin('ok', 'Mesa guardada correctamente.');
            } else {
                mostrarFeedbackAdmin('error', (res && res.error) || 'Operación rechazada por validación o integridad.');
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarToggleActivaMesaAdmin(mesaId) {
        var svc = obtenerServicio();
        if (!svc || estadoUI.rolActual !== 'admin' || estadoUI.operacionEnCurso) return;
        var m = estadoUI.mesas.find(function (x) { return x.id === mesaId; });
        if (!m) return;

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackAdmin('info', (m.activa ? 'Desactivando ' : 'Activando ') + m.nombre + '...');

        try {
            var res = await svc.guardarMesaAdmin({
                mesaId: m.id,
                numero: m.numero,
                nombre: m.nombre,
                capacidad: m.capacidad,
                zona: m.zona,
                orden: m.orden,
                activa: !m.activa,
                versionEsperada: m.version_fila
            });
            if (res && res.ok) {
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackAdmin('ok', m.nombre + ' actualizada.');
            } else {
                mostrarFeedbackAdmin('error', '⚠️ Integridad/Validación: ' + ((res && res.error) || 'No se pudo cambiar el estado de la mesa.'));
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function manejarToggleFlagMesas() {
        var svc = obtenerServicio();
        if (!svc || estadoUI.rolActual !== 'admin' || estadoUI.operacionEnCurso) return;

        estadoUI.operacionEnCurso = true;
        actualizarEstadoBotones();
        mostrarFeedbackAdmin('info', 'Actualizando configuración del módulo...');

        try {
            var res = await svc.configurarModuloMesasAdmin({
                bloquearVentaDirectaMesas: !estadoUI.bloquearVentaDirectaMesas,
                versionEsperada: estadoUI.flagVersionFila
            });
            if (res && res.ok) {
                await cargarEstadoMesas({ silencioso: true });
                mostrarFeedbackAdmin('ok', 'Configuración del módulo actualizada.');
            } else {
                mostrarFeedbackAdmin('error', '⚠️ Integridad/Validación: ' + ((res && res.error) || 'No se pudo cambiar la configuración del módulo.'));
            }
        } finally {
            estadoUI.operacionEnCurso = false;
            actualizarEstadoBotones();
        }
    }

    async function inicializar() {
        if (estadoUI.inicializado) return;
        estadoUI.inicializado = true;

        var svc = obtenerServicio();
        if (!svc) {
            logEvento('error', 'UI_MESAS_SIN_SERVICIO', 'mesasComandasService no cargado');
            return;
        }

        estadoUI.controladorLecturas = svc.crearControladorLecturas();
        var perfil = await detectarPerfilActual();
        estadoUI.rolActual = perfil.rol;
        estadoUI.usuarioId = perfil.userId;
        estadoUI.puedeOperarSalon = ROLES_SALON.indexOf(perfil.rol) !== -1;

        aplicarVisibilidadSeccionMesas();
        if (perfil.rol === 'cocina') {
            vincularEventosCocina();
            await cargarColaCocinaUnificada();
            return;
        }
        if (!estadoUI.puedeOperarSalon) {
            return;
        }

        vincularEventos();
        await Promise.all([
            cargarEstadoMesas({ silencioso: true }),
            cargarCartaProductos()
        ]);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', inicializar);
    } else {
        inicializar();
    }

    global.dm = global.dm || {};
    global.dm.mesasComandasUI = Object.freeze({
        inicializar: inicializar,
        recargarMesas: cargarEstadoMesas,
        consultarComanda: cargarComandaActiva,
        obtenerEstado: function () {
            return {
                inicializado: estadoUI.inicializado,
                rolActual: estadoUI.rolActual,
                puedeOperarSalon: estadoUI.puedeOperarSalon,
                bloquearVentaDirectaMesas: estadoUI.bloquearVentaDirectaMesas,
                totalMesas: estadoUI.mesas.length,
                comandaActivaId: estadoUI.comandaActivaId,
                operacionEnCurso: estadoUI.operacionEnCurso
            };
        }
    });
})(window);
