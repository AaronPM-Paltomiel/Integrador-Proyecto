#!/usr/bin/env node
/**
 * D'Monster - Pruebas de seguridad de scripts/prepare-supabase-workdir.mjs (20 + 1 escenarios)
 *
 * Tipo: SEGURIDAD_SCRIPT (no destructiva, ejecuta exclusivamente en os.tmpdir() con archivos ficticios).
 * No requiere Docker ni Supabase local activo y nunca accede a red ni a produccion.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT, resolveResultsPath } from '../_lib/entorno-pruebas.mjs';

const SCRIPT_PATH = path.join(PROJECT_ROOT, 'scripts', 'prepare-supabase-workdir.mjs');
const mod = await import(pathToFileURL(SCRIPT_PATH).href);
const {
    syncWorkdir,
    auditWorkdirForAdoption,
    adoptWorkdir,
    sha256File,
    MARKER_FILENAME,
    MANIFEST_FILENAME,
    SYNC_JOURNAL_FILENAME,
} = mod;

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dmonster-workdir-sec-'));
const RESULTS = [];

function createDummyRepo(baseDir, name = 'dummy-repo') {
    const repoDir = path.join(baseDir, name);
    const sbDir = path.join(repoDir, 'supabase');
    const migDir = path.join(sbDir, 'migrations');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(migDir, { recursive: true });

    fs.writeFileSync(
        path.join(sbDir, 'config.toml'),
        'project_id = "dmonster-local-test"\n[api]\nport = 54321\n[db]\nport = 54322\nmajor_version = 17\n',
        'utf8'
    );
    fs.writeFileSync(path.join(sbDir, 'seed.sql'), '-- dummy seed\nSELECT 1;\n', 'utf8');
    fs.writeFileSync(path.join(migDir, '20261029_00_baseline.sql'), 'CREATE TABLE IF NOT EXISTS public.dummy_t0 (id INT);\n', 'utf8');
    fs.writeFileSync(path.join(migDir, '20261030_00_step0.sql'), 'CREATE TABLE IF NOT EXISTS public.dummy_t1 (id INT);\n', 'utf8');
    fs.writeFileSync(path.join(migDir, '20261030_01_step1.sql'), 'CREATE TABLE IF NOT EXISTS public.dummy_t2 (id INT);\n', 'utf8');
    return { repoDir, sbDir, migDir };
}

function snapshotTree(rootDir) {
    const snap = {};
    function walk(dir) {
        const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
            const full = path.join(dir, e.name);
            const rel = path.relative(rootDir, full).replace(/\\/g, '/');
            const st = fs.lstatSync(full);
            if (st.isDirectory()) {
                snap[rel] = { type: 'dir' };
                walk(full);
            } else if (st.isFile()) {
                snap[rel] = { type: 'file', size: st.size, sha256: sha256File(full) };
            } else {
                snap[rel] = { type: 'other', isSymlink: st.isSymbolicLink() };
            }
        }
    }
    walk(rootDir);
    return snap;
}

function runCliSubprocess(args) {
    try {
        const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { ok: true, code: 0, stdout, stderr: '' };
    } catch (err) {
        return {
            ok: false,
            code: err.status ?? 1,
            stdout: String(err.stdout || ''),
            stderr: String(err.stderr || err.message || ''),
        };
    }
}

function record(id, nombre, estado, evidencia) {
    RESULTS.push({ id, tipo: 'SEGURIDAD_SCRIPT', nombre, estado, evidencia });
    console.log(`[${String(id).padStart(2, '0')}] ${estado.padEnd(12)} | ${nombre} :: ${evidencia}`);
}

const mainRepo = createDummyRepo(TEST_ROOT, 'repo-principal');
const initialRepoSnapshot = JSON.stringify(snapshotTree(mainRepo.repoDir));

try {
    // 1. Workdir nuevo y valido
    {
        const wd = path.join(TEST_ROOT, 'wd-01-nuevo');
        const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const hasMarker = fs.existsSync(path.join(wd, MARKER_FILENAME));
        const hasManifest = fs.existsSync(path.join(wd, 'supabase', MANIFEST_FILENAME));
        const migs = fs.existsSync(path.join(wd, 'supabase', 'migrations'))
            ? fs.readdirSync(path.join(wd, 'supabase', 'migrations')).sort()
            : [];
        const ok = r.ok && hasMarker && hasManifest && migs.length === 3 && migs[0] === '2026102900_baseline.sql';
        record(1, 'Workdir nuevo y valido', ok ? 'PASS' : 'FAIL', `exit=${r.code}, marker=${hasMarker}, migs=${migs.length}`);
    }

    // 2. Workdir existente y valido
    {
        const wd = path.join(TEST_ROOT, 'wd-01-nuevo');
        const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const ok = r.ok && r.stdout.includes('sin_cambios=5');
        record(2, 'Workdir existente y valido', ok ? 'PASS' : 'FAIL', `exit=${r.code}, stdout=${r.stdout.split('\n')[2] || r.stdout.trim()}`);
    }

    // 3. Workdir sin marcador
    {
        const wd = path.join(TEST_ROOT, 'wd-03-sin-marcador');
        fs.mkdirSync(path.join(wd, 'supabase'), { recursive: true });
        fs.writeFileSync(path.join(wd, 'archivo-usuario.txt'), 'NO_BORRAR', 'utf8');
        const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const stillExists = fs.readFileSync(path.join(wd, 'archivo-usuario.txt'), 'utf8') === 'NO_BORRAR';
        const noMarkerCreated = !fs.existsSync(path.join(wd, MARKER_FILENAME));
        const ok = !r.ok && r.stderr.includes('BLOQUEO DE PROPIEDAD') && stillExists && noMarkerCreated;
        record(3, 'Workdir sin marcador', ok ? 'PASS' : 'FAIL', `exit=${r.code}, preservado=${stillExists}, sinMarcadorAuto=${noMarkerCreated}`);
    }

    // 4. Marcador corrupto
    {
        const wd = path.join(TEST_ROOT, 'wd-04-marcador-corrupto');
        fs.mkdirSync(wd, { recursive: true });
        fs.writeFileSync(path.join(wd, MARKER_FILENAME), '{"schema":"dmonster-supabase-workdir-marker","version":1,"marker_sha256":"0000"}', 'utf8');
        const r1 = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        fs.writeFileSync(path.join(wd, MARKER_FILENAME), '{json roto', 'utf8');
        const r2 = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const ok = !r1.ok && !r2.ok && r1.stderr.includes('BLOQUEO DE PROPIEDAD') && r2.stderr.includes('BLOQUEO DE PROPIEDAD');
        record(4, 'Marcador corrupto (alterado y JSON invalido)', ok ? 'PASS' : 'FAIL', `exit1=${r1.code}, exit2=${r2.code}`);
    }

    // 5. Destino igual al repositorio
    {
        const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', mainRepo.repoDir]);
        const ok = !r.ok && r.stderr.includes('coincide con el repositorio original');
        record(5, 'Destino igual al repositorio', ok ? 'PASS' : 'FAIL', `exit=${r.code}`);
    }

    // 6. Destino dentro del repositorio
    {
        const inside = path.join(mainRepo.repoDir, 'workdir-interno');
        const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', inside]);
        const ok = !r.ok && r.stderr.includes('ubicado dentro del repositorio original') && !fs.existsSync(inside);
        record(6, 'Destino dentro del repositorio', ok ? 'PASS' : 'FAIL', `exit=${r.code}, creado=${fs.existsSync(inside)}`);
    }

    // 7. Destino ancestro del repositorio
    {
        const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', TEST_ROOT]);
        const ok = !r.ok && r.stderr.includes('ancestro del repositorio original');
        record(7, 'Destino ancestro del repositorio', ok ? 'PASS' : 'FAIL', `exit=${r.code}`);
    }

    // 8. Symlink o junction hacia el repositorio
    {
        const linkPath = path.join(TEST_ROOT, 'wd-08-junction-a-repo');
        const linkKind = process.platform === 'win32' ? 'junction' : 'dir';
        let created = false;
        let createErr = '';
        try {
            fs.symlinkSync(mainRepo.repoDir, linkPath, linkKind);
            created = true;
        } catch (e) {
            createErr = e.message;
        }
        if (!created) {
            record(8, 'Symlink o junction hacia el repositorio', 'NO EJECUTADA', `SO impidio crear enlace (${linkKind}): ${createErr}`);
        } else {
            const rDirect = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', linkPath]);
            const rChild = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', path.join(linkPath, 'sub-wd')]);
            const ok = !rDirect.ok && !rChild.ok &&
                rDirect.stderr.includes('enlace simbolico o junction') &&
                rChild.stderr.includes('enlace simbolico o junction');
            record(8, 'Symlink o junction hacia el repositorio', ok ? 'PASS' : 'FAIL', `tipo=${linkKind}, exitDirect=${rDirect.code}, exitChild=${rChild.code}`);
            fs.rmSync(linkPath, { recursive: false, force: true });
        }
    }

    // 9. Symlink / junction en migrations
    {
        const wd = path.join(TEST_ROOT, 'wd-09-symlink-migrations');
        const rInit = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const targetMigDir = path.join(wd, 'supabase', 'migrations');
        fs.rmSync(targetMigDir, { recursive: true, force: true });
        let created = false;
        let createErr = '';
        try {
            fs.symlinkSync(mainRepo.migDir, targetMigDir, process.platform === 'win32' ? 'junction' : 'dir');
            created = true;
        } catch (e) {
            createErr = e.message;
        }
        if (!created) {
            record(9, 'Symlink en migrations', 'NO EJECUTADA', `SO impidio crear enlace en migrations: ${createErr}`);
        } else {
            const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
            const ok = rInit.ok && !r.ok && (r.stderr.includes('symlink') || r.stderr.includes('enlace simbolico'));
            record(9, 'Symlink en migrations', ok ? 'PASS' : 'FAIL', `exit=${r.code}`);
            fs.rmSync(targetMigDir, { recursive: false, force: true });
        }
    }

    // 10 y 10b. Archivo de destino enlazado (hard link + file symlink)
    {
        const wd = path.join(TEST_ROOT, 'wd-10-hardlink');
        const rInit = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const dstMig = path.join(wd, 'supabase', 'migrations', '2026102900_baseline.sql');
        const srcMig = path.join(mainRepo.migDir, '20261029_00_baseline.sql');
        fs.unlinkSync(dstMig);
        let linked = false;
        let linkErr = '';
        try {
            fs.linkSync(srcMig, dstMig);
            linked = true;
        } catch (e) {
            linkErr = e.message;
        }
        if (!linked) {
            record(10, 'Archivo de destino enlazado (hard link)', 'NO EJECUTADA', `SO/FS impidio crear hard link: ${linkErr}`);
        } else {
            const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
            const ok = rInit.ok && !r.ok && r.stderr.includes('hard link');
            record(10, 'Archivo de destino enlazado (hard link)', ok ? 'PASS' : 'FAIL', `exit=${r.code}`);
            fs.unlinkSync(dstMig);
        }

        const dstSym = path.join(wd, 'supabase', 'migrations', '2026103000_step0.sql');
        const srcSym = path.join(mainRepo.migDir, '20261030_00_step0.sql');
        fs.unlinkSync(dstSym);
        let symCreated = false;
        let symErr = '';
        try {
            fs.symlinkSync(srcSym, dstSym, 'file');
            symCreated = true;
        } catch (e) {
            symErr = `${e.code || 'ERR'}: ${e.message}`;
        }
        if (!symCreated) {
            record('10b', 'Archivo de destino enlazado (file symlink)', 'NO EJECUTADA', `SO sin privilegio de symlink de archivo (${symErr}); cubierto por hard link (#10) y directory junctions (#8 y #9).`);
        } else {
            const rSym = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
            const okSym = !rSym.ok && (rSym.stderr.includes('enlace simbolico') || rSym.stderr.includes('symlink'));
            record('10b', 'Archivo de destino enlazado (file symlink)', okSym ? 'PASS' : 'FAIL', `exit=${rSym.code}`);
            fs.unlinkSync(dstSym);
        }
    }

    // 11. Archivo SQL ajeno al manifiesto
    {
        const wd = path.join(TEST_ROOT, 'wd-11-sql-ajeno');
        const rInit = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const foreignSql = path.join(wd, 'supabase', 'migrations', '2026129999_migracion_manual_ajena.sql');
        fs.writeFileSync(foreignSql, '-- archivo ajeno que nunca debe borrarse\nSELECT 42;\n', 'utf8');
        const r = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const preserved = fs.existsSync(foreignSql) && fs.readFileSync(foreignSql, 'utf8').includes('SELECT 42;');
        const ok = rInit.ok && !r.ok && r.stderr.includes('Archivo SQL ajeno al manifiesto') && preserved;
        record(11, 'Archivo SQL ajeno al manifiesto', ok ? 'PASS' : 'FAIL', `exit=${r.code}, preservado=${preserved}`);
    }

    // 12. Metadatos de enlace remoto (.temp)
    {
        const wd = path.join(TEST_ROOT, 'wd-12-remoto-temp');
        const rInit = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const tempDir = path.join(wd, 'supabase', '.temp');
        fs.mkdirSync(tempDir, { recursive: true });
        fs.writeFileSync(path.join(tempDir, 'linked-project.json'), '{"ref":"ficticioref1234567890"}', 'utf8');
        const r1 = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        fs.unlinkSync(path.join(tempDir, 'linked-project.json'));
        fs.writeFileSync(path.join(tempDir, 'cli-latest'), 'https://ficticioref1234567890.supabase.co\n', 'utf8');
        const r2 = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const ok = rInit.ok && !r1.ok && !r2.ok && r1.stderr.includes('BLOQUEO DE AISLAMIENTO') && r2.stderr.includes('BLOQUEO DE AISLAMIENTO');
        record(12, 'Metadatos de enlace remoto (.temp)', ok ? 'PASS' : 'FAIL', `exitLinked=${r1.code}, exitUrlInTemp=${r2.code}`);
    }

    // 13. Configuracion remota inesperada (.env y config.toml con URL ficticia *.supabase.co)
    {
        const wd = path.join(TEST_ROOT, 'wd-13-config-remota');
        const rInit = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const envFile = path.join(wd, '.env');
        fs.writeFileSync(envFile, 'SUPABASE_URL=https://ejemplo-remoto-ficticio.supabase.co\n', 'utf8');
        const rEnv = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        fs.unlinkSync(envFile);
        fs.appendFileSync(path.join(wd, 'supabase', 'config.toml'), '\n[auth]\nsite_url = "https://ejemplo-remoto-ficticio.supabase.co"\n', 'utf8');
        const rCfg = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const ok = rInit.ok && !rEnv.ok && !rCfg.ok && rEnv.stderr.includes('BLOQUEO DE CONFIGURACION REMOTA') && rCfg.stderr.includes('BLOQUEO DE CONFIGURACION REMOTA');
        record(13, 'Configuracion remota inesperada (.env y config.toml)', ok ? 'PASS' : 'FAIL', `exitEnv=${rEnv.code}, exitCfg=${rCfg.code}`);
    }

    // 14. Colision de versiones
    {
        const colRepo = createDummyRepo(TEST_ROOT, 'repo-colision');
        fs.writeFileSync(path.join(colRepo.migDir, '2026103001_colision_directa.sql'), 'SELECT 99;\n', 'utf8');
        const wd = path.join(TEST_ROOT, 'wd-14-colision');
        const r = runCliSubprocess(['--source', colRepo.sbDir, '--workdir', wd]);
        const ok = !r.ok && r.stderr.includes('COLISION DE VERSION DETECTADA') && !fs.existsSync(wd);
        record(14, 'Colision de versiones', ok ? 'PASS' : 'FAIL', `exit=${r.code}, wdCreado=${fs.existsSync(wd)}`);
    }

    // 15. Fallo de verificacion SHA-256
    {
        const shaRepo = createDummyRepo(TEST_ROOT, 'repo-sha-fail');
        const wd15 = path.join(TEST_ROOT, 'wd-15-real');
        syncWorkdir({ sourceDir: shaRepo.sbDir, workdirRoot: wd15 });
        const dstTarget = path.join(wd15, 'supabase', 'migrations', '2026103001_step1.sql');
        const beforeHash = sha256File(dstTarget);
        fs.writeFileSync(path.join(shaRepo.migDir, '20261030_01_step1.sql'), 'CREATE TABLE public.dummy_t2_v2 (id INT);\n', 'utf8');

        let caughtErr = '';
        try {
            syncWorkdir(
                { sourceDir: shaRepo.sbDir, workdirRoot: wd15 },
                {
                    copyFileSync(src, dst) {
                        fs.copyFileSync(src, dst);
                        if (src.endsWith('20261030_01_step1.sql')) {
                            fs.appendFileSync(dst, '-- CORRUPTED BYTE\n', 'utf8');
                        }
                    },
                }
            );
        } catch (e) {
            caughtErr = e.message;
        }
        const afterHash = sha256File(dstTarget);
        const noLeftoverTmp = !fs.readdirSync(path.join(wd15, 'supabase', 'migrations')).some((f) => f.includes('.dmonster-tmp-'));
        const ok = caughtErr.includes('Integridad SHA-256 fallida') && beforeHash === afterHash && noLeftoverTmp;
        record(15, 'Fallo de verificacion SHA-256', ok ? 'PASS' : 'FAIL', `destinoIntacto=${beforeHash === afterHash}, tmpLimpio=${noLeftoverTmp}`);
    }

    // 16. Interrupcion durante sincronizacion y recuperacion segura
    {
        const wd = path.join(TEST_ROOT, 'wd-16-interrupcion');
        let crashedMsg = '';
        try {
            syncWorkdir(
                { sourceDir: mainRepo.sbDir, workdirRoot: wd },
                {
                    onAfterStageFile({ stagedCount }) {
                        if (stagedCount === 3) throw new Error('SIMULATED_CRASH_MID_SYNC');
                    },
                }
            );
        } catch (e) {
            crashedMsg = e.message;
        }

        const journalExistsAfterCrash = fs.existsSync(path.join(wd, 'supabase', SYNC_JOURNAL_FILENAME));
        const tmpFilesAfterCrash = [
            ...fs.readdirSync(path.join(wd, 'supabase')).filter((f) => f.includes('.dmonster-tmp-')),
            ...fs.readdirSync(path.join(wd, 'supabase', 'migrations')).filter((f) => f.includes('.dmonster-tmp-')),
        ];
        const resRec = syncWorkdir({ sourceDir: mainRepo.sbDir, workdirRoot: wd });
        const journalCleaned = !fs.existsSync(path.join(wd, 'supabase', SYNC_JOURNAL_FILENAME));
        const tmpFilesAfterRec = [
            ...fs.readdirSync(path.join(wd, 'supabase')).filter((f) => f.includes('.dmonster-tmp-')),
            ...fs.readdirSync(path.join(wd, 'supabase', 'migrations')).filter((f) => f.includes('.dmonster-tmp-')),
        ];
        const ok = crashedMsg === 'SIMULATED_CRASH_MID_SYNC' && journalExistsAfterCrash && tmpFilesAfterCrash.length >= 1 && resRec.recoveredFromInterruption === true && journalCleaned && tmpFilesAfterRec.length === 0 && resRec.mapping.length === 3;
        record(16, 'Interrupcion durante sincronizacion y recuperacion segura', ok ? 'PASS' : 'FAIL', `recuperado=${resRec.recoveredFromInterruption}, journalLimpio=${journalCleaned}, tmpsFinal=${tmpFilesAfterRec.length}`);
    }

    // 17. Reejecucion idempotente
    {
        const wd = path.join(TEST_ROOT, 'wd-17-idempotente');
        const r1 = syncWorkdir({ sourceDir: mainRepo.sbDir, workdirRoot: wd });
        const snap1 = snapshotTree(path.join(wd, 'supabase', 'migrations'));
        const r2 = syncWorkdir({ sourceDir: mainRepo.sbDir, workdirRoot: wd });
        const snap2 = snapshotTree(path.join(wd, 'supabase', 'migrations'));
        const ok = r1.plan.creates.length === 5 && r2.plan.creates.length === 0 && r2.plan.updates.length === 0 && r2.plan.deletes.length === 0 && r2.plan.unchanged.length === 5 && JSON.stringify(snap1) === JSON.stringify(snap2);
        record(17, 'Reejecucion idempotente', ok ? 'PASS' : 'FAIL', `run1Creates=${r1.plan.creates.length}, run2Unchanged=${r2.plan.unchanged.length}`);
    }

    // 18. Archivos originales intactos
    {
        const finalRepoSnapshot = JSON.stringify(snapshotTree(mainRepo.repoDir));
        const ok = initialRepoSnapshot === finalRepoSnapshot;
        record(18, 'Verificacion de que los archivos originales permanecen intactos', ok ? 'PASS' : 'FAIL', `snapshotIdentico=${ok}`);
    }

    // 19. Auditoria (--audit-only) y adopcion (--adopt) validas
    {
        const wd = path.join(TEST_ROOT, 'wd-19-legacy-adopt');
        syncWorkdir({ sourceDir: mainRepo.sbDir, workdirRoot: wd });
        fs.unlinkSync(path.join(wd, MARKER_FILENAME));
        fs.mkdirSync(path.join(wd, 'supabase', '.branches'), { recursive: true });
        fs.writeFileSync(path.join(wd, 'supabase', '.branches', '_current_branch'), 'main', 'utf8');
        fs.mkdirSync(path.join(wd, 'supabase', '.temp'), { recursive: true });
        fs.writeFileSync(path.join(wd, 'supabase', '.temp', 'cli-latest'), '3.4.0\n', 'utf8');

        const beforeSnap = JSON.stringify(snapshotTree(path.join(wd, 'supabase')));
        const rReject = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const audit = auditWorkdirForAdoption({ sourceDir: mainRepo.sbDir, workdirRoot: wd });
        const markerAfterAudit = fs.existsSync(path.join(wd, MARKER_FILENAME));
        const adoptRes = adoptWorkdir({ sourceDir: mainRepo.sbDir, workdirRoot: wd });
        const afterSnap = JSON.stringify(snapshotTree(path.join(wd, 'supabase')));
        const rSync = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd]);
        const ok = !rReject.ok && audit.elegible && !markerAfterAudit && adoptRes.adoptado && beforeSnap === afterSnap && rSync.ok;
        record(19, 'Auditoria (--audit-only) y adopcion segura (--adopt) sin borrar archivos', ok ? 'PASS' : 'FAIL', `rechazoNormal=${!rReject.ok}, adoptado=${adoptRes.adoptado}, intacto=${beforeSnap === afterSnap}`);
    }

    // 20. Adopcion rechaza directorio con archivos no verificados
    {
        const wd = path.join(TEST_ROOT, 'wd-20-adopt-reject');
        syncWorkdir({ sourceDir: mainRepo.sbDir, workdirRoot: wd });
        fs.unlinkSync(path.join(wd, MARKER_FILENAME));
        fs.writeFileSync(path.join(wd, 'notas_personales.txt'), 'importante', 'utf8');
        const rAudit = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd, '--audit-only']);
        const rAdopt = runCliSubprocess(['--source', mainRepo.sbDir, '--workdir', wd, '--adopt']);
        const noMarker = !fs.existsSync(path.join(wd, MARKER_FILENAME));
        const preserved = fs.readFileSync(path.join(wd, 'notas_personales.txt'), 'utf8') === 'importante';
        const ok = !rAudit.ok && !rAdopt.ok && noMarker && preserved;
        record(20, 'Adopcion rechaza directorio con archivos no verificados', ok ? 'PASS' : 'FAIL', `auditCode=${rAudit.code}, adoptCode=${rAdopt.code}, preservado=${preserved}`);
    }
} finally {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
}

const outPath = resolveResultsPath('prepare-supabase-workdir-21.results.json');
fs.writeFileSync(outPath, JSON.stringify({
    ejecutado_en: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    total: RESULTS.length,
    pass: RESULTS.filter((r) => r.estado === 'PASS').length,
    fail: RESULTS.filter((r) => r.estado === 'FAIL').length,
    no_ejecutada: RESULTS.filter((r) => r.estado === 'NO EJECUTADA').length,
    resultados: RESULTS,
}, null, 2));

console.log(`\nRESUMEN WORKDIR: ${RESULTS.filter((r) => r.estado === 'PASS').length}/${RESULTS.length} PASS, ${RESULTS.filter((r) => r.estado === 'FAIL').length} FAIL, ${RESULTS.filter((r) => r.estado === 'NO EJECUTADA').length} NO EJECUTADA`);
if (RESULTS.some((r) => r.estado === 'FAIL')) process.exit(1);
