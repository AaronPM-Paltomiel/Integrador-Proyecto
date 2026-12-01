#!/usr/bin/env node
/**
 * D'Monster - Preparacion y sincronizacion portable de workdir aislado para Supabase local
 *
 * Resuelve de forma determinista y sin renombrar archivos originales la colision de
 * prefijos numericos en migraciones historicas (20261030_00..20261030_06) bajo
 * Supabase CLI 3.4.0, verificando integridad SHA-256 y aislamiento frente a produccion.
 *
 * Uso:
 *   node scripts/prepare-supabase-workdir.mjs --workdir <ruta_aislada> [--source ./supabase]
 *   (tambien admite la variable de entorno SUPABASE_WORKDIR)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
    const opts = {
        source: path.join(DEFAULT_PROJECT_ROOT, 'supabase'),
        workdir: process.env.SUPABASE_WORKDIR || '',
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
        } else if (arg === '--help' || arg === '-h') {
            console.log(
                'Uso: node scripts/prepare-supabase-workdir.mjs --workdir <ruta_aislada> [--source ./supabase]\n' +
                'Variable de entorno alternativa: SUPABASE_WORKDIR'
            );
            process.exit(0);
        } else {
            throw new Error(`Argumento no reconocido: ${arg}`);
        }
    }

    if (!opts.workdir.trim()) {
        throw new Error(
            'Debe especificar --workdir <ruta_aislada> o definir SUPABASE_WORKDIR.'
        );
    }

    return {
        sourceDir: path.resolve(opts.source),
        workdirRoot: path.resolve(opts.workdir),
    };
}

function sha256File(filePath) {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
}

function isSameOrSubpath(parent, candidate) {
    const rel = path.relative(parent, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeMigrationName(originalName) {
    // Formato historico del proyecto: YYYYMMDD_NN_descripcion.sql -> YYYYMMDDNN_descripcion.sql
    const matchHistoric = /^(\d{8})_(\d{2})_(.+\.sql)$/.exec(originalName);
    if (matchHistoric) {
        const version = `${matchHistoric[1]}${matchHistoric[2]}`;
        const localName = `${version}_${matchHistoric[3]}`;
        return { version, localName };
    }

    // Formato estandar Supabase (>=10 digitos antes del primer guion bajo)
    const matchStandard = /^(\d{10,})_(.+\.sql)$/.exec(originalName);
    if (matchStandard) {
        return { version: matchStandard[1], localName: originalName };
    }

    throw new Error(
        `Formato de migracion no compatible con versionado determinista: "${originalName}". ` +
        'Se esperaba YYYYMMDD_NN_nombre.sql o <10+ digitos>_nombre.sql.'
    );
}

function checkNoRemoteLinkMetadata(targetSupabaseDir) {
    const tempDir = path.join(targetSupabaseDir, '.temp');
    if (!fs.existsSync(tempDir)) return;

    const forbidden = ['linked-project.json', 'project-ref', 'pooler-url'];
    const found = forbidden.filter((f) => fs.existsSync(path.join(tempDir, f)));
    if (found.length > 0) {
        throw new Error(
            `BLOQUEO DE AISLAMIENTO: Se detectaron metadatos de enlace remoto en "${tempDir}": ${found.join(', ')}.`
        );
    }
}

function main() {
    const { sourceDir, workdirRoot } = parseArgs(process.argv.slice(2));
    const projectRoot = path.dirname(sourceDir);
    const targetSupabaseDir = path.join(workdirRoot, 'supabase');
    const sourceMigrationsDir = path.join(sourceDir, 'migrations');
    const targetMigrationsDir = path.join(targetSupabaseDir, 'migrations');

    // 1. Validaciones de seguridad de rutas (nunca sobreescribir el repositorio original)
    if (!fs.existsSync(sourceDir) || !fs.existsSync(sourceMigrationsDir)) {
        throw new Error(`No existe el directorio origen esperado: ${sourceMigrationsDir}`);
    }
    if (
        isSameOrSubpath(sourceDir, workdirRoot) ||
        isSameOrSubpath(workdirRoot, sourceDir) ||
        path.resolve(workdirRoot) === path.resolve(projectRoot)
    ) {
        throw new Error(
            'BLOQUEO DE SEGURIDAD: --workdir debe ser un directorio independiente, separado del repositorio original.'
        );
    }

    const sourceConfig = path.join(sourceDir, 'config.toml');
    const sourceSeed = path.join(sourceDir, 'seed.sql');
    if (!fs.existsSync(sourceConfig)) {
        throw new Error(`Falta archivo obligatorio: ${sourceConfig}`);
    }
    if (!fs.existsSync(sourceSeed)) {
        throw new Error(`Falta archivo obligatorio: ${sourceSeed}`);
    }

    // 2. Verificar que el workdir aislado no contenga metadatos de enlace remoto
    checkNoRemoteLinkMetadata(targetSupabaseDir);

    // 3. Leer y planificar mapeo determinista de migraciones antes de escribir
    const originalFiles = fs
        .readdirSync(sourceMigrationsDir, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith('.sql'))
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b, 'en'));

    if (originalFiles.length === 0) {
        throw new Error(`No se encontraron archivos .sql en ${sourceMigrationsDir}`);
    }

    const seenVersions = new Map();
    const mapping = [];

    for (const originalName of originalFiles) {
        const { version, localName } = normalizeMigrationName(originalName);
        if (seenVersions.has(version)) {
            throw new Error(
                `COLISION DE VERSION DETECTADA (${version}): "${seenVersions.get(version)}" y "${originalName}".`
            );
        }
        seenVersions.set(version, originalName);

        const srcPath = path.join(sourceMigrationsDir, originalName);
        const dstPath = path.join(targetMigrationsDir, localName);
        mapping.push({
            originalName,
            version,
            localName,
            srcPath,
            dstPath,
            sha256: sha256File(srcPath),
        });
    }

    // Comprobar que el orden lexicografico de las versiones locales coincide con el orden original
    const sortedByVersion = [...mapping].sort((a, b) => a.version.localeCompare(b.version, 'en'));
    for (let i = 0; i < mapping.length; i++) {
        if (mapping[i].originalName !== sortedByVersion[i].originalName) {
            throw new Error(
                `DESORDEN DE EJECUCION DETECTADO en indice ${i}: origen="${mapping[i].originalName}" vs version="${sortedByVersion[i].originalName}".`
            );
        }
    }

    // 4. Preparar estructura destino (sin tocar archivos ajenos al subdirectorio aislado)
    fs.mkdirSync(targetMigrationsDir, { recursive: true });

    // Copiar config.toml y seed.sql (nunca .temp/)
    const targetConfig = path.join(targetSupabaseDir, 'config.toml');
    const targetSeed = path.join(targetSupabaseDir, 'seed.sql');
    fs.copyFileSync(sourceConfig, targetConfig);
    fs.copyFileSync(sourceSeed, targetSeed);

    const cfgHashSrc = sha256File(sourceConfig);
    const cfgHashDst = sha256File(targetConfig);
    const seedHashSrc = sha256File(sourceSeed);
    const seedHashDst = sha256File(targetSeed);
    if (cfgHashSrc !== cfgHashDst || seedHashSrc !== seedHashDst) {
        throw new Error('Fallo verificacion SHA-256 al copiar config.toml o seed.sql.');
    }

    // Limpiar unicamente archivos .sql obsoletos dentro de <workdir>/supabase/migrations/
    const expectedLocalNames = new Set(mapping.map((m) => m.localName));
    for (const entry of fs.readdirSync(targetMigrationsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.sql') && !expectedLocalNames.has(entry.name)) {
            fs.unlinkSync(path.join(targetMigrationsDir, entry.name));
        }
    }

    // Copiar cada migracion sin alterar contenido y verificar SHA-256
    for (const item of mapping) {
        fs.copyFileSync(item.srcPath, item.dstPath);
        const dstHash = sha256File(item.dstPath);
        if (dstHash !== item.sha256) {
            throw new Error(
                `Integridad SHA-256 fallida para ${item.localName}: esperado=${item.sha256}, real=${dstHash}`
            );
        }
    }

    // Verificacion final de ausencia de metadatos remotos
    checkNoRemoteLinkMetadata(targetSupabaseDir);

    // Guardar manifiesto de mapeo dentro del workdir aislado (fuera del repo)
    const manifestPath = path.join(targetSupabaseDir, 'migrations-mapping.json');
    fs.writeFileSync(
        manifestPath,
        JSON.stringify(
            {
                generado_en: new Date().toISOString(),
                total_migraciones: mapping.length,
                config_sha256: cfgHashDst,
                seed_sha256: seedHashDst,
                migraciones: mapping.map(({ originalName, version, localName, sha256 }) => ({
                    original: originalName,
                    version_local: version,
                    archivo_local: localName,
                    sha256,
                })),
            },
            null,
            2
        ) + '\n',
        'utf8'
    );

    console.log(`Workdir aislado sincronizado correctamente (${mapping.length} migraciones verificadas por SHA-256).`);
    console.log(`- config.toml SHA-256: ${cfgHashDst}`);
    console.log(`- seed.sql    SHA-256: ${seedHashDst}`);
    console.log('\nMapeo determinista de migraciones:');
    for (const item of mapping) {
        console.log(
            `  ${item.originalName}  ->  ${item.localName}  (version=${item.version}, sha256=${item.sha256.slice(0, 16)}...)`
        );
    }
}

try {
    main();
} catch (err) {
    console.error('ERROR:', err.message);
    process.exit(1);
}
