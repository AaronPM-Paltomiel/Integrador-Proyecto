window.dm = window.dm || {};

window.dm.auth = (function () {

    function obtenerCliente() {
        return window.dm && !window.dm.envError && window.dm.supabase
            ? window.dm.supabase
            : null;
    }

    function registrarLogAuth(nivel, evento, datos) {
        try {
            var lg = window.dm && window.dm.logger;

            if (lg && typeof lg.registrar === 'function') {
                lg.registrar(Object.assign({
                    nivel: nivel,
                    modulo: 'auth',
                    evento: evento
                }, datos || {}));
            }
        } catch (_) {
            // No interrumpir flujo de autenticacion
        }
    }

    function iniciarCronoAuth() {
        try {
            var lg = window.dm && window.dm.logger;

            if (lg && typeof lg.iniciarMedicion === 'function') {
                return lg.iniciarMedicion();
            }
        } catch (_) {
            // Ignorar
        }

        return function () {
            return null;
        };
    }

    function obtenerClaveCachePerfil() {
        const envId = window.dm && window.dm.env
            ? window.dm.env.envId
            : null;

        return envId ? ('dm_perfil_' + envId) : null;
    }

    // Roles laborales reconocidos

    const ROLES_LABORALES = Object.freeze([
        'admin',
        'supervisor',
        'cajero',
        'cocina'
    ]);

    const ruta = nombre => '/pages/admin/' + nombre + '.html';

    // Paginas permitidas por rol

    const ACCESO_POR_ROL = Object.freeze({

        admin: [
            'dashboard',
            'pos',
            'mesas',
            'cocina',
            'pagos',
            'pedidos-web',
            'historial',
            'carta',
            'personal',
            'mensajes'
        ].map(ruta),

        supervisor: [
            'dashboard',
            'pos',
            'mesas',
            'cocina',
            'pagos',
            'pedidos-web',
            'historial'
        ].map(ruta),

        cajero: [
            'pos',
            'mesas',
            'pedidos-web'
        ].map(ruta),

        cocina: [
            'cocina'
        ].map(ruta)

    });

    // Destino inicial de cada rol

    const DESTINO_INICIAL_POR_ROL = Object.freeze({
        admin: ruta('dashboard'),
        supervisor: ruta('dashboard'),
        cajero: ruta('pos'),
        cocina: ruta('cocina')
    });

    const LOGIN = '/pages/web/login.html';

    const ROLES_PERMITIDOS = {
        admin: ['admin'],
        supervisor: ['admin', 'supervisor'],
        cajero: ['admin', 'supervisor', 'cajero'],
        cocina: ['admin', 'supervisor', 'cocina']
    };

    let perfilActual = null;
    let generacionPerfil = 0;
    let consultaPerfil = null;
    let navegacionPendiente = false;

    // Comprobar perfil laboral activo

    function esPerfilActivo(perfil) {
        return Boolean(
            perfil &&
            perfil.activo === true &&
            ROLES_LABORALES.includes(perfil.rol)
        );
    }

    // Manejo seguro de almacenamiento de sesion

    function leerStorage(clave) {
        try {
            return sessionStorage.getItem(clave);
        } catch (_) {
            return null;
        }
    }

    function guardarStorage(clave, valor) {
        try {
            sessionStorage.setItem(clave, valor);
        } catch (_) {
            // Ignorar errores de almacenamiento
        }
    }

    function quitarStorage(clave) {
        try {
            sessionStorage.removeItem(clave);
        } catch (_) {
            // Ignorar errores de almacenamiento
        }
    }

    // Evitar redirecciones duplicadas y bucles

    function redirigir(destino) {

        if (
            !destino ||
            navegacionPendiente ||
            window.location.pathname === destino
        ) {
            return;
        }

        navegacionPendiente = true;

        window.location.replace(destino);
    }

    // Iniciar sesion

    async function login(email, password) {

        const fin = iniciarCronoAuth();

        try {

            const sb = obtenerCliente();

            if (!sb) {

                registrarLogAuth('ERROR', 'login', {
                    resultado: 'bloqueado',
                    duracionMs: fin(),
                    errorCodigo: 'ENTORNO_BLOQUEADO',
                    error: window.dm?.envError ||
                        'Configuracion de entorno de Supabase no valida o ausente.'
                });

                return {
                    error: window.dm?.envError ||
                        'Configuracion de entorno de Supabase no valida o ausente.'
                };
            }

            limpiarCachePerfil();

            const { data, error } = await sb.auth.signInWithPassword({
                email: email.trim(),
                password: password
            });

            if (error) {

                registrarLogAuth('WARN', 'login', {
                    resultado: 'rechazo',
                    duracionMs: fin(),
                    errorCodigo: error.code ||
                        error.status ||
                        'AUTH_RECHAZADO',
                    error: error.message
                });

                return {
                    error: error.message
                };
            }

            registrarLogAuth('INFO', 'login', {
                resultado: 'exito',
                duracionMs: fin()
            });

            return { data };

        } catch (error) {

            console.error('Error de conexion:', error);

            registrarLogAuth('ERROR', 'login', {
                resultado: 'error_tecnico',
                duracionMs: fin(),
                errorCodigo: 'AUTH_EXCEPCION',
                error: error
            });

            return {
                error: 'No se pudo conectar con Supabase.'
            };
        }
    }

    // Cerrar sesion

    async function logout() {

        const fin = iniciarCronoAuth();

        try {

            const sb = obtenerCliente();

            if (sb) {

                const { error } = await sb.auth.signOut({
                    scope: 'local'
                });

                if (error) {

                    console.error(
                        'Error al cerrar sesion:',
                        error
                    );

                    registrarLogAuth('ERROR', 'logout', {
                        resultado: 'error_tecnico',
                        duracionMs: fin(),
                        errorCodigo: error.code ||
                            'LOGOUT_ERROR',
                        error: error.message
                    });

                    return false;
                }
            }

            quitarStorage('dm_redirect');

            limpiarCachePerfil();

            registrarLogAuth('INFO', 'logout', {
                resultado: 'exito',
                duracionMs: fin()
            });

            window.location.href = '/index.html';

            return true;

        } catch (error) {

            console.error(
                'Error al cerrar sesion:',
                error
            );

            registrarLogAuth('ERROR', 'logout', {
                resultado: 'error_tecnico',
                duracionMs: fin(),
                errorCodigo: 'LOGOUT_EXCEPCION',
                error: error
            });

            return false;
        }
    }

    // Obtener sesion actual

    async function obtenerSesion() {

        try {

            const sb = obtenerCliente();

            if (!sb) {
                return null;
            }

            const { data, error } = await sb.auth.getSession();

            if (error) {

                console.error(
                    'Error al obtener sesion:',
                    error.message
                );

                return null;
            }

            return data.session;

        } catch (error) {

            console.error(
                'Error al obtener sesion:',
                error
            );

            return null;
        }
    }

    // Obtener perfil actualizado desde Supabase

    async function obtenerPerfil(forzarRefresco = false) {

        const sb = obtenerCliente();

        if (!sb) {

            limpiarCachePerfil();

            return null;
        }

        const generacion = generacionPerfil;

        const sesion = await obtenerSesion();

        if (generacion !== generacionPerfil) {
            return null;
        }

        if (!sesion || !sesion.user) {

            limpiarCachePerfil();

            return null;
        }

        const id = sesion.user.id;

        const clave = obtenerClaveCachePerfil();

        // Compartir consultas simultaneas del mismo perfil

        if (
            consultaPerfil &&
            consultaPerfil.id === id &&
            consultaPerfil.clave === clave &&
            consultaPerfil.generacion === generacion
        ) {
            return consultaPerfil.promesa;
        }

        const consulta = {
            id: id,
            clave: clave,
            generacion: generacion,
            promesa: null
        };

        consultaPerfil = consulta;

        consulta.promesa = (async function () {

            try {

                const { data, error } = await sb
                    .from('perfiles_usuarios')
                    .select('id, nombre, rol, turno, activo')
                    .eq('id', id)
                    .single();

                if (
                    generacion !== generacionPerfil ||
                    consultaPerfil !== consulta
                ) {
                    return null;
                }

                if (error || !data || data.id !== id) {

                    perfilActual = null;

                    if (clave) {
                        quitarStorage(clave);
                    }

                    registrarLogAuth('WARN', 'obtener_perfil', {
                        resultado: 'rechazo',
                        errorCodigo: error?.code ||
                            'PERFIL_NO_ENCONTRADO'
                    });

                    return null;
                }

                perfilActual = data;

                if (clave) {
                    guardarStorage(
                        clave,
                        JSON.stringify(data)
                    );
                }

                registrarLogAuth('INFO', 'obtener_perfil', {
                    resultado: 'exito',
                    detalles: {
                        rol: data.rol,
                        activo: data.activo === true,
                        cache_hit: false,
                        forzar_refresco: Boolean(forzarRefresco)
                    }
                });

                return data;

            } catch (error) {

                if (
                    generacion === generacionPerfil &&
                    consultaPerfil === consulta
                ) {

                    perfilActual = null;

                    if (clave) {
                        quitarStorage(clave);
                    }
                }

                registrarLogAuth('ERROR', 'obtener_perfil', {
                    resultado: 'error_tecnico',
                    errorCodigo: 'PERFIL_EXCEPCION'
                });

                return null;
            }

        })();

        try {

            return await consulta.promesa;

        } finally {

            if (consultaPerfil === consulta) {
                consultaPerfil = null;
            }
        }
    }

    // Limpiar cache del perfil

    function limpiarCachePerfil() {

        generacionPerfil++;

        perfilActual = null;

        consultaPerfil = null;

        const clave = obtenerClaveCachePerfil();

        if (clave) {
            quitarStorage(clave);
        }

        quitarStorage('dm_perfil');
    }

    // Obtener rol del usuario actual

    async function obtenerRol() {

        const perfil = await obtenerPerfil(true);

        return esPerfilActivo(perfil)
            ? perfil.rol
            : null;
    }

    // Verificar administrador

    async function verificarAdmin() {

        return verificarRol('admin');
    }

    // Verificar trabajador activo

    async function verificarPersonal() {

        const perfil = await obtenerPerfil(true);

        return esPerfilActivo(perfil);
    }

    // Verificar rol requerido

    async function verificarRol(rolRequerido) {

        const perfil = await obtenerPerfil(true);

        return (
            esPerfilActivo(perfil) &&
            Boolean(
                ROLES_PERMITIDOS[rolRequerido]?.includes(
                    perfil.rol
                )
            )
        );
    }

    // Obtener destino seguro segun el rol

    function obtenerDestinoSeguro(rolOpcional) {

        const destino = leerStorage('dm_redirect');

        quitarStorage('dm_redirect');

        if (!esPerfilActivo(perfilActual)) {
            return LOGIN;
        }

        const rol = perfilActual.rol;

        if (rolOpcional && rolOpcional !== rol) {
            return LOGIN;
        }

        if (ACCESO_POR_ROL[rol].includes(destino)) {
            return destino;
        }

        return DESTINO_INICIAL_POR_ROL[rol];
    }

    // Proteger paginas administrativas

    async function protegerPagina(rolMinimo) {

        if (!obtenerCliente()) {

            console.error(
                'D\'Monster [FAIL-CLOSED]: entorno Supabase no disponible.'
            );

            return false;
        }

        // Utilizar la ruta completa de la pagina

        const pagina = window.location.pathname;

        const perfil = await obtenerPerfil(true);

        // Verificar sesion y perfil activo

        if (!esPerfilActivo(perfil)) {

            if (ACCESO_POR_ROL.admin.includes(pagina)) {
                guardarStorage('dm_redirect', pagina);
            }

            redirigir(LOGIN);

            return false;
        }

        const rol = perfil.rol;

        const paginaPermitida =
            ACCESO_POR_ROL[rol].includes(pagina);

        const rolPermitido =
            !rolMinimo ||
            Boolean(
                ROLES_PERMITIDOS[rolMinimo]?.includes(rol)
            );

        // Comprobar permisos de acceso

        if (!paginaPermitida || !rolPermitido) {

            quitarStorage('dm_redirect');

            const destino = DESTINO_INICIAL_POR_ROL[rol];

            if (pagina !== destino) {

                redirigir(destino);

            } else {

                console.error(
                    'Acceso no autorizado al modulo.'
                );
            }

            return false;
        }

        return !navegacionPendiente;
    }

    // Escuchar cambios de autenticacion

    function escucharCambiosAuth(callback) {

        const sb = obtenerCliente();

        if (!sb) {

            return {
                data: {
                    subscription: {
                        unsubscribe: function () {}
                    }
                }
            };
        }

        return sb.auth.onAuthStateChange(

            function (event, session) {

                if (
                    event === 'SIGNED_OUT' ||
                    event === 'SIGNED_IN' ||
                    event === 'USER_UPDATED'
                ) {
                    limpiarCachePerfil();
                }

                callback(event, session);
            }
        );
    }

    // Funciones publicas del modulo

    return {
        login,
        logout,
        obtenerSesion,
        obtenerPerfil,
        obtenerRol,
        verificarAdmin,
        verificarPersonal,
        verificarRol,
        protegerPagina,
        obtenerDestinoSeguro,
        escucharCambiosAuth,
        limpiarCachePerfil,
        ROLES_LABORALES
    };

})();