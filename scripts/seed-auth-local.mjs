#!/usr/bin/env node
/**
 * D'Monster - Inicializacion reproducible de usuarios de prueba locales
 * Utiliza exclusivamente la Supabase Auth Admin API contra el entorno local.
 * No inserta registros directamente en auth.users ni expone secretos en consola.
 *
 * Variables de entorno requeridas (extraidas de `supabase status -o env`):
 *   SUPABASE_URL              (obligatoriamente http://127.0.0.1:* o http://localhost:*)
 *   SUPABASE_ANON_KEY         (o PUBLISHABLE_KEY local)
 *   SUPABASE_SERVICE_ROLE_KEY (o SECRET_KEY local; solo para este script local)
 *   LOCAL_TEST_PASSWORD       (opcional; defecto: DMonsterLocal2026!)
 */

const SUPABASE_URL = (process.env.SUPABASE_URL || process.env.API_URL || '').trim().replace(/\/+$/, '');
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || process.env.ANON_KEY || process.env.PUBLISHABLE_KEY || '').trim();
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SERVICE_ROLE_KEY || process.env.SECRET_KEY || '').trim();
const DEFAULT_PASSWORD = (process.env.LOCAL_TEST_PASSWORD || 'DMonsterLocal2026!').trim();

// 1. Guardia estricta anti-produccion (fail-closed)
function assertLocalUrl(rawUrl) {
    if (!rawUrl) {
        throw new Error('Falta SUPABASE_URL (o API_URL). Operacion bloqueada.');
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error('SUPABASE_URL invalida. Operacion bloqueada.');
    }
    const isLocalHost = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const isHttp = parsed.protocol === 'http:';
    if (!isLocalHost || !isHttp) {
        throw new Error(
            `BLOQUEO DE SEGURIDAD: Este script solo permite destinos locales http://127.0.0.1 o http://localhost. Destino rechazado: ${parsed.origin}`
        );
    }
}

assertLocalUrl(SUPABASE_URL);

if (!ANON_KEY || !SERVICE_KEY) {
    throw new Error('Faltan SUPABASE_ANON_KEY/PUBLISHABLE_KEY o SUPABASE_SERVICE_ROLE_KEY/SECRET_KEY locales.');
}

const TEST_USERS = [
    { email: 'admin@dmonster.local',      nombre: 'Admin Prueba',      rol: 'admin',      turno: 'manana' },
    { email: 'supervisor@dmonster.local', nombre: 'Supervisor Prueba', rol: 'supervisor', turno: 'manana' },
    { email: 'cajero1@dmonster.local',    nombre: 'Cajero Uno Prueba', rol: 'cajero',     turno: 'manana' },
    { email: 'cajero2@dmonster.local',    nombre: 'Cajero Dos Prueba', rol: 'cajero',     turno: 'tarde'  },
    { email: 'cocina@dmonster.local',     nombre: 'Cocina Prueba',     rol: 'cocina',     turno: 'manana' },
    { email: 'cliente@dmonster.local',    nombre: 'Cliente Prueba',    rol: 'cliente',    turno: 'manana' },
];

async function fetchJson(url, options = {}) {
    const res = await fetch(url, options);
    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = { raw: text };
    }
    return { ok: res.ok, status: res.status, data: json };
}

async function listAuthUsers() {
    const res = await fetchJson(`${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=200`, {
        method: 'GET',
        headers: {
            apikey: SERVICE_KEY,
            Authorization: `Bearer ${SERVICE_KEY}`,
        },
    });
    if (!res.ok) {
        throw new Error(`Error al listar usuarios Auth (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return Array.isArray(res.data?.users) ? res.data.users : [];
}

async function ensureAuthUser(spec, existingByEmail) {
    const existing = existingByEmail.get(spec.email.toLowerCase());
    if (existing) {
        const upd = await fetchJson(`${SUPABASE_URL}/auth/v1/admin/users/${existing.id}`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                apikey: SERVICE_KEY,
                Authorization: `Bearer ${SERVICE_KEY}`,
            },
            body: JSON.stringify({
                password: DEFAULT_PASSWORD,
                email_confirm: true,
                user_metadata: { nombre: spec.nombre },
            }),
        });
        if (!upd.ok) {
            throw new Error(`No se pudo actualizar ${spec.email} (${upd.status}): ${JSON.stringify(upd.data)}`);
        }
        return { id: existing.id, created: false };
    }

    const crt = await fetchJson(`${SUPABASE_URL}/auth/v1/admin/users`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            apikey: SERVICE_KEY,
            Authorization: `Bearer ${SERVICE_KEY}`,
        },
        body: JSON.stringify({
            email: spec.email,
            password: DEFAULT_PASSWORD,
            email_confirm: true,
            user_metadata: { nombre: spec.nombre },
        }),
    });
    if (!crt.ok || !crt.data?.id) {
        throw new Error(`No se pudo crear ${spec.email} (${crt.status}): ${JSON.stringify(crt.data)}`);
    }
    return { id: crt.data.id, created: true };
}

async function getProfileAsService(userId) {
    const res = await fetchJson(
        `${SUPABASE_URL}/rest/v1/perfiles_usuarios?id=eq.${encodeURIComponent(userId)}&select=id,rol,nombre,turno,activo`,
        {
            method: 'GET',
            headers: {
                apikey: SERVICE_KEY,
                Authorization: `Bearer ${SERVICE_KEY}`,
            },
        }
    );
    if (!res.ok) {
        throw new Error(`Error al leer perfil ${userId} (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return Array.isArray(res.data) && res.data.length > 0 ? res.data[0] : null;
}

async function bootstrapAdminProfile(adminId, spec) {
    // Bootstrap inicial exclusivamente local via service_role (auth.uid() es NULL,
    // por lo que trg_proteger_cambio_rol permite promover al primer admin local).
    const res = await fetchJson(
        `${SUPABASE_URL}/rest/v1/perfiles_usuarios?id=eq.${encodeURIComponent(adminId)}`,
        {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                Prefer: 'return=representation',
                apikey: SERVICE_KEY,
                Authorization: `Bearer ${SERVICE_KEY}`,
            },
            body: JSON.stringify({
                rol: 'admin',
                nombre: spec.nombre,
                turno: spec.turno,
                activo: true,
            }),
        }
    );
    if (!res.ok) {
        throw new Error(`Error al promover admin local (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return res.data;
}

async function signInUser(email) {
    const res = await fetchJson(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            apikey: ANON_KEY,
        },
        body: JSON.stringify({ email, password: DEFAULT_PASSWORD }),
    });
    if (!res.ok || !res.data?.access_token) {
        throw new Error(`Error de login para ${email} (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return res.data.access_token;
}

async function assignRoleViaAdminRpc(adminJwt, targetId, spec) {
    const res = await fetchJson(`${SUPABASE_URL}/rest/v1/rpc/fn_asignar_rol_usuario`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            apikey: ANON_KEY,
            Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({
            p_usuario_id: targetId,
            p_nuevo_rol: spec.rol,
            p_nombre: spec.nombre,
            p_turno: spec.turno,
        }),
    });
    if (!res.ok || res.data?.error) {
        throw new Error(`fn_asignar_rol_usuario fallo para ${spec.email}: ${JSON.stringify(res.data)}`);
    }
    return res.data;
}

async function verifyMyProfile(userJwt) {
    const res = await fetchJson(`${SUPABASE_URL}/rest/v1/rpc/fn_mi_perfil`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            apikey: ANON_KEY,
            Authorization: `Bearer ${userJwt}`,
        },
        body: JSON.stringify({}),
    });
    if (!res.ok || res.data?.error) {
        throw new Error(`fn_mi_perfil fallo (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return res.data;
}

async function main() {
    console.log(`Destino local verificado: ${SUPABASE_URL}`);

    const existingUsers = await listAuthUsers();
    const existingByEmail = new Map(existingUsers.map((u) => [(u.email || '').toLowerCase(), u]));

    const provisioned = [];

    for (const spec of TEST_USERS) {
        const { id, created } = await ensureAuthUser(spec, existingByEmail);
        const profileAfterTrigger = await getProfileAsService(id);
        if (!profileAfterTrigger) {
            throw new Error(`Trigger trg_crear_perfil_usuario no creo perfil para ${spec.email}`);
        }
        provisioned.push({ ...spec, id, created, triggerRolInicial: profileAfterTrigger.rol });
    }

    // Promover admin inicial (bootstrap local)
    const adminEntry = provisioned.find((u) => u.rol === 'admin');
    await bootstrapAdminProfile(adminEntry.id, adminEntry);

    // Autenticar como admin y asignar el resto de roles mediante la RPC oficial fn_asignar_rol_usuario
    const adminJwt = await signInUser(adminEntry.email);

    for (const user of provisioned) {
        if (user.id === adminEntry.id) continue;
        await assignRoleViaAdminRpc(adminJwt, user.id, user);
    }

    // Verificar login real + fn_mi_perfil() para cada uno de los 6 usuarios
    console.log('\nResumen de usuarios locales verificados:');
    for (const user of provisioned) {
        const jwt = await signInUser(user.email);
        const perfil = await verifyMyProfile(jwt);
        console.log(
            `- ${user.email} | id=${user.id} | accion=${user.created ? 'creado' : 'actualizado'} | trigger_inicial=${user.triggerRolInicial} | rol_final=${perfil.rol} | turno=${perfil.turno} | activo=${perfil.activo} | login=OK`
        );
    }
}

main().catch((err) => {
    console.error('ERROR:', err.message);
    process.exit(1);
});
