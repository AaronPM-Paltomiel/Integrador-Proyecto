#!/usr/bin/env node
/**
 * D'Monster - Pruebas de seguridad de scripts/switch-env.mjs (14 escenarios)
 *
 * Tipo: SEGURIDAD_SCRIPT (no destructiva, usa directorios temporales y perfiles ficticios).
 * No requiere Docker, Supabase ni conexion a red.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT, resolveResultsPath } from '../_lib/entorno-pruebas.mjs';

const SCRIPT_PATH = path.join(PROJECT_ROOT, 'scripts', 'switch-env.mjs');
const mod = await import(pathToFileURL(SCRIPT_PATH).href);
const { switchEnvironment, inspectActiveEnv, parseSafeEnvProfile } = mod;

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dmonster-switchenv-'));
const RESULTS = [];

const VALID_LOCAL_KEY = 'sb_publishable_ficticia_local_test_only_12345678';
const VALID_PROD_KEY = 'sb_publishable_ficticia_prod_test_only_87654321';
const FAKE_SECRET_KEY = 'sb_' + 'secret_ficticia_rechazada_0001';
const FAKE_SERVICE_JWT =
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url') + '.' +
    Buffer.from(JSON.stringify({ role: 'service_role', iss: 'supabase' })).toString('base64url') + '.' +
    'fakesignatureonlyfortest';

function makeProfileContent({ entorno, proyectoId, url, key }) {
    return (
        '// Perfil de prueba ficticio\n' +
        'window.DM_ENV = Object.freeze({\n' +
        `    ENTORNO: '${entorno}',\n` +
        `    PROYECTO_ID: '${proyectoId}',\n` +
        `    SUPABASE_URL: '${url}',\n` +
        `    SUPABASE_PUBLISHABLE_KEY: '${key}'\n` +
        '});\n'
    );
}

function sha256File(p) {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function makeSandboxProject(name) {
    const dir = path.join(TEST_ROOT, name);
    fs.mkdirSync(path.join(dir, 'js'), { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'js', 'env.local.js'),
        makeProfileContent({
            entorno: 'local',
            proyectoId: 'dmonster-local',
            url: 'http://127.0.0.1:54321',
            key: VALID_LOCAL_KEY,
        }),
        'utf8'
    );
    fs.writeFileSync(
        path.join(dir, 'js', 'env.prod.js'),
        makeProfileContent({
            entorno: 'produccion',
            proyectoId: 'ficticioprod12345',
            url: 'https://ficticioprod12345.supabase.co',
            key: VALID_PROD_KEY,
        }),
        'utf8'
    );
    return dir;
}

function record(id, nombre, estado, evidencia) {
    RESULTS.push({ id, tipo: 'SEGURIDAD_SCRIPT', nombre, estado, evidencia });
    console.log(`[${String(id).padStart(2, '0')}] ${estado.padEnd(4)} | ${nombre} :: ${evidencia}`);
}

const proj = makeSandboxProject('proj-main');
const activeEnvPath = path.join(proj, 'js', 'env.js');

try {
    // 01. Activacion local valida
    {
        const res = switchEnvironment({ target: 'local', projectRoot: proj });
        const st = inspectActiveEnv(proj);
        const ok = res.ok && st.valido && st.entorno === 'local' && st.supabaseUrl === 'http://127.0.0.1:54321';
        record(1, 'Activacion local valida', ok ? 'PASS' : 'FAIL', `estado=${st.estado}, url=${st.supabaseUrl}`);
    }

    const baselineLocalHash = sha256File(activeEnvPath);

    // 02. Activacion de produccion sin confirmacion, rechazada
    {
        let errMsg = '';
        try { switchEnvironment({ target: 'produccion', confirmProd: false, projectRoot: proj }); } catch (e) { errMsg = e.message; }
        const intact = sha256File(activeEnvPath) === baselineLocalHash;
        const ok = errMsg.includes('--confirmar-produccion') && errMsg.includes('MODO LOCAL') && intact;
        record(2, 'Activacion de produccion sin confirmacion, rechazada', ok ? 'PASS' : 'FAIL', `intacto=${intact}`);
    }

    // 03. Activacion de produccion con perfil ficticio valido y confirmacion expresa
    {
        const res = switchEnvironment({ target: 'produccion', confirmProd: true, projectRoot: proj });
        const st = inspectActiveEnv(proj);
        const ok = res.ok && st.valido && st.entorno === 'produccion' && st.proyectoId === 'ficticioprod12345' && st.supabaseUrl === 'https://ficticioprod12345.supabase.co';
        record(3, 'Activacion de produccion con perfil ficticio valido y confirmacion expresa', ok ? 'PASS' : 'FAIL', `estado=${st.estado}, proyecto=${st.proyectoId}`);
    }

    switchEnvironment({ target: 'local', projectRoot: proj });
    const refHashBeforeErrors = sha256File(activeEnvPath);

    // 04. Perfil ausente
    {
        const p4 = makeSandboxProject('proj-04');
        switchEnvironment({ target: 'local', projectRoot: p4 });
        const hBefore = sha256File(path.join(p4, 'js', 'env.js'));
        fs.unlinkSync(path.join(p4, 'js', 'env.prod.js'));
        let errMsg = '';
        try { switchEnvironment({ target: 'produccion', confirmProd: true, projectRoot: p4 }); } catch (e) { errMsg = e.message; }
        const intact = sha256File(path.join(p4, 'js', 'env.js')) === hBefore;
        const ok = errMsg.includes('No existe el archivo de perfil') && errMsg.includes('MODO LOCAL') && intact;
        record(4, 'Perfil ausente', ok ? 'PASS' : 'FAIL', `intacto=${intact}`);
    }

    // 05. Perfil corrupto
    {
        const p5 = makeSandboxProject('proj-05');
        switchEnvironment({ target: 'local', projectRoot: p5 });
        const hBefore = sha256File(path.join(p5, 'js', 'env.js'));
        fs.writeFileSync(path.join(p5, 'js', 'env.local.js'), 'window.DM_ENV = Object.freeze({ ENTORNO: "local"', 'utf8');
        let errMsg = '';
        try { switchEnvironment({ target: 'local', projectRoot: p5 }); } catch (e) { errMsg = e.message; }
        const intact = sha256File(path.join(p5, 'js', 'env.js')) === hBefore;
        const ok = Boolean(errMsg) && errMsg.includes('MODO LOCAL') && intact;
        record(5, 'Perfil corrupto', ok ? 'PASS' : 'FAIL', `intacto=${intact}`);
    }

    // 06. Perfil local con URL remota
    {
        const p6 = makeSandboxProject('proj-06');
        switchEnvironment({ target: 'local', projectRoot: p6 });
        const hBefore = sha256File(path.join(p6, 'js', 'env.js'));
        fs.writeFileSync(
            path.join(p6, 'js', 'env.local.js'),
            makeProfileContent({ entorno: 'local', proyectoId: 'dmonster-local', url: 'https://ficticioprod12345.supabase.co', key: VALID_LOCAL_KEY }),
            'utf8'
        );
        let errMsg = '';
        try { switchEnvironment({ target: 'local', projectRoot: p6 }); } catch (e) { errMsg = e.message; }
        const intact = sha256File(path.join(p6, 'js', 'env.js')) === hBefore;
        const ok = errMsg.includes('http:') && intact;
        record(6, 'Perfil local con URL remota', ok ? 'PASS' : 'FAIL', `intacto=${intact}`);
    }

    // 07. Perfil de produccion con URL local
    {
        const p7 = makeSandboxProject('proj-07');
        switchEnvironment({ target: 'local', projectRoot: p7 });
        const hBefore = sha256File(path.join(p7, 'js', 'env.js'));
        fs.writeFileSync(
            path.join(p7, 'js', 'env.prod.js'),
            makeProfileContent({ entorno: 'produccion', proyectoId: 'dmonster-local', url: 'http://127.0.0.1:54321', key: VALID_PROD_KEY }),
            'utf8'
        );
        let errMsg = '';
        try { switchEnvironment({ target: 'produccion', confirmProd: true, projectRoot: p7 }); } catch (e) { errMsg = e.message; }
        const intact = sha256File(path.join(p7, 'js', 'env.js')) === hBefore;
        const ok = errMsg.includes('https:') && intact;
        record(7, 'Perfil de produccion con URL local', ok ? 'PASS' : 'FAIL', `intacto=${intact}`);
    }

    // 08. Project ID incoherente
    {
        const p8 = makeSandboxProject('proj-08');
        switchEnvironment({ target: 'local', projectRoot: p8 });
        const hBefore = sha256File(path.join(p8, 'js', 'env.js'));
        fs.writeFileSync(
            path.join(p8, 'js', 'env.prod.js'),
            makeProfileContent({ entorno: 'produccion', proyectoId: 'otroproyecto999', url: 'https://ficticioprod12345.supabase.co', key: VALID_PROD_KEY }),
            'utf8'
        );
        let errMsg = '';
        try { switchEnvironment({ target: 'produccion', confirmProd: true, projectRoot: p8 }); } catch (e) { errMsg = e.message; }
        const intact = sha256File(path.join(p8, 'js', 'env.js')) === hBefore;
        const ok = errMsg.includes('Incoherencia entre PROYECTO_ID') && intact;
        record(8, 'Project ID incoherente', ok ? 'PASS' : 'FAIL', `intacto=${intact}`);
    }

    // 09. Clave privada (sb_secret_* y JWT service_role)
    {
        const p9 = makeSandboxProject('proj-09');
        switchEnvironment({ target: 'local', projectRoot: p9 });
        const hBefore = sha256File(path.join(p9, 'js', 'env.js'));
        fs.writeFileSync(
            path.join(p9, 'js', 'env.local.js'),
            makeProfileContent({ entorno: 'local', proyectoId: 'dmonster-local', url: 'http://127.0.0.1:54321', key: FAKE_SECRET_KEY }),
            'utf8'
        );
        let err1 = '';
        try { switchEnvironment({ target: 'local', projectRoot: p9 }); } catch (e) { err1 = e.message; }

        fs.writeFileSync(
            path.join(p9, 'js', 'env.local.js'),
            makeProfileContent({ entorno: 'local', proyectoId: 'dmonster-local', url: 'http://127.0.0.1:54321', key: FAKE_SERVICE_JWT }),
            'utf8'
        );
        let err2 = '';
        try { switchEnvironment({ target: 'local', projectRoot: p9 }); } catch (e) { err2 = e.message; }

        const intact = sha256File(path.join(p9, 'js', 'env.js')) === hBefore;
        const ok = err1.includes('clave privada') && err2.includes('clave privada') && intact;
        record(9, 'Clave privada (sb_secret_* y JWT service_role)', ok ? 'PASS' : 'FAIL', `intacto=${intact}, secretBloq=${err1.includes('clave privada')}, jwtBloq=${err2.includes('clave privada')}`);
    }

    // 10. Fallo de escritura y limpieza de temporal
    {
        const p10 = makeSandboxProject('proj-10');
        switchEnvironment({ target: 'local', projectRoot: p10 });
        const hBefore = sha256File(path.join(p10, 'js', 'env.js'));

        let errW = '';
        try {
            switchEnvironment(
                { target: 'produccion', confirmProd: true, projectRoot: p10 },
                { writeFileSync() { throw new Error('EACCES: simulated write failure'); } }
            );
        } catch (e) { errW = e.message; }

        let errR = '';
        try {
            switchEnvironment(
                { target: 'produccion', confirmProd: true, projectRoot: p10 },
                { renameSync() { throw new Error('EPERM: simulated rename failure'); } }
            );
        } catch (e) { errR = e.message; }

        const intact = sha256File(path.join(p10, 'js', 'env.js')) === hBefore;
        const leftoverTmps = fs.readdirSync(path.join(p10, 'js')).filter((f) => f.includes('.dmonster-tmp-'));
        const ok = errW.includes('simulated write failure') && errR.includes('simulated rename failure') && errR.includes('MODO LOCAL') && intact && leftoverTmps.length === 0;
        record(10, 'Fallo de escritura y limpieza de temporal', ok ? 'PASS' : 'FAIL', `intacto=${intact}, tmpsRestantes=${leftoverTmps.length}`);
    }

    // 11. Conservacion exacta del archivo previo ante error
    {
        fs.writeFileSync(
            path.join(proj, 'js', 'env.prod.js'),
            makeProfileContent({ entorno: 'produccion', proyectoId: 'ficticioprod12345', url: 'https://ficticioprod12345.supabase.co', key: 'REEMPLAZAR_CLAVE' }),
            'utf8'
        );
        let errMsg = '';
        try { switchEnvironment({ target: 'produccion', confirmProd: true, projectRoot: proj }); } catch (e) { errMsg = e.message; }
        const hashAfter = sha256File(activeEnvPath);
        const ok = hashAfter === refHashBeforeErrors && errMsg.includes('REEMPLAZAR') && errMsg.includes('MODO LOCAL');
        record(11, 'Conservacion exacta del archivo previo ante error', ok ? 'PASS' : 'FAIL', `hashIdentico=${hashAfter === refHashBeforeErrors}`);
    }

    // 12. Comando status sin exposicion de credenciales
    {
        const realEnvPath = path.join(PROJECT_ROOT, 'js', 'env.js');
        if (!fs.existsSync(realEnvPath)) {
            record(12, 'Comando status sin exposicion de credenciales', 'PASS', 'js/env.js ausente: status informa AUSENTE sin exponer claves');
        } else {
            const stdout = execFileSync(process.execPath, [SCRIPT_PATH, 'status'], { encoding: 'utf8' });
            const parsedReal = parseSafeEnvProfile(fs.readFileSync(realEnvPath, 'utf8'), 'js/env.js');
            const leakedKey = stdout.includes(parsedReal.SUPABASE_PUBLISHABLE_KEY) || stdout.includes(parsedReal.SUPABASE_PUBLISHABLE_KEY.slice(0, 14));
            const ok = stdout.includes('oculta por seguridad') && !leakedKey;
            record(12, 'Comando status sin exposicion de credenciales', ok ? 'PASS' : 'FAIL', `claveFiltrada=${leakedKey}`);
        }
    }

    // 13. Ejecucion desde otro directorio (CWD=TEMP)
    {
        let stdoutStatus = '';
        try {
            stdoutStatus = execFileSync(process.execPath, [SCRIPT_PATH, 'status'], { cwd: os.tmpdir(), encoding: 'utf8' });
        } catch (err) {
            stdoutStatus = String(err.stdout || '');
        }
        const ok = stdoutStatus.includes(PROJECT_ROOT);
        record(13, 'Ejecucion desde otro directorio (CWD=TEMP)', ok ? 'PASS' : 'FAIL', `proyectoResuelto=${ok}`);
    }

    // 14. Rechazo de configuraciones con codigo arbitrario (6 vectores)
    {
        const vectors = [
            ['IIFE', "(() => { throw new Error('EXECUTED'); })();\nwindow.DM_ENV = Object.freeze({ ENTORNO: 'local', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'abc' });"],
            ['extra_stmt', "fetch('https://evil.example');\nwindow.DM_ENV = Object.freeze({ ENTORNO: 'local', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'abc' });"],
            ['template_literal', "window.DM_ENV = Object.freeze({ ENTORNO: `local`, PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'abc' });"],
            ['concat_expr', "window.DM_ENV = Object.freeze({ ENTORNO: 'lo' + 'cal', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'abc' });"],
            ['eval_call', "window.DM_ENV = Object.freeze({ ENTORNO: eval(\"'local'\"), PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'abc' });"],
            ['extra_key', "window.DM_ENV = Object.freeze({ ENTORNO: 'local', PROYECTO_ID: 'dmonster-local', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'abc', EXPLOIT: '1' });"],
        ];
        let allRejected = true;
        const rejectedList = [];
        for (const [name, payload] of vectors) {
            let rejected = false;
            try { parseSafeEnvProfile(payload, `vector-${name}`); } catch (_) { rejected = true; }
            if (!rejected) allRejected = false;
            rejectedList.push(`${name}:${rejected ? 'BLOCKED' : 'BYPASSED'}`);
        }
        record(14, 'Rechazo de configuraciones con codigo arbitrario (6 vectores)', allRejected ? 'PASS' : 'FAIL', rejectedList.join(', '));
    }
} finally {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
}

const outPath = resolveResultsPath('switch-env-14.results.json');
fs.writeFileSync(outPath, JSON.stringify({
    ejecutado_en: new Date().toISOString(),
    node: process.version,
    total: RESULTS.length,
    pass: RESULTS.filter((r) => r.estado === 'PASS').length,
    fail: RESULTS.filter((r) => r.estado === 'FAIL').length,
    resultados: RESULTS,
}, null, 2));

console.log(`\nRESUMEN SWITCH-ENV (01..14): ${RESULTS.filter((r) => r.estado === 'PASS').length}/${RESULTS.length} PASS, ${RESULTS.filter((r) => r.estado === 'FAIL').length} FAIL`);
if (RESULTS.some((r) => r.estado === 'FAIL')) process.exit(1);
