#!/usr/bin/env node
/**
 * D'Monster - Selector portable y seguro de entorno frontend (local / produccion)
 *
 * Comandos soportados:
 *   node scripts/switch-env.mjs local
 *   node scripts/switch-env.mjs produccion --confirmar-produccion
 *   node scripts/switch-env.mjs status
 *
 * Controles de seguridad:
 *   - Resuelve rutas desde la ubicacion del proyecto (independiente del CWD).
 *   - Analizador lexico estricto de solo datos: NO usa eval, Function ni import dinamico.
 *   - Rechaza codigo arbitrario, expresiones, template literals, claves secret/service_role,
 *     marcadores REEMPLAZAR e incoherencias entre ENTORNO, PROYECTO_ID y SUPABASE_URL.
 *   - Exige --confirmar-produccion para activar produccion.
 *   - Escritura segura mediante archivo temporal + verificacion readback/SHA-256 + renameSync.
 *   - Conserva intacto js/env.js previo ante cualquier fallo de validacion o escritura.
 *   - Nunca imprime claves ni credenciales, nunca realiza peticiones HTTP ni toca Docker/Storage.
 *
 * Limitacion operativa:
 *   Este script opera exclusivamente sobre archivos locales. NO puede cerrar pestanas abiertas
 *   del navegador ni inspeccionar operaciones POS pendientes en localStorage. Antes y despues de
 *   cambiar de entorno siga el protocolo obligatorio: verificar cero operaciones pendientes,
 *   cerrar todas las pestanas de http://127.0.0.1:5500, cambiar el entorno, recargar con
 *   Ctrl+Shift+R y confirmar el indicador visual en pantalla.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..');

const ALLOWED_KEYS = new Set([
    'ENTORNO',
    'PROYECTO_ID',
    'SUPABASE_URL',
    'SUPABASE_PUBLISHABLE_KEY',
]);

const TMP_TAG = '.env.js.dmonster-tmp-';

function normalizeForCompare(p) {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sha256Text(text) {
    return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function assertNotSymlink(filePath, label, fsImpl = fs) {
    let st;
    try {
        st = fsImpl.lstatSync(filePath);
    } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw new Error(`Error al inspeccionar ${label} ("${filePath}"): ${err.message}`);
    }
    if (st.isSymbolicLink()) {
        throw new Error(`BLOQUEO DE SEGURIDAD: Se detecto un enlace simbolico en ${label} ("${filePath}").`);
    }
    return st;
}

/**
 * Elimina comentarios // y /* *\/ respetando literales de cadena con comilla simple o doble.
 * Rechaza backticks (template literals) fuera de cadenas, comentarios sin cerrar y cadenas sin cerrar.
 */
function stripCommentsSafely(rawText, label) {
    let out = '';
    let i = 0;
    const len = rawText.length;

    while (i < len) {
        const ch = rawText[i];
        const next = i + 1 < len ? rawText[i + 1] : '';

        // Cadena con comilla simple o doble: conservar literalmente
        if (ch === "'" || ch === '"') {
            const quote = ch;
            out += ch;
            i++;
            let closed = false;
            while (i < len) {
                const c = rawText[i];
                if (c === '\n' || c === '\r') {
                    throw new Error(`Sintaxis invalida en ${label}: literal de cadena sin cerrar antes de salto de linea.`);
                }
                if (c === '\\') {
                    if (i + 1 >= len) {
                        throw new Error(`Sintaxis invalida en ${label}: secuencia de escape incompleta.`);
                    }
                    out += c + rawText[i + 1];
                    i += 2;
                    continue;
                }
                out += c;
                i++;
                if (c === quote) {
                    closed = true;
                    break;
                }
            }
            if (!closed) {
                throw new Error(`Sintaxis invalida en ${label}: cadena sin comilla de cierre.`);
            }
            continue;
        }

        // Prohibir template literals fuera de cadenas
        if (ch === '`') {
            throw new Error(`BLOQUEO DE SEGURIDAD: Template literal (backtick) no permitido en ${label}.`);
        }

        // Comentario de linea //
        if (ch === '/' && next === '/') {
            i += 2;
            while (i < len && rawText[i] !== '\n') i++;
            out += ' ';
            continue;
        }

        // Comentario de bloque /* ... */
        if (ch === '/' && next === '*') {
            i += 2;
            let closed = false;
            while (i + 1 < len) {
                if (rawText[i] === '*' && rawText[i + 1] === '/') {
                    i += 2;
                    closed = true;
                    break;
                }
                i++;
            }
            if (!closed) {
                throw new Error(`Sintaxis invalida en ${label}: comentario de bloque sin cerrar.`);
            }
            out += ' ';
            continue;
        }

        out += ch;
        i++;
    }

    return out;
}

/**
 * Analizador lexico estricto de solo datos para archivos de perfil window.DM_ENV.
 * NO ejecuta JavaScript (cero eval, cero Function, cero import dinamico).
 * Acepta exclusivamente:
 *   window.DM_ENV = Object.freeze({ ENTORNO: '...', PROYECTO_ID: '...', SUPABASE_URL: '...', SUPABASE_PUBLISHABLE_KEY: '...' });
 */
export function parseSafeEnvProfile(rawText, label = 'perfil') {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw new Error(`El archivo ${label} esta vacio.`);
    }
    if (rawText.includes('\0')) {
        throw new Error(`BLOQUEO DE SEGURIDAD: Caracter nulo detectado en ${label}.`);
    }
    if (rawText.length > 32768) {
        throw new Error(`BLOQUEO DE SEGURIDAD: El archivo ${label} supera el tamano maximo permitido (32 KB).`);
    }

    const cleaned = stripCommentsSafely(rawText, label).trim();

    // Debe coincidir exactamente con una unica declaracion window.DM_ENV = Object.freeze({ ... });
    const wrapperMatch = /^window\.DM_ENV\s*=\s*Object\.freeze\s*\(\s*(\{[\s\S]*\})\s*\)\s*;?$/.exec(cleaned);
    if (!wrapperMatch) {
        throw new Error(
            `BLOQUEO DE SEGURIDAD: ${label} no cumple el esquema declarativo estricto ` +
            'window.DM_ENV = Object.freeze({ ... }); (se rechaza codigo arbitrario o sentencias adicionales).'
        );
    }

    const objBody = wrapperMatch[1];
    let pos = 0;
    const n = objBody.length;

    function skipWs() {
        while (pos < n && /\s/.test(objBody[pos])) pos++;
    }

    function readQuotedString() {
        const quote = objBody[pos];
        if (quote !== "'" && quote !== '"') {
            throw new Error(`BLOQUEO DE SEGURIDAD: Se esperaba un literal de texto entre comillas en ${label}.`);
        }
        pos++;
        let val = '';
        while (pos < n) {
            const c = objBody[pos];
            if (c === '\\') {
                pos++;
                if (pos >= n) throw new Error(`Escape incompleto en ${label}.`);
                const esc = objBody[pos];
                if (esc === '\\' || esc === "'" || esc === '"') {
                    val += esc;
                } else {
                    throw new Error(`BLOQUEO DE SEGURIDAD: Secuencia de escape no permitida (\\${esc}) en ${label}.`);
                }
                pos++;
                continue;
            }
            if (c === quote) {
                pos++;
                return val;
            }
            val += c;
            pos++;
        }
        throw new Error(`Literal de texto sin cierre en ${label}.`);
    }

    function readKey() {
        skipWs();
        if (pos >= n) throw new Error(`Fin inesperado al leer clave en ${label}.`);
        const ch = objBody[pos];
        if (ch === "'" || ch === '"') {
            return readQuotedString();
        }
        let ident = '';
        while (pos < n && /[A-Za-z0-9_]/.test(objBody[pos])) {
            ident += objBody[pos];
            pos++;
        }
        if (!ident) {
            throw new Error(`BLOQUEO DE SEGURIDAD: Token inesperado al leer clave en ${label} (posicion ${pos}).`);
        }
        return ident;
    }

    skipWs();
    if (objBody[pos] !== '{') {
        throw new Error(`Se esperaba "{" al inicio del objeto de configuracion en ${label}.`);
    }
    pos++;

    const result = Object.create(null);
    const seenKeys = new Set();

    while (true) {
        skipWs();
        if (pos >= n) {
            throw new Error(`Objeto sin llave de cierre "}" en ${label}.`);
        }
        if (objBody[pos] === '}') {
            pos++;
            break;
        }

        const key = readKey();
        if (!ALLOWED_KEYS.has(key)) {
            throw new Error(`BLOQUEO DE SEGURIDAD: Clave no permitida "${key}" en ${label}.`);
        }
        if (seenKeys.has(key)) {
            throw new Error(`Clave duplicada "${key}" en ${label}.`);
        }
        seenKeys.add(key);

        skipWs();
        if (objBody[pos] !== ':') {
            throw new Error(`BLOQUEO DE SEGURIDAD: Se esperaba ":" tras "${key}" en ${label}.`);
        }
        pos++;

        skipWs();
        // Solo se admiten literales de cadena estaticos (cero expresiones, funciones, variables o concatenacion)
        if (objBody[pos] !== "'" && objBody[pos] !== '"') {
            throw new Error(
                `BLOQUEO DE SEGURIDAD: El valor de "${key}" en ${label} debe ser una cadena literal estatica (se rechazan expresiones o codigo).`
            );
        }
        const value = readQuotedString();
        result[key] = value;

        skipWs();
        if (objBody[pos] === ',') {
            pos++;
            continue;
        }
        if (objBody[pos] === '}') {
            pos++;
            break;
        }
        throw new Error(
            `BLOQUEO DE SEGURIDAD: Token inesperado tras el valor de "${key}" en ${label} (se esperaba "," o "}").`
        );
    }

    skipWs();
    if (pos !== n) {
        throw new Error(`BLOQUEO DE SEGURIDAD: Contenido residual no permitido despues del objeto en ${label}.`);
    }

    return {
        ENTORNO: result.ENTORNO,
        PROYECTO_ID: result.PROYECTO_ID,
        SUPABASE_URL: result.SUPABASE_URL,
        SUPABASE_PUBLISHABLE_KEY: result.SUPABASE_PUBLISHABLE_KEY,
    };
}

function isForbiddenPrivateKey(keyStr) {
    const k = keyStr.trim();
    if (/^sb_secret_/i.test(k)) return true;

    const parts = k.split('.');
    if (parts.length === 3) {
        try {
            const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
            const payload = JSON.parse(payloadJson);
            if (payload && String(payload.role || '').toLowerCase() === 'service_role') {
                return true;
            }
        } catch (_) {
            // No es JWT decodificable; continuar validacion normal
        }
    }
    return false;
}

/**
 * Replica exactamente la validacion fail-closed de js/supabase-client.js.
 */
export function validateEnvConfig(cfg, expectedEnv = null) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
        return { valido: false, error: 'Objeto de configuracion ausente o invalido.' };
    }

    const entorno = typeof cfg.ENTORNO === 'string' ? cfg.ENTORNO.trim().toLowerCase() : '';
    if (entorno !== 'local' && entorno !== 'produccion') {
        return { valido: false, error: 'ENTORNO invalido. Valores permitidos: "local" o "produccion".' };
    }

    if (expectedEnv && entorno !== expectedEnv) {
        return {
            valido: false,
            error: `Incoherencia de perfil: se solicito activar "${expectedEnv}", pero el perfil declara ENTORNO="${entorno}".`,
        };
    }

    const proyectoId = typeof cfg.PROYECTO_ID === 'string' ? cfg.PROYECTO_ID.trim() : '';
    if (!proyectoId || !/^[a-z0-9][a-z0-9-]{1,62}$/i.test(proyectoId) || /REEMPLAZAR/i.test(proyectoId)) {
        return {
            valido: false,
            error: 'PROYECTO_ID ausente, con marcador de plantilla (REEMPLAZAR) o formato invalido.',
        };
    }

    const rawUrl = typeof cfg.SUPABASE_URL === 'string' ? cfg.SUPABASE_URL.trim() : '';
    if (!rawUrl || /REEMPLAZAR/i.test(rawUrl)) {
        return { valido: false, error: 'SUPABASE_URL ausente o con marcador de plantilla (REEMPLAZAR).' };
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(rawUrl);
    } catch (_) {
        return { valido: false, error: 'SUPABASE_URL no tiene un formato de URL valido.' };
    }

    if (parsedUrl.username || parsedUrl.password) {
        return { valido: false, error: 'SUPABASE_URL no debe contener credenciales embebidas.' };
    }
    if ((parsedUrl.pathname && parsedUrl.pathname !== '/') || parsedUrl.search || parsedUrl.hash) {
        return { valido: false, error: 'SUPABASE_URL debe especificar unicamente el origen canonico (sin ruta, query ni hash).' };
    }

    const protocolo = parsedUrl.protocol.toLowerCase();
    const hostname = parsedUrl.hostname.toLowerCase();
    const puertoExplicito = parsedUrl.port ? String(parsedUrl.port) : '';

    if (puertoExplicito) {
        const pNum = Number(puertoExplicito);
        if (!Number.isInteger(pNum) || pNum < 1 || pNum > 65535) {
            return { valido: false, error: 'Puerto invalido en SUPABASE_URL.' };
        }
    }

    const esLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
    const matchSupabaseCloud = /^([a-z0-9]{10,40})\.supabase\.co$/.exec(hostname);

    if (entorno === 'local') {
        if (protocolo !== 'http:') {
            return { valido: false, error: 'Entorno "local" requiere protocolo http: (combinacion incoherente bloqueada).' };
        }
        if (!esLoopback || matchSupabaseCloud) {
            return { valido: false, error: 'Entorno "local" solo permite hosts loopback (127.0.0.1 o localhost). URL remota rechazada.' };
        }
        if (!puertoExplicito) {
            return { valido: false, error: 'Entorno "local" requiere un puerto explicito (ej. http://127.0.0.1:54321).' };
        }
    }

    if (entorno === 'produccion') {
        if (protocolo !== 'https:') {
            return { valido: false, error: 'Entorno "produccion" requiere protocolo https:.' };
        }
        if (esLoopback || !matchSupabaseCloud) {
            return { valido: false, error: 'Entorno "produccion" requiere un dominio valido *.supabase.co (URL local o no reconocida rechazada).' };
        }
        if (puertoExplicito && puertoExplicito !== '443') {
            return { valido: false, error: 'Entorno "produccion" solo permite el puerto HTTPS estandar (443).' };
        }
        const refSubdominio = matchSupabaseCloud[1];
        if (proyectoId.toLowerCase() !== refSubdominio.toLowerCase()) {
            return { valido: false, error: 'Incoherencia entre PROYECTO_ID y el subdominio de SUPABASE_URL en produccion.' };
        }
    }

    const publishableKey = typeof cfg.SUPABASE_PUBLISHABLE_KEY === 'string'
        ? cfg.SUPABASE_PUBLISHABLE_KEY.trim()
        : '';

    if (!publishableKey || /REEMPLAZAR/i.test(publishableKey)) {
        return { valido: false, error: 'SUPABASE_PUBLISHABLE_KEY ausente o con marcador de plantilla (REEMPLAZAR).' };
    }

    if (isForbiddenPrivateKey(publishableKey)) {
        return {
            valido: false,
            error: 'BLOQUEO DE SEGURIDAD: Se detecto una clave privada (sb_secret_* o JWT service_role) prohibida en el navegador.',
        };
    }

    const puertoEfectivo = puertoExplicito || (protocolo === 'https:' ? '443' : '80');
    const canonicalOrigin = `${protocolo}//${hostname}:${puertoEfectivo}`;
    const supabaseUrl = (protocolo === 'https:' && puertoEfectivo === '443')
        ? `${protocolo}//${hostname}`
        : canonicalOrigin;

    return {
        valido: true,
        entorno,
        proyectoId: proyectoId.toLowerCase(),
        supabaseUrl,
        canonicalOrigin,
        publishableKey,
    };
}

export function renderCanonicalEnvJs(validated) {
    return (
        '// =============================================================================\n' +
        '// D\'Monster - Configuracion activa del entorno frontend (generado por switch-env.mjs)\n' +
        '// Archivo ignorado por Git. No incluir claves secret ni service_role.\n' +
        '// =============================================================================\n\n' +
        'window.DM_ENV = Object.freeze({\n' +
        `    ENTORNO: ${JSON.stringify(validated.entorno)},\n` +
        `    PROYECTO_ID: ${JSON.stringify(validated.proyectoId)},\n` +
        `    SUPABASE_URL: ${JSON.stringify(validated.supabaseUrl)},\n` +
        `    SUPABASE_PUBLISHABLE_KEY: ${JSON.stringify(validated.publishableKey)}\n` +
        '});\n'
    );
}

/**
 * Inspecciona el estado actual de js/env.js sin exponer claves ni credenciales.
 */
export function inspectActiveEnv(projectRoot = DEFAULT_PROJECT_ROOT, ioHooks = {}) {
    const fsImpl = ioHooks.fs || fs;
    const jsDir = path.join(projectRoot, 'js');
    const envPath = path.join(jsDir, 'env.js');

    try {
        assertNotSymlink(jsDir, 'directorio js/', fsImpl);
        const st = assertNotSymlink(envPath, 'js/env.js', fsImpl);
        if (!st) {
            return {
                existe: false,
                valido: false,
                estado: 'AUSENTE',
                entorno: null,
                proyectoId: null,
                supabaseUrl: null,
                error: 'js/env.js no existe (el navegador quedara bloqueado fail-closed).',
            };
        }
        if (!st.isFile()) {
            return {
                existe: true,
                valido: false,
                estado: 'INVALIDO',
                entorno: null,
                proyectoId: null,
                supabaseUrl: null,
                error: 'js/env.js no es un archivo regular.',
            };
        }
        const raw = fsImpl.readFileSync(envPath, 'utf8');
        const parsed = parseSafeEnvProfile(raw, 'js/env.js');
        const valid = validateEnvConfig(parsed, null);
        if (!valid.valido) {
            return {
                existe: true,
                valido: false,
                estado: 'INVALIDO',
                entorno: parsed.ENTORNO || null,
                proyectoId: parsed.PROYECTO_ID || null,
                supabaseUrl: null,
                error: valid.error,
            };
        }
        return {
            existe: true,
            valido: true,
            estado: valid.entorno === 'local' ? 'MODO LOCAL' : 'PRODUCCION',
            entorno: valid.entorno,
            proyectoId: valid.proyectoId,
            supabaseUrl: valid.supabaseUrl,
            clavePublicaEstado: 'configurada (oculta por seguridad)',
            error: null,
        };
    } catch (err) {
        return {
            existe: fsImpl.existsSync(envPath),
            valido: false,
            estado: 'INVALIDO',
            entorno: null,
            proyectoId: null,
            supabaseUrl: null,
            error: err.message,
        };
    }
}

function describeRemainingEnv(activeStatus) {
    if (!activeStatus.existe) {
        return 'Entorno que permanece activo: NINGUNO (js/env.js ausente -> bloqueado fail-closed).';
    }
    if (!activeStatus.valido) {
        return `Entorno que permanece activo: CONFIGURACION INVALIDA (${activeStatus.error}).`;
    }
    return `Entorno que permanece activo sin cambios: ${activeStatus.estado} (proyecto=${activeStatus.proyectoId}, url=${activeStatus.supabaseUrl}).`;
}

/**
 * Cambia js/env.js hacia el perfil solicitado tras validacion completa y escritura atomica.
 */
export function switchEnvironment(
    { target, confirmProd = false, projectRoot = DEFAULT_PROJECT_ROOT },
    ioHooks = {}
) {
    const fsImpl = ioHooks.fs || fs;
    const writeFileImpl = ioHooks.writeFileSync || ((p, c, enc) => fsImpl.writeFileSync(p, c, enc));
    const renameImpl = ioHooks.renameSync || ((a, b) => fsImpl.renameSync(a, b));

    const jsDir = path.join(projectRoot, 'js');
    const activeEnvPath = path.join(jsDir, 'env.js');
    const beforeStatus = inspectActiveEnv(projectRoot, ioHooks);

    if (target !== 'local' && target !== 'produccion') {
        throw new Error(
            `Entorno no reconocido: "${target}". Use "local", "produccion --confirmar-produccion" o "status".\n` +
            describeRemainingEnv(beforeStatus)
        );
    }

    if (target === 'produccion' && !confirmProd) {
        throw new Error(
            'BLOQUEO DE SEGURIDAD: Activar el entorno de produccion requiere confirmacion expresa mediante --confirmar-produccion.\n' +
            describeRemainingEnv(beforeStatus)
        );
    }

    const profileFileName = target === 'local' ? 'env.local.js' : 'env.prod.js';
    const profilePath = path.join(jsDir, profileFileName);

    // 1. Validar que ni js/, ni el perfil origen ni el destino sean symlinks
    try {
        assertNotSymlink(jsDir, 'directorio js/', fsImpl);
        const profStat = assertNotSymlink(profilePath, `js/${profileFileName}`, fsImpl);
        if (!profStat || !profStat.isFile()) {
            throw new Error(
                `No existe el archivo de perfil requerido: "js/${profileFileName}". ` +
                `Cree primero dicho perfil a partir de "js/${target === 'local' ? 'env.local.example.js' : 'env.prod.example.js'}".`
            );
        }
        assertNotSymlink(activeEnvPath, 'js/env.js', fsImpl);
    } catch (err) {
        throw new Error(`${err.message}\n${describeRemainingEnv(beforeStatus)}`);
    }

    // 2. Leer y analizar estrictamente el perfil (sin eval/Function/import)
    let parsed;
    let validated;
    try {
        const rawProfile = fsImpl.readFileSync(profilePath, 'utf8');
        parsed = parseSafeEnvProfile(rawProfile, `js/${profileFileName}`);
        validated = validateEnvConfig(parsed, target);
        if (!validated.valido) {
            throw new Error(validated.error);
        }
    } catch (err) {
        throw new Error(`Validacion fallida en js/${profileFileName}: ${err.message}\n${describeRemainingEnv(beforeStatus)}`);
    }

    // 3. Generar salida canonica segura y escribir mediante archivo temporal + verificacion SHA-256 + rename
    const canonicalOutput = renderCanonicalEnvJs(validated);
    const expectedHash = sha256Text(canonicalOutput);
    const tmpPath = path.join(jsDir, `${TMP_TAG}${process.pid}-${Date.now()}`);

    try {
        writeFileImpl(tmpPath, canonicalOutput, 'utf8');

        const stagedContent = fsImpl.readFileSync(tmpPath, 'utf8');
        const stagedHash = sha256Text(stagedContent);
        if (stagedHash !== expectedHash) {
            throw new Error('Fallo verificacion readback/SHA-256 sobre archivo temporal antes de sustituir js/env.js.');
        }

        // Revalidar el archivo temporal con el analizador estricto antes de promoverlo
        const reParsed = parseSafeEnvProfile(stagedContent, 'archivo temporal');
        const reValid = validateEnvConfig(reParsed, target);
        if (!reValid.valido) {
            throw new Error(`Revalidacion temporal fallida: ${reValid.error}`);
        }

        renameImpl(tmpPath, activeEnvPath);

        const finalContent = fsImpl.readFileSync(activeEnvPath, 'utf8');
        const finalHash = sha256Text(finalContent);
        if (finalHash !== expectedHash) {
            throw new Error('Fallo verificacion readback/SHA-256 tras escribir js/env.js.');
        }
    } catch (err) {
        try {
            if (fsImpl.existsSync(tmpPath)) fsImpl.unlinkSync(tmpPath);
        } catch (_) {}
        const afterErrStatus = inspectActiveEnv(projectRoot, ioHooks);
        throw new Error(
            `Error de escritura segura al actualizar js/env.js: ${err.message}\n` +
            describeRemainingEnv(afterErrStatus)
        );
    }

    const afterStatus = inspectActiveEnv(projectRoot, ioHooks);
    return {
        ok: true,
        anterior: beforeStatus,
        actual: afterStatus,
        perfilOrigen: `js/${profileFileName}`,
        destino: 'js/env.js',
        sha256: expectedHash,
    };
}

function parseCliArgs(argv) {
    const args = [...argv];
    let command = '';
    let confirmProd = false;

    for (const arg of args) {
        if (arg === '--help' || arg === '-h') {
            return { help: true };
        } else if (arg === '--confirmar-produccion') {
            confirmProd = true;
        } else if (!command && !arg.startsWith('-')) {
            command = arg.trim().toLowerCase();
        } else {
            throw new Error(`Argumento no reconocido: "${arg}".`);
        }
    }

    if (!command) {
        throw new Error('Debe indicar un comando: local | produccion --confirmar-produccion | status');
    }

    return { help: false, command, confirmProd };
}

function printProtocolReminder() {
    console.log('\nProtocolo obligatorio de navegador (este script NO cierra pestanas ni inspecciona localStorage):');
    console.log('  1. Compruebe que no existan operaciones POS pendientes en el entorno anterior.');
    console.log('  2. Cierre TODAS las pestanas abiertas de http://127.0.0.1:5500.');
    console.log('  3. Abra http://127.0.0.1:5500/login.html con recarga sin cache (Ctrl+Shift+R).');
    console.log('  4. Verifique el indicador visual del entorno en pantalla (sin borrar localStorage ni Cookies/Datos de sitios).');
}

function runCli() {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.help) {
        console.log(
            'Uso:\n' +
            '  node scripts/switch-env.mjs local\n' +
            '  node scripts/switch-env.mjs produccion --confirmar-produccion\n' +
            '  node scripts/switch-env.mjs status\n\n' +
            'Nota: Resuelve las rutas desde la raiz del proyecto sin depender del directorio actual.\n' +
            'No imprime credenciales, no realiza solicitudes de red y no modifica localStorage ni Docker.'
        );
        return;
    }

    if (parsed.command === 'status') {
        const st = inspectActiveEnv(DEFAULT_PROJECT_ROOT);
        console.log(`Estado actual de js/env.js (proyecto: ${DEFAULT_PROJECT_ROOT})`);
        console.log(`- Estado:       ${st.estado}`);
        console.log(`- Valido:       ${st.valido ? 'SI' : 'NO'}`);
        console.log(`- Entorno:      ${st.entorno || '-'}`);
        console.log(`- Proyecto ID:  ${st.proyectoId || '-'}`);
        console.log(`- Supabase URL: ${st.supabaseUrl || '-'}`);
        console.log(`- Clave:        ${st.valido ? st.clavePublicaEstado : 'no validada (oculta)'}`);
        if (st.error) {
            console.log(`- Detalle:      ${st.error}`);
            process.exitCode = 2;
        }
        return;
    }

    const res = switchEnvironment({
        target: parsed.command,
        confirmProd: parsed.confirmProd,
        projectRoot: DEFAULT_PROJECT_ROOT,
    });

    console.log(`Entorno frontend actualizado correctamente -> ${res.actual.estado}`);
    console.log(`- Perfil origen: ${res.perfilOrigen}`);
    console.log(`- Archivo:       ${res.destino} (SHA-256: ${res.sha256.slice(0, 16)}...)`);
    console.log(`- Entorno:       ${res.actual.entorno}`);
    console.log(`- Proyecto ID:   ${res.actual.proyectoId}`);
    console.log(`- Supabase URL:  ${res.actual.supabaseUrl}`);
    console.log(`- Clave:         ${res.actual.clavePublicaEstado}`);
    printProtocolReminder();
}

const isDirectRun =
    process.argv[1] &&
    normalizeForCompare(path.resolve(process.argv[1])) === normalizeForCompare(__filename);

if (isDirectRun) {
    try {
        runCli();
    } catch (err) {
        console.error('ERROR:', err.message);
        process.exit(1);
    }
}

