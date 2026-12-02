/**
 * D'Monster — Etapa 3, Fase 2: Interfaz de Pagos Digitales (QR Admin, Bandeja Supervisor y Modal Yape/Plin)
 */
(function (global) {
    'use strict';

    var estado = {
        inicializado: false,
        rol: null,
        qrs: [],
        solicitudes: [],
        filtroEstado: 'pendiente_validacion',
        filtroMetodo: 'todos',
        modalCtx: null,
        solicitudModal: null,
        ocupado: false
    };

    function svc() { return global.dm && global.dm.pagosDigitales ? global.dm.pagosDigitales : null; }
    function el(id) { return document.getElementById(id); }
    function esc(t) {
        if (t === null || t === undefined) return '';
        return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function moneda(v) {
        var n = Number(v);
        return 'S/ ' + (Number.isFinite(n) ? n.toFixed(2) : '0.00');
    }

    function badgeEstadoSolicitud(est) {
        switch (est) {
            case 'pendiente_validacion': return { txt: 'Pendiente de validación', cls: 'badge-pd-pendiente' };
            case 'aprobado': return { txt: 'Aprobado', cls: 'badge-pd-aprobado' };
            case 'rechazado': return { txt: 'Rechazado', cls: 'badge-pd-rechazado' };
            case 'cancelado': return { txt: 'Cancelado', cls: 'badge-pd-cancelado' };
            case 'requiere_conciliacion': return { txt: 'Requiere conciliación', cls: 'badge-pd-conciliacion' };
            case 'consumido': return { txt: 'Aplicado a la venta', cls: 'badge-pd-consumido' };
            default: return { txt: String(est || ''), cls: 'badge-pd-pendiente' };
        }
    }

    async function detectarRol() {
        try {
            if (global.dm && global.dm.auth && typeof global.dm.auth.obtenerPerfil === 'function') {
                var p = await global.dm.auth.obtenerPerfil();
                if (p && p.activo === true) return p.rol;
            }
        } catch (_) {}
        return null;
    }

    // --- 1. PANEL ADMIN QR (SOLO ADMIN) ---
    async function cargarQrs() {
        var s = svc();
        if (!s) return [];
        var r = await s.consultarQrsActivos();
        if (r.ok && r.data && Array.isArray(r.data.qrs)) {
            estado.qrs = r.data.qrs;
        }
        renderizarPanelAdminQr();
        return estado.qrs;
    }

    function renderizarPanelAdminQr() {
        var panel = el('panel-admin-qr-pagos');
        var grid = el('grid-admin-qr-pagos');
        if (!panel || !grid) return;
        if (estado.rol !== 'admin') {
            panel.style.display = 'none';
            return;
        }
        panel.style.display = 'block';
        var esLocal = (global.DM_ENV && global.DM_ENV.ENTORNO === 'local') || (global.dm && global.dm.env && global.dm.env.ENTORNO === 'local');
        var avisoLocal = el('aviso-qr-entorno-local');
        if (avisoLocal) avisoLocal.style.display = esLocal ? 'block' : 'none';

        var html = '';
        for (var i = 0; i < estado.qrs.length; i++) {
            var q = estado.qrs[i];
            var url = svc().obtenerUrlQrPublica(q.referencia_qr);
            var titulo = q.metodo_pago === 'yape' ? '📱 Yape' : '📲 Plin';
            html += '<div class="tarjeta-qr-admin" data-qr-metodo="' + esc(q.metodo_pago) + '" data-qr-version="' + esc(q.version_fila) + '">' +
                '<div class="qr-admin-cabecera"><strong>' + titulo + '</strong><span class="badge-estado-item ' + (q.activo ? 'badge-item-listo' : 'badge-item-anulado') + '">' + (q.activo ? 'Activo' : 'Inactivo') + ' (v' + esc(q.version_fila) + ')</span></div>' +
                '<div class="qr-preview-wrap"><img class="qr-preview-img" src="' + esc(url) + '" alt="QR ' + esc(q.metodo_pago) + '" onerror="this.style.opacity=\'0.3\'"></div>' +
                '<div class="campo-comanda"><label>Titular visible</label><input type="text" class="qr-input-titular" value="' + esc(q.nombre_destinatario) + '" maxlength="100"></div>' +
                '<div class="campo-comanda"><label>Cargar/Reemplazar imagen QR (PNG/JPG/WebP, máx. 2 MB)</label><input type="file" class="qr-input-archivo" accept="image/png,image/jpeg,image/webp"></div>' +
                '<input type="hidden" class="qr-input-ref" value="' + esc(q.referencia_qr) + '">' +
                '<label class="qr-chk-activo"><input type="checkbox" class="qr-input-activo"' + (q.activo ? ' checked' : '') + '> Habilitado para cobros</label>' +
                '<small class="mesa-meta">Actualizado: ' + esc(q.actualizado_en ? new Date(q.actualizado_en).toLocaleString() : '—') + '</small>' +
                '<button type="button" class="btn-mesa-primario btn-sm" data-guardar-qr="' + esc(q.metodo_pago) + '">💾 Guardar QR ' + esc(q.metodo_pago.toUpperCase()) + '</button>' +
                '</div>';
        }
        grid.innerHTML = html;
    }

    async function manejarGuardarQr(metodo, card) {
        if (estado.rol !== 'admin' || estado.ocupado) return;
        var s = svc();
        var fb = el('admin-qr-feedback');
        var titular = card.querySelector('.qr-input-titular').value.trim();
        var refActual = card.querySelector('.qr-input-ref').value.trim();
        var activo = card.querySelector('.qr-input-activo').checked;
        var version = Number(card.getAttribute('data-qr-version'));
        var fileInput = card.querySelector('.qr-input-archivo');
        var archivo = fileInput && fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;

        estado.ocupado = true;
        if (fb) { fb.style.display = 'block'; fb.className = 'comanda-feedback feedback-info'; fb.textContent = 'Guardando configuración QR...'; }
        try {
            var refFinal = refActual;
            if (archivo) {
                var up = await s.subirImagenQr(metodo, archivo);
                if (!up.ok) {
                    if (fb) { fb.className = 'comanda-feedback feedback-error'; fb.textContent = '⚠️ ' + up.error; }
                    return;
                }
                refFinal = up.path;
            }
            var res = await s.configurarQrAdmin({
                metodoPago: metodo,
                nombreDestinatario: titular,
                referenciaQr: refFinal,
                activo: activo,
                versionEsperada: version
            });
            if (res.ok) {
                await cargarQrs();
                if (fb) { fb.className = 'comanda-feedback feedback-ok'; fb.textContent = '✅ Configuración QR de ' + metodo.toUpperCase() + ' guardada (v' + res.data.version_fila + ').'; }
            } else {
                if (fb) { fb.className = 'comanda-feedback feedback-error'; fb.textContent = '⚠️ ' + (res.error || 'No se pudo guardar QR.'); }
            }
        } finally {
            estado.ocupado = false;
        }
    }

    // --- 2. BANDEJA DEL SUPERVISOR (SUPERVISOR / ADMIN) ---
    async function cargarBandejaSupervisor() {
        if (estado.rol !== 'supervisor' && estado.rol !== 'admin') return;
        var s = svc();
        var r = await s.listarPendientes(null);
        if (r.ok && r.data && Array.isArray(r.data.solicitudes)) {
            estado.solicitudes = r.data.solicitudes;
            renderizarBandejaSupervisor();
        }
    }

    function renderizarBandejaSupervisor() {
        var sec = el('seccion-pagos-digitales-supervisor');
        var enlace = el('enlace-pagos-digitales');
        var lista = el('lista-bandeja-pagos-digitales');
        if (!sec || !lista) return;
        var puede = estado.rol === 'supervisor' || estado.rol === 'admin';
        sec.style.display = puede ? 'block' : 'none';
        if (enlace) {
            if (puede) { enlace.classList.remove('oculto-por-rol'); enlace.style.display = ''; }
            else { enlace.classList.add('oculto-por-rol'); enlace.style.display = 'none'; }
        }
        if (!puede) return;

        var nPend = 0, nAprob = 0, nRech = 0;
        for (var i = 0; i < estado.solicitudes.length; i++) {
            var st = estado.solicitudes[i].estado;
            if (st === 'pendiente_validacion') nPend++;
            else if (st === 'aprobado' || st === 'consumido') nAprob++;
            else if (st === 'rechazado') nRech++;
        }
        if (el('pd-cnt-pendientes')) el('pd-cnt-pendientes').textContent = String(nPend);
        if (el('pd-cnt-aprobados')) el('pd-cnt-aprobados').textContent = String(nAprob);
        if (el('pd-cnt-rechazados')) el('pd-cnt-rechazados').textContent = String(nRech);

        var filtradas = estado.solicitudes.filter(function (x) {
            var okEst = estado.filtroEstado === 'todos' || x.estado === estado.filtroEstado;
            var okMet = estado.filtroMetodo === 'todos' || x.metodo_pago === estado.filtroMetodo;
            return okEst && okMet;
        });

        if (filtradas.length === 0) {
            lista.innerHTML = '<p class="comanda-lista-vacia">No hay solicitudes de pagos digitales para el filtro seleccionado.</p>';
            return;
        }

        var html = '';
        for (var j = 0; j < filtradas.length; j++) {
            var s = filtradas[j];
            var b = badgeEstadoSolicitud(s.estado);
            html += '<article class="tarjeta-solicitud-pd" data-sol-id="' + esc(s.id) + '" data-sol-ver="' + esc(s.version_fila) + '">' +
                '<div class="pd-cabecera">' +
                '<strong>' + esc(s.metodo_pago.toUpperCase()) + ' · ' + moneda(s.importe) + ' ' + esc(s.moneda) + '</strong>' +
                '<span class="badge-pd ' + b.cls + '">' + esc(b.txt) + '</span>' +
                '</div>' +
                '<div class="pd-detalle">' +
                '<span>Origen: <strong>' + esc(s.origen_tipo) + '</strong></span>' +
                '<span>N° Operación: <strong>' + esc(s.numero_operacion || 'No informado') + '</strong></span>' +
                '<span>Fecha: ' + esc(new Date(s.creado_en).toLocaleString()) + '</span>' +
                (s.motivo_rechazo ? '<span class="pd-motivo">Motivo: ' + esc(s.motivo_rechazo) + '</span>' : '') +
                (s.comprobante_path ? '<button type="button" class="btn-mesa-secundario btn-sm" data-ver-comprobante="' + esc(s.comprobante_path) + '">📎 Ver Comprobante Privado</button>' : '') +
                '</div>';
            if (s.estado === 'pendiente_validacion') {
                html += '<div class="pd-acciones">' +
                    '<label class="pd-chk-banco"><input type="checkbox" class="chk-confirmar-abono-banco"> Confirmo haber verificado el abono real en la app bancaria.</label>' +
                    '<div class="pd-botones-fila">' +
                    '<button type="button" class="btn-mesa-enviar-cocina btn-sm" data-aprobar-sol="' + esc(s.id) + '">✅ Aprobar Pago</button>' +
                    '<input type="text" class="input-motivo-rechazo-pd" placeholder="Motivo de rechazo (mín. 3 chars)" maxlength="120">' +
                    '<button type="button" class="btn-mesa-peligro btn-sm" data-rechazar-sol="' + esc(s.id) + '">✕ Rechazar</button>' +
                    '</div></div>';
            }
            html += '</article>';
        }
        lista.innerHTML = html;
    }

    // --- 3. MODAL REUTILIZABLE DE PAGO DIGITAL YAPE/PLIN ---
    async function abrirModalPago(ctx) {
        estado.modalCtx = ctx || {};
        estado.solicitudModal = null;
        await cargarQrs();

        var modal = el('modal-pago-digital');
        if (!modal) return;
        var met = String(ctx.metodoPago || 'yape').toLowerCase();
        var qr = estado.qrs.find(function (q) { return q.metodo_pago === met && q.activo === true; }) || null;

        el('modal-pd-titulo').textContent = 'Pago Digital — ' + met.toUpperCase();
        el('modal-pd-importe').textContent = moneda(ctx.importe) + ' PEN';
        el('modal-pd-origen').textContent = ctx.etiquetaOrigen || ctx.origenTipo || '';
        el('modal-pd-num-op').value = '';
        if (el('modal-pd-comprobante')) el('modal-pd-comprobante').value = '';
        var fb = el('modal-pd-feedback');
        if (fb) { fb.style.display = 'none'; fb.textContent = ''; }

        var qrBox = el('modal-pd-qr-box');
        var btnEnviar = el('btn-modal-pd-enviar');
        if (!qr) {
            qrBox.innerHTML = '<p class="comanda-feedback feedback-error">⚠️ El QR de ' + esc(met.toUpperCase()) + ' no está configurado o se encuentra inactivo. Contacta al administrador.</p>';
            if (btnEnviar) btnEnviar.disabled = true;
        } else {
            var url = svc().obtenerUrlQrPublica(qr.referencia_qr);
            qrBox.innerHTML = '<img class="modal-qr-img" src="' + esc(url) + '" alt="QR ' + esc(met) + '">' +
                '<p class="modal-qr-titular">Titular: <strong>' + esc(qr.nombre_destinatario) + '</strong></p>' +
                '<p class="modal-qr-aviso">ℹ️ QR estático: el cliente debe ingresar manualmente el importe exacto (<strong>' + moneda(ctx.importe) + '</strong>) en su aplicación bancaria.</p>';
            if (btnEnviar) btnEnviar.disabled = false;
        }

        // Consultar si ya existe solicitud previa (recuperación tras F5/cierre)
        var cons = await svc().consultarSolicitud({
            comandaId: ctx.comandaId || null,
            claveOperacionOrigen: ctx.claveOperacionOrigen || null
        });
        if (cons.ok && cons.data && cons.data.encontrada && cons.data.solicitud) {
            estado.solicitudModal = cons.data.solicitud;
        }
        renderizarEstadoModal();
        modal.style.display = 'flex';
    }

    function renderizarEstadoModal() {
        var box = el('modal-pd-estado-actual');
        var btnEnviar = el('btn-modal-pd-enviar');
        var sol = estado.solicitudModal;
        if (!box) return;
        if (!sol) {
            box.innerHTML = '<span class="badge-pd badge-pd-cancelado">Sin solicitud registrada aún</span>';
            return;
        }
        var b = badgeEstadoSolicitud(sol.estado);
        box.innerHTML = '<span class="badge-pd ' + b.cls + '">' + esc(b.txt) + '</span>' +
            (sol.motivo_rechazo ? '<p class="pd-motivo">Motivo: ' + esc(sol.motivo_rechazo) + '</p>' : '') +
            '<small>ID: <code>' + esc(sol.id) + '</code></small>';
        if (btnEnviar) {
            btnEnviar.disabled = sol.estado === 'pendiente_validacion' || sol.estado === 'aprobado' || sol.estado === 'consumido';
        }
        if (estado.modalCtx && typeof estado.modalCtx.onEstadoActualizado === 'function') {
            estado.modalCtx.onEstadoActualizado(sol);
        }
    }

    async function manejarEnviarSolicitudModal() {
        if (!estado.modalCtx || estado.ocupado) return;
        var s = svc();
        var fb = el('modal-pd-feedback');
        var numOp = el('modal-pd-num-op') ? el('modal-pd-num-op').value.trim() : '';
        var compInput = el('modal-pd-comprobante');
        var archivo = compInput && compInput.files && compInput.files[0] ? compInput.files[0] : null;

        estado.ocupado = true;
        if (el('btn-modal-pd-enviar')) el('btn-modal-pd-enviar').disabled = true;
        if (fb) { fb.style.display = 'block'; fb.className = 'comanda-feedback feedback-info'; fb.textContent = 'Registrando solicitud de validación...'; }

        try {
            var compPath = null;
            if (archivo) {
                var up = await s.subirComprobantePrivado(archivo);
                if (!up.ok) {
                    if (fb) { fb.className = 'comanda-feedback feedback-error'; fb.textContent = '⚠️ ' + up.error; }
                    if (el('btn-modal-pd-enviar')) el('btn-modal-pd-enviar').disabled = false;
                    return;
                }
                compPath = up.path;
            }
            var res = await s.registrarSolicitud({
                origenTipo: estado.modalCtx.origenTipo,
                metodoPago: estado.modalCtx.metodoPago,
                comandaId: estado.modalCtx.comandaId || null,
                pedidoId: estado.modalCtx.pedidoId || null,
                claveOperacionOrigen: estado.modalCtx.claveOperacionOrigen || null,
                importePos: estado.modalCtx.origenTipo === 'pos_para_llevar' ? estado.modalCtx.importe : null,
                numeroOperacion: numOp || null,
                comprobantePath: compPath
            });
            if (res.ok && res.data) {
                estado.solicitudModal = {
                    id: res.data.solicitud_id,
                    estado: res.data.estado,
                    importe: res.data.importe,
                    metodo_pago: res.data.metodo_pago,
                    version_fila: res.data.version_fila
                };
                renderizarEstadoModal();
                if (fb) {
                    fb.className = 'comanda-feedback feedback-ok';
                    fb.textContent = '⏳ Solicitud enviada al supervisor. Espera la aprobación antes de confirmar el cobro.' +
                        (res.data.referencia_duplicada_detectada ? ' (Aviso: número de operación repetido detectado).' : '');
                }
                await cargarBandejaSupervisor();
            } else {
                if (fb) { fb.className = 'comanda-feedback feedback-error'; fb.textContent = '⚠️ ' + (res.error || 'No se pudo registrar la solicitud.'); }
                if (el('btn-modal-pd-enviar')) el('btn-modal-pd-enviar').disabled = false;
            }
        } finally {
            estado.ocupado = false;
        }
    }

    async function manejarVerificarEstadoModal() {
        if (!estado.modalCtx) return;
        var cons = await svc().consultarSolicitud({
            solicitudId: estado.solicitudModal ? estado.solicitudModal.id : null,
            comandaId: estado.modalCtx.comandaId || null,
            claveOperacionOrigen: estado.modalCtx.claveOperacionOrigen || null
        });
        if (cons.ok && cons.data && cons.data.encontrada) {
            estado.solicitudModal = cons.data.solicitud;
            renderizarEstadoModal();
        }
    }

    function vincularEventos() {
        var gridQr = el('grid-admin-qr-pagos');
        if (gridQr) {
            gridQr.addEventListener('click', function (ev) {
                var btn = ev.target.closest('[data-guardar-qr]');
                if (btn) {
                    manejarGuardarQr(btn.getAttribute('data-guardar-qr'), btn.closest('.tarjeta-qr-admin'));
                }
            });
        }

        var btnRefBandeja = el('btn-refrescar-bandeja-pd');
        if (btnRefBandeja) btnRefBandeja.addEventListener('click', cargarBandejaSupervisor);

        var selEst = el('filtro-pd-estado');
        if (selEst) selEst.addEventListener('change', function () { estado.filtroEstado = this.value; renderizarBandejaSupervisor(); });
        var selMet = el('filtro-pd-metodo');
        if (selMet) selMet.addEventListener('change', function () { estado.filtroMetodo = this.value; renderizarBandejaSupervisor(); });

        var listaSup = el('lista-bandeja-pagos-digitales');
        if (listaSup) {
            listaSup.addEventListener('click', async function (ev) {
                var fb = el('bandeja-pd-feedback');
                var btnComp = ev.target.closest('[data-ver-comprobante]');
                if (btnComp) {
                    var rUrl = await svc().obtenerUrlFirmadaComprobante(btnComp.getAttribute('data-ver-comprobante'), 120);
                    if (rUrl.ok) global.open(rUrl.signedUrl, '_blank', 'noopener,noreferrer');
                    else if (fb) { fb.style.display = 'block'; fb.className = 'comanda-feedback feedback-error'; fb.textContent = '⚠️ ' + rUrl.error; }
                    return;
                }
                var btnAp = ev.target.closest('[data-aprobar-sol]');
                if (btnAp) {
                    var card = btnAp.closest('.tarjeta-solicitud-pd');
                    var chk = card.querySelector('.chk-confirmar-abono-banco');
                    if (!chk || !chk.checked) {
                        if (fb) { fb.style.display = 'block'; fb.className = 'comanda-feedback feedback-error'; fb.textContent = '⚠️ Debes confirmar explícitamente haber verificado el abono en la app bancaria.'; }
                        return;
                    }
                    var rAp = await svc().aprobarSolicitud({
                        solicitudId: btnAp.getAttribute('data-aprobar-sol'),
                        versionEsperada: Number(card.getAttribute('data-sol-ver')),
                        observacion: 'Abono verificado en app bancaria'
                    });
                    if (fb) {
                        fb.style.display = 'block';
                        fb.className = 'comanda-feedback ' + (rAp.ok ? 'feedback-ok' : 'feedback-error');
                        fb.textContent = rAp.ok ? '✅ Pago digital aprobado.' : ('⚠️ ' + rAp.error);
                    }
                    await cargarBandejaSupervisor();
                    return;
                }
                var btnRech = ev.target.closest('[data-rechazar-sol]');
                if (btnRech) {
                    var cardR = btnRech.closest('.tarjeta-solicitud-pd');
                    var mot = cardR.querySelector('.input-motivo-rechazo-pd').value.trim();
                    var rRech = await svc().rechazarSolicitud({
                        solicitudId: btnRech.getAttribute('data-rechazar-sol'),
                        motivo: mot,
                        versionEsperada: Number(cardR.getAttribute('data-sol-ver'))
                    });
                    if (fb) {
                        fb.style.display = 'block';
                        fb.className = 'comanda-feedback ' + (rRech.ok ? 'feedback-ok' : 'feedback-error');
                        fb.textContent = rRech.ok ? 'Pago digital rechazado.' : ('⚠️ ' + rRech.error);
                    }
                    await cargarBandejaSupervisor();
                }
            });
        }

        var btnCerrarModal = el('btn-modal-pd-cerrar');
        if (btnCerrarModal) btnCerrarModal.addEventListener('click', function () { el('modal-pago-digital').style.display = 'none'; });
        var btnEnviarModal = el('btn-modal-pd-enviar');
        if (btnEnviarModal) btnEnviarModal.addEventListener('click', manejarEnviarSolicitudModal);
        var btnVerifModal = el('btn-modal-pd-verificar');
        if (btnVerifModal) btnVerifModal.addEventListener('click', manejarVerificarEstadoModal);
    }

    async function inicializar() {
        if (estado.inicializado) return;
        estado.inicializado = true;
        if (!svc()) return;

        estado.rol = await detectarRol();
        if (estado.rol === 'cocina') {
            if (el('panel-admin-qr-pagos')) el('panel-admin-qr-pagos').style.display = 'none';
            if (el('seccion-pagos-digitales-supervisor')) el('seccion-pagos-digitales-supervisor').style.display = 'none';
            if (el('enlace-pagos-digitales')) el('enlace-pagos-digitales').style.display = 'none';
            return;
        }
        vincularEventos();
        await cargarQrs();
        await cargarBandejaSupervisor();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', inicializar);
    } else {
        inicializar();
    }

    global.dm = global.dm || {};
    global.dm.pagosDigitalesUI = Object.freeze({
        inicializar: inicializar,
        abrirModalPago: abrirModalPago,
        recargarQrs: cargarQrs,
        recargarBandeja: cargarBandejaSupervisor,
        obtenerEstado: function () {
            return { rol: estado.rol, qrs: estado.qrs.length, solicitudes: estado.solicitudes.length };
        }
    });
})(window);
