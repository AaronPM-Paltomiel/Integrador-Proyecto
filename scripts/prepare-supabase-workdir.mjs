#!/usr/bin/env node
/**
 * D'Monster - Preparacion y sincronizacion endurecida y portable de workdir aislado para Supabase local
 *
 * Controles de seguridad implementados (Fase 4 - Etapa 1):
 *   - Resolucion de rutas fisicas mediante fs.realpathSync y validacion de cada ancestro existente.
 *   - Deteccion y rechazo de symlinks, junctions y redirecciones peligrosas en origen y destino.
 *   - Separacion fisica estricta frente al repositorio original (ni igual, ni dentro, ni ancestro, ni raiz).
 *   - Proteccion contra archivos enlazados (symlinks y hard links nlink > 1 / mismo dev+ino que el repositorio).
 *   - Marcador verificable de propiedad (.dmonster-workdir-marker.json) con validacion estructural y SHA-256.
 *   - Rechazo de directorios existentes no vacios sin marcador valido (nunca crea marcador automatico sobre archivos no verificados).
 *   - Procedimiento explicito de auditoria (--audit-only) y adopcion segura (--adopt) sin eliminar datos existentes.
 *   - Planificacion completa de cambios antes de cualquier escritura o eliminacion.
 *   - Proteccion contra eliminacion de archivos .sql ajenos al manifiesto administrado (migrations-mapping.json).
 *   - Deteccion ampliada de metadatos de enlace remoto (.temp/*, .env*, symlinks en .temp) y URLs remotas en config.toml.
 *   - Escritura por staging temporal + verificacion SHA-256 + journal de recuperacion ante interrupciones.
 *
 * Uso:
 *   node scripts/prepare-supabase-workdir.mjs --workdir <ruta_aislada> [--source ./supabase]
 *   node scripts/prepare-supabase-workdir.mjs --workdir <ruta_aislada> --audit-only [--source ./supabase]
 *   node scripts/prepare-supabase-workdir.mjs --workdir <ruta_aislada> --adopt [--source ./supabase]
 *   (tambien admite la variable de entorno SUPABASE_WORKDIR)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..');

export const MARKER_FILENAME = '.dmonster-workdir-marker.json';
export const MANIFEST_FILENAME = 'migrations-mapping.json';
export const SYNC_JOURNAL_FILENAME = '.dmonster-sync-journal.json';
export const TMP_FILE_TAG = '.dmonster-tmp-';

const MARKER_SCHEMA = 'dmonster-supabase-workdir-marker';
const MARKER_VERSION = 1;

const FORBIDDEN_TEMP_FILES = new Set([
    'linked-project.json',
    'project-ref',
    'pooler-url',
    'db-url',
    'remote-config.json',
    'access-token',
    'gotrue-url',
    'supabase-url',
]);

const ALLOWED_TEMP_CACHE_FILES = new Set([
    'cli-latest',
    'gotrue-version',
    'postgres-version',
    'rest-version',
    'storage-version',
    'storage-migration',
]);

const REMOTE_PATTERNS = [
    /\.supabase\.co\b/i,
    /\.supabase\.in\b/i,
    /pooler\.supabase\.com\b/i,
    /\bdb\.[a-z0-9-]+\.supabase\./i,
    /^\s*project_ref\s*=/i,
    /^\s*remote_url\s*=/i,
    /^\s*db_url\s*=\s*["']?postgres(?:ql)?:\/\/(?!.*(?:127\.0\.0\.1|localhost))/i,
];

const ENV_FILE_PATTERN = /^\.env(?:\..+)?$/i;

function normalizeForCompare(p) {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSameOrSubpath(parent, candidate) {
    const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(candidate));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isFilesystemRoot(p) {
    const resolved = path.resolve(p);
    return normalizeForCompare(path.dirname(resolved)) === normalizeForCompare(resolved);
}

export function sha256Buffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath, fsImpl = fs) {
    const content = fsImpl.readFileSync(filePath);
    return sha256Buffer(content);
}

function canonicalJson(val) {
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
    const keys = Object.keys(val).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

function computeMarkerHash(markerBody) {
    const copy = { ...markerBody };
    delete copy.marker_sha256;
    return sha256Buffer(Buffer.from(canonicalJson(copy), 'utf8'));
}

export function buildMarkerObject(workdirCanonicalPath, createdAtIso = null) {
    const now = new Date().toISOString();
    const body = {
        schema: MARKER_SCHEMA,
        version: MARKER_VERSION,
        proyecto: 'dmonster',
        proposito: 'supabase-local-aislado',
        creado_en: createdAtIso || now,
        actualizado_en: now,
        workdir_esperado_nombre: path.basename(workdirCanonicalPath),
    };
    return {
        ...body,
        marker_sha256: computeMarkerHash(body),
    };
}

export function validateMarkerObject(marker, workdirCanonicalPath) {
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
        return { valido: false, motivo: 'El marcador no es un objeto JSON valido.' };
    }
    if (marker.schema !== MARKER_SCHEMA) {
        return { valido: false, motivo: `Esquema de marcador invalido: "${marker.schema}".` };
    }
    if (marker.version !== MARKER_VERSION) {
        return { valido: false, motivo: `Version de marcador no soportada: "${marker.version}".` };
    }
    if (marker.proyecto !== 'dmonster' || marker.proposito !== 'supabase-local-aislado') {
        return { valido: false, motivo: 'Proyecto o proposito del marcador no corresponde a D\'Monster local.' };
    }
    if (
        typeof marker.creado_en !== 'string' ||
        Number.isNaN(Date.parse(marker.creado_en)) ||
        typeof marker.actualizado_en !== 'string' ||
        Number.isNaN(Date.parse(marker.actualizado_en))
    ) {
        return { valido: false, motivo: 'Marcas de tiempo invalidas en el marcador de propiedad.' };
    }
    const expectedName = path.basename(workdirCanonicalPath);
    const actualName = typeof marker.workdir_esperado_nombre === 'string' ? marker.workdir_esperado_nombre : '';
    const nameMatches = process.platform === 'win32'
        ? actualName.toLowerCase() === expectedName.toLowerCase()
        : actualName === expectedName;
    if (!actualName || !nameMatches) {
        return {
            valido: false,
            motivo: `El marcador corresponde a otro directorio ("${actualName}" vs "${expectedName}").`,
        };
    }
    if (typeof marker.marker_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(marker.marker_sha256)) {
        return { valido: false, motivo: 'El marcador carece de hash SHA-256 valido.' };
    }
    const expectedHash = computeMarkerHash(marker);
    if (marker.marker_sha256 !== expectedHash) {
        return { valido: false, motivo: 'Integridad SHA-256 del marcador de propiedad fallida (marcador alterado o corrupto).' };
    }
    return { valido: true };
}

/**
 * Resuelve la ruta fisica canonica usando fs.realpathSync e inspecciona cada
 * ancestro existente para detectar y rechazar symlinks, junctions y redirecciones.
 */
export function resolveAndValidatePhysicalPath(inputPath, label, { allowNonExistentLeaf = true, fsImpl = fs } = {}) {
    if (!inputPath || typeof inputPath !== 'string' || !inputPath.trim()) {
        throw new Error(`Ruta invalida o vacia para ${label}.`);
    }
    if (inputPath.includes('\0')) {
        throw new Error(`BLOQUEO DE SEGURIDAD: Caracter nulo detectado en ruta ${label}.`);
    }

    const resolved = path.resolve(inputPath);
    const parsed = path.parse(resolved);
    const remainder = resolved.slice(parsed.root.length);
    const segments = remainder.split(path.sep).filter(Boolean);

    let current = parsed.root;
    let deepestExisting = parsed.root;
    let existingPrefixCount = 0;

    // Validar la raiz existente
    try {
        fsImpl.lstatSync(current);
    } catch (err) {
        throw new Error(`No se puede acceder a la raiz del sistema de archivos para ${label} ("${current}"): ${err.message}`);
    }

    let missingReached = false;
    for (let i = 0; i < segments.length; i++) {
        current = path.join(current, segments[i]);
        let st = null;
        try {
            st = fsImpl.lstatSync(current);
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                missingReached = true;
                break;
            }
            throw new Error(`Error al inspeccionar ancestro "${current}" (${label}): ${err.message}`);
        }

        if (st.isSymbolicLink()) {
            throw new Error(
                `BLOQUEO DE SEGURIDAD: Se detecto un enlace simbolico o junction en "${current}" (ruta ${label}).`
            );
        }

        // Comprobar redirecciones mediante realpathSync en cada prefijo existente
        let realPrefix;
        try {
            realPrefix = typeof fsImpl.realpathSync.native === 'function'
                ? fsImpl.realpathSync.native(current)
                : fsImpl.realpathSync(current);
        } catch (err) {
            throw new Error(`No se pudo resolver ruta fisica real de "${current}" (${label}): ${err.message}`);
        }

        if (normalizeForCompare(realPrefix) !== normalizeForCompare(current)) {
            throw new Error(
                `BLOQUEO DE SEGURIDAD: Se detecto una redireccion de ruta peligrosa en "${current}" -> "${realPrefix}" (${label}).`
            );
        }

        deepestExisting = realPrefix;
        existingPrefixCount = i + 1;
    }

    if (missingReached && !allowNonExistentLeaf) {
        throw new Error(`No existe la ruta requerida para ${label}: "${resolved}".`);
    }

    const tailSegments = segments.slice(existingPrefixCount);
    const canonicalPath = tailSegments.length > 0
        ? path.join(deepestExisting, ...tailSegments)
        : deepestExisting;

    const exists = !missingReached;
    let stat = null;
    if (exists) {
        stat = fsImpl.lstatSync(canonicalPath, { bigint: true });
    }

    return {
        inputPath,
        resolvedPath: resolved,
        canonicalPath,
        deepestExisting,
        exists,
        stat,
    };
}

function assertNotSymlinkOrHardLink(filePath, sourceIdentitySet, label, fsImpl = fs) {
    let st;
    try {
        st = fsImpl.lstatSync(filePath, { bigint: true });
    } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw new Error(`Error al inspeccionar "${filePath}" (${label}): ${err.message}`);
    }

    if (st.isSymbolicLink()) {
        throw new Error(`BLOQUEO DE SEGURIDAD: Se detecto un enlace simbolico en "${filePath}" (${label}).`);
    }

    if (st.isFile()) {
        if (st.nlink > 1n) {
            throw new Error(
                `BLOQUEO DE SEGURIDAD: Se detecto un hard link (nlink=${st.nlink}) en "${filePath}" (${label}).`
            );
        }
        const identity = `${st.dev}:${st.ino}`;
        if (sourceIdentitySet && sourceIdentitySet.has(identity)) {
            throw new Error(
                `BLOQUEO DE SEGURIDAD: El archivo destino "${filePath}" comparte identidad fisica (dev:ino=${identity}) con el repositorio origen.`
            );
        }
    }
    return st;
}

function findRepositoryRoot(canonicalSourceDir, fsImpl = fs) {
    const parent = path.dirname(canonicalSourceDir);
    let cursor = parent;
    for (let depth = 0; depth < 8; depth++) {
        const gitPath = path.join(cursor, '.git');
        try {
            fsImpl.lstatSync(gitPath);
            return cursor;
        } catch (_) {
            // seguir subiendo
        }
        if (isFilesystemRoot(cursor)) break;
        cursor = path.dirname(cursor);
    }
    return parent;
}

function assertPhysicalSeparation(canonicalWorkdir, canonicalSourceDir, canonicalRepoRoot) {
    if (isFilesystemRoot(canonicalWorkdir)) {
        throw new Error(`BLOQUEO DE SEGURIDAD: --workdir no puede ser una raiz del sistema de archivos ("${canonicalWorkdir}").`);
    }
    if (
        normalizeForCompare(canonicalWorkdir) === normalizeForCompare(canonicalRepoRoot) ||
        normalizeForCompare(canonicalWorkdir) === normalizeForCompare(canonicalSourceDir)
    ) {
        throw new Error(
            `BLOQUEO DE SEGURIDAD: --workdir ("${canonicalWorkdir}") coincide con el repositorio original ("${canonicalRepoRoot}").`
        );
    }
    if (
        isSameOrSubpath(canonicalRepoRoot, canonicalWorkdir) ||
        isSameOrSubpath(canonicalSourceDir, canonicalWorkdir)
    ) {
        throw new Error(
            `BLOQUEO DE SEGURIDAD: --workdir ("${canonicalWorkdir}") esta ubicado dentro del repositorio original ("${canonicalRepoRoot}").`
        );
    }
    if (
        isSameOrSubpath(canonicalWorkdir, canonicalRepoRoot) ||
        isSameOrSubpath(canonicalWorkdir, canonicalSourceDir)
    ) {
        throw new Error(
            `BLOQUEO DE SEGURIDAD: --workdir ("${canonicalWorkdir}") es un ancestro del repositorio original ("${canonicalRepoRoot}").`
        );
    }
}

export function normalizeMigrationName(originalName) {
    const matchHistoric = /^(\d{8})_(\d{2})_(.+\.sql)$/.exec(originalName);
    if (matchHistoric) {
        const version = `${matchHistoric[1]}${matchHistoric[2]}`;
        const localName = `${version}_${matchHistoric[3]}`;
        return { version, localName };
    }

    const matchStandard = /^(\d{10,})_(.+\.sql)$/.exec(originalName);
    if (matchStandard) {
        return { version: matchStandard[1], localName: originalName };
    }

    throw new Error(
        `Formato de migracion no compatible con versionado determinista: "${originalName}". ` +
        'Se esperaba YYYYMMDD_NN_nombre.sql o <10+ digitos>_nombre.sql.'
    );
}

function validateConfigTomlNoRemote(configPath, label, fsImpl = fs) {
    const raw = fsImpl.readFileSync(configPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    let hasProjectId = false;

    for (let idx = 0; idx < lines.length; idx++) {
        const stripped = lines[idx].replace(/#.*$/, '').trim();
        if (!stripped) continue;

        if (/^project_id\s*=\s*["']([^"']+)["']/.test(stripped)) {
            hasProjectId = true;
            const proj = /^project_id\s*=\s*["']([^"']+)["']/.exec(stripped)[1].trim();
            if (!proj || /supabase\.co/i.test(proj) || /^prod(?:uccion|uction)?$/i.test(proj)) {
                throw new Error(
                    `BLOQUEO DE CONFIGURACION REMOTA: project_id sospechoso ("${proj}") en ${label} linea ${idx + 1}.`
                );
            }
        }

        for (const pat of REMOTE_PATTERNS) {
            if (pat.test(stripped)) {
                throw new Error(
                    `BLOQUEO DE CONFIGURACION REMOTA: Patron remoto prohibido en ${label} linea ${idx + 1}: "${stripped.slice(0, 120)}".`
                );
            }
        }
    }

    if (!hasProjectId) {
        throw new Error(`Configuracion invalida en ${label}: falta project_id local explicito.`);
    }
}

function checkNoRemoteArtifactsInDirectory(workdirCanonical, targetSupabaseDir, fsImpl = fs) {
    // 1. Verificar archivos .env* en workdir o supabase/
    for (const dirToScan of [workdirCanonical, targetSupabaseDir]) {
        if (!fsImpl.existsSync(dirToScan)) continue;
        const dirStat = fsImpl.lstatSync(dirToScan);
        if (dirStat.isSymbolicLink()) {
            throw new Error(`BLOQUEO DE SEGURIDAD: Directorio "${dirToScan}" es un symlink o junction.`);
        }
        if (!dirStat.isDirectory()) {
            throw new Error(`BLOQUEO DE SEGURIDAD: "${dirToScan}" no es un directorio regular.`);
        }
        for (const entry of fsImpl.readdirSync(dirToScan, { withFileTypes: true })) {
            const fullPath = path.join(dirToScan, entry.name);
            const st = fsImpl.lstatSync(fullPath);
            if (st.isSymbolicLink()) {
                throw new Error(`BLOQUEO DE SEGURIDAD: Symlink detectado en "${fullPath}".`);
            }
            if (ENV_FILE_PATTERN.test(entry.name)) {
                throw new Error(
                    `BLOQUEO DE CONFIGURACION REMOTA: Archivo de entorno inesperado detectado en workdir aislado: "${fullPath}".`
                );
            }
        }
    }

    // 2. Inspeccionar supabase/.temp/ con deteccion ampliada de metadatos remotos y symlinks
    const tempDir = path.join(targetSupabaseDir, '.temp');
    if (fsImpl.existsSync(tempDir)) {
        const tempStat = fsImpl.lstatSync(tempDir);
        if (tempStat.isSymbolicLink() || !tempStat.isDirectory()) {
            throw new Error(`BLOQUEO DE SEGURIDAD: "${tempDir}" es un enlace simbolico o no es un directorio valido.`);
        }
        const entries = fsImpl.readdirSync(tempDir, { withFileTypes: true });
        for (const entry of entries) {
            const full = path.join(tempDir, entry.name);
            const st = fsImpl.lstatSync(full);
            if (st.isSymbolicLink()) {
                throw new Error(`BLOQUEO DE AISLAMIENTO: Enlace simbolico prohibido dentro de "${tempDir}": "${entry.name}".`);
            }
            if (FORBIDDEN_TEMP_FILES.has(entry.name.toLowerCase()) || ENV_FILE_PATTERN.test(entry.name)) {
                throw new Error(
                    `BLOQUEO DE AISLAMIENTO: Se detectaron metadatos de enlace remoto en "${tempDir}": ${entry.name}.`
                );
            }
            if (st.isFile() && st.size <= 65536) {
                const content = fsImpl.readFileSync(full, 'utf8');
                if (/\.supabase\.co\b|pooler\.supabase\.com\b|supabase\.in\b/i.test(content)) {
                    throw new Error(
                        `BLOQUEO DE AISLAMIENTO: El archivo "${full}" contiene referencias a un proyecto remoto de Supabase.`
                    );
                }
            }
        }
    }

    // 2b. Inspeccionar supabase/.branches/ contra symlinks
    const branchesDir = path.join(targetSupabaseDir, '.branches');
    if (fsImpl.existsSync(branchesDir)) {
        const bStat = fsImpl.lstatSync(branchesDir);
        if (bStat.isSymbolicLink() || !bStat.isDirectory()) {
            throw new Error(`BLOQUEO DE SEGURIDAD: "${branchesDir}" es un enlace simbolico o no es un directorio valido.`);
        }
        for (const entry of fsImpl.readdirSync(branchesDir, { withFileTypes: true })) {
            const full = path.join(branchesDir, entry.name);
            const st = fsImpl.lstatSync(full);
            if (st.isSymbolicLink()) {
                throw new Error(`BLOQUEO DE SEGURIDAD: Enlace simbolico prohibido dentro de "${branchesDir}": "${entry.name}".`);
            }
        }
    }

    // 3. Validar config.toml existente en destino si ya existe
    const existingTargetConfig = path.join(targetSupabaseDir, 'config.toml');
    if (fsImpl.existsSync(existingTargetConfig)) {
        const st = fsImpl.lstatSync(existingTargetConfig);
        if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error(`BLOQUEO DE SEGURIDAD: "${existingTargetConfig}" es un symlink o no es un archivo regular.`);
        }
        validateConfigTomlNoRemote(existingTargetConfig, `config.toml existente (${existingTargetConfig})`, fsImpl);
    }
}

function collectSourceData(canonicalSourceDir, fsImpl = fs) {
    const sourceMigrationsDir = path.join(canonicalSourceDir, 'migrations');
    const sourceConfig = path.join(canonicalSourceDir, 'config.toml');
    const sourceSeed = path.join(canonicalSourceDir, 'seed.sql');

    // Validar que ni sourceMigrationsDir ni config/seed sean symlinks
    resolveAndValidatePhysicalPath(sourceMigrationsDir, 'source/migrations', { allowNonExistentLeaf: false, fsImpl });
    resolveAndValidatePhysicalPath(sourceConfig, 'source/config.toml', { allowNonExistentLeaf: false, fsImpl });
    resolveAndValidatePhysicalPath(sourceSeed, 'source/seed.sql', { allowNonExistentLeaf: false, fsImpl });

    validateConfigTomlNoRemote(sourceConfig, `config.toml origen (${sourceConfig})`, fsImpl);

    const sourceIdentitySet = new Set();
    for (const p of [sourceConfig, sourceSeed]) {
        const st = fsImpl.lstatSync(p, { bigint: true });
        if (!st.isFile() || st.isSymbolicLink()) {
            throw new Error(`Archivo origen invalido: "${p}".`);
        }
        sourceIdentitySet.add(`${st.dev}:${st.ino}`);
    }

    const entries = fsImpl.readdirSync(sourceMigrationsDir, { withFileTypes: true });
    const sqlNames = [];
    for (const entry of entries) {
        const full = path.join(sourceMigrationsDir, entry.name);
        const st = fsImpl.lstatSync(full, { bigint: true });
        if (st.isSymbolicLink()) {
            throw new Error(`BLOQUEO DE SEGURIDAD: Symlink detectado en migraciones de origen: "${full}".`);
        }
        if (st.isFile() && entry.name.endsWith('.sql')) {
            sourceIdentitySet.add(`${st.dev}:${st.ino}`);
            sqlNames.push(entry.name);
        }
    }

    sqlNames.sort((a, b) => a.localeCompare(b, 'en'));
    if (sqlNames.length === 0) {
        throw new Error(`No se encontraron archivos .sql en "${sourceMigrationsDir}".`);
    }

    const seenVersions = new Map();
    const mapping = [];
    for (const originalName of sqlNames) {
        const { version, localName } = normalizeMigrationName(originalName);
        if (seenVersions.has(version)) {
            throw new Error(
                `COLISION DE VERSION DETECTADA (${version}): "${seenVersions.get(version)}" y "${originalName}".`
            );
        }
        seenVersions.set(version, originalName);
        const srcPath = path.join(sourceMigrationsDir, originalName);
        mapping.push({
            originalName,
            version,
            localName,
            srcPath,
            sha256: sha256File(srcPath, fsImpl),
        });
    }

    const sortedByVersion = [...mapping].sort((a, b) => a.version.localeCompare(b.version, 'en'));
    for (let i = 0; i < mapping.length; i++) {
        if (mapping[i].originalName !== sortedByVersion[i].originalName) {
            throw new Error(
                `DESORDEN DE EJECUCION DETECTADO en indice ${i}: origen="${mapping[i].originalName}" vs version="${sortedByVersion[i].originalName}".`
            );
        }
    }

    return {
        sourceConfig,
        sourceSeed,
        sourceMigrationsDir,
        configSha256: sha256File(sourceConfig, fsImpl),
        seedSha256: sha256File(sourceSeed, fsImpl),
        mapping,
        sourceIdentitySet,
    };
}

function inspectOwnershipState(workdirCanonical, sourceIdentitySet, fsImpl = fs) {
    if (!fsImpl.existsSync(workdirCanonical)) {
        return { state: 'new_dir', marker: null, entries: [] };
    }

    const rootStat = fsImpl.lstatSync(workdirCanonical, { bigint: true });
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error(`BLOQUEO DE SEGURIDAD: --workdir "${workdirCanonical}" no es un directorio fisico regular.`);
    }

    const entries = fsImpl.readdirSync(workdirCanonical);
    if (entries.length === 0) {
        return { state: 'empty_dir', marker: null, entries: [] };
    }

    const markerPath = path.join(workdirCanonical, MARKER_FILENAME);
    if (!fsImpl.existsSync(markerPath)) {
        return { state: 'unmarked_non_empty', marker: null, entries };
    }

    const markerStat = assertNotSymlinkOrHardLink(markerPath, sourceIdentitySet, 'marcador de propiedad', fsImpl);
    if (!markerStat || !markerStat.isFile()) {
        throw new Error(`BLOQUEO DE SEGURIDAD: El marcador "${markerPath}" no es un archivo regular.`);
    }

    let parsed;
    try {
        parsed = JSON.parse(fsImpl.readFileSync(markerPath, 'utf8'));
    } catch (err) {
        throw new Error(`BLOQUEO DE PROPIEDAD: Marcador corrupto (JSON invalido) en "${markerPath}": ${err.message}`);
    }

    const validation = validateMarkerObject(parsed, workdirCanonical);
    if (!validation.valido) {
        throw new Error(`BLOQUEO DE PROPIEDAD: Marcador invalido en "${markerPath}": ${validation.motivo}`);
    }

    return { state: 'valid_marked', marker: parsed, entries };
}

function inspectExistingManifest(manifestPath, sourceIdentitySet, fsImpl = fs) {
    if (!fsImpl.existsSync(manifestPath)) {
        return { exists: false, managedFiles: new Set(), parsed: null };
    }
    const st = assertNotSymlinkOrHardLink(manifestPath, sourceIdentitySet, 'manifiesto administrado', fsImpl);
    if (!st || !st.isFile()) {
        throw new Error(`BLOQUEO DE SEGURIDAD: "${manifestPath}" no es un archivo regular.`);
    }
    let parsed;
    try {
        parsed = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
        throw new Error(`Manifiesto "${manifestPath}" corrupto (JSON invalido): ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.migraciones)) {
        throw new Error(`Estructura invalida en el manifiesto "${manifestPath}".`);
    }
    const managedFiles = new Set();
    for (const item of parsed.migraciones) {
        if (item && typeof item.archivo_local === 'string' && item.archivo_local.trim()) {
            managedFiles.add(item.archivo_local.trim());
        }
    }
    return { exists: true, managedFiles, parsed };
}

function inspectTargetDirectorySecurityAndForeignFiles(
    targetSupabaseDir,
    targetMigrationsDir,
    expectedLocalNames,
    managedFiles,
    sourceIdentitySet,
    fsImpl = fs
) {
    const leftoverTempFiles = [];
    const obsoleteManagedFiles = [];

    if (!fsImpl.existsSync(targetSupabaseDir)) {
        return { leftoverTempFiles, obsoleteManagedFiles };
    }

    const sbStat = fsImpl.lstatSync(targetSupabaseDir, { bigint: true });
    if (sbStat.isSymbolicLink() || !sbStat.isDirectory()) {
        throw new Error(`BLOQUEO DE SEGURIDAD: "${targetSupabaseDir}" es un symlink/junction o no es un directorio.`);
    }

    // Revisar archivos en supabase/
    for (const entry of fsImpl.readdirSync(targetSupabaseDir, { withFileTypes: true })) {
        const full = path.join(targetSupabaseDir, entry.name);
        const st = assertNotSymlinkOrHardLink(full, sourceIdentitySet, `supabase/${entry.name}`, fsImpl);
        if (st && st.isFile() && entry.name.includes(TMP_FILE_TAG)) {
            leftoverTempFiles.push(full);
        }
    }

    if (!fsImpl.existsSync(targetMigrationsDir)) {
        return { leftoverTempFiles, obsoleteManagedFiles };
    }

    const migStat = fsImpl.lstatSync(targetMigrationsDir, { bigint: true });
    if (migStat.isSymbolicLink() || !migStat.isDirectory()) {
        throw new Error(`BLOQUEO DE SEGURIDAD: "${targetMigrationsDir}" es un symlink/junction o no es un directorio.`);
    }

    for (const entry of fsImpl.readdirSync(targetMigrationsDir, { withFileTypes: true })) {
        const full = path.join(targetMigrationsDir, entry.name);
        const st = assertNotSymlinkOrHardLink(full, sourceIdentitySet, `migrations/${entry.name}`, fsImpl);

        if (!st || !st.isFile()) {
            throw new Error(
                `BLOQUEO DE SEGURIDAD: Entrada inesperada (no archivo regular) en "${targetMigrationsDir}": "${entry.name}".`
            );
        }

        // Resto temporal de una sincronizacion interrumpida
        if (entry.name.includes(TMP_FILE_TAG)) {
            leftoverTempFiles.push(full);
            continue;
        }

        if (!entry.name.endsWith('.sql')) {
            throw new Error(
                `BLOQUEO DE PROTECCION: Archivo ajeno no-SQL detectado en "${targetMigrationsDir}": "${entry.name}".`
            );
        }

        if (!expectedLocalNames.has(entry.name)) {
            if (managedFiles.has(entry.name)) {
                obsoleteManagedFiles.push(entry.name);
            } else {
                throw new Error(
                    `BLOQUEO DE PROTECCION: Archivo SQL ajeno al manifiesto administrado detectado en "${targetMigrationsDir}": "${entry.name}". No se eliminara automaticamente.`
                );
            }
        }
    }

    return { leftoverTempFiles, obsoleteManagedFiles };
}

/**
 * Auditoria estricta de solo lectura para evaluar si un workdir existente sin marcador
 * (como E:\Desarrollo\supabase-workdir previo a Fase 4) es elegible para adopcion segura.
 */
export function auditWorkdirForAdoption(options, ioHooks = {}) {
    const fsImpl = ioHooks.fs || fs;
    const sourceInfo = resolveAndValidatePhysicalPath(options.sourceDir, 'source', { allowNonExistentLeaf: false, fsImpl });
    const workdirInfo = resolveAndValidatePhysicalPath(options.workdirRoot, 'workdir', { allowNonExistentLeaf: false, fsImpl });
    const repoRoot = findRepositoryRoot(sourceInfo.canonicalPath, fsImpl);

    assertPhysicalSeparation(workdirInfo.canonicalPath, sourceInfo.canonicalPath, repoRoot);

    const sourceData = collectSourceData(sourceInfo.canonicalPath, fsImpl);
    const ownership = inspectOwnershipState(workdirInfo.canonicalPath, sourceData.sourceIdentitySet, fsImpl);

    const targetSupabaseDir = path.join(workdirInfo.canonicalPath, 'supabase');
    const targetMigrationsDir = path.join(targetSupabaseDir, 'migrations');
    const manifestPath = path.join(targetSupabaseDir, MANIFEST_FILENAME);

    const issues = [];
    const verifiedFiles = [];

    if (ownership.state === 'valid_marked') {
        return {
            elegible: true,
            yaAdoptado: true,
            workdir: workdirInfo.canonicalPath,
            issues: [],
            verifiedFiles: [MARKER_FILENAME],
        };
    }

    if (ownership.state === 'empty_dir') {
        return {
            elegible: true,
            yaAdoptado: false,
            workdir: workdirInfo.canonicalPath,
            issues: [],
            verifiedFiles: [],
        };
    }

    // Verificar ausencia de metadatos remotos y symlinks
    checkNoRemoteArtifactsInDirectory(workdirInfo.canonicalPath, targetSupabaseDir, fsImpl);

    // Raiz de workdir: solo debe contener el directorio 'supabase'
    for (const name of fsImpl.readdirSync(workdirInfo.canonicalPath)) {
        const full = path.join(workdirInfo.canonicalPath, name);
        const st = assertNotSymlinkOrHardLink(full, sourceData.sourceIdentitySet, `raiz/${name}`, fsImpl);
        if (name !== 'supabase' || !st.isDirectory()) {
            issues.push(`Entrada no verificada en raiz del workdir: "${name}".`);
        }
    }

    if (!fsImpl.existsSync(targetSupabaseDir)) {
        issues.push('Falta subdirectorio "supabase/" dentro del workdir.');
    } else {
        const allowedSupabaseEntries = new Set([
            'config.toml',
            'seed.sql',
            'migrations',
            MANIFEST_FILENAME,
            '.branches',
            '.temp',
        ]);
        for (const name of fsImpl.readdirSync(targetSupabaseDir)) {
            const full = path.join(targetSupabaseDir, name);
            assertNotSymlinkOrHardLink(full, sourceData.sourceIdentitySet, `supabase/${name}`, fsImpl);
            if (!allowedSupabaseEntries.has(name)) {
                issues.push(`Entrada ajena o no verificada dentro de supabase/: "${name}".`);
            }
        }

        // Verificar .branches/
        const branchesDir = path.join(targetSupabaseDir, '.branches');
        if (fsImpl.existsSync(branchesDir)) {
            const bStat = fsImpl.lstatSync(branchesDir);
            if (bStat.isSymbolicLink() || !bStat.isDirectory()) {
                issues.push('supabase/.branches no es un directorio regular.');
            } else {
                for (const name of fsImpl.readdirSync(branchesDir)) {
                    const full = path.join(branchesDir, name);
                    const st = assertNotSymlinkOrHardLink(full, sourceData.sourceIdentitySet, `.branches/${name}`, fsImpl);
                    if (name !== '_current_branch' || !st.isFile()) {
                        issues.push(`Entrada inesperada en supabase/.branches/: "${name}".`);
                    } else {
                        verifiedFiles.push('supabase/.branches/_current_branch');
                    }
                }
            }
        }

        // Verificar .temp/ (solo caches locales conocidos no remotos)
        const tempDir = path.join(targetSupabaseDir, '.temp');
        if (fsImpl.existsSync(tempDir)) {
            for (const name of fsImpl.readdirSync(tempDir)) {
                const full = path.join(tempDir, name);
                const st = assertNotSymlinkOrHardLink(full, sourceData.sourceIdentitySet, `.temp/${name}`, fsImpl);
                if (!st.isFile() || !ALLOWED_TEMP_CACHE_FILES.has(name.toLowerCase())) {
                    issues.push(`Archivo no verificado en supabase/.temp/: "${name}".`);
                } else {
                    verifiedFiles.push(`supabase/.temp/${name}`);
                }
            }
        }

        // Verificar manifiesto, config.toml, seed.sql y cada migracion por SHA-256
        const manifestInfo = inspectExistingManifest(manifestPath, sourceData.sourceIdentitySet, fsImpl);
        if (!manifestInfo.exists) {
            issues.push(`Falta el manifiesto verificable "${MANIFEST_FILENAME}".`);
        } else {
            verifiedFiles.push(`supabase/${MANIFEST_FILENAME}`);

            const cfgPath = path.join(targetSupabaseDir, 'config.toml');
            const seedPath = path.join(targetSupabaseDir, 'seed.sql');
            if (!fsImpl.existsSync(cfgPath)) {
                issues.push('Falta supabase/config.toml.');
            } else {
                const h = sha256File(cfgPath, fsImpl);
                if (h !== manifestInfo.parsed.config_sha256) {
                    issues.push('SHA-256 de supabase/config.toml no coincide con migrations-mapping.json.');
                } else {
                    verifiedFiles.push('supabase/config.toml');
                }
            }
            if (!fsImpl.existsSync(seedPath)) {
                issues.push('Falta supabase/seed.sql.');
            } else {
                const h = sha256File(seedPath, fsImpl);
                if (h !== manifestInfo.parsed.seed_sha256) {
                    issues.push('SHA-256 de supabase/seed.sql no coincide con migrations-mapping.json.');
                } else {
                    verifiedFiles.push('supabase/seed.sql');
                }
            }

            if (!fsImpl.existsSync(targetMigrationsDir)) {
                issues.push('Falta supabase/migrations/.');
            } else {
                const manifestByLocal = new Map(
                    manifestInfo.parsed.migraciones.map((m) => [m.archivo_local, m])
                );
                const actualMigFiles = fsImpl.readdirSync(targetMigrationsDir);
                for (const fname of actualMigFiles) {
                    const full = path.join(targetMigrationsDir, fname);
                    const st = assertNotSymlinkOrHardLink(full, sourceData.sourceIdentitySet, `migrations/${fname}`, fsImpl);
                    if (!st.isFile()) {
                        issues.push(`Entrada no regular en supabase/migrations/: "${fname}".`);
                        continue;
                    }
                    const rec = manifestByLocal.get(fname);
                    if (!rec) {
                        issues.push(`Archivo ajeno al manifiesto en supabase/migrations/: "${fname}".`);
                        continue;
                    }
                    const actualHash = sha256File(full, fsImpl);
                    if (actualHash !== rec.sha256) {
                        issues.push(`SHA-256 no coincide para supabase/migrations/${fname}.`);
                    } else {
                        verifiedFiles.push(`supabase/migrations/${fname}`);
                    }
                }
            }
        }
    }

    return {
        elegible: issues.length === 0,
        yaAdoptado: false,
        workdir: workdirInfo.canonicalPath,
        issues,
        verifiedFiles,
    };
}

function writeAtomicFile(destPath, contentBufferOrStr, sourceIdentitySet, fsImpl = fs) {
    assertNotSymlinkOrHardLink(destPath, sourceIdentitySet, `escritura atomica (${path.basename(destPath)})`, fsImpl);
    const dir = path.dirname(destPath);
    const tmpName = `.${path.basename(destPath)}${TMP_FILE_TAG}${process.pid}-${Date.now()}`;
    const tmpPath = path.join(dir, tmpName);
    fsImpl.writeFileSync(tmpPath, contentBufferOrStr);
    fsImpl.renameSync(tmpPath, destPath);
}

/**
 * Adopta de forma explicita un workdir preexistente verificando el 100% de su contenido.
 * No elimina ni modifica ningun archivo existente; unicamente crea .dmonster-workdir-marker.json.
 */
export function adoptWorkdir(options, ioHooks = {}) {
    const fsImpl = ioHooks.fs || fs;
    const audit = auditWorkdirForAdoption(options, ioHooks);
    if (!audit.elegible) {
        throw new Error(
            `ADOPCION RECHAZADA para "${audit.workdir}". Se encontraron elementos no verificados:\n- ` +
            audit.issues.join('\n- ')
        );
    }
    if (audit.yaAdoptado) {
        return { adoptado: false, yaTeniaMarcador: true, workdir: audit.workdir, verifiedFiles: audit.verifiedFiles };
    }

    const markerPath = path.join(audit.workdir, MARKER_FILENAME);
    const marker = buildMarkerObject(audit.workdir);
    writeAtomicFile(markerPath, JSON.stringify(marker, null, 2) + '\n', null, fsImpl);

    return {
        adoptado: true,
        yaTeniaMarcador: false,
        workdir: audit.workdir,
        markerPath,
        verifiedFiles: audit.verifiedFiles,
    };
}

/**
 * Sincronizacion endurecida en 2 fases (Planificacion completa de solo lectura -> Ejecucion con staging, SHA-256 y journal).
 */
export function syncWorkdir(options, ioHooks = {}) {
    const fsImpl = ioHooks.fs || fs;
    const copyFileImpl = ioHooks.copyFileSync || ((src, dst) => fsImpl.copyFileSync(src, dst));
    const onAfterStageFile = typeof ioHooks.onAfterStageFile === 'function' ? ioHooks.onAfterStageFile : null;

    // FASE 1: VALIDACION Y PLANIFICACION COMPLETA (SOLO LECTURA — CERO ESCRITURAS)
    const sourceInfo = resolveAndValidatePhysicalPath(options.sourceDir, 'source', { allowNonExistentLeaf: false, fsImpl });
    const workdirInfo = resolveAndValidatePhysicalPath(options.workdirRoot, 'workdir', { allowNonExistentLeaf: true, fsImpl });
    const repoRoot = findRepositoryRoot(sourceInfo.canonicalPath, fsImpl);

    assertPhysicalSeparation(workdirInfo.canonicalPath, sourceInfo.canonicalPath, repoRoot);

    const sourceData = collectSourceData(sourceInfo.canonicalPath, fsImpl);
    const ownership = inspectOwnershipState(workdirInfo.canonicalPath, sourceData.sourceIdentitySet, fsImpl);

    if (ownership.state === 'unmarked_non_empty') {
        throw new Error(
            `BLOQUEO DE PROPIEDAD: El directorio "${workdirInfo.canonicalPath}" ya existe, no esta vacio y carece del marcador verificable "${MARKER_FILENAME}". ` +
            'No se creara un marcador automaticamente. Ejecute --audit-only para inspeccionarlo o --adopt si desea adoptarlo tras verificar su contenido.'
        );
    }

    const targetSupabaseDir = path.join(workdirInfo.canonicalPath, 'supabase');
    const targetMigrationsDir = path.join(targetSupabaseDir, 'migrations');
    const targetConfig = path.join(targetSupabaseDir, 'config.toml');
    const targetSeed = path.join(targetSupabaseDir, 'seed.sql');
    const manifestPath = path.join(targetSupabaseDir, MANIFEST_FILENAME);
    const journalPath = path.join(targetSupabaseDir, SYNC_JOURNAL_FILENAME);
    const markerPath = path.join(workdirInfo.canonicalPath, MARKER_FILENAME);

    // Validar que no existan metadatos remotos ni configuraciones remotas inesperadas
    checkNoRemoteArtifactsInDirectory(workdirInfo.canonicalPath, targetSupabaseDir, fsImpl);

    // Inspeccionar manifiesto previo, archivos enlazados y archivos SQL ajenos
    const manifestInfo = inspectExistingManifest(manifestPath, sourceData.sourceIdentitySet, fsImpl);
    const expectedLocalNames = new Set(sourceData.mapping.map((m) => m.localName));
    const { leftoverTempFiles, obsoleteManagedFiles } = inspectTargetDirectorySecurityAndForeignFiles(
        targetSupabaseDir,
        targetMigrationsDir,
        expectedLocalNames,
        manifestInfo.managedFiles,
        sourceData.sourceIdentitySet,
        fsImpl
    );

    const interruptedRecoveryDetected =
        fsImpl.existsSync(journalPath) || leftoverTempFiles.length > 0;

    // Verificar tambien que config.toml y seed.sql destino (si existen) no sean symlinks ni hard links
    assertNotSymlinkOrHardLink(targetConfig, sourceData.sourceIdentitySet, 'destino config.toml', fsImpl);
    assertNotSymlinkOrHardLink(targetSeed, sourceData.sourceIdentitySet, 'destino seed.sql', fsImpl);
    assertNotSymlinkOrHardLink(journalPath, sourceData.sourceIdentitySet, 'journal de sincronizacion', fsImpl);

    // Construir plan explicito de cambios ANTES de tocar el disco
    const fileOperations = [];
    const plannedFiles = [
        { kind: 'config', srcPath: sourceData.sourceConfig, dstPath: targetConfig, sha256: sourceData.configSha256, label: 'config.toml' },
        { kind: 'seed', srcPath: sourceData.sourceSeed, dstPath: targetSeed, sha256: sourceData.seedSha256, label: 'seed.sql' },
        ...sourceData.mapping.map((item) => ({
            kind: 'migration',
            srcPath: item.srcPath,
            dstPath: path.join(targetMigrationsDir, item.localName),
            sha256: item.sha256,
            label: `migrations/${item.localName}`,
        })),
    ];

    for (const f of plannedFiles) {
        if (!fsImpl.existsSync(f.dstPath)) {
            fileOperations.push({ ...f, action: 'create' });
        } else {
            const currentHash = sha256File(f.dstPath, fsImpl);
            fileOperations.push({ ...f, action: currentHash === f.sha256 ? 'unchanged' : 'update' });
        }
    }

    const plan = {
        workdir: workdirInfo.canonicalPath,
        ownershipState: ownership.state,
        interruptedRecoveryDetected,
        leftoverTempFilesToClean: leftoverTempFiles,
        creates: fileOperations.filter((x) => x.action === 'create').map((x) => x.label),
        updates: fileOperations.filter((x) => x.action === 'update').map((x) => x.label),
        unchanged: fileOperations.filter((x) => x.action === 'unchanged').map((x) => x.label),
        deletes: obsoleteManagedFiles.map((n) => `migrations/${n}`),
    };

    // FASE 2: EJECUCION CONTROLADA CON JOURNAL, STAGING Y VERIFICACION SHA-256
    fsImpl.mkdirSync(targetMigrationsDir, { recursive: true });

    // Si es un workdir nuevo o vacio, escribir el marcador de propiedad inmediatamente
    if (ownership.state === 'new_dir' || ownership.state === 'empty_dir') {
        const newMarker = buildMarkerObject(workdirInfo.canonicalPath);
        writeAtomicFile(markerPath, JSON.stringify(newMarker, null, 2) + '\n', sourceData.sourceIdentitySet, fsImpl);
    }

    // Limpiar artefactos temporales de una sincronizacion previa interrumpida (solo archivos .dmonster-tmp-*)
    for (const tmpLeftover of leftoverTempFiles) {
        const st = assertNotSymlinkOrHardLink(tmpLeftover, sourceData.sourceIdentitySet, 'limpieza temporal previa', fsImpl);
        if (st && st.isFile() && path.basename(tmpLeftover).includes(TMP_FILE_TAG)) {
            fsImpl.unlinkSync(tmpLeftover);
        }
    }

    // Registrar journal de sincronizacion en progreso
    writeAtomicFile(
        journalPath,
        JSON.stringify(
            {
                estado: 'en_progreso',
                iniciado_en: new Date().toISOString(),
                pid: process.pid,
                operaciones_planificadas: {
                    creates: plan.creates.length,
                    updates: plan.updates.length,
                    deletes: plan.deletes.length,
                },
            },
            null,
            2
        ) + '\n',
        sourceData.sourceIdentitySet,
        fsImpl
    );

    // Copiar primero a archivo temporal (staging), verificar SHA-256 ANTES de reemplazar destino
    let stagedCount = 0;
    for (const op of fileOperations) {
        if (op.action === 'unchanged') continue;

        const tmpPath = path.join(
            path.dirname(op.dstPath),
            `.${path.basename(op.dstPath)}${TMP_FILE_TAG}${process.pid}-${stagedCount++}`
        );

        assertNotSymlinkOrHardLink(op.dstPath, sourceData.sourceIdentitySet, `previo a escritura ${op.label}`, fsImpl);
        copyFileImpl(op.srcPath, tmpPath);

        const stagedHash = sha256File(tmpPath, fsImpl);
        if (stagedHash !== op.sha256) {
            try {
                fsImpl.unlinkSync(tmpPath);
            } catch (_) {}
            throw new Error(
                `Integridad SHA-256 fallida en staging para ${op.label}: esperado=${op.sha256}, real=${stagedHash}`
            );
        }

        if (onAfterStageFile) {
            onAfterStageFile({ op, tmpPath, stagedCount });
        }

        fsImpl.renameSync(tmpPath, op.dstPath);

        const finalHash = sha256File(op.dstPath, fsImpl);
        if (finalHash !== op.sha256) {
            throw new Error(
                `Integridad SHA-256 fallida tras promocion para ${op.label}: esperado=${op.sha256}, real=${finalHash}`
            );
        }
    }

    // Revalidar todos los archivos destino (incluidos los sin cambios) contra SHA-256 de origen
    for (const op of fileOperations) {
        const actualHash = sha256File(op.dstPath, fsImpl);
        if (actualHash !== op.sha256) {
            throw new Error(
                `Verificacion final SHA-256 fallida para ${op.label}: esperado=${op.sha256}, real=${actualHash}`
            );
        }
    }

    // Eliminar unicamente migraciones obsoletas previamente registradas en migrations-mapping.json
    for (const obsoleteName of obsoleteManagedFiles) {
        const obsoletePath = path.join(targetMigrationsDir, obsoleteName);
        const st = assertNotSymlinkOrHardLink(obsoletePath, sourceData.sourceIdentitySet, `obsoleta ${obsoleteName}`, fsImpl);
        if (st && st.isFile()) {
            fsImpl.unlinkSync(obsoletePath);
        }
    }

    // Verificacion final de ausencia de metadatos/configuraciones remotas
    checkNoRemoteArtifactsInDirectory(workdirInfo.canonicalPath, targetSupabaseDir, fsImpl);

    // Escribir manifiesto actualizado de forma atomica
    const manifestPayload = {
        generado_en: new Date().toISOString(),
        total_migraciones: sourceData.mapping.length,
        config_sha256: sourceData.configSha256,
        seed_sha256: sourceData.seedSha256,
        migraciones: sourceData.mapping.map(({ originalName, version, localName, sha256 }) => ({
            original: originalName,
            version_local: version,
            archivo_local: localName,
            sha256,
        })),
    };
    writeAtomicFile(manifestPath, JSON.stringify(manifestPayload, null, 2) + '\n', sourceData.sourceIdentitySet, fsImpl);

    // Actualizar sello temporal y hash del marcador de propiedad
    const createdPrev = ownership.marker?.creado_en || null;
    const updatedMarker = buildMarkerObject(workdirInfo.canonicalPath, createdPrev);
    writeAtomicFile(markerPath, JSON.stringify(updatedMarker, null, 2) + '\n', sourceData.sourceIdentitySet, fsImpl);

    // Eliminar journal al completar sincronizacion
    if (fsImpl.existsSync(journalPath)) {
        fsImpl.unlinkSync(journalPath);
    }

    return {
        plan,
        configSha256: sourceData.configSha256,
        seedSha256: sourceData.seedSha256,
        mapping: sourceData.mapping,
        markerPath,
        manifestPath,
        recoveredFromInterruption: interruptedRecoveryDetected,
    };
}

function parseArgs(argv) {
    const opts = {
        source: path.join(DEFAULT_PROJECT_ROOT, 'supabase'),
        workdir: process.env.SUPABASE_WORKDIR || '',
        mode: 'sync', // 'sync' | 'audit' | 'adopt'
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--workdir' && argv[i + 1]) {
            opts.workdir = argv[++i];
        } else if (arg.startsWith('--workdir=')) {
            opts.workdir = arg.slice('--workdir='.length);
        } else if (arg === '--source' && argv[i + 1]) {
            opts.source = argv[++i];
        } else if (arg.startsWith('--source=')) {
            opts.source = arg.slice('--source='.length);
        } else if (arg === '--audit-only') {
            opts.mode = 'audit';
        } else if (arg === '--adopt') {
            opts.mode = 'adopt';
        } else if (arg === '--help' || arg === '-h') {
            console.log(
                'Uso:\n' +
                '  node scripts/prepare-supabase-workdir.mjs --workdir <ruta_aislada> [--source ./supabase]\n' +
                '  node scripts/prepare-supabase-workdir.mjs --workdir <ruta_aislada> --audit-only [--source ./supabase]\n' +
                '  node scripts/prepare-supabase-workdir.mjs --workdir <ruta_aislada> --adopt [--source ./supabase]\n' +
                'Variable de entorno alternativa: SUPABASE_WORKDIR'
            );
            process.exit(0);
        } else {
            throw new Error(`Argumento no reconocido: ${arg}`);
        }
    }

    if (!opts.workdir.trim()) {
        throw new Error('Debe especificar --workdir <ruta_aislada> o definir SUPABASE_WORKDIR.');
    }

    return {
        sourceDir: opts.source,
        workdirRoot: opts.workdir,
        mode: opts.mode,
    };
}

function runCli() {
    const { sourceDir, workdirRoot, mode } = parseArgs(process.argv.slice(2));

    if (mode === 'audit') {
        const res = auditWorkdirForAdoption({ sourceDir, workdirRoot });
        console.log(`Auditoria de solo lectura de workdir: ${res.workdir}`);
        console.log(`- Ya adoptado (marcador valido): ${res.yaAdoptado ? 'SI' : 'NO'}`);
        console.log(`- Elegible para adopcion segura: ${res.elegible ? 'SI' : 'NO'}`);
        console.log(`- Archivos verificados: ${res.verifiedFiles.length}`);
        if (res.issues.length > 0) {
            console.log('- Hallazgos que bloquean adopcion:');
            for (const issue of res.issues) console.log(`  * ${issue}`);
            process.exit(2);
        }
        return;
    }

    if (mode === 'adopt') {
        const res = adoptWorkdir({ sourceDir, workdirRoot });
        if (res.yaTeniaMarcador) {
            console.log(`El workdir "${res.workdir}" ya contaba con marcador verificable valido.`);
        } else {
            console.log(`Workdir "${res.workdir}" adoptado de forma segura sin eliminar archivos existentes.`);
            console.log(`- Marcador creado: ${res.markerPath}`);
            console.log(`- Archivos existentes verificados: ${res.verifiedFiles.length}`);
        }
        return;
    }

    const res = syncWorkdir({ sourceDir, workdirRoot });
    if (res.recoveredFromInterruption) {
        console.log('AVISO: Se detecto y completo recuperacion segura tras una sincronizacion previa interrumpida.');
    }
    console.log(`Workdir aislado sincronizado correctamente (${res.mapping.length} migraciones verificadas por SHA-256).`);
    console.log(`- Workdir canonico: ${res.plan.workdir}`);
    console.log(`- Plan ejecutado: crear=${res.plan.creates.length}, actualizar=${res.plan.updates.length}, sin_cambios=${res.plan.unchanged.length}, eliminar_obsoletas=${res.plan.deletes.length}`);
    console.log(`- config.toml SHA-256: ${res.configSha256}`);
    console.log(`- seed.sql    SHA-256: ${res.seedSha256}`);
    console.log('\nMapeo determinista de migraciones:');
    for (const item of res.mapping) {
        console.log(
            `  ${item.originalName}  ->  ${item.localName}  (version=${item.version}, sha256=${item.sha256.slice(0, 16)}...)`
        );
    }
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
