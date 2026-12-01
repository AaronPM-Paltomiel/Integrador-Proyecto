import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, assertLocalSupabaseUrl, execLocalPsql, resolveResultsPath } from '../_lib/entorno-pruebas.mjs';

const BASE_URL = assertLocalSupabaseUrl(process.env.SUPABASE_URL, 'SUPABASE_URL');
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();
const PASSWORD = process.env.LOCAL_TEST_PASSWORD || 'DMonsterLocal2026!';
const MIGRATION_08_PATH = path.join(PROJECT_ROOT, 'supabase', 'migrations', '20261201_08_fix_fn_registrar_venta_pos_select_into.sql');

if (!BASE_URL.startsWith('http://127.0.0.1:') && !BASE_URL.startsWith('http://localhost:')) {
    throw new Error(`BLOQUEO: Solo se permite entorno local. Recibido: ${BASE_URL}`);
}
if (!ANON_KEY) {
    throw new Error('Falta SUPABASE_ANON_KEY local.');
}

function psql(sql) {
    return execLocalPsql(sql);
}

function getCounts() {
    const line = psql("SELECT (SELECT COUNT(*) FROM public.ventas), (SELECT COUNT(*) FROM public.detalle_ventas), (SELECT COUNT(*) FROM public.pedidos), (SELECT COUNT(*) FROM public.detalle_pedidos);");
    const [ventas, detalleVentas, pedidos, detallePedidos] = line.split('\t').map(Number);
    return { ventas, detalleVentas, pedidos, detallePedidos };
}

async function fetchJson(url, options = {}) {
    const res = await fetch(url, options);
    const text = await res.text();
    let body = null;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        body = { raw: text };
    }
    const pgCode = (body && typeof body === 'object' && !Array.isArray(body) && body.code) ? String(body.code) : null;
    return { status: res.status, ok: res.ok, body, pgCode };
}

async function signIn(email) {
    const r = await fetchJson(`${BASE_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: ANON_KEY },
        body: JSON.stringify({ email, password: PASSWORD }),
    });
    if (!r.ok || !r.body?.access_token) {
        throw new Error(`Login fallido para ${email}: status=${r.status}`);
    }
    return { jwt: r.body.access_token, id: r.body.user.id, email };
}

async function rpc(jwt, fnName, payload = {}) {
    const headers = { 'Content-Type': 'application/json', apikey: ANON_KEY };
    if (jwt) headers.Authorization = `Bearer ${jwt}`;
    return fetchJson(`${BASE_URL}/rest/v1/rpc/${fnName}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
    });
}

async function rest(jwt, method, endpoint, payload = null, extraHeaders = {}) {
    const headers = { apikey: ANON_KEY, ...extraHeaders };
    if (jwt) headers.Authorization = `Bearer ${jwt}`;
    const opts = { method, headers };
    if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(payload);
    }
    return fetchJson(`${BASE_URL}/rest/v1/${endpoint}`, opts);
}

const results = [];
const concurrencyEvidence = [];
const securityObservations = [];

function record(num, nombre, categoria, esperado, real, pass, meta = {}) {
    results.push({
        num,
        nombre,
        categoria,
        status: pass ? 'PASS' : 'FAIL',
        http: meta.http ?? '-',
        pgCode: meta.pgCode ?? '-',
        clasificacion: meta.clasificacion ?? '-',
        esperado,
        real,
        estadoBD: meta.estadoBD ?? '-',
        efectosParciales: meta.efectosParciales ?? 'Ninguno',
    });
    console.log(`[${pass ? 'PASS' : 'FAIL'}] #${String(num).padStart(2, '0')} ${nombre} -> HTTP=${meta.http ?? '-'} code=${meta.pgCode ?? '-'} class=${meta.clasificacion ?? '-'}`);
    if (!pass) {
        console.error(`   ESPERADO: ${esperado}\n   REAL:     ${real}`);
    }
}

function getSaleRow(ventaId) {
    const line = psql(`SELECT id, origen, total, forma_pago, clave_idempotencia, firma_operacion, registrado_por, pedido_origen, (SELECT COUNT(*) FROM public.detalle_ventas WHERE venta_id = v.id), (SELECT COALESCE(SUM(subtotal),0) FROM public.detalle_ventas WHERE venta_id = v.id) FROM public.ventas v WHERE v.id = '${ventaId}';`);
    if (!line) return null;
    const [id, origen, total, formaPago, clave, firma, regPor, pedOrig, detCount, detSum] = line.split('\t');
    return { id, origen, total: Number(total), formaPago, clave, firma, regPor, pedOrig, detCount: Number(detCount), detSum: Number(detSum) };
}

async function main() {
    // Autenticar todos los roles reales
    const admin = await signIn('admin@dmonster.local');
    const supervisor = await signIn('supervisor@dmonster.local');
    const cajero1 = await signIn('cajero1@dmonster.local');
    const cajero2 = await signIn('cajero2@dmonster.local');
    const cocina = await signIn('cocina@dmonster.local');
    const cliente = await signIn('cliente@dmonster.local');

    // Obtener productos y variantes reales del catalogo
    const prodsRes = await rest(cajero1.jwt, 'GET', 'productos?select=id,nombre,precio_base,tiene_variantes,disponible,activo');
    const prodByName = new Map(prodsRes.body.map((p) => [p.nombre, p]));
    const varsRes = await rest(cajero1.jwt, 'GET', 'variantes_producto?select=id,producto_id,nombre,valor,precio,activo');
    const getVar = (prodName, valor) => {
        const p = prodByName.get(prodName);
        return varsRes.body.find((v) => v.producto_id === p.id && v.valor === valor);
    };

    const pAnticuchos = prodByName.get('ANTICUCHOS');
    const pCausa = prodByName.get('CAUSA LIMENA');
    const pCeviche = prodByName.get('CEVICHE');
    const pPapaRellena = prodByName.get('PAPA RELLENA');
    const pEmoliente = prodByName.get('EMOLIENTE');
    const pLomo = prodByName.get('LOMO SALTADO');
    const pPollo = prodByName.get('POLLO A LA BRASA');
    const pChicha = prodByName.get('CHICHA MORADA');
    const pTamales = prodByName.get('TAMALES');

    const vPollo18 = getVar('POLLO A LA BRASA', '1/8');
    const vPollo14 = getVar('POLLO A LA BRASA', '1/4');
    const vPollo12 = getVar('POLLO A LA BRASA', '1/2');
    const vChichaVaso = getVar('CHICHA MORADA', 'Vaso');
    const vChichaJarra = getVar('CHICHA MORADA', 'Jarra');

    let partialErrorDetected = false;

    // ==================== A. REGISTRO DE VENTAS ====================

    // #1 Venta nueva en efectivo
    {
        const before = getCounts();
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t01-efectivo',
            p_forma_pago: 'efectivo',
        });
        const row = r.body?.venta_id ? getSaleRow(r.body.venta_id) : null;
        const after = getCounts();
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 18 && r.body?.forma_pago === 'efectivo' && row && row.total === 18 && row.formaPago === 'efectivo' && row.firma.length === 32 && row.detCount === 1 && row.detSum === 18 && after.ventas === before.ventas + 1;
        record(1, 'Venta nueva en efectivo', 'A. Registro', 'HTTP 200, exito=true, total=18, forma_pago=efectivo, 1 detalle', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: row ? `ventas+1, total=${row.total}, fp=${row.formaPago}, det=${row.detCount}, firma=md5` : 'sin fila',
        });
    }

    // #2 Venta nueva con tarjeta
    {
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 2',
            p_items: [{ producto_id: pCausa.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t02-tarjeta',
            p_forma_pago: 'tarjeta',
        });
        const row = r.body?.venta_id ? getSaleRow(r.body.venta_id) : null;
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 12 && r.body?.forma_pago === 'tarjeta' && row && row.total === 12 && row.formaPago === 'tarjeta' && row.detCount === 1 && row.detSum === 12;
        record(2, 'Venta nueva con tarjeta', 'A. Registro', 'HTTP 200, exito=true, total=12, forma_pago=tarjeta', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: row ? `total=${row.total}, fp=${row.formaPago}, det=${row.detCount}` : 'sin fila',
        });
    }

    // #3 Venta nueva con Yape (REPETICION ESPECIFICA: ANTICUCHOS S/18 x 2, Mesa 1, yape -> S/36.00)
    let ventaYapeAnticuchos = null;
    {
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 2 }],
            p_clave_idempotencia: 'f2-t03-yape-anticuchos',
            p_forma_pago: 'yape',
        });
        const row = r.body?.venta_id ? getSaleRow(r.body.venta_id) : null;
        ventaYapeAnticuchos = row;
        const detLine = row ? psql(`SELECT nombre_producto, cantidad, precio_unitario, subtotal FROM public.detalle_ventas WHERE venta_id = '${row.id}';`) : '';
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 36 && r.body?.forma_pago === 'yape' && row && row.total === 36 && row.formaPago === 'yape' && row.origen === 'Mesa 1' && row.detCount === 1 && row.detSum === 36 && detLine === 'ANTICUCHOS\t2\t18.00\t36.00';
        record(3, 'Venta nueva con Yape (ANTICUCHOS x2 Mesa 1 = S/ 36.00)', 'A. Registro', 'HTTP 200, exito=true, total=36.00, forma_pago=yape, detalle ANTICUCHOS x2 @18=36', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: row ? `total=${row.total}, fp=${row.formaPago}, origen=${row.origen}, detalle=[${detLine.replace(/\t/g, '|')}]` : 'sin fila',
        });
    }

    // #4 Venta nueva con Plin
    {
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 3',
            p_items: [{ producto_id: pCeviche.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t04-plin',
            p_forma_pago: 'plin',
        });
        const row = r.body?.venta_id ? getSaleRow(r.body.venta_id) : null;
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 15 && r.body?.forma_pago === 'plin' && row && row.total === 15 && row.formaPago === 'plin' && row.detCount === 1;
        record(4, 'Venta nueva con Plin', 'A. Registro', 'HTTP 200, exito=true, total=15, forma_pago=plin', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: row ? `total=${row.total}, fp=${row.formaPago}, det=${row.detCount}` : 'sin fila',
        });
    }

    // #5 Venta con metodo omitido (DEFAULT 'efectivo')
    {
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pPapaRellena.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t05-default-efectivo',
        });
        const row = r.body?.venta_id ? getSaleRow(r.body.venta_id) : null;
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 8 && r.body?.forma_pago === 'efectivo' && row && row.formaPago === 'efectivo' && row.total === 8;
        record(5, 'Venta con metodo omitido (DEFAULT efectivo)', 'A. Registro', 'HTTP 200, exito=true, forma_pago=efectivo por defecto, total=8', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: row ? `total=${row.total}, fp=${row.formaPago}` : 'sin fila',
        });
    }

    // #6 Venta con metodo invalido
    {
        const before = getCounts();
        const r1 = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t06-invalid-1',
            p_forma_pago: 'cripto',
        });
        const r2 = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t06-invalid-2',
            p_forma_pago: 'no_especificado',
        });
        const after = getCounts();
        const noPartial = after.ventas === before.ventas && after.detalleVentas === before.detalleVentas;
        if (!noPartial) partialErrorDetected = true;
        const pass = r1.status === 200 && r1.body?.error === 'Metodo de pago invalido' && r2.status === 200 && r2.body?.error === 'Metodo de pago invalido' && noPartial;
        record(6, 'Venta con metodo invalido (cripto y no_especificado)', 'A. Registro', 'HTTP 200 con error Metodo de pago invalido, 0 filas', `cripto=${JSON.stringify(r1.body)}; no_esp=${JSON.stringify(r2.body)}`, pass, {
            http: r1.status, pgCode: r1.pgCode, clasificacion: 'RECHAZO_NEGOCIO', estadoBD: `ventas=${after.ventas} (sin cambio)`, efectosParciales: noPartial ? 'Ninguno' : 'DETECTADO',
        });
    }

    // #7 Venta con varios productos
    {
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 4',
            p_items: [
                { producto_id: pAnticuchos.id, cantidad: 1 }, // 18
                { producto_id: pCausa.id, cantidad: 2 },      // 24
                { producto_id: pEmoliente.id, cantidad: 1 },  // 4
            ],
            p_clave_idempotencia: 'f2-t07-multi-prod',
            p_forma_pago: 'efectivo',
        });
        const row = r.body?.venta_id ? getSaleRow(r.body.venta_id) : null;
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 46 && row && row.total === 46 && row.detCount === 3 && row.detSum === 46;
        record(7, 'Venta con varios productos (3 items)', 'A. Registro', 'HTTP 200, total=46.00, 3 filas en detalle_ventas', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: row ? `total=${row.total}, det=${row.detCount}, sum=${row.detSum}` : 'sin fila',
        });
    }

    // #8 Venta con productos que tienen variantes
    {
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 5',
            p_items: [
                { producto_id: pPollo.id, variante_id: vPollo14.id, cantidad: 1 },    // 15
                { producto_id: pChicha.id, variante_id: vChichaJarra.id, cantidad: 1 }, // 15
            ],
            p_clave_idempotencia: 'f2-t08-variantes',
            p_forma_pago: 'tarjeta',
        });
        const row = r.body?.venta_id ? getSaleRow(r.body.venta_id) : null;
        const detVars = row ? psql(`SELECT nombre_producto || '|' || COALESCE(variante,'NULL') || '|' || subtotal FROM public.detalle_ventas WHERE venta_id = '${row.id}' ORDER BY nombre_producto;`) : '';
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 30 && row && row.detCount === 2 && row.detSum === 30 && detVars.includes('POLLO A LA BRASA (1/4 de Pollo)|1/4 de Pollo|15.00') && detVars.includes('CHICHA MORADA (Jarra)|Jarra|15.00');
        record(8, 'Venta con productos con variantes', 'A. Registro', 'HTTP 200, total=30.00, variantes registradas en detalle_ventas', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: detVars.replace(/\n/g, '; '),
        });
    }

    // #9 Venta con cantidades superiores a una unidad
    {
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 6',
            p_items: [
                { producto_id: pLomo.id, cantidad: 3 },                              // 54
                { producto_id: pPollo.id, variante_id: vPollo12.id, cantidad: 2 },   // 80
            ],
            p_clave_idempotencia: 'f2-t09-cant-mayor-1',
            p_forma_pago: 'yape',
        });
        const row = r.body?.venta_id ? getSaleRow(r.body.venta_id) : null;
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 134 && row && row.total === 134 && row.detCount === 2 && row.detSum === 134;
        record(9, 'Venta con cantidades superiores a 1 unidad', 'A. Registro', 'HTTP 200, total=134.00 (54 + 80)', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: row ? `total=${row.total}, det=${row.detCount}, sum=${row.detSum}` : 'sin fila',
        });
    }

    // #10 Producto inexistente, inactivo o no disponible
    {
        const before = getCounts();
        const rInex = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: '00000000-0000-4000-8000-000000000099', cantidad: 1 }],
            p_clave_idempotencia: 'f2-t10-inex',
            p_forma_pago: 'efectivo',
        });
        // Fixture local temporal: desactivar TAMALES (trigger sincroniza disponible=false)
        psql(`UPDATE public.productos SET activo = FALSE WHERE id = '${pTamales.id}';`);
        const rInact = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pTamales.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t10-inact',
            p_forma_pago: 'efectivo',
        });
        // Fixture local temporal: activo=true pero disponible=false
        psql(`UPDATE public.productos SET activo = TRUE, disponible = FALSE WHERE id = '${pTamales.id}';`);
        const rNoDisp = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pTamales.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t10-nodisp',
            p_forma_pago: 'efectivo',
        });
        // Restaurar TAMALES
        psql(`UPDATE public.productos SET activo = TRUE, disponible = TRUE WHERE id = '${pTamales.id}';`);

        const after = getCounts();
        const noPartial = after.ventas === before.ventas && after.detalleVentas === before.detalleVentas;
        if (!noPartial) partialErrorDetected = true;
        const expMsg = 'Producto no disponible en la carta';
        const pass = rInex.body?.error === expMsg && rInact.body?.error === expMsg && rNoDisp.body?.error === expMsg && noPartial;
        record(10, 'Venta con producto inexistente, inactivo o no disponible', 'A. Registro', 'Los 3 rechazan con Producto no disponible en la carta, 0 filas', `inex=${rInex.body?.error}; inact=${rInact.body?.error}; nodisp=${rNoDisp.body?.error}`, pass, {
            http: rInex.status, pgCode: rInex.pgCode, clasificacion: 'RECHAZO_NEGOCIO', estadoBD: `ventas=${after.ventas} (sin cambio, fixture TAMALES restaurado)`, efectosParciales: noPartial ? 'Ninguno' : 'DETECTADO',
        });
    }

    // #11 Variante inexistente, inactiva o perteneciente a otro producto
    {
        const before = getCounts();
        const rVarInex = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pPollo.id, variante_id: '00000000-0000-4000-8000-000000000088', cantidad: 1 }],
            p_clave_idempotencia: 'f2-t11-var-inex',
            p_forma_pago: 'efectivo',
        });
        psql(`UPDATE public.variantes_producto SET activo = FALSE WHERE id = '${vPollo18.id}';`);
        const rVarInact = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pPollo.id, variante_id: vPollo18.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t11-var-inact',
            p_forma_pago: 'efectivo',
        });
        psql(`UPDATE public.variantes_producto SET activo = TRUE WHERE id = '${vPollo18.id}';`);
        const rVarOtro = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pPollo.id, variante_id: vChichaVaso.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t11-var-otro',
            p_forma_pago: 'efectivo',
        });
        const after = getCounts();
        const noPartial = after.ventas === before.ventas && after.detalleVentas === before.detalleVentas;
        if (!noPartial) partialErrorDetected = true;
        const expMsg = 'Variante no disponible para: POLLO A LA BRASA';
        const pass = rVarInex.body?.error === expMsg && rVarInact.body?.error === expMsg && rVarOtro.body?.error === expMsg && noPartial;
        record(11, 'Venta con variante inexistente, inactiva o de otro producto', 'A. Registro', 'Los 3 rechazan con Variante no disponible para: POLLO A LA BRASA', `inex=${rVarInex.body?.error}; inact=${rVarInact.body?.error}; otro=${rVarOtro.body?.error}`, pass, {
            http: rVarInex.status, pgCode: rVarInex.pgCode, clasificacion: 'RECHAZO_NEGOCIO', estadoBD: `ventas=${after.ventas} (sin cambio, variante 1/8 restaurada)`, efectosParciales: noPartial ? 'Ninguno' : 'DETECTADO',
        });
    }

    // #12 Cantidad invalida (0, -2, texto, null)
    {
        const before = getCounts();
        const rZero = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', { p_origen: 'Mesa 1', p_items: [{ producto_id: pAnticuchos.id, cantidad: 0 }], p_clave_idempotencia: 'f2-t12-zero', p_forma_pago: 'efectivo' });
        const rNeg = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', { p_origen: 'Mesa 1', p_items: [{ producto_id: pAnticuchos.id, cantidad: -2 }], p_clave_idempotencia: 'f2-t12-neg', p_forma_pago: 'efectivo' });
        const rTxt = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', { p_origen: 'Mesa 1', p_items: [{ producto_id: pAnticuchos.id, cantidad: 'dos' }], p_clave_idempotencia: 'f2-t12-txt', p_forma_pago: 'efectivo' });
        const rNull = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', { p_origen: 'Mesa 1', p_items: [{ producto_id: pAnticuchos.id, cantidad: null }], p_clave_idempotencia: 'f2-t12-null', p_forma_pago: 'efectivo' });
        const after = getCounts();
        const noPartial = after.ventas === before.ventas && after.detalleVentas === before.detalleVentas;
        if (!noPartial) partialErrorDetected = true;
        const pass = rZero.body?.error === 'La cantidad debe ser mayor a cero' && rNeg.body?.error === 'Cantidad invalida en uno de los productos' && rTxt.body?.error === 'Cantidad invalida en uno de los productos' && rNull.body?.error === 'Cantidad invalida en uno de los productos' && noPartial;
        record(12, 'Venta con cantidad invalida (0, -2, texto, null)', 'A. Registro', 'Todos rechazados sin insertar filas', `0=${rZero.body?.error}; -2=${rNeg.body?.error}; txt=${rTxt.body?.error}; null=${rNull.body?.error}`, pass, {
            http: rZero.status, pgCode: rZero.pgCode, clasificacion: 'RECHAZO_NEGOCIO', estadoBD: `ventas=${after.ventas} (sin cambio)`, efectosParciales: noPartial ? 'Ninguno' : 'DETECTADO',
        });
    }

    // ==================== B. IDEMPOTENCIA ====================

    // #13 Reintento identico con la misma clave
    {
        const before = getCounts();
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 2 }],
            p_clave_idempotencia: 'f2-t03-yape-anticuchos',
            p_forma_pago: 'yape',
        });
        const after = getCounts();
        const pass = r.status === 200 && r.body?.exito === true && r.body?.idempotente === true && r.body?.venta_id === ventaYapeAnticuchos.id && r.body?.total === 36 && r.body?.forma_pago === 'yape' && after.ventas === before.ventas && after.detalleVentas === before.detalleVentas;
        record(13, 'Reintento identico con misma clave', 'B. Idempotencia', 'HTTP 200, exito=true, idempotente=true, mismo venta_id/total/forma_pago, sin duplicar', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: `sin duplicados (ventas=${after.ventas}, det=${after.detalleVentas})`,
        });
    }

    // #14 Misma clave con diferente metodo de pago
    {
        const before = getCounts();
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 2 }],
            p_clave_idempotencia: 'f2-t03-yape-anticuchos',
            p_forma_pago: 'efectivo',
        });
        const row = getSaleRow(ventaYapeAnticuchos.id);
        const after = getCounts();
        const noPartial = after.ventas === before.ventas && row.formaPago === 'yape';
        const pass = r.status === 200 && r.body?.error === 'La clave ya fue utilizada con datos diferentes. No se modifico la venta original.' && noPartial;
        record(14, 'Misma clave con diferente metodo de pago', 'B. Idempotencia', 'HTTP 200 error datos diferentes, venta original sigue yape', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'CONFLICTO_IDEMPOTENCIA', estadoBD: `venta original intacta (fp=${row.formaPago}, total=${row.total})`,
        });
    }

    // #15 Misma clave con diferente origen
    {
        const before = getCounts();
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 9',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 2 }],
            p_clave_idempotencia: 'f2-t03-yape-anticuchos',
            p_forma_pago: 'yape',
        });
        const row = getSaleRow(ventaYapeAnticuchos.id);
        const after = getCounts();
        const pass = r.status === 200 && r.body?.error === 'La clave ya fue utilizada con datos diferentes. No se modifico la venta original.' && after.ventas === before.ventas && row.origen === 'Mesa 1';
        record(15, 'Misma clave con diferente origen', 'B. Idempotencia', 'HTTP 200 error datos diferentes, origen original sigue Mesa 1', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'CONFLICTO_IDEMPOTENCIA', estadoBD: `venta original intacta (origen=${row.origen})`,
        });
    }

    // #16 Misma clave con diferentes productos o cantidades
    {
        const before = getCounts();
        const r = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 3 }],
            p_clave_idempotencia: 'f2-t03-yape-anticuchos',
            p_forma_pago: 'yape',
        });
        const row = getSaleRow(ventaYapeAnticuchos.id);
        const after = getCounts();
        const pass = r.status === 200 && r.body?.error === 'La clave ya fue utilizada con datos diferentes. No se modifico la venta original.' && after.ventas === before.ventas && row.total === 36;
        record(16, 'Misma clave con diferentes productos/cantidades', 'B. Idempotencia', 'HTTP 200 error datos diferentes, total original sigue 36', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'CONFLICTO_IDEMPOTENCIA', estadoBD: `venta original intacta (total=${row.total})`,
        });
    }

    // #17 Misma clave utilizada por otro cajero
    {
        const before = getCounts();
        const r = await rpc(cajero2.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 1',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 2 }],
            p_clave_idempotencia: 'f2-t03-yape-anticuchos',
            p_forma_pago: 'yape',
        });
        const row = getSaleRow(ventaYapeAnticuchos.id);
        const after = getCounts();
        const pass = r.status === 200 && r.body?.error === 'La clave pertenece a otro usuario' && after.ventas === before.ventas && row.regPor === cajero1.id;
        record(17, 'Misma clave utilizada por otro cajero', 'B. Idempotencia', 'HTTP 200 error La clave pertenece a otro usuario', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'CONFLICTO_IDEMPOTENCIA', estadoBD: `propietario intacto (cajero1), ventas=${after.ventas}`,
        });
    }

    // #18 Dos peticiones HTTP concurrentes con misma clave y datos identicos (5 rondas)
    {
        const rounds = [];
        let allPass = true;
        for (let i = 1; i <= 5; i++) {
            const key = `f2-t18-conc-ident-${i}`;
            const payload = { p_origen: 'Mesa 7', p_items: [{ producto_id: pCausa.id, cantidad: 2 }], p_clave_idempotencia: key, p_forma_pago: 'yape' };
            const [r1, r2] = await Promise.all([
                rpc(cajero1.jwt, 'fn_registrar_venta_pos', payload),
                rpc(cajero1.jwt, 'fn_registrar_venta_pos', payload),
            ]);
            const cntLine = psql(`SELECT COUNT(*), COALESCE(SUM((SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id)), 0) FROM public.ventas v WHERE v.clave_idempotencia = '${key}';`);
            const [vCnt, dCnt] = cntLine.split('\t').map(Number);
            const bothOk = r1.body?.exito === true && r2.body?.exito === true && r1.body?.venta_id === r2.body?.venta_id && r1.body?.total === 24 && r2.body?.total === 24 && r1.body?.forma_pago === 'yape' && r2.body?.forma_pago === 'yape';
            const exactlyOneIdemp = Boolean(r1.body?.idempotente) !== Boolean(r2.body?.idempotente);
            const ok = bothOk && exactlyOneIdemp && vCnt === 1 && dCnt === 1;
            if (!ok) allPass = false;
            rounds.push({ round: i, key, r1: r1.body, r2: r2.body, ventasDB: vCnt, detallesDB: dCnt, ok });
        }
        concurrencyEvidence.push({ test: 18, descripcion: 'Concurrentes misma clave y datos identicos (5 rondas)', rounds });
        record(18, '2 peticiones HTTP concurrentes: misma clave, datos identicos (5 rondas)', 'B. Idempotencia', '5/5 rondas: ambas exito=true con mismo venta_id, 1 idempotente=true, 1 fila en ventas y 1 en detalle', `${rounds.filter((x) => x.ok).length}/5 rondas OK`, allPass, {
            http: 200, pgCode: '-', clasificacion: 'EXITO', estadoBD: '5 ventas y 5 detalles exactos (0 duplicados)',
        });
    }

    // #19 Dos peticiones HTTP concurrentes con misma clave y datos diferentes (5 rondas)
    {
        const rounds = [];
        let allPass = true;
        for (let i = 1; i <= 5; i++) {
            const key = `f2-t19-conc-diff-${i}`;
            const pA = { p_origen: 'Mesa 8', p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }], p_clave_idempotencia: key, p_forma_pago: 'yape' };
            const pB = { p_origen: 'Mesa 8', p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }], p_clave_idempotencia: key, p_forma_pago: 'plin' };
            const [r1, r2] = await Promise.all([
                rpc(cajero1.jwt, 'fn_registrar_venta_pos', pA),
                rpc(cajero1.jwt, 'fn_registrar_venta_pos', pB),
            ]);
            const cntLine = psql(`SELECT COUNT(*), COALESCE(MIN(forma_pago),''), COALESCE(SUM((SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id)), 0) FROM public.ventas v WHERE v.clave_idempotencia = '${key}';`);
            const [vCntStr, fpWinner, dCntStr] = cntLine.split('\t');
            const vCnt = Number(vCntStr), dCnt = Number(dCntStr);
            const winners = [r1.body, r2.body].filter((b) => b?.exito === true);
            const losers = [r1.body, r2.body].filter((b) => Boolean(b?.error));
            const conflictMsgOk = losers.length === 1 && (
                losers[0].error.includes('datos diferentes') || losers[0].error.includes('otra operacion')
            );
            const ok = winners.length === 1 && conflictMsgOk && vCnt === 1 && dCnt === 1 && winners[0].forma_pago === fpWinner;
            if (!ok) allPass = false;
            rounds.push({ round: i, key, r1: r1.body, r2: r2.body, ventasDB: vCnt, detallesDB: dCnt, fpWinner, ok });
        }
        concurrencyEvidence.push({ test: 19, descripcion: 'Concurrentes misma clave y datos diferentes (5 rondas)', rounds });
        record(19, '2 peticiones HTTP concurrentes: misma clave, datos diferentes (5 rondas)', 'B. Idempotencia', '5/5 rondas: 1 exito + 1 error de conflicto, 1 sola venta coherente con ganadora', `${rounds.filter((x) => x.ok).length}/5 rondas OK`, allPass, {
            http: 200, pgCode: '-', clasificacion: 'CONFLICTO_IDEMPOTENCIA', estadoBD: '5 ventas y 5 detalles exactos (0 duplicados)',
        });
    }

    // #20 Dos peticiones HTTP concurrentes de usuarios diferentes con misma clave (5 rondas)
    {
        const rounds = [];
        let allPass = true;
        for (let i = 1; i <= 5; i++) {
            const key = `f2-t20-conc-users-${i}`;
            const payload = { p_origen: 'Para Llevar', p_items: [{ producto_id: pCeviche.id, cantidad: 1 }], p_clave_idempotencia: key, p_forma_pago: 'efectivo' };
            const [r1, r2] = await Promise.all([
                rpc(cajero1.jwt, 'fn_registrar_venta_pos', payload),
                rpc(cajero2.jwt, 'fn_registrar_venta_pos', payload),
            ]);
            const cntLine = psql(`SELECT COUNT(*), COALESCE(MIN(registrado_por::text),''), COALESCE(SUM((SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.venta_id = v.id)), 0) FROM public.ventas v WHERE v.clave_idempotencia = '${key}';`);
            const [vCntStr, ownerId, dCntStr] = cntLine.split('\t');
            const vCnt = Number(vCntStr), dCnt = Number(dCntStr);
            const winners = [r1.body, r2.body].filter((b) => b?.exito === true);
            const losers = [r1.body, r2.body].filter((b) => b?.error === 'La clave pertenece a otro usuario');
            const ok = winners.length === 1 && losers.length === 1 && vCnt === 1 && dCnt === 1 && (ownerId === cajero1.id || ownerId === cajero2.id);
            if (!ok) allPass = false;
            rounds.push({ round: i, key, cajero1: r1.body, cajero2: r2.body, ventasDB: vCnt, detallesDB: dCnt, ownerId, ok });
        }
        concurrencyEvidence.push({ test: 20, descripcion: 'Concurrentes usuarios distintos con misma clave (5 rondas)', rounds });
        record(20, '2 peticiones HTTP concurrentes: usuarios distintos misma clave (5 rondas)', 'B. Idempotencia', '5/5 rondas: 1 exito + 1 error pertenece a otro usuario, 1 sola venta', `${rounds.filter((x) => x.ok).length}/5 rondas OK`, allPass, {
            http: 200, pgCode: '-', clasificacion: 'CONFLICTO_IDEMPOTENCIA', estadoBD: '5 ventas y 5 detalles exactos (0 duplicados)',
        });
    }

    // #21 Reintento despues de revocar rol del usuario (venta original intacta)
    let ventaCajero2 = null;
    {
        const rInit = await rpc(cajero2.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 10',
            p_items: [{ producto_id: pCeviche.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t21-revoke-role',
            p_forma_pago: 'efectivo',
        });
        ventaCajero2 = rInit.body?.venta_id ? getSaleRow(rInit.body.venta_id) : null;
        // Admin revoca rol cajero -> cliente
        const rev = await rpc(admin.jwt, 'fn_asignar_rol_usuario', {
            p_usuario_id: cajero2.id,
            p_nuevo_rol: 'cliente',
            p_nombre: 'Cajero Dos Prueba',
            p_turno: 'tarde',
        });
        const rRetry = await rpc(cajero2.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Mesa 10',
            p_items: [{ producto_id: pCeviche.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t21-revoke-role',
            p_forma_pago: 'efectivo',
        });
        const rowAfter = ventaCajero2 ? getSaleRow(ventaCajero2.id) : null;
        // Restaurar rol cajero2
        await rpc(admin.jwt, 'fn_asignar_rol_usuario', {
            p_usuario_id: cajero2.id,
            p_nuevo_rol: 'cajero',
            p_nombre: 'Cajero Dos Prueba',
            p_turno: 'tarde',
        });
        const pass = rInit.body?.exito === true && rev.body?.exito === true && rRetry.status === 200 && rRetry.body?.error === 'Acceso denegado: se requiere rol de cajero, supervisor o administrador' && rowAfter && rowAfter.id === ventaCajero2.id && rowAfter.total === 15 && rowAfter.formaPago === 'efectivo';
        record(21, 'Reintento tras revocar rol del cajero (venta original intacta)', 'B. Idempotencia', 'Reintento denegado por rol; venta original permanece intacta', JSON.stringify(rRetry.body), pass, {
            http: rRetry.status, pgCode: rRetry.pgCode, clasificacion: 'ERROR_PERMISOS', estadoBD: rowAfter ? `venta original intacta (id=${rowAfter.id}, total=${rowAfter.total}), rol restaurado` : 'sin fila',
        });
    }

    // ==================== C. SEGURIDAD Y PERMISOS ====================

    // #22 Usuario anonimo intentando ejecutar fn_registrar_venta_pos
    {
        const before = getCounts();
        const r = await rpc(null, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t22-anon',
            p_forma_pago: 'efectivo',
        });
        const after = getCounts();
        const noPartial = after.ventas === before.ventas;
        const pass = (r.status === 401 || r.status === 403) && r.pgCode === '42501' && noPartial;
        record(22, 'Usuario anonimo intentando ejecutar fn_registrar_venta_pos', 'C. Seguridad', 'HTTP 401/403 con PG 42501 permission denied', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'ERROR_PERMISOS', estadoBD: `ventas=${after.ventas} (sin cambio)`,
        });
    }

    // #23 Cliente autenticado intentando registrar venta POS
    {
        const before = getCounts();
        const r = await rpc(cliente.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t23-cliente',
            p_forma_pago: 'efectivo',
        });
        const after = getCounts();
        const pass = r.status === 200 && r.body?.error === 'Acceso denegado: se requiere rol de cajero, supervisor o administrador' && after.ventas === before.ventas;
        record(23, 'Cliente autenticado intentando registrar venta POS', 'C. Seguridad', 'HTTP 200 error Acceso denegado, 0 filas', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'ERROR_PERMISOS', estadoBD: `ventas=${after.ventas} (sin cambio)`,
        });
    }

    // #24 Usuario de cocina intentando registrar venta POS
    {
        const before = getCounts();
        const r = await rpc(cocina.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t24-cocina',
            p_forma_pago: 'efectivo',
        });
        const after = getCounts();
        const pass = r.status === 200 && r.body?.error === 'Acceso denegado: se requiere rol de cajero, supervisor o administrador' && after.ventas === before.ventas;
        record(24, 'Usuario de cocina intentando registrar venta POS', 'C. Seguridad', 'HTTP 200 error Acceso denegado, 0 filas', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'ERROR_PERMISOS', estadoBD: `ventas=${after.ventas} (sin cambio)`,
        });
    }

    // #25 Cajero desactivado intentando registrar venta POS
    {
        const before = getCounts();
        const desact = await rpc(admin.jwt, 'fn_desactivar_usuario', { p_usuario_id: cajero2.id });
        const r = await rpc(cajero2.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pAnticuchos.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t25-desactivado',
            p_forma_pago: 'efectivo',
        });
        // Reactivar cajero2 via fn_asignar_rol_usuario (establece activo=TRUE)
        const react = await rpc(admin.jwt, 'fn_asignar_rol_usuario', {
            p_usuario_id: cajero2.id,
            p_nuevo_rol: 'cajero',
            p_nombre: 'Cajero Dos Prueba',
            p_turno: 'tarde',
        });
        const after = getCounts();
        const pass = desact.body?.exito === true && react.body?.exito === true && r.status === 200 && r.body?.error === 'Acceso denegado: se requiere rol de cajero, supervisor o administrador' && after.ventas === before.ventas;
        record(25, 'Cajero desactivado intentando registrar venta POS', 'C. Seguridad', 'HTTP 200 error Acceso denegado por activo=FALSE, 0 filas', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'ERROR_PERMISOS', estadoBD: `ventas=${after.ventas} (sin cambio, cajero2 reactivado)`,
        });
    }

    // #26 Cajero consultando sus propias ventas
    {
        const r = await rest(cajero1.jwt, 'GET', 'ventas?select=id,registrado_por,forma_pago,total');
        const rows = Array.isArray(r.body) ? r.body : [];
        const allOwn = rows.length > 0 && rows.every((v) => v.registrado_por === cajero1.id);
        const expectedOwnCount = Number(psql(`SELECT COUNT(*) FROM public.ventas WHERE registrado_por = '${cajero1.id}';`));
        const pass = r.status === 200 && allOwn && rows.length === expectedOwnCount;
        record(26, 'Cajero consultando sus propias ventas (RLS)', 'C. Seguridad', `HTTP 200 con exactamente ${expectedOwnCount} ventas propias de cajero1`, `count=${rows.length}, todas_propias=${allOwn}`, pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: `RLS devolvio ${rows.length}/${expectedOwnCount} propias`,
        });
    }

    // #27 Cajero intentando consultar ventas de otro cajero
    {
        const r = await rest(cajero1.jwt, 'GET', `ventas?id=eq.${ventaCajero2.id}&select=id,registrado_por,total`);
        const pass = r.status === 200 && Array.isArray(r.body) && r.body.length === 0;
        record(27, 'Cajero intentando consultar ventas de otro cajero (RLS)', 'C. Seguridad', 'HTTP 200 array vacio [] (filtrado por RLS)', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'ERROR_PERMISOS', estadoBD: 'venta ajena oculta por RLS ventas_lectura_cajero_propio',
        });
    }

    // #28 Supervisor consultando ventas autorizadas
    {
        const r = await rest(supervisor.jwt, 'GET', 'ventas?select=id,registrado_por,forma_pago,total');
        const rows = Array.isArray(r.body) ? r.body : [];
        const totalInDb = getCounts().ventas;
        const seesC1 = rows.some((v) => v.registrado_por === cajero1.id);
        const seesC2 = rows.some((v) => v.registrado_por === cajero2.id);
        const pass = r.status === 200 && rows.length === totalInDb && seesC1 && seesC2;
        record(28, 'Supervisor consultando todas las ventas autorizadas (RLS)', 'C. Seguridad', `HTTP 200 con las ${totalInDb} ventas (de cajero1 y cajero2)`, `count=${rows.length}, ve_cajero1=${seesC1}, ve_cajero2=${seesC2}`, pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: `RLS supervisor devolvio ${rows.length}/${totalInDb}`,
        });
    }

    // #29 Insercion directa en ventas y detalle_ventas por cliente autenticado (cajero1 y admin)
    {
        const before = getCounts();
        const rV1 = await rest(cajero1.jwt, 'POST', 'ventas', { origen: 'Para Llevar', total: 10, forma_pago: 'efectivo' });
        const rV2 = await rest(admin.jwt, 'POST', 'ventas', { origen: 'Para Llevar', total: 10, forma_pago: 'efectivo' });
        const rD1 = await rest(cajero1.jwt, 'POST', 'detalle_ventas', { venta_id: ventaYapeAnticuchos.id, nombre_producto: 'FAKE', cantidad: 1, precio_unitario: 1, subtotal: 1 });
        const rD2 = await rest(admin.jwt, 'POST', 'detalle_ventas', { venta_id: ventaYapeAnticuchos.id, nombre_producto: 'FAKE', cantidad: 1, precio_unitario: 1, subtotal: 1 });
        const after = getCounts();
        const noPartial = after.ventas === before.ventas && after.detalleVentas === before.detalleVentas;
        const pass = rV1.status === 403 && rV1.pgCode === '42501' && rV2.status === 403 && rV2.pgCode === '42501' && rD1.status === 403 && rD1.pgCode === '42501' && rD2.status === 403 && rD2.pgCode === '42501' && noPartial;
        record(29, 'Insercion directa en ventas y detalle_ventas (cajero1 y admin)', 'C. Seguridad', 'HTTP 403 PG 42501 permission denied en los 4 intentos', `ventas(c1=${rV1.status}/${rV1.pgCode}, adm=${rV2.status}/${rV2.pgCode}); det(c1=${rD1.status}/${rD1.pgCode}, adm=${rD2.status}/${rD2.pgCode})`, pass, {
            http: rV1.status, pgCode: rV1.pgCode, clasificacion: 'ERROR_PERMISOS', estadoBD: `ventas=${after.ventas}, det=${after.detalleVentas} (sin cambio)`,
        });
    }

    // ==================== D. HISTORIAL Y DELIVERY ====================

    // #30 fn_mis_ventas_cajero devuelve ventas propias con su metodo de pago
    {
        const r = await rpc(cajero1.jwt, 'fn_mis_ventas_cajero');
        const rows = Array.isArray(r.body) ? r.body : [];
        const hasYape = rows.some((v) => v.id === ventaYapeAnticuchos.id && v.forma_pago === 'yape' && Number(v.total) === 36);
        const hasOther = rows.some((v) => v.id === ventaCajero2.id);
        const methods = [...new Set(rows.map((v) => v.forma_pago))].sort();
        const pass = r.status === 200 && Array.isArray(r.body) && hasYape && !hasOther && methods.includes('efectivo') && methods.includes('tarjeta') && methods.includes('yape') && methods.includes('plin');
        record(30, 'fn_mis_ventas_cajero devuelve ventas propias con metodo de pago', 'D. Historial/Delivery', 'Array JSON con ventas propias de hoy en los 4 metodos, sin ventas de cajero2', `count=${rows.length}, metodos=[${methods.join(',')}], incluye_c2=${hasOther}`, pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: `${rows.length} ventas propias del dia`,
        });
    }

    // #31 Verificar filtro de fecha utilizando America/Lima (fixture local de ayer en hora Lima)
    let fixtureAyerId = null;
    {
        const limaHoy = psql("SELECT (NOW() AT TIME ZONE 'America/Lima')::DATE;");
        fixtureAyerId = psql(`
            WITH v AS (
                INSERT INTO public.ventas (origen, total, fecha, hora, registrado_por, forma_pago)
                VALUES ('Para Llevar', 25.00, ((NOW() AT TIME ZONE 'America/Lima')::DATE - 1), '23:55:00'::TIME, '${cajero1.id}', 'efectivo')
                RETURNING id
            ), d AS (
                INSERT INTO public.detalle_ventas (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, subtotal)
                SELECT id, '${pAnticuchos.id}', 'FIXTURE AYER LIMA', 1, 25.00, 25.00 FROM v
            )
            SELECT id FROM v;
        `);
        const r = await rpc(cajero1.jwt, 'fn_mis_ventas_cajero');
        const rows = Array.isArray(r.body) ? r.body : [];
        const containsAyer = rows.some((v) => v.id === fixtureAyerId);
        const allTodayLima = rows.every((v) => v.fecha === limaHoy);
        const pass = r.status === 200 && !containsAyer && allTodayLima && rows.length > 0;
        record(31, 'Filtro de fecha America/Lima en fn_mis_ventas_cajero', 'D. Historial/Delivery', `Excluye fixture de ayer Lima y solo devuelve fecha=${limaHoy}`, `hoy_lima=${limaHoy}, contiene_ayer=${containsAyer}, todas_hoy_lima=${allTodayLima}`, pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: `fixture local ayer=${fixtureAyerId} excluido correctamente`,
        });
    }

    // #32 Venta historica con forma_pago NULL devuelve no_especificado
    let fixtureNullId = null;
    {
        fixtureNullId = psql(`
            WITH v AS (
                INSERT INTO public.ventas (origen, total, fecha, hora, registrado_por, forma_pago, clave_idempotencia, firma_operacion)
                VALUES ('Para Llevar', 20.00, (NOW() AT TIME ZONE 'America/Lima')::DATE, (NOW() AT TIME ZONE 'America/Lima')::TIME, '${cajero1.id}', NULL, NULL, NULL)
                RETURNING id
            ), d AS (
                INSERT INTO public.detalle_ventas (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, subtotal)
                SELECT id, '${pCeviche.id}', 'FIXTURE HISTORICA NULL', 1, 20.00, 20.00 FROM v
            )
            SELECT id FROM v;
        `);
        const r = await rpc(cajero1.jwt, 'fn_mis_ventas_cajero');
        const rows = Array.isArray(r.body) ? r.body : [];
        const hist = rows.find((v) => v.id === fixtureNullId);
        const rawDbVal = psql(`SELECT COALESCE(forma_pago, '<NULL>') FROM public.ventas WHERE id = '${fixtureNullId}';`);
        const pass = r.status === 200 && hist && hist.forma_pago === 'no_especificado' && rawDbVal === '<NULL>';
        record(32, 'Venta historica con forma_pago NULL devuelve no_especificado', 'D. Historial/Delivery', 'RPC retorna forma_pago=no_especificado mientras columna BD sigue NULL', `rpc=${JSON.stringify(hist)}, bd_forma_pago=${rawDbVal}`, pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: `fixture=${fixtureNullId} permanece NULL en BD`,
        });
    }

    // #33 Crear pedido web mediante fn_crear_pedido (anon)
    let pedidoWeb = null;
    {
        const r = await rpc(null, 'fn_crear_pedido', {
            p_cliente_nombre: 'Cliente Delivery Prueba',
            p_cliente_telefono: '987654321',
            p_cliente_distrito: 'Miraflores',
            p_cliente_direccion: 'Av. Larco 1234',
            p_forma_pago: 'plin',
            p_notas: 'Sin aji por favor',
            p_productos: [{ producto_id: pAnticuchos.id, cantidad: 2 }],
        });
        pedidoWeb = r.body;
        const pedRow = r.body?.pedido_id ? psql(`SELECT numero_pedido, estado, forma_pago, total, (SELECT COUNT(*) FROM public.detalle_pedidos WHERE pedido_id = p.id) FROM public.pedidos p WHERE p.id = '${r.body.pedido_id}';`) : '';
        const pass = r.status === 200 && r.body?.exito === true && r.body?.total === 36 && pedRow === '#0001\tPendiente\tplin\t36.00\t1';
        record(33, 'Crear pedido web mediante fn_crear_pedido (anon)', 'D. Historial/Delivery', 'HTTP 200, exito=true, #0001, Pendiente, plin, total=36', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: pedRow.replace(/\t/g, '|'),
        });
    }

    // #34 Despachar pedido como supervisor
    let despachoRes = null;
    {
        const r = await rpc(supervisor.jwt, 'fn_despachar_pedido', { p_pedido_id: pedidoWeb.pedido_id });
        despachoRes = r.body;
        const estadoPed = psql(`SELECT estado FROM public.pedidos WHERE id = '${pedidoWeb.pedido_id}';`);
        const pass = r.status === 200 && r.body?.exito === true && Boolean(r.body?.venta_id) && r.body?.forma_pago === 'plin' && r.body?.total === 36 && estadoPed === 'Despachado';
        record(34, 'Despachar pedido web como supervisor', 'D. Historial/Delivery', 'HTTP 200, exito=true, estado pedido=Despachado, venta creada', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'EXITO', estadoBD: `pedido.estado=${estadoPed}, venta_id=${r.body?.venta_id}`,
        });
    }

    // #35 Confirmar que metodo de pago del pedido se conserva en ventas
    {
        const row = despachoRes?.venta_id ? getSaleRow(despachoRes.venta_id) : null;
        const pass = Boolean(row) && row.pedido_origen !== null && row.pedOrig === pedidoWeb.pedido_id && row.origen === 'Delivery / Pedido' && row.formaPago === 'plin' && row.total === 36 && row.detCount === 1 && row.detSum === 36;
        record(35, 'Metodo de pago del pedido web conservado en public.ventas', 'D. Historial/Delivery', 'ventas.forma_pago=plin, pedido_origen=pedido_id, origen=Delivery / Pedido, total=36', JSON.stringify(row), pass, {
            http: '-', pgCode: '-', clasificacion: 'EXITO', estadoBD: row ? `fp=${row.formaPago}, origen=${row.origen}, det=${row.detCount}, sum=${row.detSum}` : 'sin fila',
        });
    }

    // #36 Intentar despachar nuevamente el mismo pedido (sin duplicacion)
    {
        const before = getCounts();
        const r = await rpc(supervisor.jwt, 'fn_despachar_pedido', { p_pedido_id: pedidoWeb.pedido_id });
        const after = getCounts();
        const ventasForPedido = Number(psql(`SELECT COUNT(*) FROM public.ventas WHERE pedido_origen = '${pedidoWeb.pedido_id}';`));
        const pass = r.status === 200 && r.body?.error === 'El pedido ya fue procesado: estado actual Despachado' && after.ventas === before.ventas && ventasForPedido === 1;
        record(36, 'Reintento de despacho del mismo pedido (sin duplicacion)', 'D. Historial/Delivery', 'HTTP 200 error ya fue procesado, exactamente 1 venta para el pedido', JSON.stringify(r.body), pass, {
            http: r.status, pgCode: r.pgCode, clasificacion: 'CONFLICTO_IDEMPOTENCIA', estadoBD: `ventas_por_pedido=${ventasForPedido} (sin duplicado)`,
        });
    }

    // ==================== E. INTEGRIDAD Y REGRESION ====================

    // #37 Confirmar ausencia de ventas parciales ante errores
    {
        const pass = !partialErrorDetected;
        record(37, 'Ausencia de ventas parciales ante todos los errores', 'E. Integridad', '0 filas insertadas en todos los escenarios de error/rechazo', `efecto_parcial_detectado=${partialErrorDetected}`, pass, {
            http: '-', pgCode: '-', clasificacion: 'EXITO', estadoBD: 'Verificado antes/despues de cada caso de error',
        });
    }

    // #38 Confirmar ausencia de detalles huerfanos y ventas sin detalle
    {
        const orphanDetails = Number(psql('SELECT COUNT(*) FROM public.detalle_ventas dv LEFT JOIN public.ventas v ON v.id = dv.venta_id WHERE v.id IS NULL;'));
        const salesWithoutDetails = Number(psql('SELECT COUNT(*) FROM public.ventas v LEFT JOIN public.detalle_ventas dv ON dv.venta_id = v.id WHERE dv.id IS NULL;'));
        const pass = orphanDetails === 0 && salesWithoutDetails === 0;
        record(38, 'Ausencia de detalles huerfanos y ventas sin detalle', 'E. Integridad', 'detalles_huerfanos=0 y ventas_sin_detalle=0', `detalles_huerfanos=${orphanDetails}, ventas_sin_detalle=${salesWithoutDetails}`, pass, {
            http: '-', pgCode: '-', clasificacion: 'EXITO', estadoBD: `huerfanos=${orphanDetails}, sin_detalle=${salesWithoutDetails}`,
        });
    }

    // #39 Verificar que todos los totales coinciden con suma de detalles
    {
        const mismatches = Number(psql(`
            SELECT COUNT(*) FROM (
                SELECT v.id, v.total, COALESCE(SUM(dv.subtotal), 0) AS suma
                FROM public.ventas v
                LEFT JOIN public.detalle_ventas dv ON dv.venta_id = v.id
                GROUP BY v.id, v.total
                HAVING v.total <> COALESCE(SUM(dv.subtotal), 0)
            ) sub;
        `));
        const totalsSummary = psql('SELECT COUNT(*), COALESCE(SUM(total), 0) FROM public.ventas;');
        const pass = mismatches === 0;
        record(39, 'Totales de todas las ventas coinciden con SUM(detalle_ventas.subtotal)', 'E. Integridad', '0 discrepancias en public.ventas vs detalle_ventas', `discrepancias=${mismatches}, resumen=[${totalsSummary.replace(/\t/g, '|')}]`, pass, {
            http: '-', pgCode: '-', clasificacion: 'EXITO', estadoBD: `0 discrepancias en ${totalsSummary.split('\t')[0]} ventas (total S/ ${totalsSummary.split('\t')[1]})`,
        });
    }

    // #40 Re-ejecucion idempotente de migracion 08 (sin sobrecargas ni cambios de permisos)
    {
        const sql08 = fs.readFileSync(MIGRATION_08_PATH, 'utf8');
        psql(sql08);
        const procInfo = psql(`
            SELECT COUNT(*),
                   BOOL_AND(p.prosecdef),
                   STRING_AGG(p.oid::regprocedure::text, ';'),
                   BOOL_AND(has_function_privilege('anon', p.oid, 'EXECUTE')),
                   BOOL_AND(has_function_privilege('authenticated', p.oid, 'EXECUTE')),
                   BOOL_AND(has_function_privilege('service_role', p.oid, 'EXECUTE')),
                   BOOL_AND(has_function_privilege('postgres', p.oid, 'EXECUTE'))
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname = 'fn_registrar_venta_pos';
        `);
        const [cntStr, secDef, sigs, anonEx, authEx, svcEx, pgEx] = procInfo.split('\t');
        const postTest = await rpc(cajero1.jwt, 'fn_registrar_venta_pos', {
            p_origen: 'Para Llevar',
            p_items: [{ producto_id: pEmoliente.id, cantidad: 1 }],
            p_clave_idempotencia: 'f2-t40-post-rerun',
            p_forma_pago: 'efectivo',
        });
        const pass = Number(cntStr) === 1 && secDef === 't' && sigs === 'fn_registrar_venta_pos(text,jsonb,text,text)' && anonEx === 'f' && authEx === 't' && svcEx === 't' && pgEx === 't' && postTest.body?.exito === true && postTest.body?.total === 4;
        record(40, 'Re-ejecucion idempotente de migracion 08 (sin sobrecargas/permisos intactos)', 'E. Integridad', '1 sola firma, sec_def=t, anon=f, auth=t, svc=t, postgres=t, venta posterior OK', `overloads=${cntStr}, firma=${sigs}, anon=${anonEx}, auth=${authEx}, svc=${svcEx}, pg=${pgEx}, venta_post=${JSON.stringify(postTest.body)}`, pass, {
            http: postTest.status, pgCode: postTest.pgCode, clasificacion: 'EXITO', estadoBD: `1 firma exacta, permisos intactos`,
        });
    }

    // ==================== SECCION 7: OBSERVACIONES ADICIONALES EN PEDIDOS Y DETALLE_PEDIDOS ====================
    {
        const beforeSec = getCounts();
        const checks = [
            ['cajero1', 'POST pedidos', await rest(cajero1.jwt, 'POST', 'pedidos', { numero_pedido: '#9991', cliente_nombre: 'Test', cliente_telefono: '999999999', cliente_distrito: 'Lima', cliente_direccion: 'Dir', forma_pago: 'efectivo', total: 10 })],
            ['admin', 'POST pedidos', await rest(admin.jwt, 'POST', 'pedidos', { numero_pedido: '#9992', cliente_nombre: 'Test', cliente_telefono: '999999999', cliente_distrito: 'Lima', cliente_direccion: 'Dir', forma_pago: 'efectivo', total: 10 })],
            ['supervisor', 'PATCH pedidos', await rest(supervisor.jwt, 'PATCH', `pedidos?id=eq.${pedidoWeb.pedido_id}`, { estado: 'Pendiente' })],
            ['admin', 'DELETE pedidos', await rest(admin.jwt, 'DELETE', `pedidos?id=eq.${pedidoWeb.pedido_id}`, null, { Prefer: 'return=representation' })],
            ['cajero1', 'POST detalle_pedidos', await rest(cajero1.jwt, 'POST', 'detalle_pedidos', { pedido_id: pedidoWeb.pedido_id, nombre_producto: 'FAKE', cantidad: 1, precio_unitario: 1, subtotal: 1 })],
            ['admin', 'PATCH detalle_pedidos', await rest(admin.jwt, 'PATCH', `detalle_pedidos?pedido_id=eq.${pedidoWeb.pedido_id}`, { cantidad: 99 }, { Prefer: 'return=representation' })],
            ['admin', 'DELETE detalle_pedidos', await rest(admin.jwt, 'DELETE', `detalle_pedidos?pedido_id=eq.${pedidoWeb.pedido_id}`, null, { Prefer: 'return=representation' })],
        ];
        const afterSec = getCounts();
        const pedEstadoFinal = psql(`SELECT estado, total FROM public.pedidos WHERE id = '${pedidoWeb.pedido_id}';`);
        for (const [actor, op, res] of checks) {
            securityObservations.push({ actor, op, http: res.status, pgCode: res.pgCode ?? '-', body: res.body });
        }
        securityObservations.push({
            integridad: {
                pedidosAntes: beforeSec.pedidos,
                pedidosDespues: afterSec.pedidos,
                detallePedidosAntes: beforeSec.detallePedidos,
                detallePedidosDespues: afterSec.detallePedidos,
                pedidoWebIntacto: pedEstadoFinal,
            },
        });
    }

    const finalCounts = getCounts();
    const totalPass = results.filter((r) => r.status === 'PASS').length;
    const totalFail = results.filter((r) => r.status === 'FAIL').length;

    const summaryObj = {
        totalTests: results.length,
        totalPass,
        totalFail,
        finalCounts,
        results,
        concurrencyEvidence,
        securityObservations,
    };

    const outPath = resolveResultsPath('pos-rpc-y-rls-40.results.json');
    fs.writeFileSync(outPath, JSON.stringify(summaryObj, null, 2), 'utf8');
    console.log(`\n=== RESUMEN FINAL: ${totalPass}/${results.length} PASS, ${totalFail} FAIL ===`);
    console.log('Conteos finales BD:', JSON.stringify(finalCounts));
    console.log('Observaciones seguridad pedidos/detalle_pedidos:', JSON.stringify(securityObservations));

    if (totalFail > 0) process.exit(2);
}

main().catch((err) => {
    console.error('FATAL:', err);
    process.exit(1);
});
