#!/usr/bin/env node
/**
 * Copies licence state between backends.
 *
 *   npm run migrate -- --from sheets --to firestore --dry-run
 *   npm run migrate -- --from sheets --to firestore
 *
 * Credentials come from the environment, or from a setup file when
 * `--env-file` is given (default ~/.pixie-setup.env, which the provisioner
 * writes). File paths are accepted through *_FILE variables.
 *
 * Licences, revocations and settings are copied. Requests and nonces are
 * opt-in: they are short-lived and a device re-enrols or re-challenges by
 * itself. Existing target documents are skipped unless --force.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { migrateStores } from '../src/migrate.js';
import { createStore } from '../src/store.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : undefined;
};

const DRY = flag('dry-run');
const FORCE = flag('force');
const WITH_REQUESTS = flag('with-requests');
const WITH_NONCES = flag('with-nonces');
const ENV_FILE = value('env-file') ?? path.join(os.homedir(), '.pixie-setup.env');

function log(message) {
    console.log(`• ${message}`);
}

/** KEY=value lines, comments and quotes handled, does not override process env. */
function loadSetupFile(file) {
    if (!file || !fs.existsSync(file)) return {};
    const out = {};
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq < 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let raw = trimmed.slice(eq + 1).trim();
        if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
            raw = raw.slice(1, -1);
        }
        out[key] = raw;
    }
    return out;
}

function readJsonFile(file) {
    if (!file) return '';
    if (!fs.existsSync(file)) throw new Error(`no such file: ${file}`);
    return fs.readFileSync(file, 'utf8');
}

/** Merges process env with the setup file, resolving *_FILE pointers. */
function resolveEnv() {
    const setup = loadSetupFile(ENV_FILE);
    const merged = { ...setup, ...process.env };
    const firestoreJson = merged.FIREBASE_SERVICE_ACCOUNT_JSON
        || readJsonFile(merged.FIREBASE_SERVICE_ACCOUNT_JSON_FILE);
    const sheetsJson = merged.GOOGLE_SERVICE_ACCOUNT_JSON
        || readJsonFile(merged.GOOGLE_SERVICE_ACCOUNT_JSON_FILE);
    return {
        firestore: firestoreJson
            ? {
                serviceAccountJson: firestoreJson,
                projectId: merged.FIREBASE_PROJECT_ID || undefined,
                databaseId: merged.FIREBASE_DATABASE_ID || undefined,
            }
            : undefined,
        sheets: merged.GOOGLE_SHEETS_ID && sheetsJson
            ? {
                spreadsheetId: merged.GOOGLE_SHEETS_ID,
                serviceAccountJson: sheetsJson,
                tab: merged.GOOGLE_SHEETS_TAB || 'Licenses',
            }
            : undefined,
    };
}

function buildConfig(env, backend) {
    const config = {
        firestore: backend === 'firestore' ? env.firestore : undefined,
        sheets: backend === 'sheets' ? env.sheets : undefined,
        settings: { leaseDays: 10, enrollOpen: true, minVersion: 664 },
    };
    if (backend === 'firestore' && !config.firestore) {
        throw new Error('no Firestore credentials: set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_JSON_FILE');
    }
    if (backend === 'sheets' && !config.sheets) {
        throw new Error('no Sheets credentials: set GOOGLE_SHEETS_ID and GOOGLE_SERVICE_ACCOUNT_JSON(_FILE)');
    }
    return config;
}

async function openStore(env, backend) {
    const store = await createStore(buildConfig(env, backend));
    if (store.constructor.name === 'MemoryStore') {
        throw new Error(`backend ${backend} resolved to memory; check the credentials`);
    }
    return store;
}

function describe(backend, env) {
    if (backend === 'firestore') {
        let project = 'unknown';
        try { project = JSON.parse(env.firestore.serviceAccountJson).project_id ?? project; } catch { /* validated on open */ }
        return `firestore project ${project}`;
    }
    return `sheets ${env.sheets.spreadsheetId}`;
}

async function main() {
    const env = resolveEnv();
    const from = value('from') ?? (env.sheets ? 'sheets' : 'firestore');
    const to = value('to') ?? (env.firestore ? 'firestore' : 'sheets');
    if (from === to) {
        const other = from === 'firestore' ? 'sheets' : 'firestore';
        throw new Error(
            `both sides are ${from}. Set the ${other} credentials and pass --${other === 'sheets' ? 'from sheets --to firestore' : 'from firestore --to sheets'}, `
            + 'or pass --from and --to explicitly.',
        );
    }

    log(`source ${describe(from, env)}`);
    log(`target ${describe(to, env)}`);
    if (DRY) log('dry run: nothing is written');

    const source = await openStore(env, from);
    const target = await openStore(env, to);

    const result = await migrateStores(source, target, {
        force: FORCE,
        dryRun: DRY,
        requests: WITH_REQUESTS,
        nonces: WITH_NONCES,
    });

    const settings = source.settings();
    console.log('');
    console.log(`licences     ${result.licenses.written} written, ${result.licenses.skipped} already present`);
    console.log(`revocations  ${result.revocations.written} written, ${result.revocations.skipped} already present`);
    if (WITH_REQUESTS) console.log(`requests     ${result.requests.written} written, ${result.requests.skipped} already present`);
    if (WITH_NONCES) console.log(`nonces       ${result.nonces.written} written, ${result.nonces.skipped} already present`);
    console.log(`settings     leaseDays=${settings.leaseDays} minVersion=${settings.minVersion} enrollOpen=${settings.enrollOpen}${result.settings ? '' : ' (dry run)'}`);
    console.log(`target now   ${result.summary.licenses} licences (${result.summary.active} active, ${result.summary.permanent} permanent)`);
    if (DRY) console.log('dry run: no changes were made');
}

main().catch((error) => {
    console.error(`error: ${error.message}`);
    process.exit(1);
});
