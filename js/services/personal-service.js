window.dm = window.dm || {};

window.dm.personal = (function () {

    const sb = window.dm.supabase;

    // 1. LISTAR TRABAJADORES

    async function listarPersonal() {
        try {
            const { data, error } = await sb.rpc(
                'fn_listar_personal'
            );

            if (error) {
                return {
                    data: [],
                    error: error.message
                };
            }

            if (data?.error) {
                return {
                    data: [],
                    error: data.error
                };
            }

            return {
                data: data?.data || [],
                error: null
            };

        } catch (error) {
            console.error('Error al listar personal:', error);

            return {
                data: [],
                error: 'No se pudo cargar el personal.'
            };
        }
    }

    // 2. ASIGNAR O MODIFICAR ROL

    async function asignarRol(
        usuarioId,
        nuevoRol,
        nombre = null,
        turno = 'manana'
    ) {
        try {
            let nombreFinal = nombre;
            if (nombre !== null && nombre !== undefined && String(nombre).trim() !== '' && window.dm?.validaciones) {
                const rNom = window.dm.validaciones.validarNombreCompleto(nombre, { minLen: 2, maxLen: 100 });
                if (!rNom.valido) return { error: rNom.motivo };
                nombreFinal = rNom.valorNormalizado;
            }
            const { data, error } = await sb.rpc(
                'fn_asignar_rol_usuario',
                {
                    p_usuario_id: usuarioId,
                    p_nuevo_rol: nuevoRol,
                    p_nombre: nombreFinal,
                    p_turno: turno
                }
            );

            if (error) {
                return { error: error.message };
            }

            if (data?.error) {
                return { error: data.error };
            }

            if (data?.exito) {
                window.dm.auth?.limpiarCachePerfil();
            }

            return { data };

        } catch (error) {
            console.error('Error al asignar rol:', error);

            return {
                error: 'No se pudo asignar el rol.'
            };
        }
    }

    // 3. DESACTIVAR TRABAJADOR

    async function desactivarUsuario(usuarioId) {
        try {
            const { data, error } = await sb.rpc(
                'fn_desactivar_usuario',
                {
                    p_usuario_id: usuarioId
                }
            );

            if (error) {
                return { error: error.message };
            }

            if (data?.error) {
                return { error: data.error };
            }

            return { data };

        } catch (error) {
            console.error('Error al desactivar usuario:', error);

            return {
                error: 'No se pudo desactivar el usuario.'
            };
        }
    }

    // 4. CONSULTAR MI PERFIL
    async function miPerfil() {
        try {
            const { data, error } = await sb.rpc(
                'fn_mi_perfil'
            );

            if (error) {
                return { error: error.message };
            }

            if (data?.error) {
                return { error: data.error };
            }

            return { data };

        } catch (error) {
            console.error('Error al consultar perfil:', error);

            return {
                error: 'No se pudo consultar el perfil.'
            };
        }
    }

    // 5. CREAR NUEVO TRABAJADOR (INVOCA EDGE FUNCTION SEGURA)
    async function crearTrabajador({ nombre, email, rol, turno = 'manana' }) {
        try {
            if (!nombre || !email || !rol) {
                return { error: 'Nombre, correo y rol son requeridos.' };
            }
            let nombreNorm = nombre.trim();
            let emailNorm = email.trim().toLowerCase();
            if (window.dm?.validaciones) {
                const rNom = window.dm.validaciones.validarNombreCompleto(nombre, { minLen: 2, maxLen: 100 });
                if (!rNom.valido) return { error: rNom.motivo };
                const rMail = window.dm.validaciones.validarCorreo(email);
                if (!rMail.valido) return { error: rMail.motivo };
                nombreNorm = rNom.valorNormalizado;
                emailNorm = rMail.valorNormalizado;
            }

            const { data, error } = await sb.functions.invoke(
                'crear-trabajador',
                {
                    body: {
                        nombre: nombreNorm,
                        email: emailNorm,
                        rol: rol.trim().toLowerCase(),
                        turno: turno ? turno.trim().toLowerCase() : 'manana'
                    }
                }
            );

            if (error) {
                console.error('Error al invocar crear-trabajador:', error);
                let mensajeError = error.message || 'Error al comunicarse con la función de creación.';
                let usuarioId = null;

                try {
                    if (error.context && typeof error.context.json === 'function') {
                        const bodyError = await error.context.json();
                        if (bodyError?.error) mensajeError = bodyError.error;
                        if (bodyError?.usuario_id) usuarioId = bodyError.usuario_id;
                    }
                } catch (_) {}

                return {
                    error: mensajeError,
                    usuario_id: usuarioId
                };
            }

            if (!data) {
                return { error: 'No se recibió respuesta del servidor.' };
            }

            if (data.exito === false || data.error) {
                return {
                    error: data.error || 'No se pudo crear el trabajador.',
                    usuario_id: data.usuario_id || null
                };
            }

            return {
                data: data,
                error: null
            };

        } catch (error) {
            console.error('Error inesperado al crear trabajador:', error);
            return {
                error: 'Ocurrió un error inesperado al procesar la creación del trabajador.'
            };
        }
    }

    // 6. VERIFICAR DEPENDENCIAS COMERCIALES (M20)
    async function verificarDependencias(usuarioId) {
        try {
            const { data, error } = await sb.rpc('fn_personal_verificar_dependencias', { p_usuario_id: usuarioId });
            if (error) return { ok: false, error: error.message };
            if (!data || !data.ok) return { ok: false, error: data?.error || 'No se pudieron verificar dependencias.' };
            return { ok: true, data };
        } catch (_) {
            return { ok: false, error: 'Error al verificar dependencias del trabajador.' };
        }
    }

    // 7. REACTIVAR TRABAJADOR (M20)
    async function reactivarUsuario(usuarioId) {
        try {
            const { data, error } = await sb.rpc('fn_personal_reactivar_usuario', { p_usuario_id: usuarioId });
            if (error) return { error: error.message };
            if (!data || !data.ok) return { error: data?.error || 'No se pudo reactivar el trabajador.' };
            return { data };
        } catch (_) {
            return { error: 'Error inesperado al reactivar el trabajador.' };
        }
    }

    return {
        listarPersonal,
        asignarRol,
        desactivarUsuario,
        reactivarUsuario,
        verificarDependencias,
        miPerfil,
        crearTrabajador
    };

})();
