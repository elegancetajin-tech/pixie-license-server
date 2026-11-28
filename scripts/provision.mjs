#!/usr/bin/env node
/**
 * One-command provisioning for the pixieBDSm licence service.
 *
 * Reads ~/.pixie-setup.env (mode 0600), then:
 *   1. checks the Google Sheet and creates the tabs
 *   2. creates/pushes the GitHub repo
 *   3. creates or updates the Render web service and its env vars
 *   4. waits for /healthz
 *   5. registers the Telegram webhook
 *   6. verifies /healthz and /v1/time
 *
 * Nothing is printed except status lines; secrets stay in the file.
 *
 *   node scripts/provision.mjs
 *   node scripts/provision.mjs --check     validate the file only
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createStore } from '../src/store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(HERE, '..');
const ENV_FILE = process.env.PIXIE_SETUP_ENV
  ? path.resolve(process.env.PIXIE_SETUP_ENV)
  : path.join(os.homedir(), '.pixie-setup.env');

const CHECK_ONLY = process.argv.includes('--check');
// Deploy without Google credentials: the service runs on the in-memory store.
// Useful to reserve the hostname and validate Render/Telegram before the
// service account exists. Never leave a production install in this mode.
const NO_SHEETS = process.argv.includes('--no-sheets');
const DEFAULT_URL = 'https://pixie-license.onrender.com';

function loadEnv(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`missing ${file} — copy .pixie-setup.env.example there and fill it`);
  }
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function saveEnv(file, env) {
  const lines = [
    '# pixieBDSm licence service — provisioning secrets',
    '# mode 0600. Do not commit. Revoke tokens after setup if you prefer.',
    '',
  ];
  for (const [key, value] of Object.entries(env)) {
    lines.push(`${key}=${value}`);
  }
  lines.push('');
  fs.writeFileSync(file, lines.join('\n'), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function need(env, key) {
  const value = (env[key] ?? '').trim();
  if (!value) throw new Error(`${key} is empty in ${ENV_FILE}`);
  return value;
}

function log(message) {
  console.log(`• ${message}`);
}

async function jsonFetch(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      accept: 'application/json',
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { status: response.status, ok: response.ok, body, headers: response.headers };
}

async function pollUntil(label, fn, { attempts = 120, delayMs = 5_000 } = {}) {
  let last = '';
  for (let i = 0; i < attempts; i += 1) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      last = error.message;
    }
    if (i > 0 && i % 12 === 0) log(`${label}: still waiting (${Math.round(i * delayMs / 1000)}s)`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`${label} timed out${last ? `: ${last}` : ''}`);
}

/* --------------------------------------------------------------- google */

/**
 * Newest service-account key sitting in the download folder. The console
 * saves it there with a generated name, so the operator does not have to
 * copy a path anywhere.
 */
function findDownloadedKey() {
  const dir = path.join(os.homedir(), 'Downloads');
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return null; }
  const candidates = entries
    .filter((name) => name.toLowerCase().endsWith('.json'))
    .map((name) => {
      const file = path.join(dir, name);
      try { return { file, mtime: fs.statSync(file).mtimeMs }; } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
  for (const candidate of candidates.slice(0, 40)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate.file, 'utf8'));
      if (parsed.type === 'service_account' && parsed.client_email && parsed.private_key) {
        return candidate.file;
      }
    } catch {
      // Not JSON, or not ours.
    }
  }
  return null;
}

async function preflightSheets(env) {
  const spreadsheetId = need(env, 'GOOGLE_SHEETS_ID');
  let keyPath = (env.GOOGLE_SERVICE_ACCOUNT_JSON_FILE || '').trim();
  if (!keyPath) {
    keyPath = findDownloadedKey() ?? '';
    if (keyPath) log(`sheets: using ${keyPath}`);
  }
  if (!keyPath) {
    throw new Error('no service account key: set GOOGLE_SERVICE_ACCOUNT_JSON_FILE or download one to ~/Downloads');
  }
  if (!fs.existsSync(keyPath)) {
    throw new Error(`GOOGLE_SERVICE_ACCOUNT_JSON_FILE does not exist: ${keyPath}`);
  }
  const serviceAccountJson = fs.readFileSync(keyPath, 'utf8');
  let parsed;
  try { parsed = JSON.parse(serviceAccountJson); } catch {
    throw new Error('service account file is not valid JSON');
  }
  if (!parsed.client_email) throw new Error('service account JSON has no client_email');

  log(`sheets: opening spreadsheet as ${parsed.client_email}`);
  const store = await createStore({
    sheets: { spreadsheetId, serviceAccountJson, tab: 'Licenses' },
    settings: { leaseDays: 10, enrollOpen: true, minVersion: 664 },
  });
  try {
    await store.init();
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/permission|403|forbidden/i.test(message)) {
      throw new Error(
        'the service account cannot open the spreadsheet — open\n'
        + `  https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit\n`
        + `and share it with ${parsed.client_email} as Editor`,
      );
    }
    throw new Error(`sheets init failed: ${message}`);
  }
  log('sheets: tabs ready (Licenses, Requests, Nonces, Settings, Audit, Revocations)');
  return { spreadsheetId, serviceAccountJson, clientEmail: parsed.client_email };
}

/* --------------------------------------------------------------- github */

async function github(env, sheets) {
  const token = need(env, 'GITHUB_TOKEN');
  const repoName = (env.GITHUB_REPO || 'pixie-license-server').trim();
  const api = (suffix, options = {}) => jsonFetch(`https://api.github.com${suffix}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'pixie-provision',
      ...(options.headers ?? {}),
    },
  });

  const user = await api('/user');
  if (!user.ok) throw new Error(`github: token rejected (${user.status})`);
  const owner = user.body.login;
  log(`github: authenticated as ${owner}`);

  const repoUrl = `https://github.com/${owner}/${repoName}`;
  const existing = await api(`/repos/${owner}/${repoName}`);
  if (existing.status === 404) {
    log(`github: creating public repo ${owner}/${repoName}`);
    const created = await api('/user/repos', {
      method: 'POST',
      body: JSON.stringify({
        name: repoName,
        description: 'pixieBDSm licence API — Node, Render, Telegram, Google Sheets',
        private: false,
        auto_init: false,
        has_issues: false,
        has_wiki: false,
        has_projects: false,
      }),
    });
    if (!created.ok) {
      throw new Error(`github: create failed (${created.status}) ${JSON.stringify(created.body).slice(0, 300)}`);
    }
  } else if (!existing.ok) {
    throw new Error(`github: repo lookup failed (${existing.status})`);
  } else {
    log(`github: repo exists ${owner}/${repoName}`);
  }

  try {
    execFileSync('git', ['-C', SERVER_DIR, 'branch', '-M', 'main'], { stdio: 'pipe' });
  } catch {
    // Already on main, or no branch yet.
  }
  const dirty = execFileSync('git', ['-C', SERVER_DIR, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
  if (dirty) {
    execFileSync('git', ['-C', SERVER_DIR, 'add', '-A'], { stdio: 'pipe' });
    execFileSync('git', ['-C', SERVER_DIR, '-c', 'commit.gpgsign=false',
      'commit', '-m', 'licence server: deployment snapshot'], { stdio: 'pipe' });
  }

  log('github: pushing main');
  const pushUrl = `https://x-access-token:${token}@github.com/${owner}/${repoName}.git`;
  try {
    execFileSync('git', ['-C', SERVER_DIR, 'push', '--force', pushUrl, 'main:main'], {
      stdio: 'pipe',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (error) {
    const stderr = error.stderr?.toString() ?? '';
    throw new Error(`github: push failed ${stderr.slice(0, 300)}`);
  }
  return { owner, repoName, repoUrl, branch: 'main' };
}

/* --------------------------------------------------------------- render */

async function renderApi(key, suffix, options = {}) {
  return jsonFetch(`https://api.render.com/v1${suffix}`, {
    ...options,
    headers: {
      authorization: `Bearer ${key}`,
      ...(options.headers ?? {}),
    },
    timeoutMs: 60_000,
  });
}

async function render(env, repo, sheets) {
  const key = need(env, 'RENDER_API_KEY');
  const serviceName = (env.RENDER_SERVICE_NAME || 'pixie-license').trim();
  const region = (env.RENDER_REGION || 'oregon').trim();

  const owners = await renderApi(key, '/owners?limit=20');
  if (!owners.ok) throw new Error(`render: key rejected (${owners.status})`);
  const ownerList = Array.isArray(owners.body) ? owners.body : [];
  const ownerId = env.RENDER_OWNER_ID
    || ownerList[0]?.owner?.id
    || ownerList[0]?.id;
  if (!ownerId) throw new Error('render: no workspace found for this key');

  const pem = fs.readFileSync(
    env.LEASE_KEY_FILE || path.join(SERVER_DIR, 'vendor-2-private-key.pem'),
    'utf8',
  ).replace(/\n/g, '\\n');

  const envVars = [
    { key: 'NODE_ENV', value: sheets ? 'production' : 'development' },
    { key: 'TRUST_PROXY', value: '1' },
    { key: 'GOOGLE_SHEETS_TAB', value: 'Licenses' },
    { key: 'LEASE_SIGNING_KID', value: 'vendor-2' },
    { key: 'LEASE_PREV_KIDS', value: 'vendor-1' },
    { key: 'LEASE_KEY_OVERLAP_UNTIL', value: '2026-12-27T00:00:00Z' },
    { key: 'DEFAULT_MIN_VERSION', value: '664' },
    { key: 'DEFAULT_LEASE_DAYS', value: '10' },
    { key: 'DEFAULT_ENROLL_OPEN', value: sheets ? 'true' : 'false' },
    { key: 'TELEGRAM_BOT_TOKEN', value: need(env, 'TELEGRAM_BOT_TOKEN') },
    { key: 'TELEGRAM_ADMIN_ID', value: need(env, 'TELEGRAM_ADMIN_ID') },
    { key: 'TELEGRAM_WEBHOOK_SECRET', value: need(env, 'TELEGRAM_WEBHOOK_SECRET') },
    { key: 'LEASE_SIGNING_KEY_PEM', value: pem },
  ];
  if (sheets) {
    envVars.push({ key: 'GOOGLE_SHEETS_ID', value: sheets.spreadsheetId });
    envVars.push({ key: 'GOOGLE_SERVICE_ACCOUNT_JSON', value: sheets.serviceAccountJson });
  } else {
    log('render: no Google credentials — deploying on the in-memory store');
  }

  const services = await renderApi(key, '/services?limit=100');
  if (!services.ok) throw new Error(`render: list failed (${services.status})`);
  const list = Array.isArray(services.body) ? services.body : [];
  let service = list.map((entry) => entry.service ?? entry).find((item) => item.name === serviceName);

  if (service) {
    log(`render: reusing service ${serviceName} (${service.id})`);
    const put = await renderApi(key, `/services/${service.id}/env-vars`, {
      method: 'PUT',
      body: JSON.stringify(envVars),
    });
    if (!put.ok) throw new Error(`render: env update failed (${put.status}) ${JSON.stringify(put.body).slice(0, 300)}`);
    const deploy = await renderApi(key, `/services/${service.id}/deploys`, {
      method: 'POST',
      body: JSON.stringify({ clearCache: 'do_not_clear' }),
    });
    if (!deploy.ok) throw new Error(`render: deploy failed (${deploy.status}) ${JSON.stringify(deploy.body).slice(0, 300)}`);
  } else {
    log(`render: creating web service ${serviceName} in ${region}`);
    const created = await renderApi(key, '/services', {
      method: 'POST',
      body: JSON.stringify({
        type: 'web_service',
        name: serviceName,
        ownerId,
        repo: repo.repoUrl,
        branch: repo.branch,
        autoDeployTrigger: 'commit',
        serviceDetails: {
          runtime: 'node',
          plan: 'free',
          region,
          healthCheckPath: '/healthz',
          envSpecificDetails: {
            buildCommand: 'npm ci',
            startCommand: 'npm start',
          },
        },
        envVars,
      }),
    });
    if (!created.ok) {
      throw new Error(`render: create failed (${created.status}) ${JSON.stringify(created.body).slice(0, 500)}`);
    }
    service = created.body.service ?? created.body;
    if (!service?.id) {
      throw new Error(`render: create returned no service id ${JSON.stringify(created.body).slice(0, 300)}`);
    }
    log(`render: created ${service.id}`);
  }

  const url = await pollUntil('render: first deploy', async () => {
    const current = await renderApi(key, `/services/${service.id}`);
    if (!current.ok) return undefined;
    const detail = current.body.service ?? current.body;
    const candidate = detail.serviceDetails?.url;
    if (!candidate) return undefined;
    const health = await jsonFetch(`${candidate}/healthz`, { timeoutMs: 15_000 }).catch(() => undefined);
    if (health?.ok && health.body?.ok) return candidate;
    return undefined;
  }, { attempts: 120, delayMs: 5_000 });

  log(`render: live at ${url}`);
  return { id: service.id, url, serviceName };
}

/* -------------------------------------------------------------- telegram */

async function telegram(env, apiUrl) {
  const token = need(env, 'TELEGRAM_BOT_TOKEN');
  const secret = need(env, 'TELEGRAM_WEBHOOK_SECRET');
  const admin = need(env, 'TELEGRAM_ADMIN_ID');
  const hook = `${apiUrl.replace(/\/$/, '')}/telegram/webhook`;

  const me = await jsonFetch(`https://api.telegram.org/bot${token}/getMe`);
  if (!me.ok || !me.body?.ok) throw new Error('telegram: bot token rejected');
  log(`telegram: bot @${me.body.result.username}`);

  const set = await jsonFetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: 'POST',
    body: JSON.stringify({
      url: hook,
      secret_token: secret,
      allowed_updates: ['message', 'callback_query'],
    }),
  });
  if (!set.ok || !set.body?.ok) {
    throw new Error(`telegram: setWebhook failed ${JSON.stringify(set.body).slice(0, 300)}`);
  }
  const info = await jsonFetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
  const result = info.body?.result ?? {};
  if (result.url !== hook) throw new Error(`telegram: webhook is ${result.url}, expected ${hook}`);
  if (result.last_error_message) log(`telegram: warning ${result.last_error_message}`);
  log(`telegram: webhook set, admin id ${admin}`);
  return hook;
}

/* ----------------------------------------------------------------- main */

async function verify(apiUrl, expectedStorage) {
  const health = await pollUntil('verify: /healthz', async () => {
    const response = await jsonFetch(`${apiUrl}/healthz`, { timeoutMs: 20_000 });
    return response.ok ? response.body : undefined;
  }, { attempts: 24, delayMs: 5_000 });

  if (health.kid !== 'vendor-2') throw new Error(`healthz kid is ${health.kid}, expected vendor-2`);
  if (health.storage !== expectedStorage) {
    throw new Error(`healthz storage is ${health.storage}, expected ${expectedStorage}`);
  }
  log(`verify: healthz ok kid=${health.kid} minVersion=${health.minVersion} storage=${health.storage}`);

  const time = await jsonFetch(`${apiUrl}/v1/time`, { timeoutMs: 20_000 });
  if (!time.ok || !time.body?.anchor) throw new Error('verify: /v1/time has no anchor');
  log(`verify: /v1/time ok kid=${time.body.kid} now=${time.body.now}`);
  return health;
}

async function main() {
  if (!fs.existsSync(ENV_FILE)) {
    throw new Error(`create ${ENV_FILE} from license-server/.pixie-setup.env.example`);
  }
  const env = loadEnv(ENV_FILE);

  if (!env.TELEGRAM_WEBHOOK_SECRET) {
    env.TELEGRAM_WEBHOOK_SECRET = crypto.randomBytes(32).toString('hex');
    saveEnv(ENV_FILE, env);
    log('generated TELEGRAM_WEBHOOK_SECRET');
  }

  const required = [
    'GITHUB_TOKEN', 'RENDER_API_KEY', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_ADMIN_ID',
  ];
  if (!NO_SHEETS) {
    required.push('GOOGLE_SHEETS_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON_FILE');
  }
  for (const key of required) need(env, key);

  if (!/^\d+$/.test(env.TELEGRAM_ADMIN_ID)) {
    throw new Error('TELEGRAM_ADMIN_ID must be numeric');
  }
  if (!fs.existsSync(env.LEASE_KEY_FILE || path.join(SERVER_DIR, 'vendor-2-private-key.pem'))) {
    throw new Error('vendor-2-private-key.pem is missing');
  }

  log(`config: ${ENV_FILE}`);
  if (CHECK_ONLY) {
    log('check: fields present; not deploying');
    return;
  }

  const sheets = NO_SHEETS ? null : await preflightSheets(env);
  const repo = await github(env, sheets);
  const service = await render(env, repo, sheets);
  const hook = await telegram(env, service.url);
  await verify(service.url, sheets ? 'sheets' : 'memory');

  console.log('');
  console.log('setup complete');
  console.log(`  api      ${service.url}`);
  console.log(`  webhook  ${hook}`);
  console.log(`  sheets   ${sheets ? sheets.spreadsheetId : 'none — in-memory store'}`);
  console.log(`  repo     ${repo.repoUrl}`);
  if (!sheets) {
    console.log('');
    console.log('WARNING: state is in memory. Licences, revocations and settings');
    console.log('are lost on every restart. Re-run without --no-sheets once the');
    console.log('Google service account key is in place.');
  }
  if (service.url !== DEFAULT_URL) {
    console.log('');
    console.log('The APK points at ' + DEFAULT_URL);
    console.log('Rebuild with: ./gradlew :app:assembleRelease -PpixieLicenseUrl=' + service.url);
  }
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exit(1);
});
