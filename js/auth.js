
window.dm = window.dm || {};

window.dm.auth = (function () {

    function obtenerCliente() {
        return window.dm && window.dm.supabase ? window.dm.supabase : null;
    }

    function obtenerClaveCachePerfil() {
        const envId = window.dm && window.dm.env ? window.dm.env.envId : null;
        return envId ? ('dm_perfil_' + envId) : null;
    }

    //  Roles laborales reconocidos 
    const ROLES_LABORALES = [
        'admin',
        'supervisor',
        'cajero',
        'cocina'
    ];

    //  Páginas permitidas por rol 
    const ACCESO_POR_ROL = {
        admin: [
            'dashboard.html',
            'historial.html',
            'gestionar-carta.html',
            'personal.html'
        ],
        supervisor: [
            'dashboard.html',
            'historial.html'
        ],
        cajero: [
            'dashboard.html'
        ],
        cocina: [
            'dashboard.html'
        ]
    };

    //  Iniciar sesión 
    async function login(email, password) {
        try {
            const sb = obtenerCliente();
            if (!sb) {
                return {
                    error: window.dm?.envError || 'Configuracion de entorno de Supabase no valida o ausente.'
                };
            }

            limpiarCachePerfil();

            const { data, error } = await sb.auth.signInWithPassword({
                email: email.trim(),
                password: password
            });

            if (error) {
                return { error: error.message };
            }

            return { data };

        } catch (error) {
            console.error('Error de conexion:', error);

            return {
                error: 'No se pudo conectar con Supabase.'
            };
        }
    }

    //  Cerrar sesión 
    async function logout() {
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
                    return false;
                }
            }

            sessionStorage.removeItem('dm_redirect');
            limpiarCachePerfil();

            window.location.href = 'Index.html';
            return true;

        } catch (error) {
            console.error(
                'Error al cerrar sesion:',
                error
            );
            return false;
        }
    }

    //  Obtener sesión actual 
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

    //  Obtener perfil completo (rol, nombre, turno) 

    async function obtenerPerfil(forzarRefresco = false) {
        const sb = obtenerCliente();
        if (!sb) {
            limpiarCachePerfil();
            return null;
        }

        //  Verificar sesión activa
        const sesion = await obtenerSesion();

        if (!sesion || !sesion.user) {
            limpiarCachePerfil();
            return null;
        }

        const claveCache = obtenerClaveCachePerfil();

        // 2. Consultar caché aislada por entorno si corresponde
        if (!forzarRefresco && claveCache) {
            const cache = sessionStorage.getItem(claveCache);

            if (cache) {
                try {
                    const perfilCache = JSON.parse(cache);

                    if (
                        perfilCache &&
                        perfilCache.id === sesion.user.id
                    ) {
                        return perfilCache;
                    }

                } catch (error) {
                    limpiarCachePerfil();
                }
            }
        }

        // 3. Consultar perfil directamente en Supabase
        try {
            const { data, error } = await sb
                .from('perfiles_usuarios')
                .select('id, nombre, rol, turno, activo')
                .eq('id', sesion.user.id)
                .single();

            // 4. Verificar errores
            if (error) {
                console.error(
                    'Error al consultar perfil:',
                    error.message
                );

                limpiarCachePerfil();
                return null;
            }

            // 5. Verificar existencia del perfil
            if (!data) {
                console.error(
                    'No se encontro el perfil del usuario.'
                );

                limpiarCachePerfil();
                return null;
            }

            // 6. Guardar perfil en caché aislada por entorno
            if (claveCache) {
                sessionStorage.setItem(
                    claveCache,
                    JSON.stringify(data)
                );
            }

            // 7. Devolver perfil
            return data;

        } catch (error) {
            console.error(
                'Error al obtener perfil:',
                error
            );

            limpiarCachePerfil();
            return null;
        }
    }

    //  Limpiar caché de perfil 
    function limpiarCachePerfil() {
        const claveCache = obtenerClaveCachePerfil();
        if (claveCache) {
            sessionStorage.removeItem(claveCache);
        }
        // Limpiar tambien clave legacy sin ambito de entorno
        sessionStorage.removeItem('dm_perfil');
    }

    //  Obtener rol del usuario actual 
    async function obtenerRol() {
        const perfil = await obtenerPerfil(true);

        return perfil ? perfil.rol : null;
    }

    //  Verificar si es administrador 
    async function verificarAdmin() {
        const perfil = await obtenerPerfil(true);

        return (
            perfil !== null &&
            perfil.rol === 'admin' &&
            perfil.activo === true
        );
    }

    //  Verificar si es personal activo 
    async function verificarPersonal() {
        const perfil = await obtenerPerfil(true);

        if (!perfil || perfil.activo !== true) {
            return false;
        }

        return ROLES_LABORALES.includes(perfil.rol);
    }

    //  Verificar rol específico o superior 
    async function verificarRol(rolRequerido) {
        const perfil = await obtenerPerfil(true);

        if (!perfil || perfil.activo !== true) {
            return false;
        }

        const rolesPermitidos = {
            admin: [
                'admin'
            ],
            supervisor: [
                'admin',
                'supervisor'
            ],
            cajero: [
                'admin',
                'supervisor',
                'cajero'
            ],
            cocina: [
                'admin',
                'supervisor',
                'cocina'
            ]
        };

        const autorizados =
            rolesPermitidos[rolRequerido] ||
            [rolRequerido];

        return autorizados.includes(perfil.rol);
    }

    //  Validar destinos seguros 
    function obtenerDestinoSeguro() {
        const destino = sessionStorage.getItem('dm_redirect');

        sessionStorage.removeItem('dm_redirect');

        const paginas = [
            'dashboard.html',
            'historial.html',
            'gestionar-carta.html',
            'personal.html'
        ];

        if (paginas.includes(destino)) {
            return destino;
        }

        return 'dashboard.html';
    }

    //  Proteger páginas administrativas 
    async function protegerPagina(rolMinimo) {

        if (!obtenerCliente()) {
            console.error(
                'D\'Monster [FAIL-CLOSED] Acceso bloqueado por configuracion invalida:',
                window.dm?.envError || 'Cliente Supabase no inicializado'
            );
            return false;
        }

        const pagina = window.location.pathname
            .split('/')
            .pop();

        const perfil = await obtenerPerfil(true);

        const esPersonal = (
            perfil !== null &&
            perfil.activo === true &&
            ROLES_LABORALES.includes(perfil.rol)
        );

        // 1. Validar sesión y rol laboral
        if (!esPersonal) {

            const paginasProtegidas = [
                'dashboard.html',
                'historial.html',
                'gestionar-carta.html',
                'personal.html',
                'cocina.html'
            ];

            if (paginasProtegidas.includes(pagina)) {
                sessionStorage.setItem(
                    'dm_redirect',
                    pagina
                );
            }

            window.location.replace('login.html');
            return false;
        }

        const rol = perfil.rol;

        // 2. Validar rol mínimo solicitado
        if (rolMinimo) {
            const rolesPermitidos = {
                admin: ['admin'],
                supervisor: ['admin', 'supervisor'],
                cajero: ['admin', 'supervisor', 'cajero'],
                cocina: ['admin', 'supervisor', 'cocina']
            };

            const autorizados =
                rolesPermitidos[rolMinimo] ||
                [rolMinimo];

            if (!autorizados.includes(rol)) {

                if (pagina !== 'dashboard.html') {
                    window.location.replace('dashboard.html');
                }

                return false;
            }
        }

        // 3. Validar páginas permitidas por rol
        if (!rolMinimo && ACCESO_POR_ROL[rol]) {

            const paginasPermitidas = ACCESO_POR_ROL[rol];

            if (
                pagina &&
                !paginasPermitidas.includes(pagina)
            ) {

                if (pagina !== 'dashboard.html') {
                    window.location.replace('dashboard.html');
                }

                return false;
            }
        }

        return true;
    }

    //  Escuchar cambios de autenticación 
    function escucharCambiosAuth(callback) {
        const sb = obtenerCliente();
        if (!sb) {
            return { data: { subscription: { unsubscribe: function () {} } } };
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

    //  Funciones públicas 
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
