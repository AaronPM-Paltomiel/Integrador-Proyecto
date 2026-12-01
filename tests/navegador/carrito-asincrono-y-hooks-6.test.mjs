import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { PROJECT_ROOT, assertLocalSupabaseUrl, assertLocalActiveEnvFile, execLocalPsql, findChromeExecutable, resolveResultsPath } from '../_lib/entorno-pruebas.mjs';

const HTTP_PORT = 5500;
const APP_ORIGIN = `http://127.0.0.1:${HTTP_PORT}`;
assertLocalSupabaseUrl(process.env.SUPABASE_URL || 'http://127.0.0.1:54321');
assertLocalActiveEnvFile();
const CHROME_PATH = findChromeExecutable();
const CDP_PORT = 9237;
const PROFILE_DIR = path.join(os.tmpdir(), `dmonster_f5_aj_chrome_${Date.now()}`);
const PASSWORD = process.env.LOCAL_TEST_PASSWORD || 'DMonsterLocal2026!';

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
            const absPath = path.resolve(PROJECT_ROOT, '.' + relPath);
            if (!absPath.startsWith(PROJECT_ROOT) || !fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
                res.writeHead(404); res.end('Not found'); return;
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
    close() { try { this.ws?.close(); } catch (_) {} }
}

const results = [];
const sentRemoteResponses = [];
function record(id, tipo, nombre, estado, evidencia) {
    results.push({ id, tipo, nombre, estado, evidencia });
    console.log(`[${id}] ${tipo.padEnd(21)} | ${estado.padEnd(4)} | ${nombre} :: ${evidencia}`);
}

async function waitFor(fn, timeoutMs = 12000, intervalMs = 120) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const v = await fn();
        if (v) return v;
        await sleep(intervalMs);
    }
    return false;
}

// =========================================================================
// AJ-01 (SQL): Validar consulta aclexplode para PUBLIC (grantee=0) + roles
// =========================================================================
{
    const sqlPublic = `
SELECT
    EXISTS (
        SELECT 1
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
        WHERE p.oid = 'public.fn_registrar_venta_pos(text, jsonb, text, text)'::regprocedure
          AND a.grantee = 0
          AND a.privilege_type = 'EXECUTE'
    ) AS public_exec,
    has_function_privilege('anon', 'public.fn_registrar_venta_pos(text, jsonb, text, text)', 'EXECUTE') AS anon_exec,
    has_function_privilege('authenticated', 'public.fn_registrar_venta_pos(text, jsonb, text, text)', 'EXECUTE') AS auth_exec,
    has_function_privilege('service_role', 'public.fn_registrar_venta_pos(text, jsonb, text, text)', 'EXECUTE') AS service_exec;
`;
    const out = psql(sqlPublic);
    const proacl = psql(`SELECT COALESCE(array_to_string(proacl, ','), 'NULL') FROM pg_proc WHERE oid = 'public.fn_registrar_venta_pos(text, jsonb, text, text)'::regprocedure;`);
    const ok = out === 'f\tf\tt\tt';
    record('AJ-01', 'SQL', 'Consulta aclexplode para PUBLIC (grantee=0, EXECUTE) + has_function_privilege', ok ? 'PASS' : 'FAIL', `out=${out} | proacl=${proacl}`);
}

const server = await startStaticServer();
const chrome = await launchChrome(PROFILE_DIR);

async function openTab() {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' });
    const target = await r.json();
    const client = new CDPClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    client.on('Page.javascriptDialogOpening', async () => {
        await client.send('Page.handleJavaScriptDialog', { accept: true });
    });
    client.on('Network.responseReceived', (p) => {
        try {
            const u = new URL(p.response.url);
            if (u.hostname.endsWith('.supabase.co')) sentRemoteResponses.push(p.response.url);
        } catch (_) {}
    });
    return { targetId: target.id, client };
}

const tab = await openTab();
const c = tab.client;

async function addItemUI(name, qty = 1) {
    const res = await c.eval(`(() => {
        const prod = productosPOS.find(p => p.nombre === ${JSON.stringify(name)});
        if (!prod) return { ok: false, err: 'No existe ' + ${JSON.stringify(name)} };
        const sel = document.getElementById('select-plato');
        sel.value = prod.id;
        sel.dispatchEvent(new Event('change'));
        document.getElementById('input-cantidad').value = String(${qty});
        document.getElementById('btn-agregar-carrito').click();
        return { ok: true, cartLen: carritoPOS.length, rev: carritoPOSRevision, cartId: carritoPOSId };
    })()`);
    if (!res.ok) throw new Error(res.err);
    return res;
}

async function clearPos() {
    await c.eval(`(() => {
        for (const k of Object.keys(localStorage)) { if (k.startsWith('dm_pos_')) localStorage.removeItem(k); }
        operacionConfirmadaPendienteLimpieza = null;
        carritoPOS = [];
        reiniciarIdentidadCarritoPOS();
        renderizarCarritoPOS();
        ocultarBannerReconciliacion();
    })()`);
}

try {
    // Login UI real como cajero1
    await c.navigate(`${APP_ORIGIN}/login.html`, 900);
    await c.eval(`(() => {
        document.getElementById('email').value = 'cajero1@dmonster.local';
        document.getElementById('password').value = ${JSON.stringify(PASSWORD)};
        document.querySelector('#form-login button[type="submit"], button[type="submit"]').click();
    })()`);
    const ready = await waitFor(async () => {
        const href = await c.eval(`window.location.href`).catch(() => '');
        if (!href.includes('dashboard.html')) return false;
        return await c.eval(`Boolean(document.getElementById('select-plato') && document.getElementById('select-plato').options.length > 1 && !document.body.classList.contains('auth-pendiente'))`).catch(() => false);
    }, 15000);
    if (!ready) throw new Error('Dashboard no cargo para cajero1');

    // =========================================================================
    // AJ-02: Respuesta demorada + intento de agregar, modificar cantidad y quitar productos
    // =========================================================================
    await clearPos();
    {
        const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        await addItemUI('ANTICUCHOS', 1);
        await addItemUI('CHURROS', 1);

        let heldRequestId = null;
        await c.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Request' }] });
        const holdHandler = async (p) => {
            if (p.request.method !== 'POST') { await c.send('Fetch.continueRequest', { requestId: p.requestId }); return; }
            heldRequestId = p.requestId;
        };
        c.on('Fetch.requestPaused', holdHandler);

        // Disparar venta (quedara pausada esperando respuesta RPC)
        await c.eval(`document.getElementById('btn-vender-todo').click()`);
        await waitFor(async () => Boolean(heldRequestId), 8000);

        // Mientras la RPC esta en curso, comprobar bloqueo UI y bloqueo logico en agregar/modificar/quitar
        const duringFlight = await c.eval(`(() => {
            const btnAddDisabled = document.getElementById('btn-agregar-carrito')?.disabled === true;
            const btnsDel = Array.from(document.querySelectorAll('#lista-carrito-pos button[data-pos-quitar="1"]'));
            const allDelDisabled = btnsDel.length === 2 && btnsDel.every(b => b.disabled === true);
            const revBefore = carritoPOSRevision;
            const lenBefore = carritoPOS.length;
            const qtyBefore = carritoPOS[0].cantidad;

            // Intentar agregar un tercer producto
            const p3 = productosPOS.find(p => p.nombre === 'MAZAMORRA MORADA');
            document.getElementById('select-plato').value = p3.id;
            document.getElementById('input-cantidad').value = '2';
            agregarAlCarritoPOS();

            // Intentar modificar cantidad del primero
            const p1 = productosPOS.find(p => p.nombre === 'ANTICUCHOS');
            document.getElementById('select-plato').value = p1.id;
            document.getElementById('input-cantidad').value = '3';
            agregarAlCarritoPOS();

            // Intentar eliminar producto
            quitarDelCarritoPOS(0);

            return {
                btnAddDisabled,
                allDelDisabled,
                lenUnchanged: carritoPOS.length === lenBefore,
                qtyUnchanged: carritoPOS[0]?.cantidad === qtyBefore,
                revUnchanged: carritoPOSRevision === revBefore
            };
        })()`);

        // Liberar la RPC demorada
        await c.send('Fetch.continueRequest', { requestId: heldRequestId });
        c.off('Fetch.requestPaused', holdHandler);
        await c.send('Fetch.disable');

        const finished = await waitFor(async () => await c.eval(`!registrandoVentaPOS && carritoPOS.length === 0 && document.getElementById('btn-agregar-carrito')?.disabled === false`), 10000);
        const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        const ok =
            duringFlight.btnAddDisabled &&
            duringFlight.allDelDisabled &&
            duringFlight.lenUnchanged &&
            duringFlight.qtyUnchanged &&
            duringFlight.revUnchanged &&
            Boolean(finished) &&
            despues === antes + 1;
        record('AJ-02', 'FALLO_INDUCIDO', 'Respuesta demorada bloquea agregar, modificar cantidad y quitar productos durante el envio', ok ? 'PASS' : 'FAIL', JSON.stringify({ duringFlight, finished, ventas: `${antes}->${despues}` }));
    }

    // =========================================================================
    // AJ-03: Proteccion por revision del carrito durante respuesta demorada (aunque el carrito mute en memoria)
    // =========================================================================
    await clearPos();
    {
        const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        await addItemUI('ANTICUCHOS', 1);

        let heldRequestId = null;
        await c.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Request' }] });
        const holdHandler = async (p) => {
            if (p.request.method !== 'POST') { await c.send('Fetch.continueRequest', { requestId: p.requestId }); return; }
            heldRequestId = p.requestId;
        };
        c.on('Fetch.requestPaused', holdHandler);

        await c.eval(`document.getElementById('btn-vender-todo').click()`);
        await waitFor(async () => Boolean(heldRequestId), 8000);

        // Simular que el carrito recibio otro producto manteniendo el mismo carritoPOSId (defensa por revision + items)
        await c.eval(`(() => {
            const p2 = productosPOS.find(p => p.nombre === 'CHURROS');
            carritoPOS.push({ producto_id: p2.id, variante_id: null, nombre: p2.nombre, precio: p2.precio_base, cantidad: 2, subtotal: p2.precio_base * 2 });
            carritoPOSRevision += 1;
            renderizarCarritoPOS();
        })()`);

        await c.send('Fetch.continueRequest', { requestId: heldRequestId });
        c.off('Fetch.requestPaused', holdHandler);
        await c.send('Fetch.disable');

        await waitFor(async () => await c.eval(`!registrandoVentaPOS`), 10000);
        const afterState = await c.eval(`({
            cartLen: carritoPOS.length,
            names: carritoPOS.map(i => i.nombre + 'x' + i.cantidad),
            aviso: document.getElementById('aviso-dashboard')?.textContent || ''
        })`);
        const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        const ok = despues === antes + 1 && afterState.cartLen === 2 && afterState.names.includes('CHURROSx2');
        record('AJ-03', 'FALLO_INDUCIDO', 'Control de revision del carrito evita perder productos agregados durante respuesta demorada', ok ? 'PASS' : 'FAIL', JSON.stringify({ afterState, ventas: `${antes}->${despues}` }));
    }

    // =========================================================================
    // AJ-04: Respuesta perdida -> usuario agrega producto, modifica cantidad y quita producto -> recuperacion conserva carrito modificado
    // =========================================================================
    await clearPos();
    {
        // Subcaso 4a: agregar producto + modificar cantidad tras respuesta perdida -> reconciliacion (#btn-pos-comprobar)
        const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        await addItemUI('ANTICUCHOS', 1);
        const cartIdAntes = await c.eval(`carritoPOSId`);

        await c.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
        const dropHandler = async (p) => {
            if (p.request.method !== 'POST') { await c.send('Fetch.continueResponse', { requestId: p.requestId }); return; }
            await c.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionReset' });
        };
        c.on('Fetch.requestPaused', dropHandler);

        await c.eval(`document.getElementById('btn-vender-todo').click()`);
        await waitFor(async () => await c.eval(`!registrandoVentaPOS && Boolean(document.getElementById('btn-pos-comprobar'))`), 10000);

        c.off('Fetch.requestPaused', dropHandler);
        await c.send('Fetch.disable');

        // Ahora el cajero agrega CHURROS x2 y modifica cantidad de ANTICUCHOS (+1 -> 2) sobre el MISMO carritoPOSId
        await addItemUI('CHURROS', 2);
        await addItemUI('ANTICUCHOS', 1);
        const midState = await c.eval(`({ cartId: carritoPOSId, rev: carritoPOSRevision, items: carritoPOS.map(i => i.nombre + 'x' + i.cantidad) })`);

        // Clic real en #btn-pos-comprobar (reconciliacion)
        await c.eval(`document.getElementById('btn-pos-comprobar').click()`);
        await waitFor(async () => await c.eval(`document.getElementById('banner-pos-reconciliacion')?.style?.display === 'none'`), 10000);

        const post4a = await c.eval(`({ cartLen: carritoPOS.length, items: carritoPOS.map(i => i.nombre + 'x' + i.cantidad) })`);
        const despues4a = Number(psql('SELECT COUNT(*) FROM public.ventas;'));

        // Subcaso 4b: respuesta perdida sobre carrito de 2 productos -> quitar 1 producto -> reintento (#btn-pos-reintentar)
        await clearPos();
        await addItemUI('ANTICUCHOS', 1);
        await addItemUI('CHURROS', 1);

        await c.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
        c.on('Fetch.requestPaused', dropHandler);
        await c.eval(`document.getElementById('btn-vender-todo').click()`);
        await waitFor(async () => await c.eval(`!registrandoVentaPOS && Boolean(document.getElementById('btn-pos-reintentar'))`), 10000);
        c.off('Fetch.requestPaused', dropHandler);
        await c.send('Fetch.disable');

        // Quitar el primer producto (queda solo CHURROS x1 en el mismo carritoPOSId pero nueva revision)
        await c.eval(`document.querySelector('#lista-carrito-pos button[data-pos-quitar="1"]').click()`);
        await c.eval(`document.getElementById('btn-pos-reintentar').click()`);
        await waitFor(async () => await c.eval(`document.getElementById('banner-pos-reconciliacion')?.style?.display === 'none'`), 10000);

        const post4b = await c.eval(`({ cartLen: carritoPOS.length, items: carritoPOS.map(i => i.nombre + 'x' + i.cantidad) })`);
        const despues4b = Number(psql('SELECT COUNT(*) FROM public.ventas;'));

        const ok =
            midState.cartId === cartIdAntes &&
            midState.rev === 3 &&
            despues4a === antes + 1 &&
            post4a.cartLen === 2 && post4a.items.includes('CHURROSx2') && post4a.items.includes('ANTICUCHOSx2') &&
            despues4b === despues4a + 1 &&
            post4b.cartLen === 1 && post4b.items[0] === 'CHURROSx1';
        record('AJ-04', 'FALLO_INDUCIDO', 'Respuesta perdida + agregar/modificar/quitar productos + recuperacion preserva cambios del carrito', ok ? 'PASS' : 'FAIL', JSON.stringify({ midState, post4a, post4b }));
    }

    // =========================================================================
    // AJ-05: Hook window.__dmPosAntesDeRpc funciona en LOCAL y queda bloqueado en PRODUCCION
    // =========================================================================
    await clearPos();
    {
        // 5a. En entorno local, el hook sigue funcionando para reproducibilidad de pruebas locales
        await addItemUI('ANTICUCHOS', 1);
        const resLocalHook = await c.eval(`(async () => {
            let called = false;
            window.__dmPosAntesDeRpc = () => { called = true; return false; };
            try {
                const r = await window.dm.pos.registrarVentaCompletaPOS();
                return { called, estado: r?.resultado?.estado };
            } finally {
                delete window.__dmPosAntesDeRpc;
            }
        })()`);
        await clearPos();

        // 5b. Verificar en entorno PRODUCCION (simulando window.dm.env.entorno === 'produccion' + mock registrarVentaPOS sin red)
        // Comprobamos directamente la guarda de codigo ejecutando el flujo con entorno validado 'produccion'
        await addItemUI('ANTICUCHOS', 1);
        const resProdGuard = await c.eval(`(async () => {
            const origEnv = window.dm.env;
            const origRpc = window.dm.ventas.registrarVentaPOS;
            const origGetUser = window.dm.supabase.auth.getUser;
            const origGetPerfil = window.dm.auth.obtenerPerfil;
            let hookCalled = false;
            let rpcReached = false;
            const ses = await window.dm.auth.obtenerSesion();
            const uid = ses.user.id;
            const fakeProdEnv = Object.freeze({
                ...origEnv,
                entorno: 'produccion',
                proyectoId: 'ficticioprod12345',
                canonicalOrigin: 'https://ficticioprod12345.supabase.co:443',
                supabaseUrl: 'https://ficticioprod12345.supabase.co',
                envId: 'v1.fakeprodhooktest'
            });
            window.dm.env = fakeProdEnv;
            window.dm.supabase.auth.getUser = async () => ({ data: { user: { id: uid } }, error: null });
            window.dm.auth.obtenerPerfil = async () => ({ id: uid, rol: 'cajero', activo: true });
            window.dm.ventas.registrarVentaPOS = async () => {
                rpcReached = true;
                return { data: null, error: 'Error simulado para detener tras comprobar que el hook no se ejecuto', httpStatus: 503, pgCode: null, fuente: 'transporte', esTimeoutOAbort: false };
            };
            window.__dmPosAntesDeRpc = () => { hookCalled = true; return false; };
            try {
                const r = await window.dm.pos.registrarVentaCompletaPOS();
                localStorage.removeItem(window.dm.pos.obtenerClaveStorageV2(uid, fakeProdEnv));
                return { hookCalled, rpcReached, estado: r?.resultado?.estado };
            } finally {
                delete window.__dmPosAntesDeRpc;
                window.dm.env = origEnv;
                window.dm.ventas.registrarVentaPOS = origRpc;
                window.dm.supabase.auth.getUser = origGetUser;
                window.dm.auth.obtenerPerfil = origGetPerfil;
                ocultarBannerReconciliacion();
            }
        })()`);

        const ok =
            resLocalHook.called === true && resLocalHook.estado === 'interrumpida_previo_rpc' &&
            resProdGuard.hookCalled === false && resProdGuard.rpcReached === true;
        record('AJ-05', 'INTEGRACION_NAVEGADOR', 'Hook window.__dmPosAntesDeRpc activo solo en LOCAL y bloqueado en PRODUCCION', ok ? 'PASS' : 'FAIL', JSON.stringify({ resLocalHook, resProdGuard }));
    }

    // =========================================================================
    // AJ-06: Regresion venta normal sin cambios durante envio limpia carrito correctamente
    // =========================================================================
    await clearPos();
    {
        const antes = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        await addItemUI('ANTICUCHOS', 1);
        await c.eval(`document.getElementById('btn-vender-todo').click()`);
        const okDone = await waitFor(async () => await c.eval(`!registrandoVentaPOS && carritoPOS.length === 0 && carritoPOSRevision === 0`), 10000);
        const despues = Number(psql('SELECT COUNT(*) FROM public.ventas;'));
        const ok = Boolean(okDone) && despues === antes + 1 && sentRemoteResponses.length === 0;
        record('AJ-06', 'E2E_UI', 'Regresion venta normal sin modificaciones limpia carrito y reinicia revision a 0', ok ? 'PASS' : 'FAIL', `ventas=${antes}->${despues}, remotas=${sentRemoteResponses.length}`);
    }
} finally {
    tab.client.close();
    try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${tab.targetId}`); } catch (_) {}
    await stopChrome(chrome);
    server.close();
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
}

const outPath = resolveResultsPath('carrito-asincrono-y-hooks-6.results.json');
fs.writeFileSync(outPath, JSON.stringify({
    ejecutado_en: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.estado === 'PASS').length,
    fail: results.filter((r) => r.estado === 'FAIL').length,
    sentRemoteResponses: sentRemoteResponses.length,
    resultados: results,
}, null, 2));

console.log(`\nRESUMEN AJUSTES FINALES: ${results.filter((r) => r.estado === 'PASS').length}/${results.length} PASS, ${results.filter((r) => r.estado === 'FAIL').length} FAIL`);
if (results.some((r) => r.estado === 'FAIL')) process.exit(1);
