/**
 * D'Monster - Utilidades portables y guardias de aislamiento para pruebas locales
 *
 * Garantias:
 *   - Cero rutas absolutas especificas de maquina o carpetas internas de IDE/agente.
 *   - Guardia fail-closed previa a cualquier operacion: rechaza URLs remotas o *.supabase.co.
 *   - Verificacion de js/env.js local activo mediante scripts/switch-env.mjs antes de lanzar Chrome.
 *   - Deteccion portable de Chrome/Chromium y Docker (nativo o WSL2).
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const switchEnvMod = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'switch-env.mjs')).href);

export function assertLocalSupabaseUrl(rawUrl, label = 'SUPABASE_URL') {
    const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!clean) {
        throw new Error(`BLOQUEO DE AISLAMIENTO: Falta ${label} local (ej. http://127.0.0.1:54321).`);
    }
    let parsed;
    try {
        parsed = new URL(clean);
    } catch {
        throw new Error(`BLOQUEO DE AISLAMIENTO: ${label} invalida ("${clean}").`);
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
    if (parsed.protocol !== 'http:' || !isLoopback || host.endsWith('.supabase.co')) {
        throw new Error(
            `BLOQUEO DE AISLAMIENTO: Solo se permite Supabase local loopback (http://127.0.0.1:* o http://localhost:*). Destino rechazado: ${parsed.origin}`
        );
    }
    return clean;
}

export function assertLocalActiveEnvFile(projectRoot = PROJECT_ROOT) {
    const status = switchEnvMod.inspectActiveEnv(projectRoot);
    if (!status.valido || status.entorno !== 'local') {
        throw new Error(
            `BLOQUEO DE AISLAMIENTO: js/env.js no esta en MODO LOCAL valido (estado=${status.estado}, detalle=${status.error || 'entorno=' + status.entorno}). ` +
            'Active el entorno local con "node scripts/switch-env.mjs local" antes de ejecutar pruebas de navegador.'
        );
    }
    assertLocalSupabaseUrl(status.supabaseUrl, 'js/env.js SUPABASE_URL');
    return status;
}

export function resolveResultsPath(filename) {
    const dir = process.env.TEST_RESULTS_DIR
        ? path.resolve(process.env.TEST_RESULTS_DIR)
        : path.join(PROJECT_ROOT, 'tests', '.results');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, filename);
}

export function resolveScreenshotsDir() {
    const dir = process.env.TEST_SCREENSHOTS_DIR
        ? path.resolve(process.env.TEST_SCREENSHOTS_DIR)
        : path.join(PROJECT_ROOT, 'tests', 'capturas');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

export function findChromeExecutable() {
    if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
        return process.env.CHROME_PATH;
    }

    const candidates = process.platform === 'win32'
        ? [
            path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
            path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
            path.join(process.env['LOCALAPPDATA'] || '', 'Google\\Chrome\\Application\\chrome.exe'),
            path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
            path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
        ]
        : process.platform === 'darwin'
            ? [
                '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                '/Applications/Chromium.app/Contents/MacOS/Chromium',
            ]
            : [
                '/usr/bin/google-chrome',
                '/usr/bin/google-chrome-stable',
                '/usr/bin/chromium',
                '/usr/bin/chromium-browser',
            ];

    for (const c of candidates) {
        if (c && fs.existsSync(c)) return c;
    }

    throw new Error(
        'No se encontro un binario compatible de Chrome/Chromium. Defina la variable de entorno CHROME_PATH con la ruta del ejecutable.'
    );
}

let _cachedDockerRunner = null;

function resolveDockerRunner() {
    if (_cachedDockerRunner) return _cachedDockerRunner;

    if (process.platform === 'win32' && process.env.WSL_DISTRO) {
        _cachedDockerRunner = { cmd: 'wsl', prefix: ['-d', process.env.WSL_DISTRO, '--', 'docker'] };
        return _cachedDockerRunner;
    }

    try {
        execFileSync('docker', ['version', '--format', '{{.Client.Version}}'], { stdio: 'ignore' });
        _cachedDockerRunner = { cmd: 'docker', prefix: [] };
        return _cachedDockerRunner;
    } catch (_) {
        if (process.platform === 'win32') {
            // Respaldo WSL2 en Windows cuando Docker Engine vive dentro de WSL sin Docker Desktop
            const distro = process.env.WSL_DISTRO || 'Ubuntu-24.04';
            _cachedDockerRunner = { cmd: 'wsl', prefix: ['-d', distro, '--', 'docker'] };
            return _cachedDockerRunner;
        }
        throw new Error('Docker no esta disponible en PATH. Inicie Docker o defina WSL_DISTRO en Windows.');
    }
}

export function execLocalPsql(sql) {
    const container = (process.env.PSQL_CONTAINER || 'supabase_db_dmonster-local').trim();
    if (!/^[a-zA-Z0-9_.-]+$/.test(container) || /prod/i.test(container)) {
        throw new Error(`BLOQUEO DE AISLAMIENTO: Nombre de contenedor local invalido: "${container}".`);
    }
    const runner = resolveDockerRunner();
    const args = [
        ...runner.prefix,
        'exec', '-i', container,
        'psql', '-U', 'postgres', '-d', 'postgres',
        '-t', '-A', '-F', '\t', '-v', 'ON_ERROR_STOP=1',
    ];
    return execFileSync(runner.cmd, args, { input: sql, encoding: 'utf8' }).trim();
}
