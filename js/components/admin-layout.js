// =============================================================================
// D'Monster — Componente Compartido de Layout Administrativo (Etapa 9)
// Namespace: window.dm.adminLayout
// =============================================================================
(function (root) {
    'use strict';

    var ITEMS_MENU = [
        { id: 'dashboard', label: 'Resumen de ventas', href: '/pages/admin/dashboard.html', roles: ['admin', 'supervisor'] },
        { id: 'pos', label: 'Punto de venta', href: '/pages/admin/pos.html', roles: ['admin', 'supervisor', 'cajero'] },
        { id: 'mesas', label: 'Mesas y comandas', href: '/pages/admin/mesas.html', roles: ['admin', 'supervisor', 'cajero'] },
        { id: 'cocina', label: 'Cocina', href: '/pages/admin/cocina.html', roles: ['admin', 'supervisor', 'cocina'] },
        { id: 'pagos', label: 'Pagos Yape / Plin', href: '/pages/admin/pagos.html', roles: ['admin', 'supervisor'] },
        { id: 'pedidos-web', label: 'Pedidos por la web', href: '/pages/admin/pedidos-web.html', roles: ['admin', 'supervisor', 'cajero'] },
        { id: 'historial', label: 'Historial de ventas', href: '/pages/admin/historial.html', roles: ['admin', 'supervisor'] },
        { id: 'carta', label: 'Gestionar carta', href: '/pages/admin/carta.html', roles: ['admin'] },
        { id: 'personal', label: 'Gestión de personal', href: '/pages/admin/personal.html', roles: ['admin'] },
        { id: 'mensajes', label: 'Mensajes de contacto', href: '/pages/admin/mensajes.html', roles: ['admin'] },
        { id: 'web', label: 'Volver a la web', href: '/index.html', roles: ['admin', 'supervisor', 'cajero', 'cocina'] }
    ];

    function crear(tag, cls, txt) {
        var el = document.createElement(tag);
        if (cls) el.className = cls;
        if (txt !== undefined && txt !== null) el.textContent = String(txt);
        return el;
    }

    async function inicializar(opciones) {
        var opts = opciones || {};
        var moduloActual = opts.modulo || '';
        var titulo = opts.titulo || "D'Monster — Panel Administrativo";
        var rolesPermitidos = opts.rolesPermitidos || ['admin', 'supervisor', 'cajero', 'cocina'];

        if (!root.dm || !root.dm.auth) {
            window.location.href = '/pages/web/login.html';
            return null;
        }

        var perfil = await root.dm.auth.obtenerPerfil();
        if (!perfil || !perfil.rol || !perfil.activo) {
            window.location.href = '/pages/web/login.html';
            return null;
        }

        var rol = String(perfil.rol).toLowerCase();
        if (rolesPermitidos.indexOf(rol) === -1) {
            window.location.href = root.dm.auth.obtenerDestinoSeguro ? root.dm.auth.obtenerDestinoSeguro() : '/pages/admin/dashboard.html';
            return null;
        }

        var sidebarHost = document.getElementById('dm-sidebar-host');
        var topbarHost = document.getElementById('dm-topbar-host');

        if (sidebarHost) {
            sidebarHost.textContent = '';
            sidebarHost.className = 'dm-sidebar';
            sidebarHost.id = 'dm-sidebar-host';

            var brand = crear('div', 'dm-sidebar-brand');
            var img = crear('img');
            img.src = '/assets/img/marca/logo.png';
            img.alt = "Logo D'Monster";
            var brandTxt = crear('div');
            brandTxt.append(crear('strong', '', "D'MONSTER"), crear('span', '', 'Panel Administrativo'));
            brand.append(img, brandTxt);
            sidebarHost.appendChild(brand);

            var nav = crear('nav', 'dm-sidebar-nav');
            nav.setAttribute('aria-label', 'Navegación administrativa');
            ITEMS_MENU.forEach(function (it) {
                if (it.roles.indexOf(rol) === -1) return;
                var a = crear('a', it.id === moduloActual ? 'activo' : '', it.label);
                a.href = it.href;
                a.setAttribute('data-modulo', it.id);
                if (it.id === moduloActual) a.setAttribute('aria-current', 'page');
                nav.appendChild(a);
            });

            var aOut = crear('a', 'dm-logout', '→ Cerrar sesión');
            aOut.href = '#';
            aOut.id = 'btn-logout';
            aOut.addEventListener('click', function (ev) {
                ev.preventDefault();
                root.dm.auth.logout();
            });
            nav.appendChild(aOut);
            sidebarHost.appendChild(nav);
        }

        if (topbarHost) {
            topbarHost.textContent = '';
            topbarHost.className = 'dm-topbar';

            var left = crear('div', 'dm-topbar-left');
            var btnToggle = crear('button', 'dm-menu-toggle', '☰');
            btnToggle.type = 'button';
            btnToggle.setAttribute('aria-label', 'Abrir o cerrar menú');
            btnToggle.addEventListener('click', function () {
                if (sidebarHost) sidebarHost.classList.toggle('abierto');
            });
            left.append(btnToggle, crear('h1', 'dm-topbar-title', titulo));

            var meta = crear('div', 'dm-topbar-meta');
            meta.appendChild(crear('span', '', perfil.nombre || 'Usuario'));
            meta.appendChild(crear('span', 'dm-badge dm-badge-rol', rol));

            var esLocal = Boolean(root.dm.env && root.dm.env.esLocal);
            meta.appendChild(crear('span', 'dm-badge ' + (esLocal ? 'dm-badge-env-local' : 'dm-badge-env-prod'), esLocal ? 'LOCAL' : 'PRODUCCIÓN'));

            topbarHost.append(left, meta);
        }

        document.body.classList.remove('auth-pendiente');
        return perfil;
    }

    root.dm = root.dm || {};
    root.dm.adminLayout = { inicializar: inicializar, ITEMS_MENU: ITEMS_MENU };
})(window);
