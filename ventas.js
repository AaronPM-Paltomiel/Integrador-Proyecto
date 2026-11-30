var productosPOS = [];
var carritoPOS = [];
var pedidosClientes = [];
var graficoVentas = null;
var filtroPedidosActivo = 'todos';
var registrandoVentaPOS = false;

// Control de ventas pendientes para evitar duplicados
var claveVentaPendiente = null;
var firmaVentaPendiente = null;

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

        const items = carritoPOS.map(item => ({
            producto_id: item.producto_id,
            variante_id: item.variante_id,
            cantidad: item.cantidad
        }));

        const total = carritoPOS.reduce(
            (suma, item) => suma + item.subtotal,
            0
        );

        const confirmar = confirm(
            'Registrar la venta de ' +
            dinero(total) +
            ' para ' +
            origen +
            '?'
        );

        if (!confirmar) return;

        registrandoVentaPOS = true;

        if (boton) {
            boton.disabled = true;
        }

        let ventaConfirmada = false;

        try {

            // 1. Verificar que la venta pendiente
            // corresponda al mismo carrito y origen.
            const firmaActual = JSON.stringify({
                origen,
                items
            });

            if (
                claveVentaPendiente &&
                firmaVentaPendiente !== firmaActual
            ) {
                mostrarAviso(
                    'Existe una venta pendiente de confirmación. ' +
                    'Comprueba su estado antes de registrar ' +
                    'una venta diferente.',
                    true
                );
                return;
            }

            // 2. Generar una clave única por venta
            if (!claveVentaPendiente) {

                claveVentaPendiente =
                    (
                        typeof crypto !== 'undefined' &&
                        crypto.randomUUID
                    )
                        ? crypto.randomUUID()
                        : (
                            'pos-' + Date.now() + '-' +
                            Math.random().toString(36).substring(2, 12)
                        );

                firmaVentaPendiente = firmaActual;
            }

            // 3. Registrar venta mediante RPC
            const resultado =
                await window.dm.ventas.registrarVentaPOS(
                    origen,
                    items,
                    claveVentaPendiente
                );

            // 4. Comprobar respuesta de Supabase
            if (
                resultado.error ||
                !resultado.data?.exito
            ) {
                mostrarAviso(
                    'No se pudo confirmar la venta: ' +
                    (
                        resultado.error ||
                        'Respuesta no válida'
                    ) +
                    '. Comprueba el historial antes de reintentar.',
                    true
                );

                // Mantener la clave para evitar duplicados
                return;
            }

            // 5. Venta confirmada
            ventaConfirmada = true;

            carritoPOS = [];

            claveVentaPendiente = null;
            firmaVentaPendiente = null;

            renderizarCarritoPOS();

            mostrarAviso(
                'Venta registrada en Supabase por ' +
                dinero(resultado.data.total)
            );

            // 6. Consultar el rol actual
            const perfilActual =
                await window.dm.auth.obtenerPerfil(true);

            const rolActual = perfilActual?.rol;

            // 7. Solo administrador y supervisor
            // pueden actualizar estadísticas generales.
            if (
                rolActual === 'admin' ||
                rolActual === 'supervisor'
            ) {

                const actualizaciones =
                    await Promise.allSettled([
                        actualizarDashboard(),
                        actualizarHistorial()
                    ]);

                const errores = actualizaciones.filter(
                    resultado =>
                        resultado.status === 'rejected'
                );

                if (errores.length > 0) {
                    console.warn(
                        'Venta confirmada, pero hubo errores ' +
                        'al actualizar la interfaz:',
                        errores
                    );

                    mostrarAviso(
                        'Venta registrada correctamente. ' +
                        'Recarga la página para actualizar ' +
                        'las estadísticas.',
                        true
                    );
                }
            }

            // El cajero no consulta estadísticas
            // administrativas después de registrar la venta.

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
        const { data, error } = await window.dm.supabase.rpc(
            'fn_mis_ventas_cajero'
        );

        if (error) {
            console.error('Error al consultar mis ventas:', error);
            cuerpo.replaceChildren();
            const trErr = crear('tr');
            const tdErr = crear(
                'td',
                '',
                'No se pudieron cargar tus ventas: ' + (error.message || 'Error desconocido')
            );
            tdErr.colSpan = 4;
            tdErr.style.textAlign = 'center';
            tdErr.style.color = '#dc3545';
            trErr.appendChild(tdErr);
            cuerpo.appendChild(trErr);
            return;
        }

        const ventas = Array.isArray(data) ? data : [];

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
            tdVacio.colSpan = 4;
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

            [fVisible, hVisible, orig, tot].forEach(function (texto, idx) {
                const td = crear('td', '', texto);
                if (idx === 3) {
                    td.style.fontWeight = 'bold';
                    td.style.color = '#1a1a2e';
                }
                tr.appendChild(td);
            });

            cuerpo.appendChild(tr);
        });

    } catch (err) {
        console.error('Error inesperado al cargar mis ventas:', err);
        cuerpo.replaceChildren();
        const trErr = crear('tr');
        const tdErr = crear('td', '', 'Error de conexión al cargar mis ventas.');
        tdErr.colSpan = 4;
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

    const filtro =
        obtenerElemento('filtro-fecha-historial')?.value ||
        null;

    const resultado =
        await window.dm.ventas.obtenerHistorial(
            filtro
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

            [
                venta.fecha || '-',
                horaSQL(venta.hora),
                venta.origen || '-',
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
            'No se encontraron ventas para esta fecha.'
        );

        td.colSpan = 6;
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

    obtenerElemento('btn-limpiar-filtro')
        ?.addEventListener(
            'click',
            function () {
                const campo = obtenerElemento(
                    'filtro-fecha-historial'
                );

                if (campo) {
                    campo.value = '';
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
