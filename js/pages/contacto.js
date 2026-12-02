// interfaz administrativa de contacto y redes sociales

(function (global) {

    'use strict';

    var estado = {
        inicializado: false,
        rol: null,
        filtroEstado: '',
        busqueda: '',
        mensajes: [],
        redes: [],
        seleccionadoId: null
    };

    var inicializacionPendiente = null;
    var versionConsultaMensajes = 0;

    function svc() {
        return global.dm && global.dm.contacto
            ? global.dm.contacto
            : null;
    }

    function el(id) {
        return document.getElementById(id);
    }

    function crear(tag, cls, txt) {

        var n = document.createElement(tag);

        if (cls) {
            n.className = cls;
        }

        if (txt !== undefined && txt !== null) {
            n.textContent = String(txt);
        }

        return n;
    }

    function formatearFecha(iso) {

        if (!iso) return '—';

        try {

            return new Date(iso).toLocaleString('es-PE', {
                timeZone: 'America/Lima'
            });

        } catch (_) {

            return String(iso);
        }
    }

    // verificar perfil administrativo activo

    async function detectarRol() {

        try {

            if (
                global.dm &&
                global.dm.auth &&
                typeof global.dm.auth.obtenerPerfil === 'function'
            ) {

                var p = await global.dm.auth.obtenerPerfil(true);

                if (p && p.activo === true && p.rol) {

                    return String(p.rol).toLowerCase();
                }
            }

        } catch (_) {}

        return null;
    }

    // crear contenido exclusivo de mensajes

    function inyectarPanelAdmin() {

        if (el('sec-contacto')) {
            return true;
        }

        var main = el('contenedor-mensajes');

        if (!main) {
            return false;
        }

        var sec = crear('section', 'seccion-contacto-admin');

        sec.id = 'sec-contacto';

        sec.style.cssText =
            'display:block;' +
            'padding:24px;' +
            'background:#fff;' +
            'border-radius:12px;' +
            'margin:0;' +
            'box-shadow:0 3px 12px rgba(0,0,0,0.04);';

        var h2 = crear('h2', '', 'Bandeja de mensajes');

        h2.style.marginBottom = '18px';

        sec.appendChild(h2);

        // contadores

        var contWrap = crear('div', 'contacto-contadores');

        contWrap.id = 'contacto-contadores';

        contWrap.style.cssText =
            'display:flex;' +
            'gap:12px;' +
            'flex-wrap:wrap;' +
            'margin-bottom:18px;';

        sec.appendChild(contWrap);

        // filtros

        var bar = crear('div', 'contacto-filtros');

        bar.style.cssText =
            'display:flex;' +
            'gap:10px;' +
            'flex-wrap:wrap;' +
            'margin-bottom:18px;' +
            'align-items:center;';

        var sel = crear('select');

        sel.id = 'contacto-filtro-estado';

        sel.setAttribute(
            'aria-label',
            'Filtrar mensajes por estado'
        );

        sel.style.cssText =
            'padding:10px 12px;' +
            'border:1px solid #ccd2dc;' +
            'border-radius:6px;' +
            'background:#fff;';

        [
            ['', 'Todos los estados'],
            ['nuevo', 'Nuevos'],
            ['leido', 'Leídos'],
            ['atendido', 'Atendidos']

        ].forEach(function (o) {

            var opt = crear('option', '', o[1]);

            opt.value = o[0];

            sel.appendChild(opt);
        });

        sel.addEventListener('change', function () {

            estado.filtroEstado = sel.value;

            cargarMensajes();
        });

        // buscador de mensajes

        var inp = crear('input');

        inp.type = 'search';

        inp.id = 'contacto-busqueda';

        inp.placeholder =
            'Buscar por nombre, celular, correo o mensaje...';

        inp.setAttribute(
            'aria-label',
            'Buscar mensajes de contacto'
        );

        inp.style.cssText =
            'padding:10px 12px;' +
            'border:1px solid #ccd2dc;' +
            'border-radius:6px;' +
            'flex:1;' +
            'min-width:0;';

        inp.addEventListener('change', function () {

            estado.busqueda = inp.value.trim();

            cargarMensajes();
        });

        inp.addEventListener('keydown', function (ev) {

            if (ev.key === 'Enter') {

                ev.preventDefault();

                estado.busqueda = inp.value.trim();

                cargarMensajes();
            }
        });

        inp.addEventListener('search', function () {

            estado.busqueda = inp.value.trim();

            cargarMensajes();
        });

        // boton actualizar

        var btnRef = crear('button', '', 'Actualizar bandeja');

        btnRef.type = 'button';

        btnRef.id = 'btn-contacto-actualizar';

        btnRef.style.cssText =
            'padding:10px 14px;' +
            'border:none;' +
            'border-radius:6px;' +
            'background:#1a1a2e;' +
            'color:#fff;' +
            'cursor:pointer;' +
            'font-weight:600;';

        btnRef.addEventListener('click', async function () {

            estado.filtroEstado = sel.value;
            estado.busqueda = inp.value.trim();

            btnRef.disabled = true;

            try {

                await cargarTodo();

            } finally {

                btnRef.disabled = false;
            }
        });

        bar.append(sel, inp, btnRef);

        sec.appendChild(bar);

        // mensaje de estado

        var msgEstado = crear('div');

        msgEstado.id = 'contacto-admin-status';

        msgEstado.setAttribute('role', 'status');

        msgEstado.setAttribute('aria-live', 'polite');

        msgEstado.style.cssText =
            'margin-bottom:10px;' +
            'font-size:0.9rem;' +
            'font-weight:600;';

        sec.appendChild(msgEstado);

        // listado de mensajes

        var lista = crear('div');

        lista.id = 'contacto-lista-mensajes';

        lista.style.cssText =
            'display:grid;' +
            'gap:12px;' +
            'margin-bottom:24px;';

        lista.appendChild(
            crear('p', '', 'Cargando mensajes...')
        );

        sec.appendChild(lista);

        // separador

        var hr = crear('hr');

        hr.style.cssText =
            'margin:24px 0;' +
            'border:0;' +
            'border-top:1px solid #e5e8ef;';

        sec.appendChild(hr);

        // configuracion de redes sociales

        var h3 = crear(
            'h3',
            '',
            'Configuración de Redes Sociales Oficiales'
        );

        h3.style.marginBottom = '16px';

        sec.appendChild(h3);

        var redesWrap = crear('div');

        redesWrap.id = 'contacto-redes-admin';

        redesWrap.style.cssText =
            'display:grid;' +
            'gap:12px;';

        redesWrap.appendChild(
            crear('p', '', 'Cargando redes sociales...')
        );

        sec.appendChild(redesWrap);

        main.appendChild(sec);

        return true;
    }

    // mostrar estado de las operaciones

    function setStatus(txt, esError) {

        var st = el('contacto-admin-status');

        if (!st) return;

        st.textContent = txt || '';

        st.style.color = esError
            ? '#dc3545'
            : '#198754';
    }

    // mostrar contadores de mensajes

    function renderContadores(cont) {

        var wrap = el('contacto-contadores');

        if (!wrap) return;

        wrap.textContent = '';

        var c = cont || {
            nuevo: 0,
            leido: 0,
            atendido: 0,
            total: 0
        };

        [
            ['Nuevos', c.nuevo || 0, '#e94560'],
            ['Leídos', c.leido || 0, '#0d6efd'],
            ['Atendidos', c.atendido || 0, '#198754'],
            ['Total', c.total || 0, '#333']

        ].forEach(function (it) {

            var card = crear('div');

            card.style.cssText =
                'padding:14px 18px;' +
                'border-radius:8px;' +
                'background:#f8f9fa;' +
                'border-left:4px solid ' + it[2] + ';' +
                'min-width:110px;' +
                'flex:1;';

            var etiqueta = crear('div', '', it[0]);

            etiqueta.style.cssText =
                'font-size:0.85rem;' +
                'color:#666;' +
                'margin-bottom:5px;';

            var valor = crear(
                'strong',
                '',
                String(it[1])
            );

            valor.style.cssText =
                'font-size:1.4rem;' +
                'color:#1a1a2e;';

            card.append(etiqueta, valor);

            wrap.appendChild(card);
        });
    }

    // mostrar mensajes recibidos

    function renderMensajes() {

        var cont = el('contacto-lista-mensajes');

        if (!cont) return;

        cont.textContent = '';

        if (!estado.mensajes.length) {

            var vacio = crear(
                'p',
                '',
                'No hay mensajes de contacto para el filtro seleccionado.'
            );

            vacio.style.cssText =
                'padding:16px 0;' +
                'color:#666;';

            cont.appendChild(vacio);

            return;
        }

        estado.mensajes.forEach(function (m) {

            var card = crear('article', 'contacto-item');

            card.setAttribute('data-mensaje-id', m.id);

            card.style.cssText =
                'border:1px solid #e0e0e0;' +
                'border-radius:10px;' +
                'padding:14px;' +
                'background:#fafafa;' +
                'overflow-wrap:anywhere;';

            var head = crear('div');

            head.style.cssText =
                'display:flex;' +
                'justify-content:space-between;' +
                'flex-wrap:wrap;' +
                'gap:8px;' +
                'margin-bottom:8px;';

            var title = crear(
                'strong',
                '',
                m.nombre_completo +
                ' — ' +
                (m.asunto || 'Consulta')
            );

            var badge = crear(
                'span',
                'badge-contacto-' + m.estado,
                String(m.estado || '').toUpperCase()
            );

            var coloresEstado = {
                nuevo: '#e94560',
                leido: '#0d6efd',
                atendido: '#198754'
            };

            var colorEstado =
                coloresEstado[m.estado] || '#6c757d';

            badge.style.cssText =
                'padding:4px 10px;' +
                'border-radius:12px;' +
                'font-size:0.78rem;' +
                'font-weight:700;' +
                'color:#fff;' +
                'background:' + colorEstado + ';';

            head.append(title, badge);

            card.appendChild(head);

            // informacion del cliente

            var meta = crear(
                'div',
                '',
                'Celular: ' + m.celular +
                ' | Correo: ' + m.correo +
                ' | Recibido: ' + formatearFecha(m.creado_en)
            );

            meta.style.cssText =
                'font-size:0.85rem;' +
                'color:#555;' +
                'margin-bottom:8px;';

            card.appendChild(meta);

            // renderizado seguro del mensaje

            var body = crear(
                'p',
                'contacto-mensaje-texto',
                m.mensaje
            );

            body.style.cssText =
                'white-space:pre-wrap;' +
                'overflow-wrap:anywhere;' +
                'background:#fff;' +
                'padding:10px;' +
                'border-radius:6px;' +
                'border:1px solid #eee;' +
                'margin-bottom:10px;';

            card.appendChild(body);

            // informacion de atencion

            if (m.atendido_en) {

                var atInfo = crear(
                    'div',
                    '',
                    'Atendido por: ' +
                    (m.atendido_por_nombre || 'Admin') +
                    ' el ' +
                    formatearFecha(m.atendido_en)
                );

                atInfo.style.cssText =
                    'font-size:0.82rem;' +
                    'color:#198754;' +
                    'margin-bottom:8px;';

                card.appendChild(atInfo);
            }

            // acciones disponibles

            var actions = crear('div');

            actions.style.cssText =
                'display:flex;' +
                'gap:8px;' +
                'flex-wrap:wrap;';

            // responder por whatsapp

            var waUrl = svc().construirEnlaceWhatsApp(
                m.celular,
                m.nombre_completo
            );

            if (waUrl) {

                var aWa = crear('a', '', 'WhatsApp');

                aWa.href = waUrl;

                aWa.target = '_blank';

                aWa.rel = 'noopener noreferrer';

                aWa.style.cssText =
                    'padding:8px 12px;' +
                    'border-radius:6px;' +
                    'background:#25D366;' +
                    'color:#fff;' +
                    'text-decoration:none;' +
                    'font-size:0.85rem;' +
                    'font-weight:600;';

                actions.appendChild(aWa);
            }

            // responder por correo

            var mailUrl = svc().construirEnlaceMailto(
                m.correo,
                m.asunto
            );

            if (mailUrl) {

                var aMail = crear('a', '', 'Correo');

                aMail.href = mailUrl;

                aMail.style.cssText =
                    'padding:8px 12px;' +
                    'border-radius:6px;' +
                    'background:#0d6efd;' +
                    'color:#fff;' +
                    'text-decoration:none;' +
                    'font-size:0.85rem;' +
                    'font-weight:600;';

                actions.appendChild(aMail);
            }

            // marcar mensaje como leido

            if (m.estado === 'nuevo') {

                var bLeido = crear(
                    'button',
                    '',
                    'Marcar leído'
                );

                bLeido.type = 'button';

                bLeido.style.cssText =
                    'padding:8px 12px;' +
                    'border:none;' +
                    'border-radius:6px;' +
                    'background:#6c757d;' +
                    'color:#fff;' +
                    'cursor:pointer;' +
                    'font-size:0.85rem;';

                bLeido.addEventListener(
                    'click',
                    async function () {

                        bLeido.disabled = true;

                        try {

                            await cambiarEstado(
                                m.id,
                                'leido',
                                m.version_fila
                            );

                        } finally {

                            bLeido.disabled = false;
                        }
                    }
                );

                actions.appendChild(bLeido);
            }

            // marcar mensaje como atendido

            if (m.estado !== 'atendido') {

                var bAt = crear(
                    'button',
                    '',
                    'Marcar atendido'
                );

                bAt.type = 'button';

                bAt.style.cssText =
                    'padding:8px 12px;' +
                    'border:none;' +
                    'border-radius:6px;' +
                    'background:#198754;' +
                    'color:#fff;' +
                    'cursor:pointer;' +
                    'font-size:0.85rem;' +
                    'font-weight:600;';

                bAt.addEventListener(
                    'click',
                    async function () {

                        bAt.disabled = true;

                        try {

                            await cambiarEstado(
                                m.id,
                                'atendido',
                                m.version_fila
                            );

                        } finally {

                            bAt.disabled = false;
                        }
                    }
                );

                actions.appendChild(bAt);
            }

            card.appendChild(actions);

            cont.appendChild(card);
        });
    }

    // actualizar estado de un mensaje

    async function cambiarEstado(id, nuevoEstado, version) {

        try {

            if (await detectarRol() !== 'admin') {

                setStatus('Acceso no autorizado.', true);

                return false;
            }

            setStatus('Actualizando estado...', false);

            var res = await svc().actualizarEstado({

                mensajeId: id,

                nuevoEstado: nuevoEstado,

                versionEsperada: version
            });

            if (!res.ok) {

                setStatus(
                    res.error ||
                    'No se pudo actualizar el estado.',
                    true
                );

                return false;
            }

            setStatus(
                'Estado actualizado a ' + nuevoEstado + '.',
                false
            );

            await cargarMensajes();

            return true;

        } catch (_) {

            setStatus(
                'Error de conexión al actualizar el mensaje.',
                true
            );

            return false;
        }
    }

    // mostrar configuracion de redes sociales

    function renderRedesAdmin() {

        var wrap = el('contacto-redes-admin');

        if (!wrap) return;

        wrap.textContent = '';

        if (!estado.redes.length) {

            wrap.appendChild(
                crear(
                    'p',
                    '',
                    'No hay redes sociales configuradas.'
                )
            );

            return;
        }

        estado.redes.forEach(function (r) {

            var row = crear('div');

            row.style.cssText =
                'display:flex;' +
                'gap:12px;' +
                'align-items:center;' +
                'flex-wrap:wrap;' +
                'padding:14px;' +
                'border:1px solid #e0e0e0;' +
                'border-radius:8px;' +
                'background:#fafafa;';

            var nombres = {
                facebook: 'Facebook',
                instagram: 'Instagram',
                tiktok: 'TikTok'
            };

            var lbl = crear(
                'label',
                '',
                nombres[r.red] || r.red
            );

            lbl.htmlFor = 'red-url-' + r.red;

            lbl.style.cssText =
                'min-width:100px;' +
                'font-weight:700;';

            // campo de url

            var inp = crear('input');

            inp.type = 'url';

            inp.id = 'red-url-' + r.red;

            inp.value = r.url || '';

            inp.placeholder =
                'https://www.' +
                r.red +
                '.com/tu-cuenta';

            inp.style.cssText =
                'flex:1;' +
                'min-width:0;' +
                'padding:10px;' +
                'border:1px solid #ccd2dc;' +
                'border-radius:6px;' +
                'background:#fff;';

            // estado de la red social

            var chkLbl = crear('label');

            chkLbl.style.cssText =
                'display:inline-flex;' +
                'align-items:center;' +
                'gap:6px;' +
                'cursor:pointer;';

            var chk = crear('input');

            chk.type = 'checkbox';

            chk.id = 'red-hab-' + r.red;

            chk.checked = Boolean(r.habilitado);

            chkLbl.append(
                chk,
                document.createTextNode('Habilitado')
            );

            // boton guardar

            var btn = crear('button', '', 'Guardar');

            btn.type = 'button';

            btn.id = 'btn-red-guardar-' + r.red;

            btn.style.cssText =
                'padding:10px 14px;' +
                'border:none;' +
                'border-radius:6px;' +
                'background:#e94560;' +
                'color:#fff;' +
                'cursor:pointer;' +
                'font-weight:600;';

            btn.addEventListener(
                'click',
                async function () {

                    if (btn.disabled) return;

                    btn.disabled = true;

                    try {

                        if (await detectarRol() !== 'admin') {

                            setStatus(
                                'Acceso no autorizado.',
                                true
                            );

                            return;
                        }

                        var u = inp.value.trim();

                        if (chk.checked && !u) {

                            setStatus(
                                'Ingresa una URL para habilitar la red social.',
                                true
                            );

                            return;
                        }

                        if (u) {

                            var v = svc().validarUrlRedSocial(
                                r.red,
                                u
                            );

                            if (!v.valido) {

                                setStatus(v.motivo, true);

                                return;
                            }
                        }

                        var g = await svc().guardarRedAdmin({

                            red: r.red,

                            url: u || null,

                            habilitado: chk.checked,

                            versionEsperada: r.version_fila
                        });

                        if (!g.ok) {

                            setStatus(
                                g.error ||
                                'No se pudo guardar la red social.',
                                true
                            );

                            return;
                        }

                        setStatus(
                            'Red ' +
                            (nombres[r.red] || r.red) +
                            ' guardada correctamente.',
                            false
                        );

                        await cargarRedes();

                    } catch (_) {

                        setStatus(
                            'Error de conexión al guardar la red social.',
                            true
                        );

                    } finally {

                        btn.disabled = false;
                    }
                }
            );

            row.append(lbl, inp, chkLbl, btn);

            wrap.appendChild(row);
        });
    }

    // obtener mensajes desde supabase

    async function cargarMensajes() {

        if (!estado.inicializado || !svc()) {

            return false;
        }

        var versionConsulta = ++versionConsultaMensajes;

        try {

            var res = await svc().listarMensajes({

                estado: estado.filtroEstado || null,

                busqueda: estado.busqueda || null
            });

            if (versionConsulta !== versionConsultaMensajes) {

                return true;
            }

            if (!res.ok) {

                estado.mensajes = [];

                var lista = el('contacto-lista-mensajes');

                if (lista) {

                    lista.textContent =
                        'No se pudieron cargar los mensajes.';
                }

                var contadores = el('contacto-contadores');

                if (contadores) {

                    contadores.textContent = '';
                }

                setStatus(
                    res.error ||
                    'Sin acceso a mensajes de contacto.',
                    true
                );

                return false;
            }

            estado.mensajes = res.mensajes || [];

            renderContadores(res.contadores);

            renderMensajes();

            return true;

        } catch (_) {

            if (versionConsulta !== versionConsultaMensajes) {

                return true;
            }

            estado.mensajes = [];

            var listaError = el('contacto-lista-mensajes');

            if (listaError) {

                listaError.textContent =
                    'Error de conexión al cargar los mensajes.';
            }

            var contadoresError = el('contacto-contadores');

            if (contadoresError) {

                contadoresError.textContent = '';
            }

            setStatus(
                'Error de conexión al cargar los mensajes.',
                true
            );

            return false;
        }
    }

    // obtener redes sociales desde supabase

    async function cargarRedes() {

        if (!estado.inicializado || !svc()) {

            return false;
        }

        try {

            var res = await svc().listarRedesAdmin();

            if (!res.ok) {

                estado.redes = [];

                var wrap = el('contacto-redes-admin');

                if (wrap) {

                    wrap.textContent =
                        'No se pudo cargar la configuración.';
                }

                setStatus(
                    res.error ||
                    'No se pudieron cargar las redes sociales.',
                    true
                );

                return false;
            }

            estado.redes = res.redes || [];

            renderRedesAdmin();

            return true;

        } catch (_) {

            estado.redes = [];

            var wrapError = el('contacto-redes-admin');

            if (wrapError) {

                wrapError.textContent =
                    'Error de conexión al cargar las redes sociales.';
            }

            setStatus(
                'Error de conexión al cargar las redes sociales.',
                true
            );

            return false;
        }
    }

    // actualizar todo el modulo

    async function cargarTodo() {

        if (!estado.inicializado || !svc()) {

            return false;
        }

        if (await detectarRol() !== 'admin') {

            estado.mensajes = [];
            estado.redes = [];

            var lista = el('contacto-lista-mensajes');
            var redes = el('contacto-redes-admin');
            var contadores = el('contacto-contadores');

            if (lista) lista.textContent = '';
            if (redes) redes.textContent = '';
            if (contadores) contadores.textContent = '';

            setStatus('Acceso no autorizado.', true);

            return false;
        }

        setStatus('Actualizando información...', false);

        var resultados = await Promise.all([

            cargarMensajes(),

            cargarRedes()
        ]);

        var correcto = resultados.every(function (resultado) {

            return resultado === true;
        });

        if (correcto) {

            setStatus('', false);
        }

        return correcto;
    }

    // inicializar modulo administrativo

    async function inicializar() {

        if (estado.inicializado) {

            return true;
        }

        if (inicializacionPendiente) {

            return inicializacionPendiente;
        }

        if (!svc()) {

            return false;
        }

        if (!el('contenedor-mensajes')) {

            return false;
        }

        inicializacionPendiente = (async function () {

            estado.rol = await detectarRol();

            if (estado.rol !== 'admin') {

                return false;
            }

            var panelCreado = inyectarPanelAdmin();

            if (!panelCreado) {

                return false;
            }

            estado.inicializado = true;

            return true;

        })();

        try {

            return await inicializacionPendiente;

        } finally {

            inicializacionPendiente = null;
        }
    }

    // funciones publicas

    global.dm = global.dm || {};

    global.dm.contactoUi = {

        inicializar: inicializar,

        cargarTodo: cargarTodo
    };

})(window);