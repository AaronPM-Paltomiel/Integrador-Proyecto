window.dm = window.dm || {};

window.dm.menu = (function () {

    // Relación entre las categorías estándar y las secciones HTML predefinidas
    const grillas = {
        entradas: 'grilla-entradas',
        platos: 'grilla-platos',
        postres: 'grilla-postres',
        bebidas: 'grilla-bebidas'
    };

    function mostrarMensaje(mensaje) {
        Object.values(grillas).forEach(function (id) {
            const grilla = document.getElementById(id);

            if (grilla) {
                const p = document.createElement('p');
                p.textContent = mensaje;
                grilla.replaceChildren(p);
            }
        });
    }

    // Asegurar que exista una sección en el HTML para categorías dinámicas nuevas
    function asegurarSeccionCategoria(categoria) {
        if (!categoria || !categoria.slug) return null;
        const slug = categoria.slug;

        if (grillas[slug]) {
            return document.getElementById(grillas[slug]);
        }

        const idGrilla = 'grilla-' + slug;
        grillas[slug] = idGrilla;

        const main = document.querySelector('main');
        if (!main) return null;

        const seccion = document.createElement('section');
        seccion.id = slug;
        seccion.className = 'seccion-carta';

        const tituloCat = document.createElement('div');
        tituloCat.className = 'titulo-categoria';

        const etiqueta = document.createElement('span');
        etiqueta.className = 'etiqueta-cat';
        etiqueta.innerHTML = '&#9679; MENU &amp; PRECIOS';

        const h2 = document.createElement('h2');
        h2.textContent = (categoria.nombre || slug).toUpperCase();

        tituloCat.appendChild(etiqueta);
        tituloCat.appendChild(h2);

        const grilla = document.createElement('div');
        grilla.className = 'grilla-platos';
        grilla.id = idGrilla;

        seccion.appendChild(tituloCat);
        seccion.appendChild(grilla);

        main.appendChild(seccion);

        // Agregar enlace dinámico a la barra de categorías si existe
        const navCat = document.querySelector('.nav-categorias');
        if (navCat && !navCat.querySelector('a[href="#' + slug + '"]')) {
            const enlace = document.createElement('a');
            enlace.href = '#' + slug;
            enlace.textContent = categoria.nombre || slug;
            navCat.appendChild(enlace);
        }

        return grilla;
    }

    function crearTarjeta(producto) {
        const tarjeta = document.createElement('div');
        tarjeta.className = 'tarjeta-plato';

        if (!producto.disponible) {
            tarjeta.classList.add('plato-agotado');
            tarjeta.style.opacity = '0.7';
            tarjeta.style.filter = 'grayscale(0.5)';
        }

        const interior = document.createElement('div');
        interior.className = 'tarjeta-interior';

        const imagen = document.createElement('img');
        imagen.src = (producto.imagen && !producto.imagen.startsWith('http') && !producto.imagen.startsWith('/')) ? ('/assets/img/productos/' + producto.imagen) : (producto.imagen || '/assets/img/marca/logo.png');
        imagen.alt = producto.nombre;
        imagen.loading = 'lazy';
        imagen.onerror = function () {
            this.onerror = null;
            this.src = '/assets/img/marca/logo.png';
        };

        const datos = document.createElement('div');
        datos.className = 'tarjeta-datos';

        const nombre = document.createElement('strong');
        nombre.textContent = producto.nombre;

        if (!producto.disponible) {
            const badgeAgotado = document.createElement('span');
            badgeAgotado.className = 'etiqueta-agotado';
            badgeAgotado.textContent = ' AGOTADO';
            badgeAgotado.style.display = 'inline-block';
            badgeAgotado.style.background = '#dc3545';
            badgeAgotado.style.color = '#fff';
            badgeAgotado.style.fontSize = '0.7em';
            badgeAgotado.style.padding = '2px 6px';
            badgeAgotado.style.borderRadius = '4px';
            badgeAgotado.style.marginLeft = '6px';
            nombre.appendChild(badgeAgotado);
        }

        const descripcion = document.createElement('p');
        descripcion.textContent = producto.descripcion || '';

        const precio = document.createElement('span');
        precio.className = 'precio-etiqueta';

        // Mostrar precio base o menor precio de variantes activas
        if (producto.tiene_variantes) {
            const variantes = (producto.variantes_producto || [])
                .filter(v => v.activo === true);

            if (variantes.length > 0) {
                const menorPrecio = Math.min(
                    ...variantes.map(v => Number(v.precio))
                );

                precio.textContent =
                    'Desde S/ ' + menorPrecio.toFixed(2);
            } else {
                precio.textContent =
                    'S/ ' + Number(producto.precio_base).toFixed(2);
            }
        } else {
            precio.textContent =
                'S/ ' + Number(producto.precio_base).toFixed(2);
        }

        datos.appendChild(nombre);
        datos.appendChild(descripcion);
        datos.appendChild(precio);

        interior.appendChild(imagen);
        interior.appendChild(datos);

        tarjeta.appendChild(interior);

        return tarjeta;
    }

    async function cargarCarta() {
        mostrarMensaje('Cargando carta...');

        const resultado = await window.dm.productos.obtenerCarta();

        if (resultado.error) {
            console.error('Error al cargar carta:', resultado.error);
            mostrarMensaje('No se pudo cargar la carta. Intenta actualizar la página.');
            return;
        }

        // Limpiar las secciones existentes
        Object.values(grillas).forEach(function (id) {
            const grilla = document.getElementById(id);
            if (grilla) grilla.replaceChildren();
        });

        const productos = resultado.data || [];

        productos.forEach(function (producto) {
            const categoria = producto.categorias;
            if (!categoria) return;

            let grilla = null;
            const slug = categoria.slug;

            if (grillas[slug]) {
                grilla = document.getElementById(grillas[slug]);
            } else {
                grilla = asegurarSeccionCategoria(categoria);
            }

            if (grilla) {
                grilla.appendChild(crearTarjeta(producto));
            }
        });

        // Mensaje para categorías sin productos disponibles
        Object.values(grillas).forEach(function (id) {
            const grilla = document.getElementById(id);

            if (grilla && !grilla.children.length) {
                const mensaje = document.createElement('p');
                mensaje.style.color = '#888';
                mensaje.style.padding = '10px';
                mensaje.textContent = 'No hay productos disponibles en esta categoría.';
                grilla.appendChild(mensaje);
            }
        });
    }

    document.addEventListener('DOMContentLoaded', cargarCarta);

    return {
        cargarCarta
    };

})();
