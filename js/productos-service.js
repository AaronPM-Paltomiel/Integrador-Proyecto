window.dm = window.dm || {};

window.dm.productos = (function () {

    const BUCKET_FOTOS = 'productos';
    const MAX_FOTO_BYTES = 5 * 1024 * 1024; // 5 MB
    const TIPOS_MIME_PERMITIDOS = [
        'image/jpeg',
        'image/png',
        'image/webp',
        'image/jpg'
    ];

    function getSupabase() {
        return window.dm.supabase;
    }

    // 1. CONSULTAS DE CARTA Y PRODUCTOS

    // Obtener productos activos de la carta pública.
    // Incluye categorías activas y variantes activas.
    async function obtenerCarta() {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('productos')
                .select(`
                    id, nombre, descripcion, imagen, precio_base,
                    tiene_variantes, disponible, activo, orden,
                    categorias ( id, slug, nombre, orden, activo ),
                    variantes_producto (
                        id, nombre, valor, precio, orden, activo
                    )
                `)
                .eq('activo', true)
                .order('orden', { ascending: true });

            if (error) {
                console.error('Error al obtener carta:', error);
                return { error: error.message, data: [] };
            }

            // Filtrar productos cuya categoría esté inactiva y ordenar variantes activas
            const productos = (data || [])
                .filter(function (producto) {
                    return !producto.categorias || producto.categorias.activo !== false;
                })
                .map(function (producto) {
                    return {
                        ...producto,
                        variantes_producto: (producto.variantes_producto || [])
                            .filter(function (variante) {
                                return variante.activo === true;
                            })
                            .sort(function (a, b) {
                                return Number(a.orden || 0) - Number(b.orden || 0);
                            })
                    };
                });

            return { data: productos };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error de conexión: ' + e.message, data: [] };
        }
    }

    // Obtener todos los productos para el panel de administración
    // Incluye productos inactivos, no disponibles y todas sus variantes
    async function obtenerTodosAdmin() {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('productos')
                .select(`
                    id, nombre, descripcion, imagen, precio_base,
                    tiene_variantes, disponible, activo, orden,
                    categorias ( id, slug, nombre, orden, activo ),
                    variantes_producto (
                        id, nombre, valor, precio, orden, activo
                    )
                `)
                .order('orden', { ascending: true });

            if (error) {
                console.error('Error al obtener productos de administración:', error);
                return { error: error.message, data: [] };
            }

            // Ordenar variantes dentro de cada producto
            const productos = (data || []).map(function (producto) {
                return {
                    ...producto,
                    variantes_producto: (producto.variantes_producto || [])
                        .sort(function (a, b) {
                            return Number(a.orden || 0) - Number(b.orden || 0);
                        })
                };
            });

            return { data: productos };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error de conexión: ' + e.message, data: [] };
        }
    }

    // 2. GESTIÓN DE PRODUCTOS (CRUD)

    // Guardar o actualizar un producto
    // Solo permitido a administradores mediante RLS
    async function guardarProducto(producto) {
        const sb = getSupabase();
        try {
            const nombreLimpio = String(producto.nombre || '').toUpperCase().trim();
            const precioBase = parseFloat(producto.precio_base);

            if (!nombreLimpio) {
                return { error: 'El nombre del producto es obligatorio.' };
            }

            if (!Number.isFinite(precioBase) || precioBase < 0) {
                return { error: 'El precio debe ser un número mayor o igual a cero.' };
            }

            if (!producto.categoria_id) {
                return { error: 'Debes seleccionar una categoría válida.' };
            }

            const payload = {
                categoria_id: producto.categoria_id,
                nombre: nombreLimpio,
                descripcion: producto.descripcion ? String(producto.descripcion).trim() : null,
                imagen: producto.imagen ? String(producto.imagen).trim() : null,
                precio_base: precioBase,
                tiene_variantes: Boolean(producto.tiene_variantes),
                disponible: producto.disponible !== false,
                activo: producto.activo !== false,
                orden: Number.isFinite(Number(producto.orden)) ? Number(producto.orden) : 0
            };

            let resultado;

            if (producto.id) {
                // Actualizar producto existente
                const { data, error } = await sb
                    .from('productos')
                    .update(payload)
                    .eq('id', producto.id)
                    .select('*, categorias(id, slug, nombre, orden, activo)')
                    .single();

                if (error) {
                    console.error('Error al actualizar producto:', error);
                    return { error: error.message };
                }

                resultado = data;

            } else {
                // Registrar producto nuevo
                const { data, error } = await sb
                    .from('productos')
                    .insert(payload)
                    .select('*, categorias(id, slug, nombre, orden, activo)')
                    .single();

                if (error) {
                    console.error('Error al crear producto:', error);
                    return { error: error.message };
                }

                resultado = data;
            }

            return { data: resultado };

        } catch (e) {
            console.error('Error al guardar producto:', e);
            return { error: 'Error al guardar producto: ' + e.message };
        }
    }

    // Desactivar temporalmente la disponibilidad de un producto (agotado)
    async function quitarProducto(productoId) {
        return cambiarDisponibilidad(productoId, false);
    }

    // Modificar disponibilidad comercial (true = disponible, false = agotado)
    async function cambiarDisponibilidad(productoId, disponible) {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('productos')
                .update({ disponible: Boolean(disponible) })
                .eq('id', productoId)
                .select()
                .single();

            if (error) {
                console.error('Error al cambiar disponibilidad:', error);
                return { error: error.message };
            }

            return { data, exito: true };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error al cambiar disponibilidad: ' + e.message };
        }
    }

    // Modificar estado activo (true = en carta, false = archivado/desactivado de carta)
    // Si se desactiva de la carta (activo = false), también se marca disponible = false
    async function cambiarEstadoActivo(productoId, activo) {
        const sb = getSupabase();
        try {
            const esActivo = Boolean(activo);
            const actualizacion = { activo: esActivo };

            if (!esActivo) {
                actualizacion.disponible = false;
            }

            const { data, error } = await sb
                .from('productos')
                .update(actualizacion)
                .eq('id', productoId)
                .select()
                .single();

            if (error) {
                console.error('Error al cambiar estado activo:', error);
                return { error: error.message };
            }

            return { data, exito: true };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error al cambiar estado activo: ' + e.message };
        }
    }

    // 3. GESTIÓN DE CATEGORÍAS (CRUD)

    // Obtener categorías activas (para selección en la carta pública y filtros)
    async function obtenerCategorias() {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('categorias')
                .select('id, slug, nombre, orden, activo')
                .eq('activo', true)
                .order('orden', { ascending: true });

            if (error) {
                console.error('Error al obtener categorías activas:', error);
                return { error: error.message, data: [] };
            }

            return { data: data || [] };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error de conexión: ' + e.message, data: [] };
        }
    }

    // Obtener todas las categorías para administración (incluyendo inactivas)
    async function obtenerCategoriasAdmin() {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('categorias')
                .select(`
                    id, slug, nombre, orden, activo,
                    productos ( id )
                `)
                .order('orden', { ascending: true });

            if (error) {
                console.error('Error al obtener categorías de administración:', error);
                return { error: error.message, data: [] };
            }

            const formateadas = (data || []).map(function (cat) {
                return {
                    id: cat.id,
                    slug: cat.slug,
                    nombre: cat.nombre,
                    orden: cat.orden,
                    activo: cat.activo,
                    total_productos: (cat.productos || []).length
                };
            });

            return { data: formateadas };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error de conexión: ' + e.message, data: [] };
        }
    }

    // Generar un slug limpio y URL-friendly a partir del nombre
    function generarSlug(texto) {
        return String(texto || '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '') // Quitar acentos
            .replace(/[^a-z0-9\s-]/g, '')    // Quitar caracteres especiales
            .trim()
            .replace(/\s+/g, '-');           // Espacios a guiones
    }

    // Guardar o actualizar una categoría
    async function guardarCategoria(categoria) {
        const sb = getSupabase();
        try {
            const nombre = String(categoria.nombre || '').trim();
            let slug = String(categoria.slug || '').trim().toLowerCase();

            if (!nombre) {
                return { error: 'El nombre de la categoría es obligatorio.' };
            }

            if (!slug) {
                slug = generarSlug(nombre);
            } else {
                slug = generarSlug(slug);
            }

            if (!slug) {
                return { error: 'El identificador (slug) de la categoría no es válido.' };
            }

            const payload = {
                nombre: nombre,
                slug: slug,
                orden: Number.isFinite(Number(categoria.orden)) ? Number(categoria.orden) : 0,
                activo: categoria.activo !== false
            };

            let resultado;

            if (categoria.id) {
                const { data, error } = await sb
                    .from('categorias')
                    .update(payload)
                    .eq('id', categoria.id)
                    .select()
                    .single();

                if (error) {
                    console.error('Error al actualizar categoría:', error);
                    return { error: error.message };
                }

                resultado = data;

            } else {
                const { data, error } = await sb
                    .from('categorias')
                    .insert(payload)
                    .select()
                    .single();

                if (error) {
                    console.error('Error al crear categoría:', error);
                    return { error: error.message };
                }

                resultado = data;
            }

            return { data: resultado };

        } catch (e) {
            console.error('Error al guardar categoría:', e);
            return { error: 'Error al guardar categoría: ' + e.message };
        }
    }

    // Cambiar estado activo de una categoría
    async function cambiarEstadoCategoria(categoriaId, activo) {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('categorias')
                .update({ activo: Boolean(activo) })
                .eq('id', categoriaId)
                .select()
                .single();

            if (error) {
                console.error('Error al cambiar estado de categoría:', error);
                return { error: error.message };
            }

            return { data, exito: true };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error al cambiar estado de categoría: ' + e.message };
        }
    }

    // Eliminar categoría con validación de integridad referencial
    async function eliminarCategoria(categoriaId) {
        const sb = getSupabase();
        try {
            // Comprobar si existen productos asociados antes de eliminar
            const { count, error: countError } = await sb
                .from('productos')
                .select('id', { count: 'exact', head: true })
                .eq('categoria_id', categoriaId);

            if (countError) {
                console.error('Error al verificar productos de la categoría:', countError);
                return { error: countError.message };
            }

            if (count && count > 0) {
                return {
                    error: 'No se puede eliminar la categoría porque tiene ' + count +
                           ' producto(s) asociado(s). Desactívala en su lugar o reasigna los productos.'
                };
            }

            const { error } = await sb
                .from('categorias')
                .delete()
                .eq('id', categoriaId);

            if (error) {
                console.error('Error al eliminar categoría:', error);
                return { error: error.message };
            }

            return { exito: true };

        } catch (e) {
            console.error('Error al eliminar categoría:', e);
            return { error: 'Error al eliminar categoría: ' + e.message };
        }
    }

    // 4. GESTIÓN DE VARIANTES (CRUD)

    // Obtener variantes de un producto específico
    async function obtenerVariantesPorProducto(productoId) {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('variantes_producto')
                .select('id, producto_id, nombre, valor, precio, orden, activo')
                .eq('producto_id', productoId)
                .order('orden', { ascending: true });

            if (error) {
                console.error('Error al obtener variantes del producto:', error);
                return { error: error.message, data: [] };
            }

            return { data: data || [] };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error de conexión: ' + e.message, data: [] };
        }
    }

    // Guardar o actualizar una variante
    async function guardarVariante(variante) {
        const sb = getSupabase();
        try {
            const nombre = String(variante.nombre || '').trim();
            const valor = String(variante.valor || '').trim();
            const precio = parseFloat(variante.precio);

            if (!variante.producto_id) {
                return { error: 'La variante debe pertenecer a un producto.' };
            }

            if (!nombre) {
                return { error: 'El nombre de la variante es obligatorio.' };
            }

            if (!valor) {
                return { error: 'El identificador/valor corto de la variante es obligatorio.' };
            }

            if (!Number.isFinite(precio) || precio < 0) {
                return { error: 'El precio de la variante debe ser mayor o igual a cero.' };
            }

            const payload = {
                producto_id: variante.producto_id,
                nombre: nombre,
                valor: valor,
                precio: precio,
                orden: Number.isFinite(Number(variante.orden)) ? Number(variante.orden) : 0,
                activo: variante.activo !== false
            };

            let resultado;

            if (variante.id) {
                const { data, error } = await sb
                    .from('variantes_producto')
                    .update(payload)
                    .eq('id', variante.id)
                    .select()
                    .single();

                if (error) {
                    console.error('Error al actualizar variante:', error);
                    return { error: error.message };
                }

                resultado = data;

            } else {
                const { data, error } = await sb
                    .from('variantes_producto')
                    .insert(payload)
                    .select()
                    .single();

                if (error) {
                    console.error('Error al crear variante:', error);
                    return { error: error.message };
                }

                resultado = data;

                // Asegurar que el producto padre tenga tiene_variantes = true
                await sb
                    .from('productos')
                    .update({ tiene_variantes: true })
                    .eq('id', variante.producto_id);
            }

            return { data: resultado };

        } catch (e) {
            console.error('Error al guardar variante:', e);
            return { error: 'Error al guardar variante: ' + e.message };
        }
    }

    // Cambiar estado activo de una variante
    async function cambiarEstadoVariante(varianteId, activo) {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('variantes_producto')
                .update({ activo: Boolean(activo) })
                .eq('id', varianteId)
                .select()
                .single();

            if (error) {
                console.error('Error al cambiar estado de variante:', error);
                return { error: error.message };
            }

            return { data, exito: true };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error al cambiar estado de variante: ' + e.message };
        }
    }

    // Eliminar una variante
    async function eliminarVariante(varianteId, productoId) {
        const sb = getSupabase();
        try {
            const { error } = await sb
                .from('variantes_producto')
                .delete()
                .eq('id', varianteId);

            if (error) {
                console.error('Error al eliminar variante:', error);
                return { error: error.message };
            }

            // Si no quedan más variantes para este producto, actualizar tiene_variantes = false
            if (productoId) {
                const { count } = await sb
                    .from('variantes_producto')
                    .select('id', { count: 'exact', head: true })
                    .eq('producto_id', productoId);

                if (count === 0) {
                    await sb
                        .from('productos')
                        .update({ tiene_variantes: false })
                        .eq('id', productoId);
                }
            }

            return { exito: true };

        } catch (e) {
            console.error('Error al eliminar variante:', e);
            return { error: 'Error al eliminar variante: ' + e.message };
        }
    }

    // 5. SUPABASE STORAGE (FOTOGRAFÍAS)

    // Validar archivo de imagen (tipo MIME y tamaño)
    function validarArchivoImagen(archivo) {
        if (!archivo) {
            return { valido: false, error: 'No se seleccionó ningún archivo.' };
        }

        const tipoValido = TIPOS_MIME_PERMITIDOS.includes(archivo.type);
        if (!tipoValido) {
            return {
                valido: false,
                error: 'Formato no permitido (' + (archivo.type || 'desconocido') + '). Usa JPG, PNG o WebP.'
            };
        }

        if (archivo.size > MAX_FOTO_BYTES) {
            const mb = (archivo.size / (1024 * 1024)).toFixed(1);
            return {
                valido: false,
                error: 'El archivo pesa ' + mb + ' MB. El tamaño máximo permitido es de 5 MB.'
            };
        }

        return { valido: true };
    }

    // Subir fotografía al bucket 'productos' de Supabase Storage
    // Genera un nombre de archivo único para evitar colisiones
    async function subirFotografia(archivo) {
        const sb = getSupabase();
        try {
            const validacion = validarArchivoImagen(archivo);
            if (!validacion.valido) {
                return { error: validacion.error };
            }

            // Sanitizar nombre y generar ruta única
            const extension = (archivo.name.split('.').pop() || 'jpg').toLowerCase();
            const nombreLimpio = archivo.name
                .replace(/\.[^/.]+$/, '')
                .replace(/[^a-zA-Z0-9_-]/g, '_')
                .substring(0, 25);

            const timestamp = Date.now();
            const aleatorio = typeof crypto !== 'undefined' && crypto.randomUUID
                ? crypto.randomUUID().substring(0, 8)
                : Math.random().toString(36).substring(2, 10);

            const rutaArchivo = `${timestamp}_${aleatorio}_${nombreLimpio}.${extension}`;

            // Subir usando el cliente autenticado de Supabase
            const { data, error } = await sb.storage
                .from(BUCKET_FOTOS)
                .upload(rutaArchivo, archivo, {
                    cacheControl: '3600',
                    upsert: false
                });

            if (error) {
                console.error('Error al subir a Supabase Storage:', error);
                return { error: 'Error al subir imagen a Storage: ' + error.message };
            }

            // Obtener URL pública directa
            const { data: urlData } = sb.storage
                .from(BUCKET_FOTOS)
                .getPublicUrl(rutaArchivo);

            if (!urlData || !urlData.publicUrl) {
                return { error: 'No se pudo obtener la URL pública de la imagen.' };
            }

            return {
                data: {
                    ruta: rutaArchivo,
                    publicUrl: urlData.publicUrl
                }
            };

        } catch (e) {
            console.error('Error durante la subida de fotografía:', e);
            return { error: 'Error de subida: ' + e.message };
        }
    }

    // Eliminar de Storage una foto anterior que ya no esté en uso
    // Solo elimina si pertenece al bucket de Storage y no es un archivo local
    async function eliminarFotografiaStorage(urlOPath) {
        const sb = getSupabase();
        if (!urlOPath || typeof urlOPath !== 'string') return { exito: false };

        try {
            let nombreObjeto = null;

            // Detectar si es una URL pública de Supabase Storage
            const patronBucket = new RegExp(`/storage/v1/object/public/${BUCKET_FOTOS}/([^?#]+)`);
            const match = urlOPath.match(patronBucket);

            if (match && match[1]) {
                nombreObjeto = decodeURIComponent(match[1]);
            } else if (!urlOPath.includes('/') && !urlOPath.startsWith('http')) {
                // Si es un archivo local de la raíz o carpeta img, NO tocar
                return { exito: false, ignorado: true };
            }

            if (!nombreObjeto) {
                return { exito: false, ignorado: true };
            }

            // Comprobar que ningún otro producto esté usando esta misma imagen
            const { count } = await sb
                .from('productos')
                .select('id', { count: 'exact', head: true })
                .eq('imagen', urlOPath);

            if (count && count > 1) {
                // Imagen compartida con otros productos, no borrar
                return { exito: false, compartido: true };
            }

            const { error } = await sb.storage
                .from(BUCKET_FOTOS)
                .remove([nombreObjeto]);

            if (error) {
                console.warn('No se pudo limpiar la foto anterior de Storage:', error);
                return { error: error.message };
            }

            return { exito: true };

        } catch (e) {
            console.warn('Error al limpiar foto de Storage:', e);
            return { error: e.message };
        }
    }

    // 6. PRODUCTOS PARA EL PUNTO DE VENTA (POS)

    // Obtener productos disponibles para el POS
    // Solo productos con disponible = true y activo = true
    async function obtenerParaPOS() {
        const sb = getSupabase();
        try {
            const { data, error } = await sb
                .from('productos')
                .select(`
                    id, nombre, precio_base, tiene_variantes,
                    variantes_producto (
                        id, nombre, valor, precio, activo
                    )
                `)
                .eq('disponible', true)
                .eq('activo', true)
                .order('nombre', { ascending: true });

            if (error) {
                console.error('Error al cargar productos POS:', error);
                return { error: error.message, data: [] };
            }

            // Filtrar variantes desactivadas
            const productos = (data || []).map(function (producto) {
                return {
                    ...producto,
                    variantes_producto: (producto.variantes_producto || [])
                        .filter(function (variante) {
                            return variante.activo === true;
                        })
                };
            });

            return { data: productos };

        } catch (e) {
            console.error('Error de conexión:', e);
            return { error: 'Error de conexión: ' + e.message, data: [] };
        }
    }

    return {
        // Carta y productos
        obtenerCarta,
        obtenerTodosAdmin,
        guardarProducto,
        quitarProducto,
        cambiarDisponibilidad,
        cambiarEstadoActivo,
        // Categorías
        obtenerCategorias,
        obtenerCategoriasAdmin,
        guardarCategoria,
        cambiarEstadoCategoria,
        eliminarCategoria,
        // Variantes
        obtenerVariantesPorProducto,
        guardarVariante,
        cambiarEstadoVariante,
        eliminarVariante,
        // Fotografías / Storage
        validarArchivoImagen,
        subirFotografia,
        eliminarFotografiaStorage,
        // Punto de venta
        obtenerParaPOS
    };

})();
