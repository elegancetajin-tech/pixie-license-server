import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { AUDIENCE, ISSUER, fingerprintOf, parseP256Spki, verifyDeviceSignature, } from './crypto.js';
import { Mutex, newAuditId, newLicenseId, newRequestId, randomToken, sha256, } from './util.js';
const PublicKey = z.string().min(40).max(400);
const VersionCode = z.number().int().min(1).max(2_000_000_000);
const ChallengeSchema = z.object({ publicKey: PublicKey });
const EnrollSchema = z.object({
    publicKey: PublicKey,
    nonce: z.string().min(16).max(128),
    signature: z.string().min(40).max(300),
    label: z.string().max(64).optional(),
    appVersion: z.string().max(32).optional(),
    appVersionCode: VersionCode,
});
const RenewSchema = z.object({
    nonce: z.string().min(16).max(128),
    signature: z.string().min(40).max(300),
    appVersionCode: VersionCode,
});
const VersionSchema = z.object({ appVersionCode: VersionCode });
const DECISION_LOCK = new Mutex();
function fail(res, status, code, message, extra = {}) {
    return res.status(status).json({ error: code, message, ...extra });
}
function tokenMatches(token, hash) {
    const a = Buffer.from(sha256(token), 'hex');
    const b = Buffer.from(hash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function secretMatches(given, expected) {
    if (!given || !expected)
        return false;
    const a = Buffer.from(given, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function fmtDate(ms) {
    return new Date(ms).toISOString().slice(0, 10);
}
function appLabel(request) {
    return request.appVersion ?? '—';
}
export function createApp(deps) {
    const { config, store, telegram, signer } = deps;
    const now = deps.now ?? (() => Date.now());
    const app = express();
    app.disable('x-powered-by');
    if (config.trustProxy)
        app.set('trust proxy', 1);
    app.use(helmet());
    app.use(express.json({ limit: '16kb' }));
    const skip = config.env === 'test';
    const enrollLimit = rateLimit({
        windowMs: 60 * 60_000, limit: 10, standardHeaders: 'draft-7',
        legacyHeaders: false, skip: () => skip,
    });
    const pollLimit = rateLimit({
        windowMs: 60_000, limit: 60, standardHeaders: 'draft-7',
        legacyHeaders: false, skip: () => skip,
    });
    const renewLimit = rateLimit({
        windowMs: 60 * 60_000, limit: 20, standardHeaders: 'draft-7',
        legacyHeaders: false, skip: () => skip,
    });
    const hookLimit = rateLimit({
        windowMs: 60_000, limit: 120, standardHeaders: 'draft-7',
        legacyHeaders: false, skip: () => skip,
    });
    async function audit(actor, action, target, detail = '') {
        await store.audit({
            id: newAuditId(),
            ts: now(),
            actor,
            action,
            target,
            detail,
        });
    }
    async function issueLease(license) {
        const settings = store.settings();
        const permanent = Boolean(license.permanent);
        const lease = await signer.sign({
            licenseId: license.licenseId,
            fingerprint: license.fingerprint,
            days: permanent ? 0 : settings.leaseDays,
            permanent,
            minVersion: settings.minVersion,
        }, now());
        license.leaseJws = lease.jws;
        license.expiresAt = lease.expiresAt * 1000;
        license.lastRenewAt = now();
        await store.putLicense(license);
        return lease.jws;
    }
    function requireVersion(res, appVersionCode) {
        const settings = store.settings();
        if (appVersionCode >= settings.minVersion)
            return true;
        fail(res, 426, 'update_required', 'this app build is older than the minimum', {
            minVersion: settings.minVersion,
        });
        return false;
    }
    app.get('/healthz', (_req, res) => res.json({
        ok: true,
        version: 2,
        kid: signer.kid,
        prevKids: config.signing.prevKids,
        overlapUntil: config.signing.overlapUntil ?? null,
        minVersion: store.settings().minVersion,
        storage: config.storage ?? (config.sheets.spreadsheetId ? 'sheets' : 'memory'),
    }));
    /* --------------------------------------------------------- server time */
    app.get('/v1/time', pollLimit, async (_req, res) => {
        const anchor = await signer.anchor(now());
        return res.json({
            anchor: anchor.anchor,
            kid: signer.kid,
            now: anchor.now,
            expiresIn: 300,
        });
    });
    /* -------------------------------------------------------------- enroll */
    app.post('/v1/enroll/challenge', enrollLimit, async (req, res) => {
        const parsed = ChallengeSchema.safeParse(req.body);
        if (!parsed.success)
            return fail(res, 400, 'bad_request', 'publicKey is required');
        const der = parseP256Spki(parsed.data.publicKey);
        if (!der)
            return fail(res, 400, 'bad_key', 'expected a P-256 SPKI public key, base64');
        const fingerprint = fingerprintOf(der);
        const existing = await store.findLicenseByFingerprint(fingerprint);
        if (existing && existing.status !== 'active') {
            await audit('api', 'enroll_refused', fingerprint, `license is ${existing.status}`);
            return fail(res, 403, 'blocked', 'this device is blocked', { status: existing.status });
        }
        const nonce = randomToken(24);
        await store.putNonce({
            value: nonce,
            purpose: 'enroll',
            binding: fingerprint,
            expiresAt: now() + 5 * 60_000,
            createdAt: now(),
        });
        return res.json({ nonce, expiresIn: 300 });
    });
    app.post('/v1/enroll', enrollLimit, async (req, res) => {
        const parsed = EnrollSchema.safeParse(req.body);
        if (!parsed.success) {
            return fail(res, 400, 'bad_request', 'publicKey, nonce, signature and appVersionCode are required');
        }
        if (!requireVersion(res, parsed.data.appVersionCode))
            return;
        const der = parseP256Spki(parsed.data.publicKey);
        if (!der)
            return fail(res, 400, 'bad_key', 'expected a P-256 SPKI public key, base64');
        const fingerprint = fingerprintOf(der);
        const nonce = await store.takeNonce(parsed.data.nonce, 'enroll', fingerprint, now());
        if (!nonce)
            return fail(res, 401, 'bad_nonce', 'nonce is unknown, used or expired');
        const signed = Buffer.from(`enroll:${fingerprint}:${nonce.value}`, 'utf8');
        if (!verifyDeviceSignature(der, signed, Buffer.from(parsed.data.signature, 'base64'))) {
            await audit('api', 'enroll_bad_signature', fingerprint);
            return fail(res, 401, 'bad_signature', 'device signature does not verify');
        }
        const settings = store.settings();
        const existingLicense = await store.findLicenseByFingerprint(fingerprint);
        if (existingLicense && existingLicense.status !== 'active') {
            await audit('api', 'enroll_refused', fingerprint, `license ${existingLicense.licenseId} is ${existingLicense.status}`);
            return fail(res, 403, 'blocked', 'this device is blocked', {
                status: existingLicense.status,
            });
        }
        // A device that already holds an active licence (reinstall, cleared data,
        // same Keystore key) gets a fresh lease straight away. The public key is
        // the identity, and a lease is useless without the private key.
        if (existingLicense) {
            const lease = await issueLease(existingLicense);
            await audit('api', 'enroll_known', existingLicense.licenseId, 'fresh lease');
            return res.json({
                requestId: '',
                pollToken: '',
                status: 'approved',
                licenseId: existingLicense.licenseId,
                lease,
            });
        }
        if (!settings.enrollOpen) {
            return fail(res, 403, 'enroll_closed', 'enrolment is closed');
        }
        const pollToken = randomToken();
        const request = {
            requestId: newRequestId(),
            fingerprint,
            publicKey: parsed.data.publicKey,
            pollTokenHash: sha256(pollToken),
            status: 'pending',
            createdAt: now(),
            label: parsed.data.label,
            appVersion: parsed.data.appVersion,
        };
        const pending = await store.findPendingByFingerprint(fingerprint);
        if (pending) {
            pending.pollTokenHash = request.pollTokenHash;
            await store.putRequest(pending);
            return res.json({
                requestId: pending.requestId,
                pollToken,
                status: pending.status,
            });
        }
        await store.putRequest(request);
        await audit('api', 'enroll', fingerprint, `request ${request.requestId} app ${appLabel(request)}`);
        const text = [
            '<b>Licence request</b>',
            `device <code>${fingerprint.slice(0, 16)}…</code>`,
            `label ${parsed.data.label ?? '—'}`,
            `app ${parsed.data.appVersion ?? '—'} (${parsed.data.appVersionCode})`,
            `request <code>${request.requestId}</code>`,
            '',
            `lease ${settings.leaseDays} days · min ${settings.minVersion}`,
        ].join('\n');
        try {
            await telegram.sendMessage(config.telegram.adminId, text, [[
                    { text: 'Approve', callback_data: `ap:${request.requestId}` },
                    { text: 'Reject', callback_data: `rj:${request.requestId}` },
                ]]);
        }
        catch (error) {
            // The request is already durable. A bot that cannot reach the admin
            // (never pressed Start, blocked, Telegram down) must not fail the
            // device; /pending and /approve still work from the admin side.
            await audit('api', 'notify_failed', request.requestId, String(error?.message ?? error).slice(0, 160));
        }
        return res.json({ requestId: request.requestId, pollToken, status: 'pending' });
    });
    /* ---------------------------------------------------------------- poll */
    app.get('/v1/lease/:requestId', pollLimit, async (req, res) => {
        const token = req.header('x-poll-token');
        if (!token)
            return fail(res, 401, 'no_token', 'x-poll-token is required');
        const request = await store.getRequest(String(req.params.requestId));
        if (!request)
            return fail(res, 404, 'unknown_request', 'no such request');
        if (!tokenMatches(token, request.pollTokenHash)) {
            return fail(res, 401, 'bad_token', 'poll token does not match');
        }
        if (request.status === 'pending')
            return res.json({ status: 'pending' });
        if (request.status === 'rejected') {
            return res.json({ status: 'rejected', reason: request.reason ?? 'rejected' });
        }
        const license = request.licenseId ? await store.getLicense(request.licenseId) : undefined;
        if (!license)
            return fail(res, 409, 'missing_license', 'approved request has no license');
        if (license.status !== 'active') {
            return fail(res, 403, 'inactive', `license is ${license.status}`, { status: license.status });
        }
        // Poll hands back the lease that was issued with the approval. It does
        // not mint a new one: after expiry the device must prove key possession
        // through /v1/challenge and /v1/renew.
        if (!license.leaseJws || license.expiresAt <= now()) {
            return res.json({
                status: 'expired',
                licenseId: license.licenseId,
                expiresAt: license.expiresAt,
            });
        }
        return res.json({
            status: 'approved',
            licenseId: license.licenseId,
            lease: license.leaseJws,
            expiresAt: license.expiresAt,
        });
    });
    /* ----------------------------------------------------------- challenge */
    app.post('/v1/challenge/:licenseId', renewLimit, async (req, res) => {
        const parsed = VersionSchema.safeParse(req.body);
        if (!parsed.success)
            return fail(res, 400, 'bad_request', 'appVersionCode is required');
        if (!requireVersion(res, parsed.data.appVersionCode))
            return;
        const license = await store.getLicense(String(req.params.licenseId));
        if (!license)
            return fail(res, 404, 'unknown_license', 'no such license');
        if (license.status !== 'active') {
            return fail(res, 403, 'inactive', `license is ${license.status}`, { status: license.status });
        }
        const nonce = randomToken(24);
        await store.putNonce({
            value: nonce,
            purpose: 'renew',
            binding: license.licenseId,
            expiresAt: now() + 5 * 60_000,
            createdAt: now(),
        });
        return res.json({ nonce, expiresIn: 300 });
    });
    /* --------------------------------------------------------------- renew */
    app.post('/v1/renew/:licenseId', renewLimit, async (req, res) => {
        const parsed = RenewSchema.safeParse(req.body);
        if (!parsed.success) {
            return fail(res, 400, 'bad_request', 'nonce, signature and appVersionCode are required');
        }
        if (!requireVersion(res, parsed.data.appVersionCode))
            return;
        const license = await store.getLicense(String(req.params.licenseId));
        if (!license)
            return fail(res, 404, 'unknown_license', 'no such license');
        if (license.status !== 'active') {
            return fail(res, 403, 'inactive', `license is ${license.status}`, { status: license.status });
        }
        const nonce = await store.takeNonce(parsed.data.nonce, 'renew', license.licenseId, now());
        if (!nonce)
            return fail(res, 401, 'bad_nonce', 'nonce is unknown, used or expired');
        const signed = Buffer.from(`renew:${license.licenseId}:${nonce.value}`, 'utf8');
        const der = Buffer.from(license.publicKey, 'base64');
        if (!verifyDeviceSignature(der, signed, Buffer.from(parsed.data.signature, 'base64'))) {
            await audit('api', 'renew_bad_signature', license.licenseId);
            return fail(res, 401, 'bad_signature', 'device signature does not verify');
        }
        // "Renew only if active" means licence status, not lease age: a device
        // offline past expiry renews and unlocks without a second approval.
        const wasExpired = license.expiresAt <= now();
        const lease = await issueLease(license);
        await audit('device', wasExpired ? 'renew_after_expiry' : 'renew', license.licenseId, `until ${fmtDate(license.expiresAt)}`);
        return res.json({
            licenseId: license.licenseId,
            lease,
            expiresAt: license.expiresAt,
        });
    });
    /* ------------------------------------------------------------ telegram */
    app.post('/telegram/webhook', hookLimit, async (req, res) => {
        const secret = req.header('x-telegram-bot-api-secret-token');
        if (!secretMatches(secret, config.telegram.webhookSecret)) {
            return fail(res, 401, 'bad_secret', 'webhook secret does not match');
        }
        try {
            await handleUpdate(req.body);
        }
        catch (error) {
            await audit('telegram', 'update_failed', '', error.message.slice(0, 200));
        }
        return res.status(200).json({ ok: true });
    });
    /* --------------------------------------------------------------- admin */
    async function decide(requestId, approve, actor) {
        return DECISION_LOCK.run(async () => {
            const request = await store.getRequest(requestId);
            if (!request)
                return { ok: false, message: 'unknown request' };
            if (request.status !== 'pending')
                return { ok: false, message: `already ${request.status}` };
            if (!approve) {
                request.status = 'rejected';
                request.decidedAt = now();
                request.decidedBy = actor;
                await store.putRequest(request);
                await audit(actor, 'reject', request.fingerprint, requestId);
                return { ok: true, message: 'rejected' };
            }
            const existing = await store.findLicenseByFingerprint(request.fingerprint);
            if (existing && existing.status !== 'active') {
                return { ok: false, message: `device is ${existing.status}` };
            }
            let license = existing;
            if (!license) {
                license = {
                    licenseId: newLicenseId(),
                    fingerprint: request.fingerprint,
                    publicKey: request.publicKey,
                    status: 'active',
                    issuedAt: now(),
                    expiresAt: 0,
                    lastRenewAt: 0,
                    label: request.label,
                    appVersion: request.appVersion,
                };
                await store.putLicense(license);
            }
            await issueLease(license);
            request.status = 'approved';
            request.decidedAt = now();
            request.decidedBy = actor;
            request.licenseId = license.licenseId;
            await store.putRequest(request);
            await audit(actor, 'approve', request.fingerprint, `${license.licenseId} until ${fmtDate(license.expiresAt)}`);
            return { ok: true, message: `approved ${license.licenseId}`, license };
        });
    }
    async function handleUpdate(update) {
        const admin = config.telegram.adminId;
        const callback = update.callback_query;
        if (callback) {
            if (String(callback.from?.id ?? '') !== admin) {
                await telegram.answerCallback(callback.id, 'Not your call');
                return;
            }
            const [action, requestId] = (callback.data ?? '').split(':');
            if (!requestId || (action !== 'ap' && action !== 'rj')) {
                await telegram.answerCallback(callback.id, 'Malformed');
                return;
            }
            const result = await decide(requestId, action === 'ap', `tg:${admin}`);
            await telegram.answerCallback(callback.id, result.message);
            const chatId = String(callback.message?.chat?.id ?? admin);
            const messageId = callback.message?.message_id;
            if (messageId) {
                await telegram.editMessage(chatId, messageId, `<b>${result.ok ? (action === 'ap' ? 'Approved' : 'Rejected') : 'Ignored'}</b>\n` +
                    `request <code>${requestId}</code>\n${result.message}`);
            }
            return;
        }
        const message = update.message;
        if (!message?.text || String(message.from?.id ?? '') !== admin)
            return;
        const text = message.text.trim();
        if (!text.startsWith('/'))
            return;
        const [rawCommand, ...args] = text.split(/\s+/);
        const command = rawCommand.replace(/@.*$/, '');
        const reply = async (body) => {
            await telegram.sendMessage(String(message.chat?.id ?? admin), body);
        };
        switch (command) {
            case '/start':
            case '/help':
                await reply([
                    '<b>Licence admin</b>',
                    '/pending — waiting requests',
                    '/list [n] — licences, newest first',
                    '/revoke &lt;licenseId&gt;',
                    '/ban &lt;licenseId|fingerprint&gt;',
                    '/unban &lt;licenseId&gt;',
                    '/replace &lt;licenseId&gt; &lt;requestId&gt; — move a licence to a new device',
                    '/permanent &lt;licenseId&gt; — no expiry, no renewal, no warnings',
                    '/temporary &lt;licenseId&gt; — back to the standard lease',
                    '/settings — current policy and key ids',
                    '/set leaseDays &lt;1-30&gt;',
                    '/set enrollOpen &lt;true|false&gt;',
                    '/set minVersion &lt;versionCode&gt;',
                    '/audit [n] — last actions',
                ].join('\n'));
                return;
            case '/pending': {
                const pending = await store.listRequests('pending');
                if (!pending.length)
                    return reply('No pending requests.');
                const lines = pending.slice(0, 20).map((p) => `<code>${p.requestId}</code>  ${p.fingerprint.slice(0, 12)}…  ` +
                    `${p.label ?? '—'}  app ${p.appVersion ?? '?'}`);
                return reply(`<b>${pending.length} pending</b>\n${lines.join('\n')}`);
            }
            case '/list': {
                const n = Math.min(Number(args[0]) || 10, 50);
                const licenses = (await store.listLicenses()).slice(0, n);
                if (!licenses.length)
                    return reply('No licences yet.');
                const lines = licenses.map((l) => `${l.status === 'active' ? '✅' : '⛔'} <code>${l.licenseId}</code>  ` +
                    `${l.fingerprint.slice(0, 10)}…  ${l.status}  ` +
                    `${l.permanent ? 'permanent' : `exp ${fmtDate(l.expiresAt)}`}`);
                return reply(lines.join('\n'));
            }
            case '/revoke':
            case '/ban':
            case '/unban': {
                const target = args[0];
                if (!target)
                    return reply('Give a licenseId or fingerprint.');
                const license = await store.getLicense(target)
                    ?? await store.findLicenseByFingerprint(target)
                    ?? (await store.listLicenses()).find((l) => l.fingerprint.startsWith(target));
                if (!license)
                    return reply('Not found.');
                license.status = command === '/unban'
                    ? 'active'
                    : command === '/ban' ? 'banned' : 'revoked';
                await store.putLicense(license);
                if (license.status !== 'active') {
                    await store.addRevocation({
                        licenseId: license.licenseId,
                        fingerprint: license.fingerprint,
                        reason: command.slice(1),
                        at: now(),
                        actor: `tg:${admin}`,
                    });
                }
                await audit(`tg:${admin}`, command.slice(1), license.licenseId, license.status);
                const note = license.permanent && license.status !== 'active'
                    ? '\nThis is a permanent licence: the device keeps working offline until it next contacts the server, which may be never. Only /temporary plus a forced reconnect bounds it.'
                    : '\nA device keeps its current lease until it expires.';
                return reply(`<code>${license.licenseId}</code> is now <b>${license.status}</b>.${note}`);
            }
            case '/replace': {
                const [licenseId, requestId] = args;
                if (!licenseId || !requestId) {
                    return reply('Usage: /replace <licenseId> <requestId>');
                }
                const license = await store.getLicense(licenseId);
                if (!license)
                    return reply('Unknown licence.');
                if (license.status !== 'active')
                    return reply(`Licence is ${license.status}.`);
                const request = await store.getRequest(requestId);
                if (!request || request.status !== 'pending') {
                    return reply('Unknown request, or it is already decided.');
                }
                const previous = license.fingerprint;
                license.fingerprint = request.fingerprint;
                license.publicKey = request.publicKey;
                license.replacedFrom = previous;
                license.appVersion = request.appVersion ?? license.appVersion;
                license.label = request.label ?? license.label;
                await issueLease(license);
                request.status = 'approved';
                request.decidedAt = now();
                request.decidedBy = `tg:${admin}`;
                request.licenseId = license.licenseId;
                await store.putRequest(request);
                await audit(`tg:${admin}`, 'replace_device', license.licenseId, `${previous.slice(0, 12)}… -> ${license.fingerprint.slice(0, 12)}…`);
                return reply(`<code>${license.licenseId}</code> moved to ` +
                    `<code>${license.fingerprint.slice(0, 12)}…</code>.\n` +
                    'The old device keeps its lease until expiry, then cannot renew.');
            }
            case '/permanent':
            case '/temporary': {
                const licenseId = args[0];
                if (!licenseId)
                    return reply(`Usage: ${command} <licenseId>`);
                const license = await store.getLicense(licenseId)
                    ?? await store.findLicenseByFingerprint(licenseId);
                if (!license)
                    return reply('Unknown licence.');
                const permanent = command === '/permanent';
                if (Boolean(license.permanent) === permanent) {
                    return reply(`<code>${license.licenseId}</code> is already ${permanent ? 'permanent' : 'temporary'}.`);
                }
                license.permanent = permanent;
                await issueLease(license);
                await audit(`tg:${admin}`, permanent ? 'permanent' : 'temporary', license.licenseId,
                    permanent ? 'no expiry' : 'standard lease');
                return reply(permanent
                    ? `<code>${license.licenseId}</code> is now <b>permanent</b>.\n` +
                        'The device picks it up on its next renewal, within the current lease. ' +
                        'A permanent lease never expires, so revocation only lands when the device reconnects.'
                    : `<code>${license.licenseId}</code> is back on the standard lease.\n` +
                        'The device picks it up on its next renewal.');
            }
            case '/settings': {
                const s = store.settings();
                return reply([
                    '<b>Policy</b>',
                    `leaseDays ${s.leaseDays}`,
                    `enrollOpen ${s.enrollOpen}`,
                    `minVersion ${s.minVersion}`,
                    `signing kid ${signer.kid}`,
                    `previous kids ${config.signing.prevKids.join(', ') || '—'}`,
                    `key overlap until ${config.signing.overlapUntil ?? '—'}`,
                ].join('\n'));
            }
            case '/set': {
                const [key, value] = args;
                if (key === 'leaseDays') {
                    const days = Number(value);
                    if (!Number.isInteger(days) || days < 1 || days > 30)
                        return reply('1..30');
                    await store.updateSettings({ leaseDays: days });
                    await audit(`tg:${admin}`, 'set', key, String(days));
                    return reply(`leaseDays = ${days}`);
                }
                if (key === 'enrollOpen') {
                    const open = value === 'true';
                    await store.updateSettings({ enrollOpen: open });
                    await audit(`tg:${admin}`, 'set', key, String(open));
                    return reply(`enrollOpen = ${open}`);
                }
                if (key === 'minVersion') {
                    const version = Number(value);
                    if (!Number.isInteger(version) || version < 0 || version > 2_000_000_000) {
                        return reply('versionCode 0..2000000000');
                    }
                    await store.updateSettings({ minVersion: version });
                    await audit(`tg:${admin}`, 'set', key, String(version));
                    return reply(`minVersion = ${version}`);
                }
                return reply('Unknown setting.');
            }
            case '/audit': {
                const n = Math.min(Number(args[0]) || 10, 50);
                const entries = await store.listAudit(n);
                if (!entries.length)
                    return reply('Nothing logged.');
                return reply(entries.map((e) => `${new Date(e.ts).toISOString().slice(11, 19)}  ${e.action}  ` +
                    `${e.target.slice(0, 20)}  ${e.detail}`).join('\n'));
            }
            default:
                return reply('Unknown command. /help');
        }
    }
    app.use((_req, res) => fail(res, 404, 'not_found', 'no such route'));
    app.use((error, _req, res, _next) => {
        if (res.headersSent)
            return;
        fail(res, 500, 'internal', config.env === 'production' ? 'internal error' : error.message);
    });
    return app;
}
export { AUDIENCE, ISSUER };
