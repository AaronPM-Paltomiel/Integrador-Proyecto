import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { PROJECT_ROOT, assertLocalSupabaseUrl, assertLocalActiveEnvFile, execLocalPsql, findChromeExecutable, resolveResultsPath } from '../_lib/entorno-pruebas.mjs';

const HTTP_PORT = 5500;
const APP_ORIGIN = `http://127.0.0.1:${HTTP_PORT}`;
const BASE_SB_URL_CHECK = assertLocalSupabaseUrl(process.env.SUPABASE_URL || 'http://127.0.0.1:54321');
assertLocalActiveEnvFile();
const CHROME_PATH = findChromeExecutable();
const CDP_PORT = 9229;
const BASE_SB_URL = BASE_SB_URL_CHECK;
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();
const PASSWORD = process.env.LOCAL_TEST_PASSWORD || 'DMonsterLocal2026!';
const PROFILE_DIR = path.join(os.tmpdir(), `dmonster_e2e_chrome_${Date.now()}`);

if (!BASE_SB_URL.startsWith('http://127.0.0.1:')) {
    throw new Error(`BLOQUEO: Solo entorno local permitido. Recibido: ${BASE_SB_URL}`);
}
if (!ANON_KEY) {
    throw new Error('Falta SUPABASE_ANON_KEY local.');
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp',
};

function startStaticServer() {
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const u = new URL(req.url, APP_ORIGIN);
            let relPath = decodeURIComponent(u.pathname);
            if (relPath === '/' || relPath === '') relPath = '/Index.html';
            const absPath = path.resolve(PROJECT_ROOT, '.' + relPath);
            if (!absPath.startsWith(PROJECT_ROOT)) {
                res.writeHead(403);
                res.end('Forbidden');
                return;
            }
            if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }
            const ext = path.extname(absPath).toLowerCase();
            res.writeHead(200, {
                'Content-Type': MIME[ext] || 'application/octet-stream',
                'Cache-Control': 'no-store',
            });
            fs.createReadStream(absPath).pipe(res);
        });
        server.on('error', reject);
        server.listen(HTTP_PORT, '127.0.0.1', () => resolve(server));
    });
}

function psql(sql) {
    return execLocalPsql(sql);
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function launchChrome(userDataDir) {
    fs.mkdirSync(userDataDir, { recursive: true });
    const proc = spawn(
        CHROME_PATH,
        [
            '--headless=new',
            `--remote-debugging-port=${CDP_PORT}`,
            `--user-data-dir=${userDataDir}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-gpu',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            'about:blank',
        ],
        { stdio: 'ignore', windowsHide: true }
    );

    let versionInfo = null;
    for (let i = 0; i < 40; i++) {
        try {
            const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
            if (r.ok) {
                versionInfo = await r.json();
                break;
            }
        } catch (_) {}
        await sleep(250);
    }
    if (!versionInfo) {
        proc.kill();
        throw new Error('No se pudo conectar a Chrome DevTools Protocol.');
    }
    return { proc, versionInfo };
}

async function stopChrome(chromeObj) {
    if (!chromeObj?.proc) return;
    try {
        chromeObj.proc.kill('SIGTERM');
    } catch (_) {}
    await sleep(600);
    if (chromeObj.proc.exitCode === null) {
        try {
            execFileSync('taskkill', ['/PID', String(chromeObj.proc.pid), '/T', '/F'], { stdio: 'ignore' });
        } catch (_) {}
        await sleep(400);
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
                const list = this.listeners.get(msg.method) || [];
                for (const fn of list) {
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
        const list = this.listeners.get(method) || [];
        this.listeners.set(method, list.filter((x) => x !== fn));
    }

    async eval(expression) {
        const res = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (res.exceptionDetails) {
            const txt = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS Exception';
            throw new Error(`Browser eval error: ${txt}`);
        }
        return res.result?.value;
    }

    async navigate(url, waitMs = 1200) {
        const loaded = new Promise((resolve) => {
            const handler = () => {
                this.off('Page.loadEventFired', handler);
                resolve();
            };
            this.on('Page.loadEventFired', handler);
            setTimeout(() => { this.off('Page.loadEventFired', handler); resolve(); }, 10000);
        });
        await this.send('Page.navigate', { url });
        await loaded;
        if (waitMs > 0) await sleep(waitMs);
    }

    async reload(waitMs = 1500) {
        const loaded = new Promise((resolve) => {
            const handler = () => {
                this.off('Page.loadEventFired', handler);
                resolve();
            };
            this.on('Page.loadEventFired', handler);
            setTimeout(() => { this.off('Page.loadEventFired', handler); resolve(); }, 10000);
        });
        await this.send('Page.reload', { ignoreCache: true });
        await loaded;
        if (waitMs > 0) await sleep(waitMs);
    }

    close() {
        try { this.ws?.close(); } catch (_) {}
    }
}

const observedRemoteRequests = [];
const allObservedHosts = new Set();

async function openTab(url = 'about:blank') {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    const target = await r.json();
    const client = new CDPClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');

    // Auto-accept confirm() dialogs unless overridden
    client.autoAcceptDialogs = true;
    client.lastDialog = null;
    client.on('Page.javascriptDialogOpening', async (p) => {
        client.lastDialog = p;
        await client.send('Page.handleJavaScriptDialog', { accept: client.autoAcceptDialogs });
    });

    // Global network audit (Scenario #5: ZERO requests to production *.supabase.co)
    client.on('Network.requestWillBeSent', (p) => {
        try {
            const u = new URL(p.request.url);
            allObservedHosts.add(u.host);
            if (u.hostname.endsWith('.supabase.co')) {
                observedRemoteRequests.push({ url: p.request.url, method: p.request.method, ts: Date.now() });
            }
        } catch (_) {}
    });

    return { targetId: target.id, client };
}

async function closeTab(tabObj) {
    if (!tabObj) return;
    tabObj.client.close();
    try {
        await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${tabObj.targetId}`);
    } catch (_) {}
}

async function waitForDashboardReady(client, timeoutMs = 12000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const ready = await client.eval(`Boolean(document.getElementById('select-plato') && document.getElementById('select-plato').options.length > 1 && !document.body.classList.contains('auth-pendiente'))`);
        if (ready) return true;
        await sleep(200);
    }
    return false;
}

async function loginInTab(client, email, password = PASSWORD) {
    // Cerrar sesion previa si existe para evitar redireccion automatica en login.html
    try {
        await client.eval(`(async () => {
            if (window.dm?.supabase?.auth) {
                await window.dm.supabase.auth.signOut({ scope: 'local' });
            }
            sessionStorage.clear();
        })()`);
    } catch (_) {}
    await client.navigate(`${APP_ORIGIN}/login.html`, 1000);
    const res = await client.eval(`(async () => {
        document.getElementById('email').value = ${JSON.stringify(email)};
        document.getElementById('password').value = ${JSON.stringify(password)};
        const r = await window.dm.auth.login(${JSON.stringify(email)}, ${JSON.stringify(password)});
        return { ok: !r.error, error: r.error || null, uid: r.data?.user?.id || null };
    })()`);
    if (!res.ok) throw new Error(`Login UI fallido para ${email}: ${res.error}`);
    await client.navigate(`${APP_ORIGIN}/dashboard.html`, 1000);
    const ready = await waitForDashboardReady(client);
    if (!ready) throw new Error(`Dashboard no cargo catalogo POS para ${email}`);
    return res.uid;
}

async function addItemToCartUI(client, productName, cantidad = 1, variantValor = null) {
    const res = await client.eval(`(() => {
        const prod = productosPOS.find(p => p.nombre === ${JSON.stringify(productName)});
        if (!prod) return { ok: false, err: 'Producto no encontrado' };
        const sel = document.getElementById('select-plato');
        sel.value = prod.id;
        sel.dispatchEvent(new Event('change'));
        if (${JSON.stringify(variantValor)}) {
            const v = (prod.variantes_producto || []).find(x => x.valor === ${JSON.stringify(variantValor)});
            if (!v) return { ok: false, err: 'Variante no encontrada' };
            const selV = document.getElementById('select-variante-pos');
            selV.value = v.id;
            selV.dispatchEvent(new Event('change'));
        }
        const inp = document.getElementById('input-cantidad');
        inp.value = String(${Number(cantidad)});
        document.getElementById('btn-agregar-carrito').click();
        return { ok: true, prodId: prod.id, carritoLen: carritoPOS.length, carritoId: window.dm.pos.obtenerCarritoId() };
    })()`);
    if (!res.ok) throw new Error(`addItemToCartUI(${productName}): ${res.err}`);
    return res;
}

async function setOrigenAndPagoUI(client, origen, formaPago) {
    await client.eval(`(() => {
        const selMesa = document.getElementById('select-mesa');
        if (selMesa) selMesa.value = ${JSON.stringify(origen)};
        const radio = document.querySelector('input[name="pos-metodo-pago"][value=' + JSON.stringify(${JSON.stringify(formaPago)}) + ']');
        if (radio) radio.checked = true;
    })()`);
}

async function apiLoginDirect(email) {
    const r = await fetch(`${BASE_SB_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: ANON_KEY },
        body: JSON.stringify({ email, password: PASSWORD }),
    });
    const j = await r.json();
    return { jwt: j.access_token, id: j.user.id };
}

async function apiRpcDirect(jwt, fn, payload = {}) {
    const headers = { 'Content-Type': 'application/json', apikey: ANON_KEY };
    if (jwt) headers.Authorization = `Bearer ${jwt}`;
    const r = await fetch(`${BASE_SB_URL}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
    });
    return { status: r.status, body: await r.json() };
}

const results = [];
function record(num, nombre, grupo, esperado, real, pass, evidenciaBD = '-') {
    results.push({ num, nombre, grupo, status: pass ? 'PASS' : 'FAIL', esperado, real, evidenciaBD });
    console.log(`[${pass ? 'PASS' : 'FAIL'}] #${String(num).padStart(2, '0')} ${nombre}`);
    if (!pass) {
        console.error(`   ESP: ${esperado}\n   REA: ${real}\n   BD:  ${evidenciaBD}`);
    }
}

async function withEnvOverride(client, envJsContentOr404, fn) {
    await client.send('Fetch.enable', {
        patterns: [{ urlPattern: `${APP_ORIGIN}/js/env.js*`, requestStage: 'Request' }],
    });
    const handler = async (p) => {
        if (envJsContentOr404 === null) {
            await client.send('Fetch.fulfillRequest', {
                requestId: p.requestId,
                responseCode: 404,
                responseHeaders: [{ name: 'content-type', value: 'text/plain' }],
                body: Buffer.from('Not Found').toString('base64'),
            });
        } else {
            await client.send('Fetch.fulfillRequest', {
                requestId: p.requestId,
                responseCode: 200,
                responseHeaders: [{ name: 'content-type', value: 'application/javascript; charset=utf-8' }],
                body: Buffer.from(envJsContentOr404).toString('base64'),
            });
        }
    };
    client.on('Fetch.requestPaused', handler);
    try {
        return await fn();
    } finally {
        client.off('Fetch.requestPaused', handler);
        await client.send('Fetch.disable');
    }
}

async function main() {
    const server = await startStaticServer();
    let chrome = await launchChrome(PROFILE_DIR);
    let tab1 = null;
    let tab2 = null;

    try {
        const adminApi = await apiLoginDirect('admin@dmonster.local');
        const supApi = await apiLoginDirect('supervisor@dmonster.local');

        tab1 = await openTab();
        const c1 = tab1.client;

        // ==================== A. CONFIGURACIÓN Y AISLAMIENTO (1..6) ====================

        // #1 Inicio correcto con configuracion local
        {
            await c1.navigate(`${APP_ORIGIN}/login.html`, 1000);
            const info = await c1.eval(`({
                hasClient: Boolean(window.dm?.supabase),
                envError: window.dm?.envError || null,
                env: window.dm?.env || null,
                btnDisabled: document.getElementById('btn-login')?.disabled
            })`);
            const pass = info.hasClient && info.envError === null && info.env?.entorno === 'local' && info.env?.supabaseUrl === 'http://127.0.0.1:54321' && info.btnDisabled === false;
            record(1, 'Inicio correcto con configuracion local', 'A. Config/Aislamiento', 'Cliente inicializado contra 127.0.0.1:54321 sin envError', JSON.stringify(info), pass);
        }

        // #2 Bloqueo cuando falta la configuracion (js/env.js 404)
        {
            const info = await withEnvOverride(c1, null, async () => {
                await c1.navigate(`${APP_ORIGIN}/login.html`, 900);
                return await c1.eval(`({
                    hasClient: Boolean(window.dm?.supabase),
                    envError: window.dm?.envError || null,
                    btnDisabled: document.getElementById('btn-login')?.disabled,
                    errText: document.getElementById('error-msg')?.textContent || ''
                })`);
            });
            const pass = !info.hasClient && Boolean(info.envError) && info.btnDisabled === true && info.errText.includes('DM_ENV');
            record(2, 'Bloqueo fail-closed cuando falta configuracion (env.js ausente)', 'A. Config/Aislamiento', 'supabase=null, btnLogin disabled, mensaje explicito', JSON.stringify(info), pass);
        }

        // #3 Bloqueo ante configuracion local con URL remota
        {
            const envBadLocalRemote = `window.DM_ENV = Object.freeze({ ENTORNO: 'local', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'https://abcdefghijkl.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_demo123' });`;
            const info = await withEnvOverride(c1, envBadLocalRemote, async () => {
                await c1.navigate(`${APP_ORIGIN}/login.html`, 900);
                return await c1.eval(`({ hasClient: Boolean(window.dm?.supabase), envError: window.dm?.envError || null, btnDisabled: document.getElementById('btn-login')?.disabled })`);
            });
            const pass = !info.hasClient && Boolean(info.envError) && info.btnDisabled === true;
            record(3, 'Bloqueo ante configuracion local con URL remota', 'A. Config/Aislamiento', 'supabase=null y error por URL remota/protocolo', JSON.stringify(info), pass);
        }

        // #4 Bloqueo ante configuracion incoherente (prod con URL local, prod con ref distinto, y clave service_role/sb_secret_)
        {
            await c1.navigate(`${APP_ORIGIN}/login.html`, 800);
            const checks = await c1.eval(`(() => {
                const v = window.dm.validarConfiguracionEntorno;
                const jwtSvc = 'eyJhbGciOiJIUzI1NiJ9.' + btoa(JSON.stringify({ role: 'service_role' })).replace(/=/g,'') + '.sig';
                return {
                    prodLocalUrl: v({ ENTORNO: 'produccion', PROYECTO_ID: 'abcdefghijkl', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x' }),
                    prodRefMismatch: v({ ENTORNO: 'produccion', PROYECTO_ID: 'otroproyecto12', SUPABASE_URL: 'https://abcdefghijkl.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x' }),
                    secretPrefix: v({ ENTORNO: 'local', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'sb_' + 'secret_forbidden' }),
                    serviceRoleJwt: v({ ENTORNO: 'local', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: jwtSvc }),
                    localNoPort: v({ ENTORNO: 'local', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x' }),
                    invalidEnv: v({ ENTORNO: 'staging', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x' })
                };
            })()`);
            const pass = Object.values(checks).every((r) => r.valido === false && Boolean(r.error));
            record(4, 'Bloqueo ante configuraciones incoherentes y claves secret/service_role', 'A. Config/Aislamiento', 'Todas las combinaciones incoherentes rechazadas (valido=false)', JSON.stringify(checks), pass);
        }

        // #5 Verificacion parcial ahora y final al cierre de cero solicitudes a produccion (se registra aqui y se revalida al final)
        // Nota: realizamos login real primero y luego validamos #5 y #6
        const cajero1Id = await loginInTab(c1, 'cajero1@dmonster.local');

        // #6 Separacion de sesiones y operaciones entre entornos
        {
            const sep = await c1.eval(`(() => {
                const envLoc = window.dm.env;
                const envProd = window.dm.validarConfiguracionEntorno({
                    ENTORNO: 'produccion',
                    PROYECTO_ID: 'demoproyecto12',
                    SUPABASE_URL: 'https://demoproyecto12.supabase.co',
                    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_demo_public_key'
                });
                const envLocOtroPuerto = window.dm.validarConfiguracionEntorno({
                    ENTORNO: 'local',
                    PROYECTO_ID: 'dmonster-local',
                    SUPABASE_URL: 'http://127.0.0.1:54399',
                    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_demo_public_key'
                });
                const authKeys = Object.keys(localStorage).filter(k => k.startsWith('dm_auth_session_'));
                return {
                    locEnvId: envLoc.envId,
                    prodEnvId: envProd.envId,
                    portEnvId: envLocOtroPuerto.envId,
                    authKeyLocal: envLoc.authStorageKey,
                    authKeysEnStorage: authKeys,
                    opKeyLoc: window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)}, envLoc),
                    opKeyProd: window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)}, envProd),
                    lockLoc: window.dm.pos.obtenerNombreBloqueo(${JSON.stringify(cajero1Id)}, envLoc),
                    lockProd: window.dm.pos.obtenerNombreBloqueo(${JSON.stringify(cajero1Id)}, envProd)
                };
            })()`);
            const pass =
                sep.locEnvId !== sep.prodEnvId &&
                sep.locEnvId !== sep.portEnvId &&
                sep.opKeyLoc !== sep.opKeyProd &&
                sep.lockLoc !== sep.lockProd &&
                sep.authKeysEnStorage.includes(sep.authKeyLocal);
            record(6, 'Separacion de sesiones, claves de operacion y bloqueos entre entornos', 'A. Config/Aislamiento', 'envId, authStorageKey, opKey y lockName disjuntos sin colision', JSON.stringify(sep), pass);
        }

        // ==================== B. REGISTRO DE VENTAS (7..14) ====================

        // #7 Venta real en efectivo
        {
            await addItemToCartUI(c1, 'ANTICUCHOS', 1);
            await setOrigenAndPagoUI(c1, 'Para Llevar', 'efectivo');
            const r = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            const vId = r?.resultado?.data?.venta_id;
            const dbRow = vId ? psql(`SELECT v.total, v.forma_pago, v.origen, (SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id) FROM public.ventas v WHERE v.id = '${vId}';`) : '';
            const pass = r?.adquirido === true && r?.resultado?.estado === 'exito_confirmado' && dbRow === '18.00\tefectivo\tPara Llevar\t1';
            record(7, 'Venta real E2E en efectivo', 'B. Registro Ventas', 'exito_confirmado, total=18.00, efectivo, 1 detalle', JSON.stringify(r), pass, dbRow);
        }

        // #8 Venta real con tarjeta
        {
            await addItemToCartUI(c1, 'CAUSA LIMENA', 1);
            await setOrigenAndPagoUI(c1, 'Mesa 2', 'tarjeta');
            const r = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            const vId = r?.resultado?.data?.venta_id;
            const dbRow = vId ? psql(`SELECT total, forma_pago, origen FROM public.ventas WHERE id = '${vId}';`) : '';
            const pass = r?.resultado?.estado === 'exito_confirmado' && dbRow === '12.00\ttarjeta\tMesa 2';
            record(8, 'Venta real E2E con tarjeta', 'B. Registro Ventas', 'exito_confirmado, total=12.00, tarjeta, Mesa 2', JSON.stringify(r), pass, dbRow);
        }

        // #9 Venta real con Yape
        {
            await addItemToCartUI(c1, 'ANTICUCHOS', 2);
            await setOrigenAndPagoUI(c1, 'Mesa 1', 'yape');
            const r = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            const vId = r?.resultado?.data?.venta_id;
            const dbRow = vId ? psql(`SELECT total, forma_pago, origen FROM public.ventas WHERE id = '${vId}';`) : '';
            const pass = r?.resultado?.estado === 'exito_confirmado' && dbRow === '36.00\tyape\tMesa 1';
            record(9, 'Venta real E2E con Yape (ANTICUCHOS x2 Mesa 1 = S/ 36.00)', 'B. Registro Ventas', 'exito_confirmado, total=36.00, yape, Mesa 1', JSON.stringify(r), pass, dbRow);
        }

        // #10 Venta real con Plin
        {
            await addItemToCartUI(c1, 'CEVICHE', 1);
            await setOrigenAndPagoUI(c1, 'Mesa 3', 'plin');
            const r = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            const vId = r?.resultado?.data?.venta_id;
            const dbRow = vId ? psql(`SELECT total, forma_pago, origen FROM public.ventas WHERE id = '${vId}';`) : '';
            const pass = r?.resultado?.estado === 'exito_confirmado' && dbRow === '15.00\tplin\tMesa 3';
            record(10, 'Venta real E2E con Plin', 'B. Registro Ventas', 'exito_confirmado, total=15.00, plin, Mesa 3', JSON.stringify(r), pass, dbRow);
        }

        // #11 Venta con productos simples y variantes
        let ventaMixtaId = null;
        {
            await addItemToCartUI(c1, 'EMOLIENTE', 2); // 8
            await addItemToCartUI(c1, 'POLLO A LA BRASA', 1, '1/4'); // 15
            await addItemToCartUI(c1, 'CHICHA MORADA', 1, 'Jarra'); // 15 -> total 38
            await setOrigenAndPagoUI(c1, 'Mesa 4', 'yape');
            const r = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            ventaMixtaId = r?.resultado?.data?.venta_id;
            const dbRow = ventaMixtaId ? psql(`SELECT v.total, v.forma_pago, (SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id), (SELECT SUM(dv.subtotal) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id) FROM public.ventas v WHERE v.id = '${ventaMixtaId}';`) : '';
            const pass = r?.resultado?.estado === 'exito_confirmado' && dbRow === '38.00\tyape\t3\t38.00';
            record(11, 'Venta E2E con productos simples y variantes', 'B. Registro Ventas', 'total=38.00, yape, 3 detalles suma 38.00', JSON.stringify(r), pass, dbRow);
        }

        // #12 Doble clic en el boton de registro
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'PAPA RELLENA', 1);
            await setOrigenAndPagoUI(c1, 'Para Llevar', 'efectivo');
            const dbl = await c1.eval(`(async () => {
                const p1 = window.dm.pos.registrarVentaCompletaPOS();
                const p2 = window.dm.pos.registrarVentaCompletaPOS();
                return await Promise.all([p1, p2]);
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = despues === antes + 1 && dbl[0]?.resultado?.estado === 'exito_confirmado' && dbl[1]?.estado === 'ignorado_doble_clic_o_vacio';
            record(12, 'Doble clic simultaneo en boton de registro', 'B. Registro Ventas', 'Solo 1 venta insertada; segundo clic ignorado', JSON.stringify(dbl), pass, `ventas ${antes}->${despues}`);
        }

        // #13 Verificacion de totales y metodo en PostgreSQL (de todas las ventas B)
        {
            const summary = psql(`SELECT COUNT(*), SUM(total), STRING_AGG(DISTINCT forma_pago, ',' ORDER BY forma_pago) FROM public.ventas WHERE registrado_por = '${cajero1Id}';`);
            const pass = summary === '6\t127.00\tefectivo,plin,tarjeta,yape';
            record(13, 'Verificacion de totales y 4 metodos de pago en PostgreSQL', 'B. Registro Ventas', '6 ventas, suma S/ 127.00, 4 metodos', summary, pass, summary);
        }

        // #14 Actualizacion correcta del historial (Mis Ventas en UI de cajero)
        {
            const histUI = await c1.eval(`(async () => {
                document.getElementById('enlace-mis-ventas').click();
                await new Promise(r => setTimeout(r, 700));
                const filas = document.querySelectorAll('#tabla-mis-ventas-cuerpo tr').length;
                const cant = document.getElementById('cajero-total-ventas')?.textContent?.trim();
                const monto = document.getElementById('cajero-monto-acumulado')?.textContent?.trim();
                const texto = document.getElementById('tabla-mis-ventas-cuerpo')?.textContent || '';
                document.getElementById('enlace-dashboard').click();
                return { filas, cant, monto, tieneMetodos: texto.includes('Efectivo') && texto.includes('Tarjeta') && texto.includes('Yape') && texto.includes('Plin') };
            })()`);
            const pass = histUI.filas === 6 && histUI.cant === '6' && histUI.monto === 'S/ 127.00' && histUI.tieneMetodos;
            record(14, 'Actualizacion correcta del historial y KPIs de Mis Ventas en UI', 'B. Registro Ventas', '6 filas, KPI=6, S/ 127.00, 4 badges visibles', JSON.stringify(histUI), pass);
        }

        // ==================== C. CONCURRENCIA (15..20) ====================

        // Abrir segunda pestaña real en el MISMO perfil y MISMO origen
        tab2 = await openTab();
        const c2 = tab2.client;
        await c2.navigate(`${APP_ORIGIN}/dashboard.html`, 1000);
        await waitForDashboardReady(c2);

        // #15 Dos pestañas intentando enviar simultaneamente (Web Locks ifAvailable: true)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'TAMALES', 1); // 7
            await addItemToCartUI(c2, 'TAMALES', 1); // 7
            await setOrigenAndPagoUI(c1, 'Mesa 5', 'efectivo');
            await setOrigenAndPagoUI(c2, 'Mesa 5', 'efectivo');

            // Mantener brevemente la solicitud de Tab 1 en vuelo para garantizar solapamiento real entre pestañas
            await c1.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Request' }] });
            let heldReqId = null;
            const holdHandler = async (p) => {
                heldReqId = p.requestId;
                await sleep(600);
                await c1.send('Fetch.continueRequest', { requestId: p.requestId });
            };
            c1.on('Fetch.requestPaused', holdHandler);

            const p1 = c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            await sleep(120);
            const p2 = c2.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            const [r1, r2] = await Promise.all([p1, p2]);

            c1.off('Fetch.requestPaused', holdHandler);
            await c1.send('Fetch.disable');

            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = despues === antes + 1 && r1?.adquirido === true && r1?.resultado?.estado === 'exito_confirmado' && r2?.adquirido === false && r2?.motivo === 'bloqueo_ocupado';
            record(15, 'Dos pestañas reales intentando enviar simultaneamente', 'C. Concurrencia', 'Tab 1 confirma 1 venta; Tab 2 aborta de inmediato (bloqueo_ocupado) sin crear 2da venta', `tab1=${JSON.stringify(r1?.resultado?.estado)}, tab2=${JSON.stringify(r2)}`, pass, `ventas ${antes}->${despues}`);
        }

        // #16 Segunda pestaña intentando enviar mientras primera mantiene explicitamente el Web Lock
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await c2.eval(`(() => { carritoPOS = []; renderizarCarritoPOS(); })()`);
            await addItemToCartUI(c2, 'CHURROS', 1);
            await setOrigenAndPagoUI(c2, 'Para Llevar', 'efectivo');

            // Tab 1 retiene el Web Lock oficial del usuario
            const holdPromise = c1.eval(`(async () => {
                const lockName = window.dm.pos.obtenerNombreBloqueo(${JSON.stringify(cajero1Id)});
                return await navigator.locks.request(lockName, { mode: 'exclusive' }, async () => {
                    window.__tab1LockHeld = true;
                    await new Promise(r => setTimeout(r, 900));
                    window.__tab1LockHeld = false;
                    return 'released';
                });
            })()`);
            await sleep(150);
            const tStart = Date.now();
            const rTab2 = await c2.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            const elapsed = Date.now() - tStart;
            await holdPromise;

            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = rTab2?.adquirido === false && rTab2?.motivo === 'bloqueo_ocupado' && elapsed < 700 && despues === antes;
            record(16, 'Segunda pestaña intentando enviar mientras primera retiene bloqueo (sin esperar 1500ms)', 'C. Concurrencia', 'Retorno inmediato (<700ms) con bloqueo_ocupado, 0 ventas nuevas', `elapsed=${elapsed}ms, res=${JSON.stringify(rTab2)}`, pass, `ventas=${despues} (sin cambio)`);
        }

        // #17 Segunda pestaña con estado desactualizado (Tab 1 dejó una operación pendiente en localStorage)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            // Tab 1 persiste una operación pendiente (previa a RPC) y Tab 2 no la conoce en UI todavía
            const opKey = await c1.eval(`(async () => {
                const env = window.dm.env;
                const payload = { p_origen: 'Mesa 6', p_items: [{ producto_id: productosPOS[0].id, variante_id: null, cantidad: 1 }], p_clave_idempotencia: 'e2e-t17-stale-tab', p_forma_pago: 'efectivo' };
                const firma = await window.dm.pos.calcularFirmaLocal(payload);
                const op = { version: 2, entorno_id: env.envId, entorno_origen: env.canonicalOrigin, entorno_nombre: env.entorno, usuario_id: ${JSON.stringify(cajero1Id)}, clave_idempotencia: 'e2e-t17-stale-tab', carrito_id: 'cart-t17', tab_id: 'otra-tab-t17', origen: 'Mesa 6', forma_pago: 'efectivo', total_estimado: 18, payload, firma_local_algoritmo: 'sha256-canonical-v1', firma_local: firma, creado_en: new Date().toISOString(), estado: 'resultado_incierto', intentos_envio: 1, hubo_resultado_incierto: true, venta_confirmada: null, ultimo_evento: 'test', ultimo_error: 'Pendiente en Tab 1' };
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                localStorage.setItem(k, JSON.stringify(op));
                return k;
            })()`);

            const rTab2 = await c2.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            const bannerVisibleTab2 = await c2.eval(`document.getElementById('banner-pos-reconciliacion')?.style?.display === 'block'`);
            // Limpiar fixture de #17
            await c1.eval(`localStorage.removeItem(${JSON.stringify(opKey)})`);
            await c2.eval(`ocultarBannerReconciliacion(); carritoPOS = []; renderizarCarritoPOS();`);

            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = rTab2?.adquirido === true && rTab2?.resultado?.estado === 'bloqueada_por_pendiente' && bannerVisibleTab2 && despues === antes;
            record(17, 'Segunda pestaña con estado desactualizado bloqueada por operacion pendiente', 'C. Concurrencia', 'Detecta pendiente dentro del bloqueo, bloquea nueva clave, muestra banner', `res=${JSON.stringify(rTab2?.resultado?.estado)}, bannerTab2=${bannerVisibleTab2}`, pass, `ventas=${despues} (sin cambio)`);
        }

        // #18 Reintento sin bloqueo anidado (cuando clave proporcionada difiere de clave almacenada -> reconcilia internamente sin deadlock)
        {
            const resNoDeadlock = await c1.eval(`(async () => {
                const env = window.dm.env;
                const payload = { p_origen: 'Mesa 1', p_items: [{ producto_id: productosPOS[0].id, variante_id: null, cantidad: 1 }], p_clave_idempotencia: 'e2e-t18-actual', p_forma_pago: 'efectivo' };
                const firma = await window.dm.pos.calcularFirmaLocal(payload);
                const op = { version: 2, entorno_id: env.envId, entorno_origen: env.canonicalOrigin, entorno_nombre: env.entorno, usuario_id: ${JSON.stringify(cajero1Id)}, clave_idempotencia: 'e2e-t18-actual', carrito_id: 'cart-t18', tab_id: 'tab', origen: 'Mesa 1', forma_pago: 'efectivo', total_estimado: 18, payload, firma_local_algoritmo: 'sha256-canonical-v1', firma_local: firma, creado_en: new Date().toISOString(), estado: 'resultado_incierto', intentos_envio: 1, hubo_resultado_incierto: true, venta_confirmada: null, ultimo_evento: 'test', ultimo_error: null };
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                localStorage.setItem(k, JSON.stringify(op));
                const t0 = Date.now();
                // Pasar una clave antigua diferente para forzar el branch interno de reconciliacion dentro del mismo Web Lock
                const r = await window.dm.pos.reintentarOperacionPendiente({ usuario_id: ${JSON.stringify(cajero1Id)}, clave_idempotencia: 'e2e-t18-obsoleta' });
                const ms = Date.now() - t0;
                localStorage.removeItem(k);
                ocultarBannerReconciliacion();
                return { ms, adquirido: r?.adquirido, estado: r?.resultado?.estado };
            })()`);
            const pass = resNoDeadlock.adquirido === true && resNoDeadlock.estado === 'no_encontrada_conservada' && resNoDeadlock.ms < 5000;
            record(18, 'Reintento con discrepancia de clave sin bloqueo anidado (cero deadlock)', 'C. Concurrencia', 'Resuelve sin deadlock llamando _reconciliarOperacionPendienteInterna', JSON.stringify(resNoDeadlock), pass);
        }

        // #19 Ausencia de Web Locks (fail-closed)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'CHURROS', 1);
            const resNoLocks = await c1.eval(`(async () => {
                const desc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'locks');
                Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    const estadoBanner = document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado');
                    return { r, estadoBanner };
                } finally {
                    delete navigator.locks;
                    if (desc) Object.defineProperty(Navigator.prototype, 'locks', desc);
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = resNoLocks.r?.adquirido === false && resNoLocks.r?.motivo === 'weblocks_no_disponible' && resNoLocks.estadoBanner === 'weblocks_no_disponible' && despues === antes;
            record(19, 'Ausencia de Web Locks API aplica fail-closed (sin fallback inseguro)', 'C. Concurrencia', 'adquirido=false, motivo=weblocks_no_disponible, 0 ventas', JSON.stringify(resNoLocks), pass, `ventas=${despues} (sin cambio)`);
        }

        // #20 Cambio de usuario durante una operacion (validacion de sesion/identidad dentro del bloqueo)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'CHURROS', 1);
            // Simular que mientras se entra al bloqueo, Tab 2 inicia sesion con cajero2@dmonster.local en el mismo perfil
            const resCambio = await c1.eval(`(async () => {
                const origGetUser = window.dm.supabase.auth.getUser.bind(window.dm.supabase.auth);
                // Cambiar la sesion real a cajero2 justo cuando el bloqueo valida identidad
                let switched = false;
                window.dm.supabase.auth.getUser = async () => {
                    if (!switched) {
                        switched = true;
                        await window.dm.auth.login('cajero2@dmonster.local', ${JSON.stringify(PASSWORD)});
                    }
                    return await origGetUser();
                };
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    const estadoBanner = document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado');
                    return { r, estadoBanner };
                } finally {
                    window.dm.supabase.auth.getUser = origGetUser;
                    await window.dm.auth.login('cajero1@dmonster.local', ${JSON.stringify(PASSWORD)});
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = resCambio.r?.resultado?.estado === 'cambio_usuario' && resCambio.estadoBanner === 'operacion_otro_usuario' && despues === antes;
            record(20, 'Cambio real de usuario durante la operacion detectado dentro del bloqueo', 'C. Concurrencia', 'Abortado con estado=cambio_usuario antes de persistir/enviar, 0 ventas', JSON.stringify(resCambio), pass, `ventas=${despues} (sin cambio)`);
        }

        await closeTab(tab2);
        tab2 = null;

        // ==================== D. RECUPERACIÓN (21..30) ====================

        // #21 Recarga antes de enviar la RPC (persistida con pendiente_envio -> al recargar no auto-envia, conserva clave)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'PAPA CON HUEVO', 2); // 12
            await setOrigenAndPagoUI(c1, 'Mesa 7', 'efectivo');
            const pre = await c1.eval(`(async () => {
                window.__dmPosAntesDeRpc = () => false;
                try {
                    return await window.dm.pos.registrarVentaCompletaPOS();
                } finally {
                    delete window.__dmPosAntesDeRpc;
                }
            })()`);
            const claveT21 = pre?.resultado?.op?.clave_idempotencia;
            // Recarga real de la pagina
            await c1.reload(1500);
            await waitForDashboardReady(c1);
            const post = await c1.eval(`(() => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                const raw = localStorage.getItem(k);
                const banner = document.getElementById('banner-pos-reconciliacion');
                return {
                    op: raw ? JSON.parse(raw) : null,
                    bannerVisible: banner?.style?.display === 'block',
                    bannerTexto: banner?.textContent || ''
                };
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            // Limpiar al completar con reintento manual o limpiar fixture tras verificar #21? Mejor: completar manualmente con reintento o limpiar para aislar #22
            await c1.eval(`localStorage.removeItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)})); ocultarBannerReconciliacion();`);
            const pass = Boolean(claveT21) && pre?.resultado?.op?.estado === 'pendiente_envio' && post.op?.clave_idempotencia === claveT21 && post.bannerVisible && !post.bannerTexto.includes('Tienes una venta registrada') && despues === antes;
            record(21, 'Recarga de pagina antes de enviar la RPC (sin reenvio automatico)', 'D. Recuperacion', 'Persiste pendiente_envio; tras reload mantiene clave, muestra banner, 0 ventas enviadas automaticamente', `clave=${claveT21}, postEstado=${post.op?.estado}, banner=${post.bannerVisible}`, pass, `ventas=${despues} (sin cambio)`);
        }

        // #22 Recarga despues del envio (durante envio en vuelo que si llego a PG -> tras reload reconcilia automaticamente!)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'CHOCLO CON QUESO', 2); // 16
            await setOrigenAndPagoUI(c1, 'Mesa 8', 'tarjeta');

            // Pausar la respuesta POST (dejando pasar OPTIONS CORS preflight!) y recargar pagina sin que la pestaña reciba la respuesta!
            await c1.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
            let pausedReq = null;
            const pausePromise = new Promise((resolve) => {
                const h = async (p) => {
                    if (p.request.method !== 'POST') {
                        await c1.send('Fetch.continueResponse', { requestId: p.requestId });
                        return;
                    }
                    pausedReq = p;
                    c1.off('Fetch.requestPaused', h);
                    resolve(p);
                };
                c1.on('Fetch.requestPaused', h);
            });
            // Disparar registro sin esperar su resolucion
            c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`).catch(() => {});
            await pausePromise;
            // En este instante PostgreSQL ya cometio el POST; fallamos la respuesta y recargamos la pagina
            await c1.send('Fetch.failRequest', { requestId: pausedReq.requestId, errorReason: 'Aborted' });
            await c1.send('Fetch.disable');
            await c1.reload(1800);
            await waitForDashboardReady(c1);

            const postReload = await c1.eval(`(() => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                return {
                    storageAfter: localStorage.getItem(k),
                    bannerDisplay: document.getElementById('banner-pos-reconciliacion')?.style?.display || '',
                    aviso: document.getElementById('aviso-dashboard')?.textContent || ''
                };
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = despues === antes + 1 && postReload.storageAfter === null && postReload.bannerDisplay === 'none' && postReload.aviso.includes('Reconciliada');
            record(22, 'Recarga despues del envio (venta ya en PG reconciliada al recargar)', 'D. Recuperacion', '1 venta en PG, reconciliada al recargar, localStorage limpio, banner oculto', JSON.stringify(postReload), pass, `ventas ${antes}->${despues}`);
        }

        // #23 Venta registrada con respuesta interceptada y descartada (inducida via CDP) -> #24 Reintento con clave original -> #25 Reconciliacion
        let claveT23 = null;
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'ENSALADA RUSA', 2); // 20
            await setOrigenAndPagoUI(c1, 'Mesa 9', 'plin');

            await c1.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
            const dropHandler = async (p) => {
                if (p.request.method !== 'POST') {
                    await c1.send('Fetch.continueResponse', { requestId: p.requestId });
                    return;
                }
                await c1.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionReset' });
            };
            c1.on('Fetch.requestPaused', dropHandler);

            const rDrop = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);

            c1.off('Fetch.requestPaused', dropHandler);
            await c1.send('Fetch.disable');

            const despuesDrop = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const stDrop = await c1.eval(`(() => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                const op = JSON.parse(localStorage.getItem(k) || 'null');
                const banner = document.getElementById('banner-pos-reconciliacion');
                return { op, estadoBanner: banner?.getAttribute('data-pos-estado'), bannerTexto: banner?.textContent || '' };
            })()`);
            claveT23 = stDrop.op?.clave_idempotencia;

            const pass23 =
                despuesDrop === antes + 1 &&
                rDrop?.resultado?.estado === 'resultado_incierto' &&
                Boolean(claveT23) &&
                stDrop.op?.hubo_resultado_incierto === true &&
                stDrop.estadoBanner === 'resultado_incierto' &&
                !stDrop.bannerTexto.includes('Tienes una venta registrada');
            record(23, 'Venta registrada en PG con respuesta interceptada y descartada (CDP)', 'D. Recuperacion', 'Venta si existe en PG; UI marca resultado_incierto, conserva clave, sin decir venta registrada', `estado=${rDrop?.resultado?.estado}, clave=${claveT23}, banner=${stDrop.estadoBanner}`, pass23, `ventas ${antes}->${despuesDrop}`);

            // #24 Reintento con la clave original (idempotente, 0 duplicados)
            const rRetry = await c1.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                const op = JSON.parse(localStorage.getItem(k));
                return await window.dm.pos.reintentarOperacionPendiente(op);
            })()`);
            const despuesRetry = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const stAfterRetry = await c1.eval(`localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)}))`);
            const pass24 =
                despuesRetry === despuesDrop &&
                rRetry?.resultado?.estado === 'exito_confirmado' &&
                rRetry?.resultado?.data?.idempotente === true &&
                stAfterRetry === null;
            record(24, 'Reintento con clave original tras respuesta descartada (idempotente)', 'D. Recuperacion', 'exito_confirmado + idempotente=true, sin duplicar venta, localStorage limpio', JSON.stringify(rRetry?.resultado), pass24, `ventas=${despuesRetry} (sin duplicar)`);
        }

        // #25 Reconciliacion manual de una venta previamente registrada en PG (sin reintentar RPC)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'CARAPULCRA', 1); // 14
            await setOrigenAndPagoUI(c1, 'Mesa 10', 'yape');

            await c1.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
            const dropH = async (p) => {
                if (p.request.method !== 'POST') {
                    await c1.send('Fetch.continueResponse', { requestId: p.requestId });
                    return;
                }
                await c1.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionReset' });
            };
            c1.on('Fetch.requestPaused', dropH);
            await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            c1.off('Fetch.requestPaused', dropH);
            await c1.send('Fetch.disable');

            const rRec = await c1.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                const op = JSON.parse(localStorage.getItem(k));
                const r = await window.dm.pos.reconciliarOperacionPendiente(${JSON.stringify(cajero1Id)}, op);
                return { r, storageAfter: localStorage.getItem(k), bannerDisplay: document.getElementById('banner-pos-reconciliacion')?.style?.display };
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = despues === antes + 1 && rRec.r?.resultado?.estado === 'confirmada_por_reconciliacion' && rRec.storageAfter === null && rRec.bannerDisplay === 'none';
            record(25, 'Reconciliacion verificada de venta previamente registrada en PG', 'D. Recuperacion', 'Verifica propietario/clave/firma/origen/pago/total/detalles y finaliza sin duplicar', JSON.stringify(rRec), pass, `ventas ${antes}->${despues}`);
        }

        // #26 Reconciliacion con SELECT vacio (no asume inexistencia, conserva operacion)
        {
            const res26 = await c1.eval(`(async () => {
                const env = window.dm.env;
                const payload = { p_origen: 'Para Llevar', p_items: [{ producto_id: productosPOS[0].id, variante_id: null, cantidad: 1 }], p_clave_idempotencia: 'e2e-t26-select-vacio', p_forma_pago: 'efectivo' };
                const firma = await window.dm.pos.calcularFirmaLocal(payload);
                const op = { version: 2, entorno_id: env.envId, entorno_origen: env.canonicalOrigin, entorno_nombre: env.entorno, usuario_id: ${JSON.stringify(cajero1Id)}, clave_idempotencia: 'e2e-t26-select-vacio', carrito_id: 'cart-t26', tab_id: 'tab', origen: 'Para Llevar', forma_pago: 'efectivo', total_estimado: 18, payload, firma_local_algoritmo: 'sha256-canonical-v1', firma_local: firma, creado_en: new Date().toISOString(), estado: 'resultado_incierto', intentos_envio: 1, hubo_resultado_incierto: true, venta_confirmada: null, ultimo_evento: 'test', ultimo_error: null };
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                localStorage.setItem(k, JSON.stringify(op));
                const r = await window.dm.pos.reconciliarOperacionPendiente(${JSON.stringify(cajero1Id)}, op);
                const stillStored = localStorage.getItem(k) !== null;
                const bannerVis = document.getElementById('banner-pos-reconciliacion')?.style?.display === 'block';
                localStorage.removeItem(k);
                ocultarBannerReconciliacion();
                return { estado: r?.resultado?.estado, stillStored, bannerVis };
            })()`);
            const pass = res26.estado === 'no_encontrada_conservada' && res26.stillStored === true && res26.bannerVis === true;
            record(26, 'Reconciliacion con SELECT vacio conserva operacion pendiente', 'D. Recuperacion', 'No descarta operacion; estado=no_encontrada_conservada y banner visible', JSON.stringify(res26), pass);
        }

        // #27 Respuesta HTTP 504 despues de una venta registrada en PG
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'AJI DE GALLINA', 1); // 14
            await setOrigenAndPagoUI(c1, 'Mesa 1', 'efectivo');

            await c1.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
            const h504 = async (p) => {
                if (p.request.method !== 'POST') {
                    await c1.send('Fetch.continueResponse', { requestId: p.requestId });
                    return;
                }
                await c1.send('Fetch.fulfillRequest', {
                    requestId: p.requestId,
                    responseCode: 504,
                    responseHeaders: [
                        { name: 'content-type', value: 'text/plain' },
                        { name: 'access-control-allow-origin', value: '*' },
                    ],
                    body: Buffer.from('504 Gateway Timeout').toString('base64'),
                });
            };
            c1.on('Fetch.requestPaused', h504);
            const r504 = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            c1.off('Fetch.requestPaused', h504);
            await c1.send('Fetch.disable');

            const despues504 = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const st504 = await c1.eval(`localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)}))`);
            // Reconciliar para limpiar estado tras verificar 504
            const rRec504 = await c1.eval(`window.dm.pos.reconciliarOperacionPendiente(${JSON.stringify(cajero1Id)})`);
            const pass = despues504 === antes + 1 && r504?.resultado?.estado === 'resultado_incierto' && st504 !== null && rRec504?.resultado?.estado === 'confirmada_por_reconciliacion';
            record(27, 'Respuesta HTTP 504 despues de venta registrada en PG', 'D. Recuperacion', 'Clasificada resultado_incierto, clave retenida, reconciliacion posterior confirma sin duplicar', `r504=${r504?.resultado?.estado}, rec=${rRec504?.resultado?.estado}`, pass, `ventas ${antes}->${despues504}`);
        }

        // #28 Respuesta JSON invalida o incompleta (HTTP 200 con "{roto" y HTTP 200 con {"exito":true} sin venta_id)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'PICARONES', 1); // 8
            await setOrigenAndPagoUI(c1, 'Para Llevar', 'efectivo');

            // 28a: JSON invalido (interceptado en Request solo para POST)
            await c1.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Request' }] });
            const hBroken = async (p) => {
                if (p.request.method !== 'POST') {
                    await c1.send('Fetch.continueRequest', { requestId: p.requestId });
                    return;
                }
                await c1.send('Fetch.fulfillRequest', {
                    requestId: p.requestId,
                    responseCode: 200,
                    responseHeaders: [
                        { name: 'content-type', value: 'application/json' },
                        { name: 'access-control-allow-origin', value: '*' },
                    ],
                    body: Buffer.from('{json_incompleto').toString('base64'),
                });
            };
            c1.on('Fetch.requestPaused', hBroken);
            const rBroken = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            c1.off('Fetch.requestPaused', hBroken);

            // 28b: HTTP 200 JSON incompleto (sin venta_id) al reintentar
            const hIncomp = async (p) => {
                if (p.request.method !== 'POST') {
                    await c1.send('Fetch.continueRequest', { requestId: p.requestId });
                    return;
                }
                await c1.send('Fetch.fulfillRequest', {
                    requestId: p.requestId,
                    responseCode: 200,
                    responseHeaders: [
                        { name: 'content-type', value: 'application/json' },
                        { name: 'access-control-allow-origin', value: '*' },
                    ],
                    body: Buffer.from(JSON.stringify({ exito: true })).toString('base64'),
                });
            };
            c1.on('Fetch.requestPaused', hIncomp);
            const rIncomp = await c1.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                return await window.dm.pos.reintentarOperacionPendiente(JSON.parse(localStorage.getItem(k)));
            })()`);
            c1.off('Fetch.requestPaused', hIncomp);
            await c1.send('Fetch.disable');

            const stRetained = await c1.eval(`localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)})) !== null`);
            // Limpiar completando reintento real
            const rOk = await c1.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                return await window.dm.pos.reintentarOperacionPendiente(JSON.parse(localStorage.getItem(k)));
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = rBroken?.resultado?.estado === 'resultado_incierto' && rIncomp?.resultado?.estado === 'resultado_incierto' && stRetained && rOk?.resultado?.estado === 'exito_confirmado' && despues === antes + 1;
            record(28, 'Respuesta HTTP 200 con JSON invalido o incompleto clasificada como incierta', 'D. Recuperacion', 'Ambos casos retenidos como resultado_incierto; reintento real posterior confirma 1 sola venta', `broken=${rBroken?.resultado?.estado}, incomp=${rIncomp?.resultado?.estado}, retryOk=${rOk?.resultado?.estado}`, pass, `ventas ${antes}->${despues}`);
        }

        // #29 CASO OBLIGATORIO: Revocacion del rol despues de registrar venta cuya respuesta no llego
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'LOMO SALTADO', 1); // 18
            await setOrigenAndPagoUI(c1, 'Mesa 2', 'tarjeta');

            // 1. Venta se registra en PG, pero navegador no recibe confirmacion (interceptada en Response solo para POST)
            await c1.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
            const hDrop29 = async (p) => {
                if (p.request.method !== 'POST') {
                    await c1.send('Fetch.continueResponse', { requestId: p.requestId });
                    return;
                }
                await c1.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionReset' });
            };
            c1.on('Fetch.requestPaused', hDrop29);
            const r1 = await c1.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            c1.off('Fetch.requestPaused', hDrop29);
            await c1.send('Fetch.disable');

            const claveT29 = r1?.resultado?.op?.clave_idempotencia;
            const ventasTrasDrop = Number(psql(`SELECT COUNT(*) FROM public.ventas WHERE clave_idempotencia = '${claveT29}';`));

            // 2. Admin revoca rol cajero1 -> cliente
            await apiRpcDirect(adminApi.jwt, 'fn_asignar_rol_usuario', {
                p_usuario_id: cajero1Id,
                p_nuevo_rol: 'cliente',
                p_nombre: 'Cajero Uno Prueba',
                p_turno: 'manana',
            });

            // 3. Reintento devuelve Acceso denegado; NO debe eliminar operacion ni generar nueva clave
            const rRetryRevoked = await c1.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                const op = JSON.parse(localStorage.getItem(k));
                const r = await window.dm.pos.reintentarOperacionPendiente(op);
                const opDespues = JSON.parse(localStorage.getItem(k) || 'null');
                const estadoBanner = document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado');
                return { estado: r?.resultado?.estado, opDespues, estadoBanner };
            })()`);

            // 4. Comprobar en PG que venta original sigue intacta
            const ventasTrasRevoke = Number(psql(`SELECT COUNT(*) FROM public.ventas WHERE clave_idempotencia = '${claveT29}';`));

            // 5. Restaurar rol cajero1 y reconciliar para dejar limpio el estado
            await apiRpcDirect(adminApi.jwt, 'fn_asignar_rol_usuario', {
                p_usuario_id: cajero1Id,
                p_nuevo_rol: 'cajero',
                p_nombre: 'Cajero Uno Prueba',
                p_turno: 'manana',
            });
            const rRecFinal = await c1.eval(`window.dm.pos.reconciliarOperacionPendiente(${JSON.stringify(cajero1Id)})`);

            const pass =
                ventasTrasDrop === 1 &&
                ventasTrasRevoke === 1 &&
                rRetryRevoked.estado === 'bloqueada_permisos' &&
                rRetryRevoked.opDespues?.clave_idempotencia === claveT29 &&
                rRetryRevoked.opDespues?.estado === 'bloqueada_permisos' &&
                rRetryRevoked.estadoBanner === 'bloqueada_permisos' &&
                rRecFinal?.resultado?.estado === 'confirmada_por_reconciliacion';
            record(29, 'Revocacion de rol tras venta registrada sin confirmacion (conserva clave y bloquea)', 'D. Recuperacion', 'Reintento -> bloqueada_permisos, conserva clave original, venta sigue en PG, tras restaurar rol reconcilia OK', `estado=${rRetryRevoked.estado}, claveConservada=${rRetryRevoked.opDespues?.clave_idempotencia === claveT29}, banner=${rRetryRevoked.estadoBanner}, recFinal=${rRecFinal?.resultado?.estado}`, pass, `venta_en_PG=${ventasTrasRevoke}, ventas=${antes + 1}`);
        }

        // #30 Cierre y reapertura real del navegador Chrome con una operacion pendiente
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(c1, 'MAZAMORRA MORADA', 2); // 12
            await setOrigenAndPagoUI(c1, 'Mesa 3', 'efectivo');

            // Persistir antes de RPC para simular cierre subito del navegador con pendiente
            const preClose = await c1.eval(`(async () => {
                window.__dmPosAntesDeRpc = () => false;
                try { return await window.dm.pos.registrarVentaCompletaPOS(); }
                finally { delete window.__dmPosAntesDeRpc; }
            })()`);
            const claveT30 = preClose?.resultado?.op?.clave_idempotencia;

            // CERRAR CHROME POR COMPLETO y REABRIR con el mismo perfil
            await closeTab(tab1);
            tab1 = null;
            await stopChrome(chrome);
            chrome = await launchChrome(PROFILE_DIR);
            tab1 = await openTab();
            const cNew = tab1.client;

            await cNew.navigate(`${APP_ORIGIN}/dashboard.html`, 1800);
            await waitForDashboardReady(cNew);

            const afterReopen = await cNew.eval(`(() => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                const op = JSON.parse(localStorage.getItem(k) || 'null');
                const banner = document.getElementById('banner-pos-reconciliacion');
                return { clave: op?.clave_idempotencia, bannerVisible: banner?.style?.display === 'block', estadoBanner: banner?.getAttribute('data-pos-estado') };
            })()`);
            // Completar mediante reintento manual con la misma clave tras reapertura
            const rRetryReopen = await cNew.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                return await window.dm.pos.reintentarOperacionPendiente(JSON.parse(localStorage.getItem(k)));
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = Boolean(claveT30) && afterReopen.clave === claveT30 && afterReopen.bannerVisible && rRetryReopen?.resultado?.estado === 'exito_confirmado' && despues === antes + 1;
            record(30, 'Cierre completo y reapertura de Chrome con operacion pendiente', 'D. Recuperacion', 'Sesion y operacion persisten tras cierre/reapertura, banner visible, reintento posterior confirma 1 venta', `clave=${claveT30}, trasReapertura=${JSON.stringify(afterReopen)}, retry=${rRetryReopen?.resultado?.estado}`, pass, `ventas ${antes}->${despues}`);
        }

        const cActive = tab1.client;

        // ==================== E. ALMACENAMIENTO Y CARRITO (31..42) ====================

        // #31 Error de lectura de localStorage
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(cActive, 'CHURROS', 1);
            const res31 = await cActive.eval(`(async () => {
                const origGet = Storage.prototype.getItem;
                Storage.prototype.getItem = function (k) {
                    if (String(k).startsWith('dm_pos_op_v2::')) throw new DOMException('Simulated read error', 'SecurityError');
                    return origGet.call(this, k);
                };
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    return { estado: r?.resultado?.estado, banner: document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado') };
                } finally {
                    Storage.prototype.getItem = origGet;
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = res31.estado === 'error_lectura' && res31.banner === 'error_lectura' && despues === antes;
            record(31, 'Error de lectura de localStorage bloquea envio', 'E. Storage/Carrito', 'estado=error_lectura, 0 ventas enviadas', JSON.stringify(res31), pass, `ventas=${despues} (sin cambio)`);
        }

        // #32 QuotaExceededError durante la persistencia
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(cActive, 'CHURROS', 1);
            const res32 = await cActive.eval(`(async () => {
                const origSet = Storage.prototype.setItem;
                Storage.prototype.setItem = function (k, v) {
                    if (String(k).startsWith('dm_pos_op_v2::')) throw new DOMException('Quota exceeded', 'QuotaExceededError');
                    return origSet.call(this, k, v);
                };
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    return { estado: r?.resultado?.estado, esQuota: r?.resultado?.esQuotaExceeded, banner: document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado') };
                } finally {
                    Storage.prototype.setItem = origSet;
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = res32.estado === 'error_escritura' && res32.esQuota === true && res32.banner === 'error_escritura' && despues === antes;
            record(32, 'QuotaExceededError durante persistencia cancela envio antes de RPC', 'E. Storage/Carrito', 'estado=error_escritura, esQuota=true, 0 ventas enviadas', JSON.stringify(res32), pass, `ventas=${despues} (sin cambio)`);
        }

        // #33 Fallo de verificacion readback
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(cActive, 'CHURROS', 1);
            const res33 = await cActive.eval(`(async () => {
                const origSet = Storage.prototype.setItem;
                Storage.prototype.setItem = function (k, v) {
                    if (String(k).startsWith('dm_pos_op_v2::')) {
                        // Simular escritura truncada/silenciosamente alterada
                        return origSet.call(this, k, '{"truncado":true}');
                    }
                    return origSet.call(this, k, v);
                };
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    return { estado: r?.resultado?.estado, motivo: r?.resultado?.motivo };
                } finally {
                    Storage.prototype.setItem = origSet;
                    localStorage.removeItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)}));
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = res33.estado === 'error_escritura' && res33.motivo === 'readback_fallido' && despues === antes;
            record(33, 'Fallo de verificacion readback cancela envio antes de RPC', 'E. Storage/Carrito', 'estado=error_escritura, motivo=readback_fallido, 0 ventas', JSON.stringify(res33), pass, `ventas=${despues} (sin cambio)`);
        }

        // #34 Error al eliminar una operacion confirmada
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(cActive, 'ARROZ CON LECHE', 1); // 6
            await setOrigenAndPagoUI(cActive, 'Para Llevar', 'efectivo');
            const res34 = await cActive.eval(`(async () => {
                const origRem = Storage.prototype.removeItem;
                Storage.prototype.removeItem = function (k) {
                    if (String(k).startsWith('dm_pos_op_v2::')) throw new DOMException('Delete denied', 'SecurityError');
                    return origRem.call(this, k);
                };
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    const banner = document.getElementById('banner-pos-reconciliacion');
                    const aviso = document.getElementById('aviso-dashboard')?.textContent || '';
                    const opGuardada = JSON.parse(localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)})) || 'null');
                    // Intentar registrar otra venta mientras limpieza sigue fallando -> debe bloquearse
                    const prod = productosPOS.find(p => p.nombre === 'CHURROS');
                    carritoPOS.push({ producto_id: prod.id, variante_id: null, nombre: prod.nombre, precio: 5, cantidad: 1, subtotal: 5 });
                    const rBloq = await window.dm.pos.registrarVentaCompletaPOS();
                    return {
                        estadoBanner: banner?.getAttribute('data-pos-estado'),
                        avisoConfirma: aviso.includes('CONFIRMADA'),
                        opEstado: opGuardada?.estado,
                        segundoIntento: rBloq?.resultado?.estado
                    };
                } finally {
                    Storage.prototype.removeItem = origRem;
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            // Ahora restaurado removeItem, reintentar limpieza con reconciliarOperacionPendiente -> debe completar limpieza
            const resLimpia = await cActive.eval(`window.dm.pos.reconciliarOperacionPendiente(${JSON.stringify(cajero1Id)})`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass =
                despues === antes + 1 &&
                res34.estadoBanner === 'confirmada_pendiente_limpieza' &&
                res34.avisoConfirma === true &&
                res34.opEstado === 'confirmada_pendiente_limpieza' &&
                res34.segundoIntento === 'confirmada_pendiente_limpieza' &&
                resLimpia?.resultado?.estado === 'limpieza_completada';
            record(34, 'Error al eliminar operacion confirmada conserva estado pendiente de limpieza', 'E. Storage/Carrito', 'No reporta fallo de venta, bloquea 2da venta, limpia al recuperarse storage', JSON.stringify({ res34, limpieza: resLimpia?.resultado?.estado }), pass, `ventas ${antes}->${despues}`);
        }

        // #35 Operacion persistida corrupta
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(cActive, 'CHURROS', 1);
            const res35 = await cActive.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                localStorage.setItem(k, '{corrupto_no_json');
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    return { estado: r?.resultado?.estado, banner: document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado'), preservado: localStorage.getItem(k) === '{corrupto_no_json' };
                } finally {
                    localStorage.removeItem(k);
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = res35.estado === 'operacion_corrupta' && res35.banner === 'operacion_corrupta' && res35.preservado && despues === antes;
            record(35, 'Operacion persistida corrupta bloquea registro sin borrarse', 'E. Storage/Carrito', 'estado=operacion_corrupta, registro preservado, 0 ventas', JSON.stringify(res35), pass, `ventas=${despues} (sin cambio)`);
        }

        // #36 Operacion perteneciente a otro usuario
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(cActive, 'CHURROS', 1);
            const res36 = await cActive.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                localStorage.setItem(k, JSON.stringify({ version: 2, usuario_id: '00000000-0000-4000-8000-000000000002', entorno_id: window.dm.env.envId, entorno_origen: window.dm.env.canonicalOrigin, clave_idempotencia: 'otro-usr-op' }));
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    return { estado: r?.resultado?.estado, banner: document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado'), preservado: localStorage.getItem(k) !== null };
                } finally {
                    localStorage.removeItem(k);
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = res36.estado === 'operacion_otro_usuario' && res36.banner === 'operacion_otro_usuario' && res36.preservado && despues === antes;
            record(36, 'Operacion perteneciente a otro usuario bloquea sin eliminar', 'E. Storage/Carrito', 'estado=operacion_otro_usuario, preservado, 0 ventas', JSON.stringify(res36), pass, `ventas=${despues} (sin cambio)`);
        }

        // #37 Operacion perteneciente a otro entorno
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(cActive, 'CHURROS', 1);
            const res37 = await cActive.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                localStorage.setItem(k, JSON.stringify({ version: 2, usuario_id: ${JSON.stringify(cajero1Id)}, entorno_id: 'v1.otroEntornoDistinto', entorno_origen: 'https://otro.supabase.co:443', clave_idempotencia: 'otro-env-op' }));
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    return { estado: r?.resultado?.estado, banner: document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado'), preservado: localStorage.getItem(k) !== null };
                } finally {
                    localStorage.removeItem(k);
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = res37.estado === 'operacion_otro_entorno' && res37.banner === 'operacion_otro_entorno' && res37.preservado && despues === antes;
            record(37, 'Operacion perteneciente a otro entorno bloquea sin eliminar', 'E. Storage/Carrito', 'estado=operacion_otro_entorno, preservado, 0 ventas', JSON.stringify(res37), pass, `ventas=${despues} (sin cambio)`);
        }

        // #38 Migracion legacy valida (copia a v2, readback SHA-256, luego elimina legacy)
        {
            const res38 = await cActive.eval(`(async () => {
                const uid = ${JSON.stringify(cajero1Id)};
                const legacyKey = 'dm_pos_operacion_127_0_0_1_54321_' + uid;
                const v2Key = window.dm.pos.obtenerClaveStorageV2(uid);
                localStorage.removeItem(v2Key);
                const legacyOp = {
                    clave_idempotencia: 'e2e-t38-legacy-ok',
                    usuario_id: uid,
                    entorno_id: '127_0_0_1_54321',
                    origen: 'Mesa 5',
                    forma_pago: 'yape',
                    items: [{ producto_id: productosPOS[0].id, variante_id: null, cantidad: 1 }],
                    total: 18,
                    creado_en: Date.now()
                };
                localStorage.setItem(legacyKey, JSON.stringify(legacyOp));
                const r = await window.dm.pos.inicializarEstadoPOSPendiente(uid);
                const v2Val = JSON.parse(localStorage.getItem(v2Key) || 'null');
                const legacyAfter = localStorage.getItem(legacyKey);
                localStorage.removeItem(v2Key);
                ocultarBannerReconciliacion();
                return { estado: r?.resultado?.estado, v2Version: v2Val?.version, v2Clave: v2Val?.clave_idempotencia, v2FirmaLen: v2Val?.firma_local?.length, legacyEliminada: legacyAfter === null };
            })()`);
            const pass = res38.v2Version === 2 && res38.v2Clave === 'e2e-t38-legacy-ok' && res38.v2FirmaLen === 64 && res38.legacyEliminada === true;
            record(38, 'Migracion legacy valida bajo bloqueo (copia v2 + readback + borrado legacy)', 'E. Storage/Carrito', 'Migrada a v2 con firma SHA-256 (64 hex) y clave legacy eliminada', JSON.stringify(res38), pass);
        }

        // #39 Migracion legacy ambigua o conflictiva (multiples claves legacy incompatibles -> bloquea sin borrar ninguna)
        {
            const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            await addItemToCartUI(cActive, 'CHURROS', 1);
            const res39 = await cActive.eval(`(async () => {
                const uid = ${JSON.stringify(cajero1Id)};
                const kA = 'dm_pos_operacion_127_0_0_1_54321_' + uid;
                const kB = 'dm_pos_op_pendiente_127_0_0_1_54321_' + uid;
                localStorage.setItem(kA, JSON.stringify({ clave_idempotencia: 'e2e-t39-A', usuario_id: uid, entorno_id: '127_0_0_1_54321', origen: 'Mesa 1', forma_pago: 'efectivo', items: [{ producto_id: productosPOS[0].id, variante_id: null, cantidad: 1 }], total: 18 }));
                localStorage.setItem(kB, JSON.stringify({ clave_idempotencia: 'e2e-t39-B', usuario_id: uid, entorno_id: '127_0_0_1_54321', origen: 'Mesa 2', forma_pago: 'yape', items: [{ producto_id: productosPOS[0].id, variante_id: null, cantidad: 2 }], total: 36 }));
                try {
                    const r = await window.dm.pos.registrarVentaCompletaPOS();
                    return {
                        estado: r?.resultado?.estado,
                        banner: document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado'),
                        kAConservada: localStorage.getItem(kA) !== null,
                        kBConservada: localStorage.getItem(kB) !== null
                    };
                } finally {
                    localStorage.removeItem(kA);
                    localStorage.removeItem(kB);
                    ocultarBannerReconciliacion();
                    carritoPOS = []; renderizarCarritoPOS();
                }
            })()`);
            const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = res39.estado === 'migracion_ambigua_o_conflictiva' && res39.banner === 'migracion_ambigua_o_conflictiva' && res39.kAConservada && res39.kBConservada && despues === antes;
            record(39, 'Migracion legacy ambigua/conflictiva bloquea sin sobrescribir ni borrar', 'E. Storage/Carrito', 'estado=migracion_ambigua_o_conflictiva, ambas claves conservadas, 0 ventas', JSON.stringify(res39), pass, `ventas=${despues} (sin cambio)`);
        }

        // #40 Interrupcion durante migracion legacy (ambas v2 y legacy presentes con misma clave+payload -> recupera limpiamente)
        {
            const res40 = await cActive.eval(`(async () => {
                const uid = ${JSON.stringify(cajero1Id)};
                const env = window.dm.env;
                const legacyKey = 'dm_pos_operacion_127_0_0_1_54321_' + uid;
                const v2Key = window.dm.pos.obtenerClaveStorageV2(uid);
                const payload = { p_origen: 'Mesa 4', p_items: [{ producto_id: productosPOS[0].id, variante_id: null, cantidad: 1 }], p_clave_idempotencia: 'e2e-t40-interrumpida', p_forma_pago: 'plin' };
                const firma = await window.dm.pos.calcularFirmaLocal(payload);
                // Simular interrupcion justo despues de copiar a v2 pero antes de borrar legacyKey
                localStorage.setItem(v2Key, JSON.stringify({
                    version: 2, entorno_id: env.envId, entorno_origen: env.canonicalOrigin, entorno_nombre: env.entorno,
                    usuario_id: uid, clave_idempotencia: 'e2e-t40-interrumpida', carrito_id: 'legacy-e2e-t40-interrumpida',
                    tab_id: 'tab', origen: 'Mesa 4', forma_pago: 'plin', total_estimado: 18, payload,
                    firma_local_algoritmo: 'sha256-canonical-v1', firma_local: firma, creado_en: new Date().toISOString(),
                    estado: 'resultado_incierto', intentos_envio: 1, hubo_resultado_incierto: true, venta_confirmada: null,
                    migrada_desde: legacyKey
                }));
                localStorage.setItem(legacyKey, JSON.stringify({
                    clave_idempotencia: 'e2e-t40-interrumpida', usuario_id: uid, entorno_id: '127_0_0_1_54321',
                    origen: 'Mesa 4', forma_pago: 'plin', items: [{ producto_id: productosPOS[0].id, variante_id: null, cantidad: 1 }], total: 18
                }));
                const r = await window.dm.pos.inicializarEstadoPOSPendiente(uid);
                const v2Exists = localStorage.getItem(v2Key) !== null;
                const legacyExists = localStorage.getItem(legacyKey) !== null;
                localStorage.removeItem(v2Key);
                ocultarBannerReconciliacion();
                return { estado: r?.resultado?.estado, v2Exists, legacyExists };
            })()`);
            const pass = res40.estado === 'no_encontrada_conservada' && res40.v2Exists === true && res40.legacyExists === false;
            record(40, 'Recuperacion segura ante interrupcion durante migracion legacy', 'E. Storage/Carrito', 'Verifica v2, elimina clave legacy redundante, conserva v2', JSON.stringify(res40), pass);
        }

        // #41 Carrito diferente con productos identicos a la operacion confirmada (distinto carrito_id -> se conserva!)
        {
            await addItemToCartUI(cActive, 'ANTICUCHOS', 1); // Cart A
            const cartAId = await cActive.eval(`window.dm.pos.obtenerCarritoId()`);
            await setOrigenAndPagoUI(cActive, 'Mesa 1', 'efectivo');

            // Enviar Cart A, interceptar respuesta tras commit en PG
            await cActive.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
            const hDrop41 = async (p) => {
                if (p.request.method !== 'POST') {
                    await cActive.send('Fetch.continueResponse', { requestId: p.requestId });
                    return;
                }
                await cActive.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionReset' });
            };
            cActive.on('Fetch.requestPaused', hDrop41);
            await cActive.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            cActive.off('Fetch.requestPaused', hDrop41);
            await cActive.send('Fetch.disable');

            // Vaciar carrito A y armar un NUEVO carrito B con EXACTAMENTE los mismos productos (ANTICUCHOS x1)
            await cActive.eval(`quitarDelCarritoPOS(0)`);
            await addItemToCartUI(cActive, 'ANTICUCHOS', 1);
            const cartBId = await cActive.eval(`window.dm.pos.obtenerCarritoId()`);

            // Confirmar Op A por reintento idempotente -> Cart B (identico en productos, distinto carrito_id) DEBE conservarse!
            const r41 = await cActive.eval(`(async () => {
                const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(cajero1Id)});
                const r = await window.dm.pos.reintentarOperacionPendiente(JSON.parse(localStorage.getItem(k)));
                return { estado: r?.resultado?.estado, cartLenDespues: carritoPOS.length, cartIdDespues: window.dm.pos.obtenerCarritoId() };
            })()`);
            await cActive.eval(`carritoPOS = []; window.dm.pos.reiniciarIdentidadCarrito(); renderizarCarritoPOS();`);
            const pass = cartAId !== cartBId && r41.estado === 'exito_confirmado' && r41.cartLenDespues === 1 && r41.cartIdDespues === cartBId;
            record(41, 'Carrito diferente con productos identicos conservado al confirmar operacion previa', 'E. Storage/Carrito', 'cartAId != cartBId; al confirmar Op A, Cart B (mismos items) sigue con 1 item', JSON.stringify({ cartAId, cartBId, r41 }), pass);
        }

        // #42 Conservacion de carrito distinto durante reconciliacion de venta previa
        {
            await addItemToCartUI(cActive, 'CAUSA LIMENA', 1); // Cart C
            const cartCId = await cActive.eval(`window.dm.pos.obtenerCarritoId()`);
            await setOrigenAndPagoUI(cActive, 'Mesa 2', 'yape');

            await cActive.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
            const hDrop42 = async (p) => {
                if (p.request.method !== 'POST') {
                    await cActive.send('Fetch.continueResponse', { requestId: p.requestId });
                    return;
                }
                await cActive.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionReset' });
            };
            cActive.on('Fetch.requestPaused', hDrop42);
            await cActive.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
            cActive.off('Fetch.requestPaused', hDrop42);
            await cActive.send('Fetch.disable');

            // Cambiar a un carrito D diferente (PAPA A LA HUANCAINA x2)
            await cActive.eval(`quitarDelCarritoPOS(0)`);
            await addItemToCartUI(cActive, 'PAPA A LA HUANCAINA', 2);
            const cartDId = await cActive.eval(`window.dm.pos.obtenerCarritoId()`);

            const r42 = await cActive.eval(`(async () => {
                const r = await window.dm.pos.reconciliarOperacionPendiente(${JSON.stringify(cajero1Id)});
                return { estado: r?.resultado?.estado, cartLen: carritoPOS.length, cartProd: carritoPOS[0]?.nombre, cartId: window.dm.pos.obtenerCarritoId() };
            })()`);
            await cActive.eval(`carritoPOS = []; window.dm.pos.reiniciarIdentidadCarrito(); renderizarCarritoPOS();`);
            const pass = cartCId !== cartDId && r42.estado === 'confirmada_por_reconciliacion' && r42.cartLen === 1 && r42.cartProd === 'PAPA A LA HUANCAINA' && r42.cartId === cartDId;
            record(42, 'Conservacion de carrito activo distinto al reconciliar venta previa', 'E. Storage/Carrito', 'Reconciliacion limpia Op C pero conserva Cart D intacto', JSON.stringify({ cartCId, cartDId, r42 }), pass);
        }

        // ==================== F. REGRESIÓN (43..50) ====================

        // #43 Historial filtrado por usuario (incluso usando fallback de cargarMisVentasCajero con supervisor!)
        {
            // Registrar 1 venta propia de cajero2 y 1 de supervisor para probar aislamiento estricto de cargarMisVentasCajero
            const c2Api = await apiLoginDirect('cajero2@dmonster.local');
            const prodId = psql("SELECT id FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;");
            await apiRpcDirect(c2Api.jwt, 'fn_registrar_venta_pos', { p_origen: 'Mesa 1', p_items: [{ producto_id: prodId, cantidad: 1 }], p_clave_idempotencia: 'e2e-t43-c2', p_forma_pago: 'efectivo' });
            await apiRpcDirect(supApi.jwt, 'fn_registrar_venta_pos', { p_origen: 'Mesa 1', p_items: [{ producto_id: prodId, cantidad: 1 }], p_clave_idempotencia: 'e2e-t43-sup', p_forma_pago: 'tarjeta' });

            // Probar fallback directo de cargarMisVentasCajero autenticado como SUPERVISOR (debe ver SOLO su 1 venta, NO las de cajero1 ni cajero2!)
            await loginInTab(cActive, 'supervisor@dmonster.local');
            const supFallback = await cActive.eval(`(async () => {
                const origRpc = window.dm.supabase.rpc.bind(window.dm.supabase);
                window.dm.supabase.rpc = async (name, args) => {
                    if (name === 'fn_mis_ventas_cajero') return { data: null, error: { message: 'Simulated RPC unavailable' } };
                    return origRpc(name, args);
                };
                try {
                    await window.dm.pos.cargarMisVentasCajero();
                    return {
                        cant: document.getElementById('cajero-total-ventas')?.textContent?.trim(),
                        monto: document.getElementById('cajero-monto-acumulado')?.textContent?.trim(),
                        filas: document.querySelectorAll('#tabla-mis-ventas-cuerpo tr').length
                    };
                } finally {
                    window.dm.supabase.rpc = origRpc;
                }
            })()`);
            const pass = supFallback.cant === '1' && supFallback.monto === 'S/ 18.00' && supFallback.filas === 1;
            record(43, 'Historial Mis Ventas y fallback filtrados estrictamente por usuario (incluso supervisor)', 'F. Regresion', 'Supervisor en fallback solo ve su propia venta (1, S/ 18.00), no las de cajeros', JSON.stringify(supFallback), pass);
        }

        // #44 Historial filtrado por fecha America/Lima y #45 Ventas historicas sin metodo de pago
        {
            const prodId = psql("SELECT id FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;");
            // Insertar 2 fixtures locales controlados para cajero1: ayer Lima y hoy Lima con forma_pago NULL
            psql(`
                WITH v1 AS (
                    INSERT INTO public.ventas (origen, total, fecha, hora, registrado_por, forma_pago)
                    VALUES ('Para Llevar', 25.00, ((NOW() AT TIME ZONE 'America/Lima')::DATE - 1), '23:55:00'::TIME, '${cajero1Id}', 'efectivo')
                    RETURNING id
                ), d1 AS (
                    INSERT INTO public.detalle_ventas (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, subtotal)
                    SELECT id, '${prodId}', 'FIXTURE AYER E2E', 1, 25.00, 25.00 FROM v1
                ), v2 AS (
                    INSERT INTO public.ventas (origen, total, fecha, hora, registrado_por, forma_pago)
                    VALUES ('Para Llevar', 21.00, (NOW() AT TIME ZONE 'America/Lima')::DATE, (NOW() AT TIME ZONE 'America/Lima')::TIME, '${cajero1Id}', NULL)
                    RETURNING id
                )
                INSERT INTO public.detalle_ventas (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, subtotal)
                SELECT id, '${prodId}', 'FIXTURE HISTORICA NULL E2E', 1, 21.00, 21.00 FROM v2;
            `);
            const expectedTodayC1 = Number(psql(`SELECT COUNT(*) FROM public.ventas WHERE registrado_por = '${cajero1Id}' AND fecha = (NOW() AT TIME ZONE 'America/Lima')::DATE;`));
            await loginInTab(cActive, 'cajero1@dmonster.local');
            const res4445 = await cActive.eval(`(async () => {
                await window.dm.pos.cargarMisVentasCajero();
                const cant = Number(document.getElementById('cajero-total-ventas')?.textContent?.trim());
                const texto = document.getElementById('tabla-mis-ventas-cuerpo')?.textContent || '';
                return { cant, tieneNoEspecificado: texto.includes('No especificado'), tieneAyer25: texto.includes('S/ 25.00') };
            })()`);
            const pass44 = res4445.cant === expectedTodayC1 && !res4445.tieneAyer25;
            const pass45 = res4445.tieneNoEspecificado === true;
            record(44, 'Historial filtrado por fecha America/Lima en navegador (excluye ayer Lima)', 'F. Regresion', `cant=${expectedTodayC1}, excluye fixture ayer (S/ 25.00)`, JSON.stringify(res4445), pass44);
            record(45, 'Ventas historicas sin metodo de pago muestran badge No especificado', 'F. Regresion', 'Badge "No especificado" visible para forma_pago NULL', JSON.stringify(res4445), pass45);
        }

        // #46 Despacho de pedido delivery desde navegador (supervisor) conservando forma_pago
        {
            const prodId = psql("SELECT id FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;");
            const ped = await apiRpcDirect(null, 'fn_crear_pedido', {
                p_cliente_nombre: 'Cliente E2E Delivery',
                p_cliente_telefono: '912345678',
                p_cliente_distrito: 'Surco',
                p_cliente_direccion: 'Calle E2E 456',
                p_forma_pago: 'yape',
                p_notas: 'Bien cocido',
                p_productos: [{ producto_id: prodId, cantidad: 2 }],
            });
            await loginInTab(cActive, 'supervisor@dmonster.local');
            const desp = await cActive.eval(`(async () => {
                return await window.dm.pedidos.despacharPedido(${JSON.stringify(ped.body.pedido_id)});
            })()`);
            const dbRow = desp?.data?.venta_id ? psql(`SELECT origen, forma_pago, total FROM public.ventas WHERE id = '${desp.data.venta_id}';`) : '';
            const pass = ped.body?.exito === true && desp?.data?.exito === true && dbRow === 'Delivery / Pedido\tyape\t36.00';
            record(46, 'Despacho de pedido delivery E2E conserva metodo de pago en ventas', 'F. Regresion', 'Delivery / Pedido | yape | 36.00', JSON.stringify(desp), pass, dbRow);
        }

        // #5 Verificacion GLOBAL de cero solicitudes a produccion (*.supabase.co) tras todo el recorrido del navegador
        {
            const pass = observedRemoteRequests.length === 0;
            record(5, 'Verificacion por interceptacion de cero solicitudes a produccion (*.supabase.co)', 'A. Config/Aislamiento', '0 solicitudes hacia *.supabase.co en toda la sesion Chrome', `remotas=${observedRemoteRequests.length}, hosts=[${[...allObservedHosts].join(', ')}]`, pass);
        }

        // #47 Ausencia de ventas duplicadas por clave_idempotencia en todos los escenarios de reintento
        {
            const dupKeys = Number(psql(`SELECT COUNT(*) FROM (SELECT clave_idempotencia FROM public.ventas WHERE clave_idempotencia IS NOT NULL GROUP BY clave_idempotencia HAVING COUNT(*) > 1) s;`));
            const totalVentas = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
            const pass = dupKeys === 0 && totalVentas >= 15;
            record(47, 'Ausencia de ventas duplicadas en todos los escenarios de reintento', 'F. Regresion', '0 claves duplicadas en public.ventas', `claves_duplicadas=${dupKeys}, total_ventas=${totalVentas}`, pass, `ventas=${totalVentas}`);
        }

        // #48 Ausencia de detalles huerfanos y ventas sin detalle
        {
            const huerfanos = Number(psql('SELECT COUNT(*) FROM public.detalle_ventas dv LEFT JOIN public.ventas v ON v.id = dv.venta_id WHERE v.id IS NULL;'));
            const sinDetalle = Number(psql('SELECT COUNT(*) FROM public.ventas v LEFT JOIN public.detalle_ventas dv ON dv.venta_id = v.id WHERE dv.id IS NULL;'));
            const pass = huerfanos === 0 && sinDetalle === 0;
            record(48, 'Ausencia de detalles huerfanos y ventas sin detalle en PostgreSQL', 'F. Regresion', 'huerfanos=0 y sin_detalle=0', `huerfanos=${huerfanos}, sin_detalle=${sinDetalle}`, pass);
        }

        // #49 Consistencia entre totales de ventas y suma de detalle_ventas
        {
            const disc = Number(psql(`SELECT COUNT(*) FROM (SELECT v.id, v.total, COALESCE(SUM(dv.subtotal),0) AS s FROM public.ventas v LEFT JOIN public.detalle_ventas dv ON dv.venta_id = v.id GROUP BY v.id, v.total HAVING v.total <> COALESCE(SUM(dv.subtotal),0)) x;`));
            const totSummary = psql('SELECT COUNT(*), (SELECT COUNT(*) FROM public.detalle_ventas), COALESCE(SUM(total),0) FROM public.ventas;');
            const pass = disc === 0;
            record(49, 'Consistencia exacta entre totales de ventas y suma de detalles', 'F. Regresion', '0 discrepancias', `discrepancias=${disc}, resumen=[${totSummary.replace(/\t/g, '|')}]`, pass, totSummary);
        }

    } finally {
        await closeTab(tab2);
        await closeTab(tab1);
        await stopChrome(chrome);
        server.close();
        try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (_) {}
    }

    // Ordenar resultados por numero de escenario (1..49; #50 se ejecutara tras reset limpio con las 40 pruebas SQL de Fase 2)
    results.sort((a, b) => a.num - b.num);
    const outPath = resolveResultsPath('pos-e2e-49-escenarios.results.json');
    fs.writeFileSync(outPath, JSON.stringify({
        totalExecuted: results.length,
        passed: results.filter((r) => r.status === 'PASS').length,
        failed: results.filter((r) => r.status === 'FAIL').length,
        observedRemoteRequests,
        allObservedHosts: [...allObservedHosts],
        results,
    }, null, 2), 'utf8');

    console.log(`\n=== E2E NAVEGADOR REAL (1..49): ${results.filter((r) => r.status === 'PASS').length}/${results.length} PASS, ${results.filter((r) => r.status === 'FAIL').length} FAIL ===`);
    if (results.some((r) => r.status === 'FAIL')) process.exit(2);
}

main().catch((err) => {
    console.error('FATAL E2E:', err);
    process.exit(1);
});
