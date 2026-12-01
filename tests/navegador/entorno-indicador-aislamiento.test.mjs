import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { PROJECT_ROOT, assertLocalSupabaseUrl, assertLocalActiveEnvFile, execLocalPsql, findChromeExecutable, resolveResultsPath, resolveScreenshotsDir } from '../_lib/entorno-pruebas.mjs';

const HTTP_PORT = 5500;
const APP_ORIGIN = `http://127.0.0.1:${HTTP_PORT}`;
assertLocalSupabaseUrl(process.env.SUPABASE_URL || 'http://127.0.0.1:54321');
assertLocalActiveEnvFile();
const CHROME_PATH = findChromeExecutable();
const CDP_PORT = 9235;
const ARTIFACT_DIR = resolveScreenshotsDir();
const PROFILE_DIR = path.join(os.tmpdir(), `dmonster_fase5_chrome_${Date.now()}`);
const PASSWORD = process.env.LOCAL_TEST_PASSWORD || 'DMonsterLocal2026!';

const FICTITIOUS_PROD_ENV_JS = [
    '// Perfil ficticio de produccion solo para pruebas locales (bloqueo activo de red)',
    'window.DM_ENV = Object.freeze({',
    "    ENTORNO: 'produccion',",
    "    PROYECTO_ID: 'ficticioprod12345',",
    "    SUPABASE_URL: 'https://ficticioprod12345.supabase.co',",
    "    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_ficticia_prod_visual_test_0001'",
    '});',
].join('\n');

const INVALID_SECRET_ENV_JS = [
    'window.DM_ENV = Object.freeze({',
    "    ENTORNO: 'local',",
    "    PROYECTO_ID: 'dmonster-local',",
    "    SUPABASE_URL: 'http://127.0.0.1:54321',",
    "    SUPABASE_PUBLISHABLE_KEY: '" + 'sb_' + "secret_ficticia_prohibida_en_ui_9999'",
    '});',
].join('\n');

// Control dinamico del archivo /js/env.js servido en pruebas sin modificar el js/env.js real en disco
let envOverrideMode = 'real_local'; // 'real_local' | 'fictitious_prod' | 'missing_404' | 'invalid_secret'

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
};

function startStaticServer() {
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const u = new URL(req.url, APP_ORIGIN);
            let relPath = decodeURIComponent(u.pathname);
            if (relPath === '/' || relPath === '') relPath = '/Index.html';

            if (relPath === '/js/env.js' && envOverrideMode !== 'real_local') {
                if (envOverrideMode === 'missing_404') {
                    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
                    res.end('Not found (simulated missing js/env.js)');
                    return;
                }
                if (envOverrideMode === 'fictitious_prod') {
                    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
                    res.end(FICTITIOUS_PROD_ENV_JS);
                    return;
                }
                if (envOverrideMode === 'invalid_secret') {
                    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
                    res.end(INVALID_SECRET_ENV_JS);
                    return;
                }
            }

            const absPath = path.resolve(PROJECT_ROOT, '.' + relPath);
            if (!absPath.startsWith(PROJECT_ROOT) || !fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }
            const ext = path.extname(absPath).toLowerCase();
            res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
            fs.createReadStream(absPath).pipe(res);
        });
        server.on('error', reject);
        server.listen(HTTP_PORT, '127.0.0.1', () => resolve(server));
    });
}

function psql(sql) {
    return execLocalPsql(sql);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launchChrome(userDataDir) {
    fs.mkdirSync(userDataDir, { recursive: true });
    const proc = spawn(
        CHROME_PATH,
        [
            '--headless=new',
            `--remote-debugging-port=${CDP_PORT}`,
            `--user-data-dir=${userDataDir}`,
            '--window-size=1280,820',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-gpu',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            'about:blank',
        ],
        { stdio: 'ignore', windowsHide: true }
    );
    for (let i = 0; i < 40; i++) {
        try {
            const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
            if (r.ok) return { proc, versionInfo: await r.json() };
        } catch (_) {}
        await sleep(250);
    }
    proc.kill();
    throw new Error('No se pudo conectar a Chrome DevTools Protocol.');
}

async function stopChrome(chromeObj) {
    if (!chromeObj?.proc) return;
    try { chromeObj.proc.kill('SIGTERM'); } catch (_) {}
    await sleep(500);
    if (chromeObj.proc.exitCode === null) {
        try { execFileSync('taskkill', ['/PID', String(chromeObj.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
        await sleep(300);
    }
}

class CDPClient {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.id = 0;
        this.pending = new Map();
        this.listeners = new Map();
    }
    async connect() {
        this.ws = new WebSocket(this.wsUrl);
        await new Promise((resolve, reject) => {
            this.ws.addEventListener('open', resolve, { once: true });
            this.ws.addEventListener('error', reject, { once: true });
        });
        this.ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(String(ev.data));
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
                else resolve(msg.result);
            } else if (msg.method) {
                for (const fn of (this.listeners.get(msg.method) || [])) {
                    try { fn(msg.params); } catch (e) { console.error('CDP listener err:', e); }
                }
            }
        });
    }
    send(method, params = {}) {
        const id = ++this.id;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
    on(method, fn) {
        if (!this.listeners.has(method)) this.listeners.set(method, []);
        this.listeners.get(method).push(fn);
    }
    off(method, fn) {
        this.listeners.set(method, (this.listeners.get(method) || []).filter((x) => x !== fn));
    }
    async eval(expression) {
        const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (res.exceptionDetails) {
            throw new Error(`Browser eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
        }
        return res.result?.value;
    }
    async navigate(url, waitMs = 1000) {
        const loaded = new Promise((resolve) => {
            const h = () => { this.off('Page.loadEventFired', h); resolve(); };
            this.on('Page.loadEventFired', h);
            setTimeout(() => { this.off('Page.loadEventFired', h); resolve(); }, 12000);
        });
        await this.send('Page.navigate', { url });
        await loaded;
        if (waitMs > 0) await sleep(waitMs);
    }
    async capturePng(outFilePath) {
        const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(outFilePath, Buffer.from(data, 'base64'));
        return outFilePath;
    }
    close() { try { this.ws?.close(); } catch (_) {} }
}

const blockedRemoteRequests = [];
const sentRemoteRequests = [];

async function openTab(url = 'about:blank') {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    const target = await r.json();
    const client = new CDPClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });

    // BLOQUEO PREVENTIVO ACTIVO (Seccion 6 #7): abortar ANTES de enviar cualquier solicitud a *.supabase.co
    await client.send('Fetch.enable', {
        patterns: [{ urlPattern: '*supabase.co*', requestStage: 'Request' }],
    });
    client.on('Fetch.requestPaused', async (p) => {
        blockedRemoteRequests.push({ url: p.request.url, method: p.request.method, ts: Date.now() });
        await client.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' });
    });

    // Verificacion complementaria: confirmar que ninguna solicitud a *.supabase.co reciba respuesta real
    client.on('Network.responseReceived', (p) => {
        try {
            const u = new URL(p.response.url);
            if (u.hostname.endsWith('.supabase.co')) {
                sentRemoteRequests.push({ url: p.response.url, status: p.response.status });
            }
        } catch (_) {}
    });

    client.on('Page.javascriptDialogOpening', async () => {
        await client.send('Page.handleJavaScriptDialog', { accept: true });
    });

    return { targetId: target.id, client };
}

async function closeTab(tabObj) {
    if (!tabObj) return;
    tabObj.client.close();
    try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${tabObj.targetId}`); } catch (_) {}
}

async function waitFor(fn, timeoutMs = 12000, intervalMs = 150) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const v = await fn();
        if (v) return v;
        await sleep(intervalMs);
    }
    return false;
}

async function readBadgeState(client) {
    return await client.eval(`(() => {
        const el = document.getElementById('dm-indicador-entorno');
        if (!el) return { exists: false };
        const cs = getComputedStyle(el);
        return {
            exists: true,
            estado: el.getAttribute('data-dm-env-estado'),
            texto: el.textContent.trim(),
            title: el.getAttribute('title') || '',
            bg: cs.backgroundColor,
            color: cs.color,
            hasButton: Boolean(el.querySelector('button, a, select, input')),
            hasCredLeak: /sb_(?:publishable|secret)_|eyJ[A-Za-z0-9_-]{15,}/i.test(el.textContent + ' ' + (el.getAttribute('title') || '')),
            clientNull: window.dm?.supabase === null,
            envEntorno: window.dm?.env?.entorno || null
        };
    })()`);
}

const results = [];
const screenshots = [];
function record(id, tipo, nombre, estado, evidencia) {
    results.push({ id, tipo, nombre, estado, evidencia });
    console.log(`[${id}] ${tipo.padEnd(21)} | ${estado.padEnd(4)} | ${nombre} :: ${evidencia}`);
}

const server = await startStaticServer();
const chrome = await launchChrome(PROFILE_DIR);
let tab = await openTab('about:blank');

try {
    // =========================================================================
    // 15a. Indicador visual: MODO LOCAL (ambar) en login.html y dashboard.html + login UI real
    // =========================================================================
    envOverrideMode = 'real_local';
    await tab.client.navigate(`${APP_ORIGIN}/login.html`, 1000);
    const badgeLocalLogin = await readBadgeState(tab.client);
    const shotLocalLogin = await tab.client.capturePng(path.join(ARTIFACT_DIR, 'badge_fase5_modo_local_login.png'));
    screenshots.push({ estado: 'MODO LOCAL (login.html)', path: shotLocalLogin });

    // Login real via #form-login como cajero1@dmonster.local
    await tab.client.eval(`(() => {
        document.getElementById('email').value = 'cajero1@dmonster.local';
        document.getElementById('password').value = ${JSON.stringify(PASSWORD)};
        document.querySelector('#form-login button[type="submit"], button[type="submit"]').click();
    })()`);
    const landedDash = await waitFor(async () => {
        const href = await tab.client.eval(`window.location.href`).catch(() => '');
        if (!href.includes('dashboard.html')) return false;
        return await tab.client.eval(`Boolean(document.getElementById('select-plato') && document.getElementById('select-plato').options.length > 1 && !document.body.classList.contains('auth-pendiente'))`).catch(() => false);
    }, 15000);

    const badgeLocalDash = await readBadgeState(tab.client);
    const shotLocalDash = await tab.client.capturePng(path.join(ARTIFACT_DIR, 'badge_fase5_modo_local_dashboard.png'));
    screenshots.push({ estado: 'MODO LOCAL (dashboard.html)', path: shotLocalDash });

    // Verificar 7 paginas conectadas a Supabase vs 3 paginas publicas estaticas
    const pageChecks = {};
    for (const p of ['menu.html', 'pedidos.html', 'historial.html', 'gestionar-carta.html', 'personal.html']) {
        const tTmp = await openTab('about:blank');
        await tTmp.client.navigate(`${APP_ORIGIN}/${p}`, 900);
        pageChecks[p] = await readBadgeState(tTmp.client);
        await closeTab(tTmp);
    }
    for (const p of ['Index.html', 'Nosotros.html', 'contacto.html']) {
        const tTmp = await openTab('about:blank');
        await tTmp.client.navigate(`${APP_ORIGIN}/${p}`, 600);
        pageChecks[p] = await readBadgeState(tTmp.client);
        await closeTab(tTmp);
    }

    // 15b. Indicador visual: PRODUCCION (verde, perfil ficticio con bloqueo preventivo de red)
    const tabProd = await openTab('about:blank');
    envOverrideMode = 'fictitious_prod';
    await tabProd.client.navigate(`${APP_ORIGIN}/login.html`, 1000);
    const badgeProd = await readBadgeState(tabProd.client);
    const shotProd = await tabProd.client.capturePng(path.join(ARTIFACT_DIR, 'badge_fase5_produccion_ficticia.png'));
    screenshots.push({ estado: 'PRODUCCION ficticia (login.html)', path: shotProd });
    await closeTab(tabProd);

    // 15c. Indicador visual: CONFIGURACION INVALIDA (rojo, 404 y clave secreta)
    const tabInv = await openTab('about:blank');
    envOverrideMode = 'missing_404';
    await tabInv.client.navigate(`${APP_ORIGIN}/login.html`, 900);
    const badgeInv404 = await readBadgeState(tabInv.client);
    const shotInv = await tabInv.client.capturePng(path.join(ARTIFACT_DIR, 'badge_fase5_config_invalida.png'));
    screenshots.push({ estado: 'CONFIGURACION INVALIDA (login.html)', path: shotInv });

    envOverrideMode = 'invalid_secret';
    await tabInv.client.navigate(`${APP_ORIGIN}/login.html`, 900);
    const badgeInvSecret = await readBadgeState(tabInv.client);
    await closeTab(tabInv);

    envOverrideMode = 'real_local';

    const allConnectedHaveBadge = ['menu.html', 'pedidos.html', 'historial.html', 'gestionar-carta.html', 'personal.html'].every(
        (p) => pageChecks[p]?.exists && pageChecks[p]?.estado === 'local' && !pageChecks[p]?.hasCredLeak
    );
    const allStaticNoBadge = ['Index.html', 'Nosotros.html', 'contacto.html'].every((p) => pageChecks[p]?.exists === false);

    const ok15 =
        Boolean(landedDash) &&
        badgeLocalLogin.exists && badgeLocalLogin.estado === 'local' && badgeLocalLogin.bg === 'rgb(255, 243, 205)' && !badgeLocalLogin.hasButton && !badgeLocalLogin.hasCredLeak && badgeLocalLogin.title.includes('no confirma') &&
        badgeLocalDash.exists && badgeLocalDash.estado === 'local' &&
        badgeProd.exists && badgeProd.estado === 'produccion' && badgeProd.bg === 'rgb(212, 237, 218)' && badgeProd.texto.includes('PRODUCCIÓN') && !badgeProd.hasButton && !badgeProd.hasCredLeak &&
        badgeInv404.exists && badgeInv404.estado === 'invalida' && badgeInv404.bg === 'rgb(248, 215, 218)' && badgeInv404.clientNull && !badgeInv404.hasCredLeak &&
        badgeInvSecret.exists && badgeInvSecret.estado === 'invalida' && badgeInvSecret.clientNull && !badgeInvSecret.hasCredLeak &&
        allConnectedHaveBadge && allStaticNoBadge;

    record(
        '15',
        'E2E_UI',
        'Indicador visual en los 3 estados (local ambar, produccion verde, invalida rojo) y cobertura de las 7 paginas Supabase',
        ok15 ? 'PASS' : 'FAIL',
        `local=${badgeLocalLogin.texto}(${badgeLocalLogin.bg}), prod=${badgeProd.texto}(${badgeProd.bg}), invalida=${badgeInv404.texto}(${badgeInv404.bg}), 7paginas=${allConnectedHaveBadge}, 3estaticas=${allStaticNoBadge}, sinFugaSecret=${!badgeInvSecret.hasCredLeak}`
    );

    // =========================================================================
    // 16. Preservacion de sesiones y operaciones pendientes al alternar local <-> produccion (ficticia) <-> local
    // =========================================================================
    const cajeroUid = await tab.client.eval(`(async () => (await window.dm.auth.obtenerSesion())?.user?.id || null)()`);
    const prodId = psql(`SELECT id::TEXT FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;`);
    const claveLocal = 'f5-pend-local-' + Date.now();
    const claveProdFict = 'f5-pend-prod-' + Date.now();

    const prep16 = await tab.client.eval(`(async () => {
        const env = window.dm.pos.obtenerEntornoCanonico();
        const uid = ${JSON.stringify(cajeroUid)};
        const payload = { p_origen: 'Mesa 2', p_items: [{ producto_id: ${JSON.stringify(prodId)}, variante_id: null, cantidad: 1 }], p_clave_idempotencia: ${JSON.stringify(claveLocal)}, p_forma_pago: 'efectivo' };
        const firma = await window.dm.pos.calcularFirmaLocal(payload);
        const opLocal = {
            version: 2, entorno_id: env.envId, entorno_origen: env.canonicalOrigin, entorno_nombre: env.entorno,
            usuario_id: uid, clave_idempotencia: ${JSON.stringify(claveLocal)}, carrito_id: 'cart-f5-local', tab_id: POS_TAB_ID,
            origen: 'Mesa 2', forma_pago: 'efectivo', total_estimado: 18, payload: payload,
            firma_local_algoritmo: window.dm.pos.FIRMA_ALGORITMO, firma_local: firma,
            creado_en: new Date().toISOString(), estado: 'resultado_incierto', intentos_envio: 1, hubo_resultado_incierto: true, venta_confirmada: null
        };
        const kOpLocal = window.dm.pos.obtenerClaveStorageV2(uid, env);
        localStorage.setItem(kOpLocal, JSON.stringify(opLocal));

        // Simular sesion con estructura valida de Supabase Auth v2 y pendiente del entorno de produccion ficticio
        const vProd = window.dm.validarConfiguracionEntorno({
            ENTORNO: 'produccion', PROYECTO_ID: 'ficticioprod12345',
            SUPABASE_URL: 'https://ficticioprod12345.supabase.co',
            SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_ficticia_prod_visual_test_0001'
        });
        const kAuthProd = 'dm_auth_session_' + vProd.envId;
        const kOpProd = 'dm_pos_op_v2::' + vProd.envId + '::prod-user-fict-001';
        const fakeProdSession = {
            access_token: [btoa(JSON.stringify({alg:'HS256',typ:'JWT'})), btoa(JSON.stringify({sub:'prod-user-fict-001',exp:4102444800})), 'fictitious'].join('.').replace(/=/g,''),
            refresh_token: 'fictitious_refresh_token_only_for_test',
            expires_at: 4102444800,
            expires_in: 3600,
            token_type: 'bearer',
            user: { id: 'prod-user-fict-001', aud: 'authenticated', role: 'authenticated' }
        };
        localStorage.setItem(kAuthProd, JSON.stringify(fakeProdSession));
        localStorage.setItem(kOpProd, JSON.stringify({ version: 2, clave_idempotencia: ${JSON.stringify(claveProdFict)}, entorno_id: vProd.envId }));

        return {
            kAuthLocal: env.authStorageKey,
            rawAuthLocal: localStorage.getItem(env.authStorageKey),
            kOpLocal,
            rawOpLocal: localStorage.getItem(kOpLocal),
            kAuthProd,
            rawAuthProd: localStorage.getItem(kAuthProd),
            kOpProd,
            rawOpProd: localStorage.getItem(kOpProd),
            envIdLocal: env.envId,
            envIdProd: vProd.envId
        };
    })()`);

    // Cerrar pestana local, activar produccion ficticia y abrir nueva pestana
    await closeTab(tab);
    envOverrideMode = 'fictitious_prod';
    tab = await openTab('about:blank');
    await tab.client.navigate(`${APP_ORIGIN}/login.html`, 1000);
    const duringProd = await tab.client.eval(`({
        entorno: window.dm?.env?.entorno,
        envId: window.dm?.env?.envId,
        localAuthIntact: localStorage.getItem(${JSON.stringify(prep16.kAuthLocal)}) === ${JSON.stringify(prep16.rawAuthLocal)},
        localOpIntact: localStorage.getItem(${JSON.stringify(prep16.kOpLocal)}) === ${JSON.stringify(prep16.rawOpLocal)},
        prodAuthIntact: localStorage.getItem(${JSON.stringify(prep16.kAuthProd)}) === ${JSON.stringify(prep16.rawAuthProd)},
        prodOpIntact: localStorage.getItem(${JSON.stringify(prep16.kOpProd)}) === ${JSON.stringify(prep16.rawOpProd)}
    })`);

    // Cerrar pestana produccion ficticia, volver a local y abrir dashboard.html
    await closeTab(tab);
    envOverrideMode = 'real_local';
    tab = await openTab('about:blank');
    await tab.client.navigate(`${APP_ORIGIN}/dashboard.html`, 1500);
    await waitFor(async () => await tab.client.eval(`Boolean(document.getElementById('select-plato') && !document.body.classList.contains('auth-pendiente') && document.getElementById('banner-pos-reconciliacion')?.style?.display === 'block')`).catch(() => false), 12000);

    const backInLocal = await tab.client.eval(`(async () => {
        const ses = await window.dm.auth.obtenerSesion();
        const banner = document.getElementById('banner-pos-reconciliacion');
        const opNow = JSON.parse(localStorage.getItem(${JSON.stringify(prep16.kOpLocal)}) || 'null');
        return {
            entorno: window.dm?.env?.entorno,
            stillLoggedUid: ses?.user?.id || null,
            localOpClave: opNow?.clave_idempotencia || null,
            bannerVisible: banner?.style?.display === 'block',
            prodAuthStillIntact: localStorage.getItem(${JSON.stringify(prep16.kAuthProd)}) === ${JSON.stringify(prep16.rawAuthProd)},
            prodOpStillIntact: localStorage.getItem(${JSON.stringify(prep16.kOpProd)}) === ${JSON.stringify(prep16.rawOpProd)}
        };
    })()`);

    // Limpiar claves sinteticas de la prueba 16 antes de regresion POS
    await tab.client.eval(`(() => {
        localStorage.removeItem(${JSON.stringify(prep16.kOpLocal)});
        localStorage.removeItem(${JSON.stringify(prep16.kAuthProd)});
        localStorage.removeItem(${JSON.stringify(prep16.kOpProd)});
        ocultarBannerReconciliacion();
    })()`);

    const ok16 =
        prep16.envIdLocal !== prep16.envIdProd &&
        duringProd.entorno === 'produccion' &&
        duringProd.localAuthIntact && duringProd.localOpIntact && duringProd.prodAuthIntact && duringProd.prodOpIntact &&
        backInLocal.entorno === 'local' &&
        backInLocal.stillLoggedUid === cajeroUid &&
        backInLocal.localOpClave === claveLocal &&
        backInLocal.bannerVisible &&
        backInLocal.prodAuthStillIntact && backInLocal.prodOpStillIntact;

    record(
        '16',
        'INTEGRACION_NAVEGADOR',
        'Preservacion y aislamiento de sesiones y operaciones pendientes al alternar local <-> produccion ficticia <-> local',
        ok16 ? 'PASS' : 'FAIL',
        JSON.stringify({ duringProd, backInLocal })
    );

    // =========================================================================
    // REGRESION DIRIGIDA (no destructiva) sobre los archivos tocados en Fase 5
    // =========================================================================
    // R-01: Contexto seguro, Web Locks API y Web Crypto en http://127.0.0.1:5500
    const ctx127 = await tab.client.eval(`({
        origin: location.origin,
        isSecureContext: window.isSecureContext,
        webLocks: Boolean(navigator.locks && navigator.locks.request),
        webCrypto: Boolean(crypto?.subtle?.digest)
    })`);
    const okR01 = ctx127.origin === 'http://127.0.0.1:5500' && ctx127.isSecureContext === true && ctx127.webLocks && ctx127.webCrypto;
    record('R-01', 'INTEGRACION_NAVEGADOR', 'Verificacion de contexto seguro, Web Locks API y Web Crypto en http://127.0.0.1:5500', okR01 ? 'PASS' : 'FAIL', JSON.stringify(ctx127));

    // R-02: Venta POS real por UI con indicador visual activo (sin reset destructivo)
    {
        const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        await tab.client.eval(`(() => {
            const prod = productosPOS.find(p => p.nombre === 'ANTICUCHOS');
            const sel = document.getElementById('select-plato');
            sel.value = prod.id;
            sel.dispatchEvent(new Event('change'));
            document.getElementById('input-cantidad').value = '1';
            document.getElementById('btn-agregar-carrito').click();
            document.getElementById('select-mesa').value = 'Mesa 1';
            document.querySelector('input[name="pos-metodo-pago"][value="efectivo"]').click();
            document.getElementById('btn-vender-todo').click();
        })()`);
        const done = await waitFor(async () => await tab.client.eval(`!registrandoVentaPOS && carritoPOS.length === 0 && (document.getElementById('aviso-dashboard')?.textContent || '').includes('Venta confirmada')`), 12000);
        const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        const badgeStill = await readBadgeState(tab.client);
        const okR02 = Boolean(done) && despues === antes + 1 && badgeStill.exists && badgeStill.estado === 'local';
        record('R-02', 'E2E_UI', 'Regresion venta POS real con indicador visual activo en http://127.0.0.1:5500', okR02 ? 'PASS' : 'FAIL', `ventas=${antes}->${despues}, badge=${badgeStill.texto}`);
    }

    // R-03: Paginas publicas menu.html y pedidos.html cargan catalogo local con indicador ambar
    {
        const tMenu = await openTab('about:blank');
        await tMenu.client.navigate(`${APP_ORIGIN}/menu.html`, 1500);
        const menuState = await tMenu.client.eval(`({
            badge: document.getElementById('dm-indicador-entorno')?.getAttribute('data-dm-env-estado'),
            envUrl: window.dm?.env?.supabaseUrl,
            itemsTextLen: document.body.innerText.length
        })`);
        await closeTab(tMenu);

        const tPed = await openTab('about:blank');
        await tPed.client.navigate(`${APP_ORIGIN}/pedidos.html`, 1500);
        const pedState = await tPed.client.eval(`({
            badge: document.getElementById('dm-indicador-entorno')?.getAttribute('data-dm-env-estado'),
            envUrl: window.dm?.env?.supabaseUrl,
            hasSupabase: Boolean(window.dm?.supabase)
        })`);
        await closeTab(tPed);

        const okR03 = menuState.badge === 'local' && menuState.envUrl === 'http://127.0.0.1:54321' && pedState.badge === 'local' && pedState.hasSupabase;
        record('R-03', 'E2E_UI', 'Paginas publicas menu.html y pedidos.html operan en aislamiento local con indicador ambar', okR03 ? 'PASS' : 'FAIL', JSON.stringify({ menuState, pedState }));
    }

    // R-04: Consultas SQL endurecidas (NULL explicito, IS DISTINCT FROM, pg_index.indisvalid, PUBLIC, RLS)
    {
        const qPerms = psql(`SELECT has_function_privilege('public','public.fn_registrar_venta_pos(text, jsonb, text, text)','EXECUTE'), has_function_privilege('anon','public.fn_registrar_venta_pos(text, jsonb, text, text)','EXECUTE'), has_function_privilege('authenticated','public.fn_registrar_venta_pos(text, jsonb, text, text)','EXECUTE'), has_function_privilege('service_role','public.fn_registrar_venta_pos(text, jsonb, text, text)','EXECUTE');`);
        const qIdx = psql(`SELECT c.relname, i.indisunique, i.indisvalid, i.indisready FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public' AND t.relname='ventas' AND pg_get_indexdef(i.indexrelid) ILIKE '%clave_idempotencia%';`);
        const qRls = psql(`SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN ('ventas','detalle_ventas') AND c.relrowsecurity = true;`);
        const qNullIntegrity = psql(`SELECT (SELECT COUNT(*) FROM public.ventas WHERE total IS NULL), (SELECT COUNT(*) FROM public.ventas WHERE registrado_por IS NULL), (SELECT COUNT(*) FROM public.detalle_ventas WHERE venta_id IS NULL OR producto_id IS NULL OR cantidad IS NULL OR precio_unitario IS NULL OR subtotal IS NULL), (SELECT COUNT(*) FROM public.ventas v WHERE v.total IS DISTINCT FROM COALESCE((SELECT SUM(dv.subtotal) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id), 0)), (SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.subtotal IS DISTINCT FROM ROUND(dv.precio_unitario * dv.cantidad, 2));`);
        const okR04 = qPerms === 'f\tf\tt\tt' && qIdx.includes('\tt\tt\tt') && qRls === '2' && qNullIntegrity === '0\t0\t0\t0\t0';
        record('R-04', 'SQL', 'Consultas SQL endurecidas (PUBLIC, pg_index valido, RLS activo, NULL e IS DISTINCT FROM)', okR04 ? 'PASS' : 'FAIL', `perms=${qPerms} | idx=${qIdx} | rls=${qRls} | nullIntegrity=${qNullIntegrity}`);
    }

    // R-05: Bloqueo preventivo activo de solicitudes remotas a *.supabase.co (cero trafico real)
    const okR05 = sentRemoteRequests.length === 0;
    record('R-05', 'INTEGRACION_NAVEGADOR', 'Bloqueo preventivo activo de solicitudes remotas a *.supabase.co antes del envio', okR05 ? 'PASS' : 'FAIL', `intentosBloqueadosAntesDeEnvio=${blockedRemoteRequests.length}, respuestasRemotasReales=${sentRemoteRequests.length}`);
} finally {
    await closeTab(tab);
    await stopChrome(chrome);
    server.close();
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
}

const outPath = resolveResultsPath('entorno-indicador-aislamiento.results.json');
fs.writeFileSync(outPath, JSON.stringify({
    ejecutado_en: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.estado === 'PASS').length,
    fail: results.filter((r) => r.estado === 'FAIL').length,
    blockedRemoteAttempts: blockedRemoteRequests.length,
    sentRemoteResponses: sentRemoteRequests.length,
    screenshots,
    resultados: results,
}, null, 2));

console.log(`\nRESUMEN NAVEGADOR FASE 5: ${results.filter((r) => r.estado === 'PASS').length}/${results.length} PASS, ${results.filter((r) => r.estado === 'FAIL').length} FAIL`);
if (results.some((r) => r.estado === 'FAIL')) process.exit(1);
