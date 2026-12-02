window.dm = window.dm || {};

window.dm.adminCarta = (function () {

    let productos = [];
    let categorias = [];
    let guardando = false;
    let pestanaActiva = 'productos';

    // Estado del producto en edición
    let productoEditando = null;
    let archivoFotoSeleccionado = null;
    let urlFotoTemporal = null;

    // Estado de la variante en edición dentro del producto
    let varianteEditandoId = null;

    function el(id) {
        return document.getElementById(id);
    }

    // 1. GESTIÓN DE MENSAJES Y NOTIFICACIONES

    function mostrarMensaje(texto, esError = false) {
        const aviso = el('mensaje-admin-carta');
        if (!aviso) return;

        aviso.textContent = texto;
        aviso.className = 'mensaje-aviso visible ' + (esError ? 'error' : 'exito');

        aviso.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

        if (!esError) {
            setTimeout(function () {
                aviso.classList.remove('visible');
            }, 6000);
        }
    }

    function ocultarMensaje() {
        const aviso = el('mensaje-admin-carta');
        if (aviso) aviso.classList.remove('visible');
    }

    // 2. CAMBIO DE PESTAÑAS (PRODUCTOS / CATEGORÍAS)

    function cambiarPestana(nombre) {
        pestanaActiva = nombre;
        ocultarMensaje();

        const tabProd = el('tab-btn-productos');
        const tabCat = el('tab-btn-categorias');
        const panelProd = el('panel-productos');
        const panelCat = el('panel-categorias');

        if (nombre === 'productos') {
            tabProd.classList.add('activo');
            tabCat.classList.remove('activo');
            panelProd.classList.add('activo');
            panelCat.classList.remove('activo');
        } else {
            tabCat.classList.add('activo');
            tabProd.classList.remove('activo');
            panelCat.classList.add('activo');
            panelProd.classList.remove('activo');
        }
    }

    // 3. CARGA DE DATOS DESDE SUPABASE

    async function cargarDatos() {
        const [respCategorias, respProductos] = await Promise.all([
            window.dm.productos.obtenerCategoriasAdmin(),
            window.dm.productos.obtenerTodosAdmin()
        ]);

        if (respCategorias.error || respProductos.error) {
            mostrarMensaje(
                respCategorias.error || respProductos.error,
                true
            );
            return false;
        }

        categorias = respCategorias.data || [];
        productos = respProductos.data || [];

        poblarSelectoresCategorias();
        renderizarTablaProductos();
        renderizarTablaCategorias();

        return true;
    }

    function poblarSelectoresCategorias() {
        const selectForm = el('admin-categoria');
        const selectFiltro = el('filtro-categoria-producto');

        const catSeleccionada = selectForm.value;
        const filtroSeleccionado = selectFiltro.value;

        // Limpiar select del formulario
        selectForm.replaceChildren();
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '-- Seleccionar Categoría --';
        selectForm.appendChild(placeholder);

        // Limpiar select de filtro
        selectFiltro.replaceChildren();
        const optTodos = document.createElement('option');
        optTodos.value = '';
        optTodos.textContent = 'Todas las categorías';
        selectFiltro.appendChild(optTodos);

        categorias.forEach(function (cat) {
            // Opción en formulario
            const opt = document.createElement('option');
            opt.value = cat.id;
            opt.textContent = cat.nombre + (cat.activo ? '' : ' (Inactiva)');
            selectForm.appendChild(opt);

            // Opción en filtro
            const optF = document.createElement('option');
            optF.value = cat.id;
            optF.textContent = cat.nombre;
            selectFiltro.appendChild(optF);
        });

        if (catSeleccionada) selectForm.value = catSeleccionada;
        if (filtroSeleccionado) selectFiltro.value = filtroSeleccionado;
    }

    // 4. RENDERIZADO DE TABLA DE PRODUCTOS

    function filtrarProductos() {
        const busqueda = (el('filtro-busqueda-producto').value || '').toLowerCase().trim();
        const catFiltro = el('filtro-categoria-producto').value;
        const estadoFiltro = el('filtro-estado-producto').value;

        return productos.filter(function (p) {
            // Filtro por texto
            if (busqueda) {
                const nombre = (p.nombre || '').toLowerCase();
                const desc = (p.descripcion || '').toLowerCase();
                if (!nombre.includes(busqueda) && !desc.includes(busqueda)) {
                    return false;
                }
            }

            // Filtro por categoría
            if (catFiltro && p.categoria_id !== catFiltro) {
                return false;
            }

            // Filtro por estado
            if (estadoFiltro === 'disponibles' && !p.disponible) return false;
            if (estadoFiltro === 'agotados' && p.disponible) return false;
            if (estadoFiltro === 'inactivos' && p.activo) return false;

            return true;
        });
    }

    function renderizarTablaProductos() {
        const cuerpo = el('cuerpo-tabla');
        cuerpo.replaceChildren();

        const listaFiltrada = filtrarProductos();
        el('contador-productos-total').textContent =
            'Mostrando ' + listaFiltrada.length + ' de ' + productos.length + ' platos';

        if (listaFiltrada.length === 0) {
            const trVacio = document.createElement('tr');
            const tdVacio = document.createElement('td');
            tdVacio.colSpan = 7;
            tdVacio.style.textAlign = 'center';
            tdVacio.style.padding = '30px';
            tdVacio.style.color = '#6c757d';
            tdVacio.textContent = 'No se encontraron platos con los filtros aplicados.';
            trVacio.appendChild(tdVacio);
            cuerpo.appendChild(trVacio);
            return;
        }

        listaFiltrada.forEach(function (producto) {
            const fila = document.createElement('tr');

            // 1. Foto
            const tdFoto = document.createElement('td');
            const img = document.createElement('img');
            img.className = 'miniatura-tabla';
            img.src = (producto.imagen && !producto.imagen.startsWith('http') && !producto.imagen.startsWith('/')) ? ('/assets/img/productos/' + producto.imagen) : (producto.imagen || '/assets/img/marca/logo.png');
            img.alt = producto.nombre;
            img.loading = 'lazy';
            img.onerror = function () {
                this.onerror = null;
                this.src = '/assets/img/marca/logo.png';
            };
            tdFoto.appendChild(img);

            // 2. Nombre y Detalle
            const tdNombre = document.createElement('td');
            const strong = document.createElement('strong');
            strong.textContent = producto.nombre;
            tdNombre.appendChild(strong);

            if (producto.tiene_variantes) {
                const badgeVar = document.createElement('span');
                badgeVar.className = 'badge badge-variantes';
                const cantVar = (producto.variantes_producto || []).length;
                badgeVar.textContent = '★ ' + cantVar + ' variante(s)';
                tdNombre.appendChild(badgeVar);
            }

            if (producto.descripcion) {
                const pDesc = document.createElement('div');
                pDesc.style.fontSize = '0.78rem';
                pDesc.style.color = '#6c757d';
                pDesc.style.marginTop = '2px';
                pDesc.textContent = producto.descripcion.length > 70
                    ? producto.descripcion.substring(0, 70) + '...'
                    : producto.descripcion;
                tdNombre.appendChild(pDesc);
            }

            // 3. Categoría
            const tdCat = document.createElement('td');
            tdCat.textContent = producto.categorias?.nombre || '-';

            // 4. Precio
            const tdPrecio = document.createElement('td');
            tdPrecio.style.fontWeight = '700';
            tdPrecio.textContent = 'S/ ' + Number(producto.precio_base || 0).toFixed(2);

            // 5. Disponibilidad (Venta hoy)
            const tdDisp = document.createElement('td');
            const btnDisp = document.createElement('button');
            btnDisp.type = 'button';
            btnDisp.className = 'badge ' + (producto.disponible ? 'badge-disponible' : 'badge-agotado');
            btnDisp.style.cursor = 'pointer';
            btnDisp.style.border = 'none';
            btnDisp.textContent = producto.disponible ? '✓ Disponible' : '✕ Agotado';
            btnDisp.title = 'Haz clic para cambiar disponibilidad';
            btnDisp.addEventListener('click', function () {
                toggleDisponibilidad(producto);
            });
            tdDisp.appendChild(btnDisp);

            // 6. Estado Carta (Activo / Inactivo)
            const tdActivo = document.createElement('td');
            const btnActivo = document.createElement('button');
            btnActivo.type = 'button';
            btnActivo.className = 'badge ' + (producto.activo ? 'badge-activo' : 'badge-inactivo');
            btnActivo.style.cursor = 'pointer';
            btnActivo.style.border = 'none';
            btnActivo.textContent = producto.activo ? 'Activo' : 'Inactivo';
            btnActivo.title = 'Haz clic para cambiar estado en la carta';
            btnActivo.addEventListener('click', function () {
                toggleEstadoActivo(producto);
            });
            tdActivo.appendChild(btnActivo);

            // 7. Acciones
            const tdAcciones = document.createElement('td');
            tdAcciones.style.textAlign = 'right';

            const btnEditar = document.createElement('button');
            btnEditar.type = 'button';
            btnEditar.className = 'btn-accion btn-editar';
            btnEditar.textContent = 'Editar';
            btnEditar.addEventListener('click', function () {
                editarPlato(producto.id);
            });
            tdAcciones.appendChild(btnEditar);

            fila.append(tdFoto, tdNombre, tdCat, tdPrecio, tdDisp, tdActivo, tdAcciones);
            cuerpo.appendChild(fila);
        });
    }

    // 5. GESTIÓN DEL FORMULARIO DE PRODUCTO

    function limpiarFormularioProducto() {
        productoEditando = null;
        archivoFotoSeleccionado = null;
        if (urlFotoTemporal) {
            URL.revokeObjectURL(urlFotoTemporal);
            urlFotoTemporal = null;
        }

        el('admin-indice').value = '';
        el('admin-imagen-actual').value = '';
        el('admin-nombre').value = '';
        el('admin-precio').value = '';
        el('admin-descripcion').value = '';
        el('admin-disponible').checked = true;
        el('admin-activo').checked = true;
        el('admin-tiene-variantes').checked = false;

        if (categorias.length > 0) {
            el('admin-categoria').value = categorias[0].id;
        } else {
            el('admin-categoria').value = '';
        }

        // Restablecer fotografía
        el('radio-foto-archivo').checked = true;
        cambiarModoFoto('archivo');
        el('admin-archivo-foto').value = '';
        el('admin-url-foto').value = '';
        el('admin-foto-preview').src = '/assets/img/marca/logo.png';
        el('preview-nombre-archivo').textContent = 'Sin foto seleccionada';
        el('preview-estado-foto').textContent = 'Muestra la imagen predeterminada.';
        el('btn-deshacer-foto').style.display = 'none';

        // Ocultar sección de variantes
        el('seccion-variantes-admin').classList.remove('visible');
        renderizarTablaVariantes([]);
        limpiarFormVariante();

        el('titulo-formulario').textContent = 'Agregar Plato Nuevo';
        el('boton-guardar').textContent = 'Guardar Plato';
    }

    function editarPlato(id) {
        const prod = productos.find(p => p.id === id);
        if (!prod) return;

        productoEditando = prod;
        archivoFotoSeleccionado = null;
        if (urlFotoTemporal) {
            URL.revokeObjectURL(urlFotoTemporal);
            urlFotoTemporal = null;
        }

        el('admin-indice').value = prod.id;
        el('admin-nombre').value = prod.nombre;
        el('admin-precio').value = prod.precio_base;
        el('admin-categoria').value = prod.categoria_id;
        el('admin-descripcion').value = prod.descripcion || '';
        el('admin-disponible').checked = prod.disponible !== false;
        el('admin-activo').checked = prod.activo !== false;
        el('admin-tiene-variantes').checked = Boolean(prod.tiene_variantes);

        // Cargar imagen actual
        const imgActual = prod.imagen || '';
        el('admin-imagen-actual').value = imgActual;
        el('admin-foto-preview').src = imgActual || '/assets/img/marca/logo.png';
        el('admin-foto-preview').onerror = function () {
            this.onerror = null;
            this.src = '/assets/img/marca/logo.png';
        };

        if (imgActual.startsWith('http://') || imgActual.startsWith('https://')) {
            if (imgActual.includes('/storage/v1/object/public/productos/')) {
                // Es de Supabase Storage
                el('radio-foto-archivo').checked = true;
                cambiarModoFoto('archivo');
                el('preview-nombre-archivo').textContent = 'Foto alojada en Supabase Storage';
                el('preview-estado-foto').textContent = 'Puedes subir un archivo nuevo para reemplazarla.';
            } else {
                // Es URL externa
                el('radio-foto-url').checked = true;
                cambiarModoFoto('url');
                el('admin-url-foto').value = imgActual;
                el('preview-nombre-archivo').textContent = 'URL externa configurada';
                el('preview-estado-foto').textContent = imgActual;
            }
        } else if (imgActual) {
            // Es archivo local de raíz o carpeta img
            el('radio-foto-archivo').checked = true;
            cambiarModoFoto('archivo');
            el('preview-nombre-archivo').textContent = imgActual;
            el('preview-estado-foto').textContent = 'Fotografía local existente.';
        } else {
            el('preview-nombre-archivo').textContent = 'Sin foto asignada';
            el('preview-estado-foto').textContent = 'Muestra la imagen predeterminada.';
        }

        el('btn-deshacer-foto').style.display = 'none';

        // Variantes
        if (prod.tiene_variantes) {
            el('seccion-variantes-admin').classList.add('visible');
            renderizarTablaVariantes(prod.variantes_producto || []);
        } else {
            el('seccion-variantes-admin').classList.remove('visible');
            renderizarTablaVariantes([]);
        }
        limpiarFormVariante();

        el('titulo-formulario').textContent = 'Editar Plato: ' + prod.nombre;
        el('boton-guardar').textContent = 'Actualizar Plato';

        el('admin-formulario').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    // Cambiar entre modo archivo (Storage) y modo URL externa
    function cambiarModoFoto(modo) {
        if (modo === 'archivo') {
            el('caja-foto-archivo').style.display = 'flex';
            el('caja-foto-url').style.display = 'none';
        } else {
            el('caja-foto-archivo').style.display = 'none';
            el('caja-foto-url').style.display = 'flex';
        }
    }

    // Manejar selección de archivo de imagen desde el dispositivo
    function manejarSeleccionArchivo(evento) {
        const archivo = evento.target.files && evento.target.files[0];
        if (!archivo) return;

        const validacion = window.dm.productos.validarArchivoImagen(archivo);
        if (!validacion.valido) {
            mostrarMensaje(validacion.error, true);
            evento.target.value = '';
            return;
        }

        archivoFotoSeleccionado = archivo;

        if (urlFotoTemporal) {
            URL.revokeObjectURL(urlFotoTemporal);
        }
        urlFotoTemporal = URL.createObjectURL(archivo);

        el('admin-foto-preview').src = urlFotoTemporal;
        el('preview-nombre-archivo').textContent = archivo.name;
        el('preview-estado-foto').textContent =
            'Listo para subir (' + (archivo.size / 1024).toFixed(0) + ' KB)';
        el('btn-deshacer-foto').style.display = 'inline-block';
    }

    // Manejar ingreso manual de URL externa
    function manejarInputUrlFoto(evento) {
        const url = evento.target.value.trim();
        if (url) {
            el('admin-foto-preview').src = url;
            el('preview-nombre-archivo').textContent = 'URL externa ingresada';
            el('preview-estado-foto').textContent = url;
            el('btn-deshacer-foto').style.display = 'inline-block';
        } else {
            deshacerCambioFoto();
        }
    }

    function deshacerCambioFoto() {
        archivoFotoSeleccionado = null;
        if (urlFotoTemporal) {
            URL.revokeObjectURL(urlFotoTemporal);
            urlFotoTemporal = null;
        }

        el('admin-archivo-foto').value = '';
        el('admin-url-foto').value = '';

        const fotoAnterior = el('admin-imagen-actual').value || '';
        el('admin-foto-preview').src = fotoAnterior || '/assets/img/marca/logo.png';

        if (fotoAnterior) {
            el('preview-nombre-archivo').textContent = fotoAnterior.split('/').pop() || fotoAnterior;
            el('preview-estado-foto').textContent = 'Fotografía previa restaurada.';
        } else {
            el('preview-nombre-archivo').textContent = 'Sin foto asignada';
            el('preview-estado-foto').textContent = 'Muestra el logo predeterminado.';
        }

        el('btn-deshacer-foto').style.display = 'none';
    }

    // Guardar plato en Supabase PostgreSQL
    async function guardarPlato() {
        if (guardando) return;

        const id = el('admin-indice').value;
        const nombre = el('admin-nombre').value.trim();
        const precioBase = parseFloat(el('admin-precio').value);
        const categoriaId = el('admin-categoria').value;
        const descripcion = el('admin-descripcion').value.trim();
        const disponible = el('admin-disponible').checked;
        const activo = el('admin-activo').checked;
        const tieneVariantes = el('admin-tiene-variantes').checked;

        // Validaciones en cliente
        if (!nombre) {
            mostrarMensaje('El nombre del plato es obligatorio.', true);
            el('admin-nombre').focus();
            return;
        }

        if (isNaN(precioBase) || precioBase < 0) {
            mostrarMensaje('Ingresa un precio base numérico válido (mayor o igual a cero).', true);
            el('admin-precio').focus();
            return;
        }

        if (!categoriaId) {
            mostrarMensaje('Selecciona una categoría válida.', true);
            el('admin-categoria').focus();
            return;
        }

        if (!descripcion) {
            mostrarMensaje('La descripción del plato es obligatoria.', true);
            el('admin-descripcion').focus();
            return;
        }

        guardando = true;
        el('boton-guardar').disabled = true;
        el('boton-guardar').textContent = 'Guardando...';

        const fotoAnterior = el('admin-imagen-actual').value || null;
        let fotoFinal = fotoAnterior;
        let nuevaFotoSubidaPath = null;

        try {
            // A. Subir fotografía si se seleccionó archivo local
            const modoArchivo = el('radio-foto-archivo').checked;

            if (modoArchivo && archivoFotoSeleccionado) {
                el('indicador-subiendo-foto').classList.add('activo');

                const subida = await window.dm.productos.subirFotografia(archivoFotoSeleccionado);

                el('indicador-subiendo-foto').classList.remove('activo');

                if (subida.error) {
                    mostrarMensaje(subida.error, true);
                    guardando = false;
                    el('boton-guardar').disabled = false;
                    el('boton-guardar').textContent = id ? 'Actualizar Plato' : 'Guardar Plato';
                    return;
                }

                fotoFinal = subida.data.publicUrl;
                nuevaFotoSubidaPath = subida.data.ruta;

            } else if (!modoArchivo) {
                const urlExterna = el('admin-url-foto').value.trim();
                if (urlExterna) {
                    if (!urlExterna.startsWith('https://') && !urlExterna.startsWith('http://')) {
                        mostrarMensaje('La URL externa de la imagen debe comenzar con https://', true);
                        guardando = false;
                        el('boton-guardar').disabled = false;
                        el('boton-guardar').textContent = id ? 'Actualizar Plato' : 'Guardar Plato';
                        return;
                    }
                    fotoFinal = urlExterna;
                }
            }

            // B. Guardar datos del producto en PostgreSQL
            const payloadProducto = {
                categoria_id: categoriaId,
                nombre: nombre,
                precio_base: precioBase,
                descripcion: descripcion,
                imagen: fotoFinal,
                disponible: disponible,
                activo: activo,
                tiene_variantes: tieneVariantes
            };

            if (id) {
                payloadProducto.id = id;
            }

            const resultado = await window.dm.productos.guardarProducto(payloadProducto);

            if (resultado.error) {
                // Si la subida a Storage tuvo éxito pero falló la BD, intentar limpiar el archivo subido
                if (nuevaFotoSubidaPath) {
                    await window.dm.productos.eliminarFotografiaStorage(fotoFinal);
                }
                mostrarMensaje(resultado.error, true);
                return;
            }

            // C. Si se reemplazó una foto de Storage anterior, limpiarla de forma segura
            if (fotoAnterior && fotoFinal !== fotoAnterior && fotoAnterior.includes('/storage/v1/object/public/productos/')) {
                await window.dm.productos.eliminarFotografiaStorage(fotoAnterior);
            }

            mostrarMensaje('Plato guardado con éxito en Supabase.');

            // Si es producto nuevo con variantes, permitir agregar variantes de inmediato
            const productoGuardado = resultado.data;

            await cargarDatos();

            if (!id && tieneVariantes && productoGuardado) {
                editarPlato(productoGuardado.id);
                mostrarMensaje('Producto creado. Ahora puedes agregarle sus presentaciones / variantes.');
            } else {
                limpiarFormularioProducto();
            }

        } catch (error) {
            console.error('Error al guardar plato:', error);
            mostrarMensaje('Ocurrió un error inesperado al guardar el plato: ' + error.message, true);

        } finally {
            guardando = false;
            el('boton-guardar').disabled = false;
            el('boton-guardar').textContent = el('admin-indice').value ? 'Actualizar Plato' : 'Guardar Plato';
            el('indicador-subiendo-foto').classList.remove('activo');
        }
    }

    // Toggle rápido de disponibilidad (Agotado / Disponible)
    async function toggleDisponibilidad(producto) {
        if (guardando) return;

        const nuevoEstado = !producto.disponible;
        const accion = nuevoEstado ? 'marcar como DISPONIBLE' : 'marcar como AGOTADO';

        if (!confirm('¿Deseas ' + accion + ' el plato "' + producto.nombre + '"?')) {
            return;
        }

        guardando = true;
        try {
            const resp = await window.dm.productos.cambiarDisponibilidad(producto.id, nuevoEstado);
            if (resp.error) {
                mostrarMensaje(resp.error, true);
                return;
            }

            await cargarDatos();
            mostrarMensaje('Disponibilidad de "' + producto.nombre + '" actualizada.');

        } catch (e) {
            mostrarMensaje('No se pudo actualizar la disponibilidad: ' + e.message, true);
        } finally {
            guardando = false;
        }
    }

    // Toggle rápido de estado activo en la carta
    async function toggleEstadoActivo(producto) {
        if (guardando) return;

        const nuevoEstado = !producto.activo;
        const accion = nuevoEstado ? 'ACTIVAR en la carta' : 'DESACTIVAR de la carta';

        if (!confirm('¿Deseas ' + accion + ' "' + producto.nombre + '"? Preservará su historial comercial.')) {
            return;
        }

        guardando = true;
        try {
            const resp = await window.dm.productos.cambiarEstadoActivo(producto.id, nuevoEstado);
            if (resp.error) {
                mostrarMensaje(resp.error, true);
                return;
            }

            await cargarDatos();
            mostrarMensaje('Estado de "' + producto.nombre + '" en la carta actualizado.');

        } catch (e) {
            mostrarMensaje('No se pudo actualizar el estado: ' + e.message, true);
        } finally {
            guardando = false;
        }
    }

    // 6. GESTIÓN DE VARIANTES DE UN PRODUCTO

    function renderizarTablaVariantes(variantes) {
        const cuerpo = el('cuerpo-tabla-variantes');
        cuerpo.replaceChildren();

        if (!variantes || variantes.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 5;
            td.style.textAlign = 'center';
            td.style.color = '#888';
            td.textContent = 'Este producto aún no tiene variantes registradas.';
            tr.appendChild(td);
            cuerpo.appendChild(tr);
            return;
        }

        variantes.forEach(function (v) {
            const tr = document.createElement('tr');

            const tdNom = document.createElement('td');
            tdNom.textContent = v.nombre;

            const tdVal = document.createElement('td');
            tdVal.textContent = v.valor;

            const tdPre = document.createElement('td');
            tdPre.textContent = 'S/ ' + Number(v.precio || 0).toFixed(2);
            tdPre.style.fontWeight = '700';

            const tdEst = document.createElement('td');
            const badge = document.createElement('span');
            badge.className = 'badge ' + (v.activo ? 'badge-disponible' : 'badge-inactivo');
            badge.textContent = v.activo ? 'Activa' : 'Inactiva';
            tdEst.appendChild(badge);

            const tdAcc = document.createElement('td');

            // Botón editar variante
            const btnEd = document.createElement('button');
            btnEd.type = 'button';
            btnEd.className = 'btn-accion btn-editar';
            btnEd.textContent = '✎';
            btnEd.title = 'Editar variante';
            btnEd.addEventListener('click', function () {
                cargarVarianteEnForm(v);
            });
            tdAcc.appendChild(btnEd);

            // Botón toggle activo
            const btnTog = document.createElement('button');
            btnTog.type = 'button';
            btnTog.className = 'btn-accion btn-toggle-disp';
            btnTog.textContent = v.activo ? 'Desactivar' : 'Activar';
            btnTog.addEventListener('click', function () {
                toggleEstadoVariante(v);
            });
            tdAcc.appendChild(btnTog);

            // Botón eliminar variante
            const btnEl = document.createElement('button');
            btnEl.type = 'button';
            btnEl.className = 'btn-accion btn-eliminar';
            btnEl.textContent = '✕';
            btnEl.title = 'Eliminar variante';
            btnEl.addEventListener('click', function () {
                eliminarVariante(v);
            });
            tdAcc.appendChild(btnEl);

            tr.append(tdNom, tdVal, tdPre, tdEst, tdAcc);
            cuerpo.appendChild(tr);
        });
    }

    function limpiarFormVariante() {
        varianteEditandoId = null;
        el('var-nombre').value = '';
        el('var-valor').value = '';
        el('var-precio').value = '';
        el('var-orden').value = '1';
        el('btn-guardar-variante').textContent = '+ Agregar';
    }

    function cargarVarianteEnForm(v) {
        varianteEditandoId = v.id;
        el('var-nombre').value = v.nombre;
        el('var-valor').value = v.valor;
        el('var-precio').value = v.precio;
        el('var-orden').value = v.orden || 1;
        el('btn-guardar-variante').textContent = 'Guardar';
    }

    async function guardarVariante() {
        if (!productoEditando || !productoEditando.id) {
            mostrarMensaje('Primero debes guardar el plato antes de agregarle variantes.', true);
            return;
        }

        const nombre = el('var-nombre').value.trim();
        const valor = el('var-valor').value.trim();
        const precio = parseFloat(el('var-precio').value);
        const orden = parseInt(el('var-orden').value, 10) || 1;

        if (!nombre) {
            mostrarMensaje('Ingresa el nombre de la variante (ej. 1/4 de Pollo).', true);
            return;
        }

        if (!valor) {
            mostrarMensaje('Ingresa un valor corto identificador para la variante (ej. 1/4).', true);
            return;
        }

        if (isNaN(precio) || precio < 0) {
            mostrarMensaje('Ingresa un precio válido para la variante.', true);
            return;
        }

        const payload = {
            producto_id: productoEditando.id,
            nombre: nombre,
            valor: valor,
            precio: precio,
            orden: orden,
            activo: true
        };

        if (varianteEditandoId) {
            payload.id = varianteEditandoId;
        }

        const resp = await window.dm.productos.guardarVariante(payload);
        if (resp.error) {
            mostrarMensaje(resp.error, true);
            return;
        }

        limpiarFormVariante();
        mostrarMensaje('Variante guardada con éxito.');

        // Recargar datos y volver a abrir variantes del producto
        await cargarDatos();
        const prodActualizado = productos.find(p => p.id === productoEditando.id);
        if (prodActualizado) {
            productoEditando = prodActualizado;
            renderizarTablaVariantes(prodActualizado.variantes_producto || []);
        }
    }

    async function toggleEstadoVariante(variante) {
        const nuevoEstado = !variante.activo;
        const resp = await window.dm.productos.cambiarEstadoVariante(variante.id, nuevoEstado);
        if (resp.error) {
            mostrarMensaje(resp.error, true);
            return;
        }

        await cargarDatos();
        const prodActualizado = productos.find(p => p.id === productoEditando.id);
        if (prodActualizado) {
            productoEditando = prodActualizado;
            renderizarTablaVariantes(prodActualizado.variantes_producto || []);
        }
    }

    async function eliminarVariante(variante) {
        if (!confirm('¿Deseas eliminar la variante "' + variante.nombre + '"?')) {
            return;
        }

        const resp = await window.dm.productos.eliminarVariante(variante.id, productoEditando.id);
        if (resp.error) {
            mostrarMensaje(resp.error, true);
            return;
        }

        mostrarMensaje('Variante eliminada.');
        await cargarDatos();
        const prodActualizado = productos.find(p => p.id === productoEditando.id);
        if (prodActualizado) {
            productoEditando = prodActualizado;
            renderizarTablaVariantes(prodActualizado.variantes_producto || []);
        }
    }

    // 7. GESTIÓN DE CATEGORÍAS

    function renderizarTablaCategorias() {
        const cuerpo = el('cuerpo-tabla-categorias');
        cuerpo.replaceChildren();

        if (categorias.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 6;
            td.style.textAlign = 'center';
            td.style.padding = '25px';
            td.textContent = 'No hay categorías registradas.';
            tr.appendChild(td);
            cuerpo.appendChild(tr);
            return;
        }

        categorias.forEach(function (cat) {
            const tr = document.createElement('tr');

            const tdNom = document.createElement('td');
            tdNom.innerHTML = '<strong>' + cat.nombre + '</strong>';

            const tdSlug = document.createElement('td');
            tdSlug.style.fontFamily = 'monospace';
            tdSlug.textContent = cat.slug;

            const tdOrd = document.createElement('td');
            tdOrd.textContent = cat.orden;

            const tdTot = document.createElement('td');
            tdTot.textContent = (cat.total_productos || 0) + ' plato(s)';

            const tdEst = document.createElement('td');
            const badge = document.createElement('span');
            badge.className = 'badge ' + (cat.activo ? 'badge-disponible' : 'badge-inactivo');
            badge.textContent = cat.activo ? 'Activa' : 'Inactiva';
            tdEst.appendChild(badge);

            const tdAcc = document.createElement('td');
            tdAcc.style.textAlign = 'right';

            // Editar
            const btnEd = document.createElement('button');
            btnEd.type = 'button';
            btnEd.className = 'btn-accion btn-editar';
            btnEd.textContent = 'Editar';
            btnEd.addEventListener('click', function () {
                editarCategoria(cat);
            });
            tdAcc.appendChild(btnEd);

            // Activar / Desactivar
            const btnTog = document.createElement('button');
            btnTog.type = 'button';
            btnTog.className = 'btn-accion ' + (cat.activo ? 'btn-toggle-disp' : 'btn-toggle-activo');
            btnTog.textContent = cat.activo ? 'Desactivar' : 'Activar';
            btnTog.addEventListener('click', function () {
                toggleEstadoCategoria(cat);
            });
            tdAcc.appendChild(btnTog);

            // Eliminar (solo si no tiene productos)
            const btnEl = document.createElement('button');
            btnEl.type = 'button';
            btnEl.className = 'btn-accion btn-eliminar';
            btnEl.textContent = 'Eliminar';
            btnEl.addEventListener('click', function () {
                eliminarCategoria(cat);
            });
            tdAcc.appendChild(btnEl);

            tr.append(tdNom, tdSlug, tdOrd, tdTot, tdEst, tdAcc);
            cuerpo.appendChild(tr);
        });
    }

    function limpiarFormularioCategoria() {
        el('cat-indice').value = '';
        el('cat-nombre').value = '';
        el('cat-slug').value = '';
        el('cat-orden').value = '1';
        el('cat-activo').checked = true;
        el('titulo-form-categoria').textContent = 'Agregar Nueva Categoría';
        el('cat-btn-guardar').textContent = 'Guardar Categoría';
    }

    function editarCategoria(cat) {
        el('cat-indice').value = cat.id;
        el('cat-nombre').value = cat.nombre;
        el('cat-slug').value = cat.slug;
        el('cat-orden').value = cat.orden || 1;
        el('cat-activo').checked = cat.activo !== false;

        el('titulo-form-categoria').textContent = 'Editar Categoría: ' + cat.nombre;
        el('cat-btn-guardar').textContent = 'Actualizar Categoría';

        cambiarPestana('categorias');
        el('panel-categorias').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    async function guardarCategoria() {
        const id = el('cat-indice').value;
        const nombre = el('cat-nombre').value.trim();
        const slug = el('cat-slug').value.trim();
        const orden = parseInt(el('cat-orden').value, 10) || 1;
        const activo = el('cat-activo').checked;

        if (!nombre) {
            mostrarMensaje('El nombre de la categoría es obligatorio.', true);
            el('cat-nombre').focus();
            return;
        }

        const payload = {
            nombre: nombre,
            slug: slug,
            orden: orden,
            activo: activo
        };

        if (id) payload.id = id;

        el('cat-btn-guardar').disabled = true;
        try {
            const resp = await window.dm.productos.guardarCategoria(payload);
            if (resp.error) {
                mostrarMensaje(resp.error, true);
                return;
            }

            mostrarMensaje('Categoría guardada con éxito.');
            limpiarFormularioCategoria();
            await cargarDatos();

        } catch (e) {
            mostrarMensaje('No se pudo guardar la categoría: ' + e.message, true);
        } finally {
            el('cat-btn-guardar').disabled = false;
        }
    }

    async function toggleEstadoCategoria(cat) {
        const nuevoEstado = !cat.activo;
        const accion = nuevoEstado ? 'ACTIVAR' : 'DESACTIVAR';

        if (!confirm('¿Deseas ' + accion + ' la categoría "' + cat.nombre + '"?')) {
            return;
        }

        try {
            const resp = await window.dm.productos.cambiarEstadoCategoria(cat.id, nuevoEstado);
            if (resp.error) {
                mostrarMensaje(resp.error, true);
                return;
            }

            mostrarMensaje('Estado de la categoría actualizado.');
            await cargarDatos();

        } catch (e) {
            mostrarMensaje('No se pudo actualizar la categoría: ' + e.message, true);
        }
    }

    async function eliminarCategoria(cat) {
        if (!confirm('¿Deseas eliminar la categoría "' + cat.nombre + '"? Solo será posible si no tiene productos asociados.')) {
            return;
        }

        try {
            const resp = await window.dm.productos.eliminarCategoria(cat.id);
            if (resp.error) {
                mostrarMensaje(resp.error, true);
                return;
            }

            mostrarMensaje('Categoría eliminada.');
            await cargarDatos();

        } catch (e) {
            mostrarMensaje('No se pudo eliminar la categoría: ' + e.message, true);
        }
    }

    // 8. INICIALIZACIÓN Y EVENT LISTENERS

    async function iniciar() {
        if (!window.dm.auth || !window.dm.productos) {
            console.error('Dependencias auth o productos no encontradas.');
            return;
        }

        const esAdmin = await window.dm.auth.protegerPagina('admin');
        if (!esAdmin) return;

        // Quitar pantalla de carga
        document.body.classList.remove('auth-pendiente');

        // Asignar listeners formulario de plato
        el('boton-guardar').addEventListener('click', guardarPlato);
        el('boton-cancelar').addEventListener('click', limpiarFormularioProducto);

        // Control de selector de modo foto
        el('radio-foto-archivo').addEventListener('change', function () {
            cambiarModoFoto('archivo');
        });
        el('radio-foto-url').addEventListener('change', function () {
            cambiarModoFoto('url');
        });

        // Input de archivo local
        el('admin-archivo-foto').addEventListener('change', manejarSeleccionArchivo);

        // Input de URL externa
        el('admin-url-foto').addEventListener('input', manejarInputUrlFoto);

        // Botón deshacer foto
        el('btn-deshacer-foto').addEventListener('click', deshacerCambioFoto);

        // Checkbox de variantes: muestra/oculta panel
        el('admin-tiene-variantes').addEventListener('change', function () {
            if (this.checked) {
                el('seccion-variantes-admin').classList.add('visible');
            } else {
                if (productoEditando && productoEditando.variantes_producto?.length > 0) {
                    if (!confirm('El producto tiene variantes registradas. Si desmarcas esta opción se mantendrán pero no se exigirán al cliente.')) {
                        this.checked = true;
                        return;
                    }
                }
                el('seccion-variantes-admin').classList.remove('visible');
            }
        });

        // Formulario de variantes
        el('btn-guardar-variante').addEventListener('click', guardarVariante);

        // Filtros de tabla de productos
        el('filtro-busqueda-producto').addEventListener('input', renderizarTablaProductos);
        el('filtro-categoria-producto').addEventListener('change', renderizarTablaProductos);
        el('filtro-estado-producto').addEventListener('change', renderizarTablaProductos);

        // Formulario de categorías
        el('cat-btn-guardar').addEventListener('click', guardarCategoria);
        el('cat-btn-cancelar').addEventListener('click', limpiarFormularioCategoria);

        // Auto-completar slug al escribir el nombre de la categoría (si es nueva)
        el('cat-nombre').addEventListener('input', function () {
            if (!el('cat-indice').value) {
                el('cat-slug').value = this.value
                    .toLowerCase()
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .replace(/[^a-z0-9\s-]/g, '')
                    .trim()
                    .replace(/\s+/g, '-');
            }
        });

        // Cargar datos iniciales
        const cargado = await cargarDatos();
        if (!cargado) {
            mostrarMensaje('No se pudo cargar la carta de Supabase.', true);
        }
    }

    document.addEventListener('DOMContentLoaded', iniciar);

    return {
        iniciar,
        cargarDatos,
        cambiarPestana,
        guardarPlato,
        limpiarFormularioProducto,
        editarPlato,
        toggleDisponibilidad,
        toggleEstadoActivo,
        guardarVariante,
        guardarCategoria,
        limpiarFormularioCategoria,
        editarCategoria,
        toggleEstadoCategoria,
        eliminarCategoria
    };

})();
