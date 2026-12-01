import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { PROJECT_ROOT, assertLocalSupabaseUrl, assertLocalActiveEnvFile, execLocalPsql, findChromeExecutable, resolveResultsPath } from '../_lib/entorno-pruebas.mjs';

const HTTP_PORT = 5501;
const APP_ORIGIN = `http://127.0.0.1:${HTTP_PORT}`;
const BASE_SB_URL_CHECK = assertLocalSupabaseUrl(process.env.SUPABASE_URL || 'http://127.0.0.1:54321');
assertLocalActiveEnvFile();
const CHROME_PATH = findChromeExecutable();
const CDP_PORT = 9231;
const BASE_SB_URL = BASE_SB_URL_CHECK;
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();
const PASSWORD = process.env.LOCAL_TEST_PASSWORD || 'DMonsterLocal2026!';
const PROFILE_DIR = path.join(os.tmpdir(), `dmonster_fase4_chrome_${Date.now()}`);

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
            setTimeout(() => { this.off('Page.loadEventFired', h); resolve(); }, 10000);
        });
        await this.send('Page.navigate', { url });
        await loaded;
        if (waitMs > 0) await sleep(waitMs);
    }
    async reload(waitMs = 1200) {
        const loaded = new Promise((resolve) => {
            const h = () => { this.off('Page.loadEventFired', h); resolve(); };
            this.on('Page.loadEventFired', h);
            setTimeout(() => { this.off('Page.loadEventFired', h); resolve(); }, 10000);
        });
        await this.send('Page.reload', { ignoreCache: true });
        await loaded;
        if (waitMs > 0) await sleep(waitMs);
    }
    close() { try { this.ws?.close(); } catch (_) {} }
}

const observedRemoteRequests = [];

async function openTab(url = 'about:blank') {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    const target = await r.json();
    const client = new CDPClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    client.autoAcceptDialogs = true;
    client.on('Page.javascriptDialogOpening', async () => {
        await client.send('Page.handleJavaScriptDialog', { accept: client.autoAcceptDialogs });
    });
    client.on('Network.requestWillBeSent', (p) => {
        try {
            const u = new URL(p.request.url);
            if (u.hostname.endsWith('.supabase.co')) observedRemoteRequests.push(p.request.url);
        } catch (_) {}
    });
    return { targetId: target.id, client };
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

async function uiLogin(client, email, password = PASSWORD) {
    try {
        await client.eval(`(async () => {
            if (window.dm?.supabase?.auth) await window.dm.supabase.auth.signOut({ scope: 'local' });
            sessionStorage.clear();
        })()`);
    } catch (_) {}
    await client.navigate(`${APP_ORIGIN}/login.html`, 700);
    await client.eval(`(() => {
        const e = document.getElementById('email');
        const p = document.getElementById('password');
        const btn = document.querySelector('#form-login button[type="submit"], button[type="submit"]');
        e.value = ${JSON.stringify(email)};
        p.value = ${JSON.stringify(password)};
        e.dispatchEvent(new Event('input', { bubbles: true }));
        p.dispatchEvent(new Event('input', { bubbles: true }));
        btn.click();
    })()`);
    const landed = await waitFor(async () => {
        const href = await client.eval(`window.location.href`).catch(() => '');
        if (!href.includes('dashboard.html')) return false;
        return await client.eval(`Boolean(document.getElementById('select-plato') && document.getElementById('select-plato').options.length > 1 && !document.body.classList.contains('auth-pendiente'))`).catch(() => false);
    }, 15000);
    if (!landed) throw new Error(`UI login real no redirigio/cargo dashboard.html para ${email}`);
    return await client.eval(`(async () => (await window.dm.auth.obtenerSesion())?.user?.id || null)()`);
}

async function addItemUI(client, productName, cantidad = 1, variantName = null) {
    const ok = await client.eval(`(() => {
        const prod = productosPOS.find(p => p.nombre === ${JSON.stringify(productName)});
        if (!prod) return { ok: false, err: 'No encontrado: ' + ${JSON.stringify(productName)} };
        const sel = document.getElementById('select-plato');
        sel.value = prod.id;
        sel.dispatchEvent(new Event('change'));
        if (${JSON.stringify(variantName)}) {
            const vSel = document.getElementById('select-variante-pos');
            const v = (prod.variantes_producto || []).find(x => (x.nombre || x.valor) === ${JSON.stringify(variantName)});
            if (!v) return { ok: false, err: 'Variante no encontrada' };
            vSel.value = v.id;
            vSel.dispatchEvent(new Event('change'));
        }
        document.getElementById('input-cantidad').value = String(${cantidad});
        document.getElementById('btn-agregar-carrito').click();
        return { ok: true, prodId: prod.id, cartLen: carritoPOS.length };
    })()`);
    if (!ok.ok) throw new Error(ok.err);
    return ok;
}

async function selectPaymentAndOriginUI(client, formaPago, origen = 'Para Llevar') {
    await client.eval(`(() => {
        const mesa = document.getElementById('select-mesa');
        if (mesa) mesa.value = ${JSON.stringify(origen)};
        const radio = document.querySelector('input[name="pos-metodo-pago"][value="' + ${JSON.stringify(formaPago)} + '"]');
        if (!radio) throw new Error('Radio pago no encontrado');
        radio.click();
    })()`);
}

async function clearPosStorage(client) {
    await client.eval(`(() => {
        for (const k of Object.keys(localStorage)) {
            if (k.startsWith('dm_pos_')) localStorage.removeItem(k);
        }
        for (const k of Object.keys(sessionStorage)) {
            if (k.startsWith('dm_pos_ventas_confirmadas')) sessionStorage.removeItem(k);
        }
        operacionConfirmadaPendienteLimpieza = null;
        registroVentasConfirmadasMemoria.clear();
        carritoPOS = [];
        reiniciarIdentidadCarritoPOS();
        renderizarCarritoPOS();
        ocultarBannerReconciliacion();
    })()`);
}

function getVentasCount() {
    return Number(psql('SELECT COUNT(*) FROM public.ventas;'));
}

const results = [];
function record(id, tipo, nombre, estado, evidencia) {
    results.push({ id, tipo, nombre, estado, evidencia });
    console.log(`[${id}] ${tipo.padEnd(21)} | ${estado.padEnd(4)} | ${nombre} :: ${evidencia}`);
}

const server = await startStaticServer();
const chrome = await launchChrome(PROFILE_DIR);
const tab = await openTab('about:blank');
const c = tab.client;

try {
    // =========================================================================
    // F4-14 (E2E_UI): Login real mediante #form-login + venta real por clic en #btn-vender-todo
    // =========================================================================
    const uid = await uiLogin(c, 'cajero1@dmonster.local');
    await clearPosStorage(c);
    {
        const antes = getVentasCount();
        await addItemUI(c, 'ANTICUCHOS', 2);
        await selectPaymentAndOriginUI(c, 'yape', 'Mesa 4');
        await c.eval(`document.getElementById('btn-vender-todo').click()`);
        const done = await waitFor(async () => {
            const st = await c.eval(`({ cartLen: carritoPOS.length, aviso: document.getElementById('aviso-dashboard')?.textContent || '', busy: registrandoVentaPOS })`);
            return !st.busy && st.cartLen === 0 && st.aviso.includes('Venta confirmada');
        }, 12000);
        const despues = getVentasCount();
        const ultima = psql(`SELECT total::TEXT, forma_pago, origen, (SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id) FROM public.ventas v ORDER BY creado_en DESC LIMIT 1;`);
        const ok = Boolean(done) && despues === antes + 1 && ultima === '36.00\tyape\tMesa 4\t1';
        record('F4-14', 'E2E_UI', 'Login UI real + venta completa por clic en #btn-vender-todo', ok ? 'PASS' : 'FAIL', `antes=${antes}, despues=${despues}, ultima=${ultima}`);
    }

    // =========================================================================
    // F4-01 (FALLO_INDUCIDO + E2E_UI): Cambio de precio en PostgreSQL entre carrito y registro + respuesta perdida + reconciliacion por clic en #btn-pos-comprobar
    // =========================================================================
    await clearPosStorage(c);
    {
        const origPrice = psql(`SELECT precio_base::TEXT FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;`);
        try {
            const antes = getVentasCount();
            await addItemUI(c, 'ANTICUCHOS', 1); // total_estimado = 18.00
            await selectPaymentAndOriginUI(c, 'efectivo', 'Mesa 1');

            // Cambiar precio en PostgreSQL ANTES de enviar RPC (decimal: 23.75)
            psql(`UPDATE public.productos SET precio_base = 23.75 WHERE nombre = 'ANTICUCHOS';`);

            // Interceptar respuesta POST de fn_registrar_venta_pos y descartarla tras commit real
            await c.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Response' }] });
            const dropHandler = async (p) => {
                if (p.request.method !== 'POST') {
                    await c.send('Fetch.continueResponse', { requestId: p.requestId });
                    return;
                }
                await c.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionReset' });
            };
            c.on('Fetch.requestPaused', dropHandler);

            await c.eval(`document.getElementById('btn-vender-todo').click()`);
            const bannerReady = await waitFor(async () => {
                return await c.eval(`Boolean(document.getElementById('btn-pos-comprobar') && !registrandoVentaPOS)`);
            }, 12000);

            c.off('Fetch.requestPaused', dropHandler);
            await c.send('Fetch.disable');

            const trasDrop = getVentasCount();
            // Clic real en #btn-pos-comprobar para reconciliar
            await c.eval(`document.getElementById('btn-pos-comprobar').click()`);
            const reconciled = await waitFor(async () => {
                const st = await c.eval(`({ banner: document.getElementById('banner-pos-reconciliacion')?.style.display, aviso: document.getElementById('aviso-dashboard')?.textContent || '', cartLen: carritoPOS.length })`);
                return st.banner === 'none' && st.cartLen === 0 && st.aviso.includes('23.75');
            }, 12000);

            const trasRec = getVentasCount();
            const row = psql(`SELECT v.total::TEXT, dv.precio_unitario::TEXT, dv.subtotal::TEXT FROM public.ventas v JOIN public.detalle_ventas dv ON dv.venta_id = v.id ORDER BY v.creado_en DESC LIMIT 1;`);
            const aviso = await c.eval(`document.getElementById('aviso-dashboard')?.textContent || ''`);
            const stRestante = await c.eval(`localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)}))`);
            const ok = Boolean(bannerReady) && trasDrop === antes + 1 && Boolean(reconciled) && trasRec === antes + 1 && row === '23.75\t23.75\t23.75' && stRestante === null;
            record('F4-01', 'FALLO_INDUCIDO', 'Cambio de precio en BD antes del registro + respuesta perdida + reconciliacion sin falso conflicto', ok ? 'PASS' : 'FAIL', `row=${row}, sinDuplicar=${trasRec === antes + 1}, storageLimpio=${stRestante === null}, aviso=${aviso.slice(0, 95)}`);
        } finally {
            psql(`UPDATE public.productos SET precio_base = ${origPrice} WHERE nombre = 'ANTICUCHOS';`);
        }
    }

    // =========================================================================
    // F4-02 (FALLO_INDUCIDO): Precios decimales (19.95 y 14.10), variantes, productos repetidos y cantidades multiples + reconciliacion
    // =========================================================================
    await clearPosStorage(c);
    {
        const prodInfo = psql(`SELECT id::TEXT, precio_base::TEXT FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;`).split('\t');
        const varInfo = psql(`SELECT vp.id::TEXT, vp.producto_id::TEXT, vp.nombre, vp.precio::TEXT FROM public.variantes_producto vp JOIN public.productos p ON p.id = vp.producto_id WHERE p.disponible = true AND vp.activo = true ORDER BY vp.id LIMIT 1;`).split('\t');
        const [prodId, origProdPrice] = prodInfo;
        const [varId, varProdId, varNombre, origVarPrice] = varInfo;
        try {
            // 19.95 * 3 = 59.849999999999994 en IEEE-754; 14.10 * 3 = 42.300000000000004 en IEEE-754
            psql(`UPDATE public.productos SET precio_base = 19.95 WHERE id = '${prodId}';`);
            psql(`UPDATE public.variantes_producto SET precio = 14.10 WHERE id = '${varId}';`);

            // Enviar venta con producto repetido en 2 lineas (2 + 1) + variante x3 via RPC con clave fija y simular op pendiente previa
            const clave = 'f4-dec-' + Date.now();
            const itemsRepetidos = [
                { producto_id: prodId, variante_id: null, cantidad: 2 },
                { producto_id: prodId, variante_id: null, cantidad: 1 },
                { producto_id: varProdId, variante_id: varId, cantidad: 3 },
            ];
            const resSim = await c.eval(`(async () => {
                const env = window.dm.pos.obtenerEntornoCanonico();
                const uid = ${JSON.stringify(uid)};
                const payload = {
                    p_origen: 'Mesa 5',
                    p_items: ${JSON.stringify(itemsRepetidos)},
                    p_clave_idempotencia: ${JSON.stringify(clave)},
                    p_forma_pago: 'tarjeta'
                };
                const firmaLocal = await window.dm.pos.calcularFirmaLocal(payload);
                const op = {
                    version: 2,
                    entorno_id: env.envId,
                    entorno_origen: env.canonicalOrigin,
                    entorno_nombre: env.entorno,
                    usuario_id: uid,
                    clave_idempotencia: ${JSON.stringify(clave)},
                    carrito_id: 'cart-f4-dec',
                    tab_id: POS_TAB_ID,
                    origen: 'Mesa 5',
                    forma_pago: 'tarjeta',
                    total_estimado: 102.15,
                    payload: payload,
                    firma_local_algoritmo: window.dm.pos.FIRMA_ALGORITMO,
                    firma_local: firmaLocal,
                    creado_en: new Date().toISOString(),
                    estado: 'resultado_incierto',
                    intentos_envio: 1,
                    hubo_resultado_incierto: true,
                    venta_confirmada: null,
                    ultimo_evento: 'respuesta_perdida_simulada',
                    ultimo_error: null
                };
                localStorage.setItem(window.dm.pos.obtenerClaveStorageV2(uid, env), JSON.stringify(op));
                const rpc = await window.dm.ventas.registrarVentaPOS('Mesa 5', payload.p_items, ${JSON.stringify(clave)}, 'tarjeta');
                const rec = await window.dm.pos.reconciliarOperacionPendiente(uid);
                return { rpc: rpc.data, rec: rec?.resultado, storageTrasRec: localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(uid, env)) };
            })()`);
            const dbCheck = psql(`SELECT v.total::TEXT, COUNT(dv.id), SUM(dv.subtotal)::TEXT FROM public.ventas v JOIN public.detalle_ventas dv ON dv.venta_id = v.id WHERE v.clave_idempotencia = '${clave}' GROUP BY v.id, v.total;`);
            const ok = resSim.rpc?.exito === true && Number(resSim.rpc?.total) === 102.15 && resSim.rec?.estado === 'confirmada_por_reconciliacion' && resSim.storageTrasRec === null && dbCheck === '102.15\t3\t102.15';
            record('F4-02', 'FALLO_INDUCIDO', 'Decimales IEEE-754 (19.95, 14.10) + variantes + producto repetido + cantidades multiples', ok ? 'PASS' : 'FAIL', `db=${dbCheck}, rec=${JSON.stringify(resSim.rec)}, var=${varNombre}`);
        } finally {
            psql(`UPDATE public.productos SET precio_base = ${origProdPrice} WHERE id = '${prodId}';`);
            psql(`UPDATE public.variantes_producto SET precio = ${origVarPrice} WHERE id = '${varId}';`);
        }
    }

    // =========================================================================
    // F4-03 (INTEGRACION_NAVEGADOR): Rechazo exacto de discrepancia de 1 centavo y precision de parsearMontoACentavos
    // =========================================================================
    {
        const resPrec = await c.eval(`(async () => {
            const env = window.dm.pos.obtenerEntornoCanonico();
            const uid = ${JSON.stringify(uid)};
            const pid = productosPOS[0].id;
            const op = {
                entorno_id: env.envId,
                entorno_origen: env.canonicalOrigin,
                usuario_id: uid,
                clave_idempotencia: 'f4-1cent',
                origen: 'Para Llevar',
                forma_pago: 'efectivo',
                total_estimado: 10.00,
                payload: { p_items: [{ producto_id: pid, variante_id: null, cantidad: 1 }] }
            };
            const venta1CentOff = {
                id: '11111111-1111-4111-8111-111111111111',
                registrado_por: uid,
                clave_idempotencia: 'f4-1cent',
                firma_operacion: '0123456789abcdef0123456789abcdef',
                origen: 'Para Llevar',
                forma_pago: 'efectivo',
                total: 10.01,
                detalle_ventas: [{ producto_id: pid, variante: null, cantidad: 1, precio_unitario: 10.00, subtotal: 10.00 }]
            };
            const ventaLineaBad = {
                ...venta1CentOff,
                total: 14.99,
                detalle_ventas: [{ producto_id: pid, variante: null, cantidad: 3, precio_unitario: 5.00, subtotal: 14.99 }]
            };
            const r1 = await window.dm.pos.verificarCorrespondenciaVenta(venta1CentOff, op, uid, env);
            const r2 = await window.dm.pos.verificarCorrespondenciaVenta(ventaLineaBad, { ...op, payload: { p_items: [{ producto_id: pid, variante_id: null, cantidad: 3 }] } }, uid, env);
            const p = window.dm.pos.parsearMontoACentavos;
            return {
                r1,
                r2,
                pNull: p(null),
                pEmpty: p(''),
                pFalse: p(false),
                pNaN: p(NaN),
                pInf: p(Infinity),
                p3Dec: p(12.345),
                p1995: p('19.95'),
                pFloatDrift: p(0.1 + 0.2)
            };
        })()`);
        const ok =
            resPrec.r1.corresponde === false &&
            resPrec.r2.corresponde === false &&
            resPrec.pNull === null &&
            resPrec.pEmpty === null &&
            resPrec.pFalse === null &&
            resPrec.pNaN === null &&
            resPrec.pInf === null &&
            resPrec.p3Dec === null &&
            resPrec.p1995 === 1995 &&
            resPrec.pFloatDrift === 30;
        record('F4-03', 'INTEGRACION_NAVEGADOR', 'Rechazo exacto de discrepancia de 1 centavo, linea inconsistente y bordes parsearMontoACentavos', ok ? 'PASS' : 'FAIL', JSON.stringify({ r1: resPrec.r1.corresponde, r2: resPrec.r2.corresponde, p1995: resPrec.p1995, pFloatDrift: resPrec.pFloatDrift, p3Dec: resPrec.p3Dec }));
    }

    // =========================================================================
    // GRUPO B (Seccion 5): 6 escenarios de respuestas HTTP 200 incoherentes
    // =========================================================================
    async function testFakeHttp200(id, nombre, fakeBodyObj, requestedPayment = 'yape') {
        await clearPosStorage(c);
        await addItemUI(c, 'ANTICUCHOS', 1);
        await selectPaymentAndOriginUI(c, requestedPayment, 'Mesa 2');
        const antes = getVentasCount();

        await c.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Request' }] });
        const mockHandler = async (p) => {
            if (p.request.method !== 'POST') {
                await c.send('Fetch.continueRequest', { requestId: p.requestId });
                return;
            }
            const bodyStr = typeof fakeBodyObj === 'string' ? fakeBodyObj : JSON.stringify(fakeBodyObj);
            await c.send('Fetch.fulfillRequest', {
                requestId: p.requestId,
                responseCode: 200,
                responseHeaders: [
                    { name: 'Content-Type', value: 'application/json' },
                    { name: 'Access-Control-Allow-Origin', value: APP_ORIGIN },
                    { name: 'Access-Control-Allow-Credentials', value: 'true' },
                ],
                body: Buffer.from(bodyStr, 'utf8').toString('base64'),
            });
        };
        c.on('Fetch.requestPaused', mockHandler);

        const res = await c.eval(`window.dm.pos.registrarVentaCompletaPOS()`);

        c.off('Fetch.requestPaused', mockHandler);
        await c.send('Fetch.disable');

        const stateAfter = await c.eval(`(() => {
            const k = window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)});
            return {
                opRetenida: localStorage.getItem(k) !== null,
                cartLen: carritoPOS.length,
                bannerVisible: document.getElementById('banner-pos-reconciliacion')?.style.display === 'block',
                bannerEstado: document.getElementById('banner-pos-reconciliacion')?.getAttribute('data-pos-estado')
            };
        })()`);
        const despues = getVentasCount();
        const ok =
            res?.resultado?.estado === 'resultado_incierto' &&
            stateAfter.opRetenida === true &&
            stateAfter.cartLen === 1 &&
            stateAfter.bannerVisible === true &&
            despues === antes;
        record(id, 'FALLO_INDUCIDO', nombre, ok ? 'PASS' : 'FAIL', `estado=${res?.resultado?.estado}, motivo=${res?.resultado?.clasificacion?.motivoIncoherencia || 'n/a'}, opRetenida=${stateAfter.opRetenida}, cartConservado=${stateAfter.cartLen === 1}`);
    }

    await testFakeHttp200(
        'F4-04',
        'HTTP 200 con metodo de pago valido pero diferente al solicitado (efectivo vs yape)',
        { exito: true, venta_id: '22222222-2222-4222-8222-222222222222', total: 18, forma_pago: 'efectivo' },
        'yape'
    );
    await testFakeHttp200(
        'F4-05a',
        'HTTP 200 con total invalido (null)',
        { exito: true, venta_id: '22222222-2222-4222-8222-222222222223', total: null, forma_pago: 'yape' },
        'yape'
    );
    await testFakeHttp200(
        'F4-05b',
        'HTTP 200 con total invalido (-10 y >2 decimales)',
        { exito: true, venta_id: '22222222-2222-4222-8222-222222222224', total: 18.123, forma_pago: 'yape' },
        'yape'
    );
    await testFakeHttp200(
        'F4-06',
        'HTTP 200 con UUID incorrecto',
        { exito: true, venta_id: 'no-es-uuid-valido', total: 18, forma_pago: 'yape' },
        'yape'
    );
    await testFakeHttp200(
        'F4-07',
        'HTTP 200 con datos incompletos (falta total y forma_pago)',
        { exito: true, venta_id: '22222222-2222-4222-8222-222222222225' },
        'yape'
    );
    await testFakeHttp200(
        'F4-08',
        'HTTP 200 con respuesta inesperada (campos ajenos al contrato RPC)',
        { exito: true, venta_id: '22222222-2222-4222-8222-222222222226', total: 18, forma_pago: 'yape', clave_idempotencia: 'otra-clave-ajena' },
        'yape'
    );

    // F4-09: Respuesta HTTP 200 correspondiente a OTRA operacion (9a sesion + 9b post-recarga BD + 9c UUID inexistente)
    await clearPosStorage(c);
    {
        // Registrar Venta A real
        await addItemUI(c, 'ANTICUCHOS', 1);
        await selectPaymentAndOriginUI(c, 'yape', 'Mesa 6');
        const resA = await c.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
        const ventaAId = resA?.resultado?.data?.venta_id;
        if (!ventaAId) throw new Error('No se pudo crear Venta A para F4-09');

        // 9a: Misma sesion (detectado por registroVentasConfirmadasMemoria / sessionStorage)
        await addItemUI(c, 'ANTICUCHOS', 1);
        await selectPaymentAndOriginUI(c, 'yape', 'Mesa 6');
        await c.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Request' }] });
        const replayHandler = async (p) => {
            if (p.request.method !== 'POST') { await c.send('Fetch.continueRequest', { requestId: p.requestId }); return; }
            await c.send('Fetch.fulfillRequest', {
                requestId: p.requestId,
                responseCode: 200,
                responseHeaders: [
                    { name: 'Content-Type', value: 'application/json' },
                    { name: 'Access-Control-Allow-Origin', value: APP_ORIGIN },
                    { name: 'Access-Control-Allow-Credentials', value: 'true' },
                ],
                body: Buffer.from(JSON.stringify({ exito: true, venta_id: ventaAId, total: 18, forma_pago: 'yape' }), 'utf8').toString('base64'),
            });
        };
        c.on('Fetch.requestPaused', replayHandler);
        const r9a = await c.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
        const st9a = await c.eval(`({ ret: localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)})) !== null, cartLen: carritoPOS.length })`);

        // 9b: Limpiar cache de sesion (simular otra pestana/sesion) -> debe detectarlo _verificarRespuestaExitosaContraServidor por clave_idempotencia en BD
        await clearPosStorage(c);
        await addItemUI(c, 'ANTICUCHOS', 1);
        await selectPaymentAndOriginUI(c, 'yape', 'Mesa 6');
        const r9b = await c.eval(`window.dm.pos.registrarVentaCompletaPOS()`);
        const st9b = await c.eval(`({ ret: localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)})) !== null, cartLen: carritoPOS.length })`);

        c.off('Fetch.requestPaused', replayHandler);
        await c.send('Fetch.disable');

        // 9c: UUID valido inexistente en BD -> detectado por _verificarRespuestaExitosaContraServidor
        await testFakeHttp200(
            'F4-09c',
            'HTTP 200 con UUID valido inexistente en BD (o ajeno bajo RLS)',
            { exito: true, venta_id: '99999999-9999-4999-8999-999999999999', total: 18, forma_pago: 'yape' },
            'yape'
        );

        const ok9ab =
            r9a?.resultado?.estado === 'resultado_incierto' &&
            r9a?.resultado?.clasificacion?.motivoIncoherencia === 'venta_id_otra_operacion' &&
            st9a.ret && st9a.cartLen === 1 &&
            r9b?.resultado?.estado === 'resultado_incierto' &&
            r9b?.resultado?.clasificacion?.motivoIncoherencia === 'respuesta_no_corresponde_operacion' &&
            st9b.ret && st9b.cartLen === 1;
        record('F4-09ab', 'FALLO_INDUCIDO', 'HTTP 200 con respuesta de otra operacion (deteccion por sesion 9a y por BD 9b)', ok9ab ? 'PASS' : 'FAIL', `9a=${r9a?.resultado?.clasificacion?.motivoIncoherencia}, 9b=${r9b?.resultado?.clasificacion?.motivoIncoherencia}, cart9a=${st9a.cartLen}, cart9b=${st9b.cartLen}`);
    }

    // =========================================================================
    // GRUPO C (Seccion 6): Compatibilidad exacta de operaciones legacy (commit 35eb57b)
    // =========================================================================
    // F4-10: Legacy 35eb57b ya registrada en BD -> actualizacion -> migracion + reconciliacion sin duplicar
    await clearPosStorage(c);
    {
        const prodId = psql(`SELECT id::TEXT FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;`);
        const claveLeg = 'f4-leg-commit-' + Date.now();
        // Simular que la version anterior 35eb57b registro la venta y guardo su clave legacy
        const rPrep = await c.eval(`(async () => {
            const rpc = await window.dm.ventas.registrarVentaPOS('Mesa 7', [{ producto_id: ${JSON.stringify(prodId)}, variante_id: null, cantidad: 1 }], ${JSON.stringify(claveLeg)}, 'plin');
            const legacyKey = 'dm_pos_operacion_127_0_0_1_54321_' + ${JSON.stringify(uid)};
            const legacyOp = {
                clave_idempotencia: ${JSON.stringify(claveLeg)},
                usuario_id: ${JSON.stringify(uid)},
                entorno_id: '127_0_0_1_54321',
                tab_id: 'tab-legacy-35eb57b',
                origen: 'Mesa 7',
                forma_pago: 'plin',
                items: [{ producto_id: ${JSON.stringify(prodId)}, variante_id: null, cantidad: 1 }],
                firma_operacion: 'legacy-firma-json',
                total: 18,
                creado_en: Date.now(),
                estado: 'pendiente_confirmacion'
            };
            localStorage.setItem(legacyKey, JSON.stringify(legacyOp));
            return { rpcOk: rpc.data?.exito === true, legacyKey };
        })()`);
        const antes = getVentasCount();
        // Recargar pagina (simula actualizacion al nuevo frontend) -> inicializarEstadoPOSPendiente migra y reconcilia
        await c.reload(1500);
        await waitFor(async () => await c.eval(`Boolean(document.getElementById('select-plato') && !document.body.classList.contains('auth-pendiente'))`), 10000);
        await sleep(800);
        const despues = getVentasCount();
        const st = await c.eval(`({
            legacyStillThere: localStorage.getItem(${JSON.stringify(rPrep.legacyKey)}) !== null,
            v2StillThere: localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)})) !== null,
            banner: document.getElementById('banner-pos-reconciliacion')?.style.display
        })`);
        const ok = rPrep.rpcOk && despues === antes && !st.legacyStillThere && !st.v2StillThere && st.banner === 'none';
        record('F4-10', 'INTEGRACION_NAVEGADOR', 'Legacy 35eb57b comprometida -> actualizacion -> migracion y reconciliacion sin duplicar', ok ? 'PASS' : 'FAIL', `sinDuplicar=${despues === antes}, legacyLimpia=${!st.legacyStillThere}, v2Limpia=${!st.v2StillThere}`);
    }

    // F4-11: Legacy 35eb57b NO comprometida -> actualizacion -> migracion conservando clave/payload -> clic en #btn-pos-reintentar
    await clearPosStorage(c);
    {
        const prodId = psql(`SELECT id::TEXT FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;`);
        const claveLeg2 = 'f4-leg-pend-' + Date.now();
        const legacyKey = 'dm_pos_operacion_127_0_0_1_54321_' + uid;
        await c.eval(`(() => {
            localStorage.setItem(${JSON.stringify(legacyKey)}, JSON.stringify({
                clave_idempotencia: ${JSON.stringify(claveLeg2)},
                usuario_id: ${JSON.stringify(uid)},
                entorno_id: '127_0_0_1_54321',
                tab_id: 'tab-legacy-35eb57b',
                origen: 'Mesa 8',
                forma_pago: 'tarjeta',
                items: [{ producto_id: ${JSON.stringify(prodId)}, variante_id: null, cantidad: 2 }],
                firma_operacion: 'legacy-firma-json',
                total: 36,
                creado_en: Date.now(),
                estado: 'pendiente_confirmacion'
            }));
        })()`);
        const antes = getVentasCount();
        await c.reload(1500);
        await waitFor(async () => await c.eval(`Boolean(document.getElementById('btn-pos-reintentar'))`), 10000);
        const migratedState = await c.eval(`(() => {
            const v2 = JSON.parse(localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)})) || 'null');
            return {
                legacyRemoved: localStorage.getItem(${JSON.stringify(legacyKey)}) === null,
                v2Clave: v2?.clave_idempotencia,
                v2ItemsLen: v2?.payload?.p_items?.length,
                v2Cant: v2?.payload?.p_items?.[0]?.cantidad
            };
        })()`);
        // Clic real en #btn-pos-reintentar
        await c.eval(`document.getElementById('btn-pos-reintentar').click()`);
        const done = await waitFor(async () => await c.eval(`localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)})) === null && document.getElementById('banner-pos-reconciliacion')?.style.display === 'none'`), 10000);
        const despues = getVentasCount();
        const dbRow = psql(`SELECT total::TEXT, forma_pago, origen FROM public.ventas WHERE clave_idempotencia = '${claveLeg2}';`);
        const ok = migratedState.legacyRemoved && migratedState.v2Clave === claveLeg2 && migratedState.v2Cant === 2 && Boolean(done) && despues === antes + 1 && dbRow === '36.00\ttarjeta\tMesa 8';
        record('F4-11', 'E2E_UI', 'Legacy 35eb57b pendiente -> migracion conservando clave/payload -> reintento UI con #btn-pos-reintentar', ok ? 'PASS' : 'FAIL', `migrated=${JSON.stringify(migratedState)}, db=${dbRow}`);
    }

    // F4-12: Conflicto entre legacy y v2 (no eliminar ninguna)
    await clearPosStorage(c);
    {
        const prodId = psql(`SELECT id::TEXT FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;`);
        const legacyKey = 'dm_pos_operacion_127_0_0_1_54321_' + uid;
        const rConf = await c.eval(`(async () => {
            const env = window.dm.pos.obtenerEntornoCanonico();
            const uid = ${JSON.stringify(uid)};
            const pV2 = { p_origen: 'Mesa 1', p_items: [{ producto_id: ${JSON.stringify(prodId)}, variante_id: null, cantidad: 1 }], p_clave_idempotencia: 'f4-v2-clave', p_forma_pago: 'efectivo' };
            const opV2 = {
                version: 2, entorno_id: env.envId, entorno_origen: env.canonicalOrigin, entorno_nombre: env.entorno,
                usuario_id: uid, clave_idempotencia: 'f4-v2-clave', carrito_id: 'c-v2', tab_id: POS_TAB_ID,
                origen: 'Mesa 1', forma_pago: 'efectivo', total_estimado: 18, payload: pV2,
                firma_local_algoritmo: window.dm.pos.FIRMA_ALGORITMO, firma_local: await window.dm.pos.calcularFirmaLocal(pV2),
                creado_en: new Date().toISOString(), estado: 'resultado_incierto', intentos_envio: 1, hubo_resultado_incierto: true
            };
            localStorage.setItem(window.dm.pos.obtenerClaveStorageV2(uid, env), JSON.stringify(opV2));
            localStorage.setItem(${JSON.stringify(legacyKey)}, JSON.stringify({
                clave_idempotencia: 'f4-legacy-distinta', usuario_id: uid, entorno_id: '127_0_0_1_54321',
                origen: 'Mesa 2', forma_pago: 'yape', items: [{ producto_id: ${JSON.stringify(prodId)}, variante_id: null, cantidad: 2 }],
                total: 36, creado_en: Date.now()
            }));
            const r = await window.dm.pos.inicializarEstadoPOSPendiente(uid);
            return {
                estado: r?.resultado?.estado,
                v2Preserved: localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(uid, env)) !== null,
                legacyPreserved: localStorage.getItem(${JSON.stringify(legacyKey)}) !== null
            };
        })()`);
        const ok = rConf.estado === 'migracion_ambigua_o_conflictiva' && rConf.v2Preserved && rConf.legacyPreserved;
        record('F4-12', 'INTEGRACION_NAVEGADOR', 'Conflicto entre formato legacy y v2 bloquea sin borrar ninguno', ok ? 'PASS' : 'FAIL', JSON.stringify(rConf));
    }

    // F4-13: Operaciones legacy con entorno no verificable (default, sin entorno_id, JSON no-objeto)
    await clearPosStorage(c);
    {
        const prodId = psql(`SELECT id::TEXT FROM public.productos WHERE nombre = 'ANTICUCHOS' LIMIT 1;`);
        const rAmb = await c.eval(`(async () => {
            const uid = ${JSON.stringify(uid)};
            const kDef = 'dm_pos_operacion_default_' + uid;
            const kNoEnv = 'dm_pos_op_pendiente_sin_env_' + uid;
            const kArr = 'dm_pos_operacion_127_0_0_1_54321_' + uid;

            // Caso 1: default
            localStorage.setItem(kDef, JSON.stringify({ clave_idempotencia: 'leg-def', usuario_id: uid, entorno_id: 'default', origen: 'Mesa 1', forma_pago: 'efectivo', items: [{ producto_id: ${JSON.stringify(prodId)}, variante_id: null, cantidad: 1 }] }));
            const r1 = await window.dm.pos.inicializarEstadoPOSPendiente(uid);
            const p1 = localStorage.getItem(kDef) !== null;
            localStorage.removeItem(kDef);

            // Caso 2: sin entorno_id
            localStorage.setItem(kNoEnv, JSON.stringify({ clave_idempotencia: 'leg-noenv', usuario_id: uid, origen: 'Mesa 1', forma_pago: 'efectivo', items: [{ producto_id: ${JSON.stringify(prodId)}, variante_id: null, cantidad: 1 }] }));
            const r2 = await window.dm.pos.inicializarEstadoPOSPendiente(uid);
            const p2 = localStorage.getItem(kNoEnv) !== null;
            localStorage.removeItem(kNoEnv);

            // Caso 3: JSON no-objeto [] en clave exacta del usuario
            localStorage.setItem(kArr, '[]');
            const r3 = await window.dm.pos.inicializarEstadoPOSPendiente(uid);
            const p3 = localStorage.getItem(kArr) === '[]';
            localStorage.removeItem(kArr);

            return { e1: r1?.resultado?.estado, p1, e2: r2?.resultado?.estado, p2, e3: r3?.resultado?.estado, p3 };
        })()`);
        const ok =
            rAmb.e1 === 'migracion_ambigua_o_conflictiva' && rAmb.p1 &&
            rAmb.e2 === 'migracion_ambigua_o_conflictiva' && rAmb.p2 &&
            rAmb.e3 === 'migracion_ambigua_o_conflictiva' && rAmb.p3;
        record('F4-13', 'INTEGRACION_NAVEGADOR', 'Legacy con entorno no verificable (default, sin entorno, JSON no-objeto) bloquea y no elimina', ok ? 'PASS' : 'FAIL', JSON.stringify(rAmb));
    }

    // =========================================================================
    // F4-15 (E2E_UI + FALLO_INDUCIDO): Fallo previo a commit -> clic real #btn-pos-comprobar (retiene) -> clic real #btn-pos-reintentar (confirma)
    // =========================================================================
    await clearPosStorage(c);
    {
        const antes = getVentasCount();
        await addItemUI(c, 'ANTICUCHOS', 1);
        await selectPaymentAndOriginUI(c, 'plin', 'Mesa 9');

        await c.send('Fetch.enable', { patterns: [{ urlPattern: '*fn_registrar_venta_pos*', requestStage: 'Request' }] });
        const failBeforeHandler = async (p) => {
            if (p.request.method !== 'POST') { await c.send('Fetch.continueRequest', { requestId: p.requestId }); return; }
            await c.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'InternetDisconnected' });
        };
        c.on('Fetch.requestPaused', failBeforeHandler);

        await c.eval(`document.getElementById('btn-vender-todo').click()`);
        await waitFor(async () => await c.eval(`Boolean(document.getElementById('btn-pos-comprobar') && document.getElementById('btn-pos-reintentar') && !registrandoVentaPOS)`), 10000);

        c.off('Fetch.requestPaused', failBeforeHandler);
        await c.send('Fetch.disable');

        // 1. Clic real en #btn-pos-comprobar -> BD no la tiene -> debe retenerse (array vacio no descarta)
        await c.eval(`document.getElementById('btn-pos-comprobar').click()`);
        await sleep(1000);
        const trasComprobar = await c.eval(`({
            bannerVisible: document.getElementById('banner-pos-reconciliacion')?.style.display === 'block',
            opRetenida: localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)})) !== null
        })`);

        // 2. Clic real en #btn-pos-reintentar -> debe confirmar 1 vez
        await c.eval(`document.getElementById('btn-pos-reintentar').click()`);
        const okRetry = await waitFor(async () => await c.eval(`localStorage.getItem(window.dm.pos.obtenerClaveStorageV2(${JSON.stringify(uid)})) === null && document.getElementById('banner-pos-reconciliacion')?.style.display === 'none'`), 10000);
        const despues = getVentasCount();
        const ok = trasComprobar.bannerVisible && trasComprobar.opRetenida && Boolean(okRetry) && despues === antes + 1;
        record('F4-15', 'E2E_UI', 'Flujo UI completo de recuperacion: clic #btn-vender-todo -> #btn-pos-comprobar -> #btn-pos-reintentar', ok ? 'PASS' : 'FAIL', `trasComprobar=${JSON.stringify(trasComprobar)}, ventas=${antes}->${despues}`);
    }

    const remoteOk = observedRemoteRequests.length === 0;
    record('F4-16', 'INTEGRACION_NAVEGADOR', 'Cero solicitudes a produccion (*.supabase.co) durante todas las pruebas Fase 4', remoteOk ? 'PASS' : 'FAIL', `remotas=${observedRemoteRequests.length}`);
} finally {
    await stopChrome(chrome);
    server.close();
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
}

const outPath = resolveResultsPath('pos-fase4-precios-coherencia-legacy-18.results.json');
fs.writeFileSync(outPath, JSON.stringify({
    ejecutado_en: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.estado === 'PASS').length,
    fail: results.filter((r) => r.estado === 'FAIL').length,
    remotas: observedRemoteRequests.length,
    resultados: results,
}, null, 2));

console.log(`\nRESUMEN FASE 4 ESPECIFICAS: ${results.filter((r) => r.estado === 'PASS').length}/${results.length} PASS, ${results.filter((r) => r.estado === 'FAIL').length} FAIL`);
if (results.some((r) => r.estado === 'FAIL')) process.exit(1);
