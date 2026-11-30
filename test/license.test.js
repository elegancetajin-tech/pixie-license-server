import crypto from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { LeaseSigner, fingerprintOf, verifyAnchor, verifyLease } from '../src/crypto.js';
import { MemoryStore } from '../src/store.js';
export const ADMIN = '424242';
export const SECRET = 'test-webhook-secret-0123456789';
export function newDevice() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    return {
        privateKey,
        publicKey,
        spkiB64: spki.toString('base64'),
        fingerprint: fingerprintOf(spki),
    };
}
export function sign(device, text) {
    return crypto.sign('sha256', Buffer.from(text, 'utf8'), device.privateKey).toString('base64');
}
export class FakeTelegram {
    sent = [];
    edited = [];
    answered = [];
    async sendMessage(chatId, text, buttons) {
        this.sent.push({ chatId, text, buttons });
        return this.sent.length;
    }
    async editMessage(chatId, messageId, text) {
        this.edited.push({ chatId, messageId, text });
    }
    async answerCallback(callbackId, text) {
        this.answered.push({ id: callbackId, text });
    }
    callbackFor(requestId) {
        for (const message of this.sent) {
            for (const row of message.buttons ?? []) {
                for (const button of row) {
                    if (button.callback_data === `ap:${requestId}`)
                        return button.callback_data;
                }
            }
        }
        return undefined;
    }
}
export function harness(options = {}) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const config = loadConfig({
        NODE_ENV: 'test',
        TELEGRAM_ADMIN_ID: ADMIN,
        TELEGRAM_WEBHOOK_SECRET: SECRET,
        TELEGRAM_BOT_TOKEN: 'test-token',
        LEASE_PREV_KIDS: '',
    });
    const store = new MemoryStore({
        leaseDays: 10,
        enrollOpen: true,
        minVersion: 664,
        ...options.settings,
    });
    const signer = new LeaseSigner(privatePem, 'vendor-test');
    const telegram = new FakeTelegram();
    const now = { value: 1_790_000_000_000 };
    const deps = { config, store, telegram, signer, now: () => now.value };
    const app = createApp(deps);
    return { app, store, telegram, signer, privatePem, publicPem, now, deps };
}
export async function enroll(h, device, overrides = {}) {
    const challenge = await request(h.app)
        .post('/v1/enroll/challenge')
        .send({ publicKey: device.spkiB64 });
    const nonce = challenge.body.nonce;
    return request(h.app).post('/v1/enroll').send({
        publicKey: device.spkiB64,
        nonce,
        signature: sign(device, `enroll:${device.fingerprint}:${nonce}`),
        appVersion: '6.6.4',
        appVersionCode: 664,
        label: 'Pixel 8',
        ...overrides,
    });
}
export async function approve(h, requestId) {
    await request(h.app)
        .post('/telegram/webhook')
        .set('x-telegram-bot-api-secret-token', SECRET)
        .send({
        callback_query: {
            id: `cb-${requestId}`,
            from: { id: Number(ADMIN) },
            data: `ap:${requestId}`,
            message: { message_id: 1, chat: { id: Number(ADMIN) } },
        },
    });
}
export async function admin(h, text) {
    await request(h.app)
        .post('/telegram/webhook')
        .set('x-telegram-bot-api-secret-token', SECRET)
        .send({ message: { text, from: { id: Number(ADMIN) }, chat: { id: Number(ADMIN) } } });
}
describe('health', () => {
    it('reports the signing kid and storage backend', async () => {
        const h = harness();
        const res = await request(h.app).get('/healthz');
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.kid).toBe('vendor-test');
        expect(res.body.storage).toBe('memory');
    });
});
describe('time anchor', () => {
    it('issues a signed anchor that verifies and matches server time', async () => {
        const h = harness();
        const res = await request(h.app).get('/v1/time');
        expect(res.status).toBe(200);
        expect(res.body.now).toBe(Math.floor(h.now.value / 1000));
        const { payload, protectedHeader } = await verifyAnchor(res.body.anchor, h.publicPem, h.now.value);
        expect(protectedHeader.kid).toBe('vendor-test');
        expect(Number(payload.now)).toBe(Math.floor(h.now.value / 1000));
    });
    it('rejects a tampered anchor', async () => {
        const h = harness();
        const res = await request(h.app).get('/v1/time');
        const [header, payload, signature] = res.body.anchor.split('.');
        const body = JSON.parse(Buffer.from(payload, 'base64url').toString());
        body.now += 86_400;
        const forged = [
            header,
            Buffer.from(JSON.stringify(body)).toString('base64url'),
            signature,
        ].join('.');
        await expect(verifyAnchor(forged, h.publicPem, h.now.value)).rejects.toThrow();
    });
});
describe('enrolment', () => {
    it('challenges, verifies proof of possession and queues a request', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('pending');
        expect(res.body.pollToken).toMatch(/^[A-Za-z0-9_-]{20,}$/);
        expect(h.telegram.sent).toHaveLength(1);
        expect(h.telegram.callbackFor(res.body.requestId)).toBe(`ap:${res.body.requestId}`);
    });
    it('refuses a bad device signature and leaves the request uncreated', async () => {
        const h = harness();
        const device = newDevice();
        const challenge = await request(h.app)
            .post('/v1/enroll/challenge')
            .send({ publicKey: device.spkiB64 });
        const nonce = challenge.body.nonce;
        const res = await request(h.app).post('/v1/enroll').send({
            publicKey: device.spkiB64,
            nonce,
            signature: sign(device, 'enroll:someone-else:nonce'),
            appVersionCode: 664,
        });
        expect(res.status).toBe(401);
        expect(res.body.error).toBe('bad_signature');
        expect(await h.store.listRequests()).toHaveLength(0);
    });
    it('refuses a replayed nonce', async () => {
        const h = harness();
        const device = newDevice();
        const challenge = await request(h.app)
            .post('/v1/enroll/challenge')
            .send({ publicKey: device.spkiB64 });
        const nonce = challenge.body.nonce;
        const body = {
            publicKey: device.spkiB64,
            nonce,
            signature: sign(device, `enroll:${device.fingerprint}:${nonce}`),
            appVersionCode: 664,
        };
        expect((await request(h.app).post('/v1/enroll').send(body)).status).toBe(200);
        const replay = await request(h.app).post('/v1/enroll').send(body);
        expect(replay.status).toBe(401);
        expect(replay.body.error).toBe('bad_nonce');
    });
    it('refuses an expired nonce', async () => {
        const h = harness();
        const device = newDevice();
        const challenge = await request(h.app)
            .post('/v1/enroll/challenge')
            .send({ publicKey: device.spkiB64 });
        const nonce = challenge.body.nonce;
        h.now.value += 6 * 60_000;
        const res = await request(h.app).post('/v1/enroll').send({
            publicKey: device.spkiB64,
            nonce,
            signature: sign(device, `enroll:${device.fingerprint}:${nonce}`),
            appVersionCode: 664,
        });
        expect(res.status).toBe(401);
        expect(res.body.error).toBe('bad_nonce');
    });
    it('rejects non-P-256 keys', async () => {
        const h = harness();
        const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const spki = publicKey.export({ type: 'spki', format: 'der' });
        const res = await request(h.app)
            .post('/v1/enroll/challenge')
            .send({ publicKey: spki.toString('base64') });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('bad_key');
    });
    it('returns 426 when the app build is below the minimum', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device, { appVersionCode: 600 });
        expect(res.status).toBe(426);
        expect(res.body.error).toBe('update_required');
        expect(res.body.minVersion).toBe(664);
    });
    it('closes enrolment for new devices but not for known ones', async () => {
        const h = harness({ settings: { enrollOpen: false } });
        const device = newDevice();
        const res = await enroll(h, device);
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('enroll_closed');
    });
    it('reuses a pending request for the same device instead of stacking', async () => {
        const h = harness();
        const device = newDevice();
        const first = await enroll(h, device);
        const second = await enroll(h, device);
        expect(second.status).toBe(200);
        expect(second.body.requestId).toBe(first.body.requestId);
        expect(await h.store.listRequests('pending')).toHaveLength(1);
    });
    it('queues the request even when the bot cannot reach the admin', async () => {
        const h = harness();
        h.telegram.sendMessage = async () => {
            throw new Error('telegram sendMessage 403: bot can\'t initiate conversation');
        };
        const device = newDevice();
        const res = await enroll(h, device);
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('pending');
        expect(await h.store.listRequests('pending')).toHaveLength(1);
        const audit = await h.store.listAudit(5);
        expect(audit.some((entry) => entry.action === 'notify_failed')).toBe(true);
    });
    it('refuses a revoked device at challenge time', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await approve(h, res.body.requestId);
        const license = await h.store.findLicenseByFingerprint(device.fingerprint);
        license.status = 'revoked';
        await h.store.putLicense(license);
        const challenge = await request(h.app)
            .post('/v1/enroll/challenge')
            .send({ publicKey: device.spkiB64 });
        expect(challenge.status).toBe(403);
        expect(challenge.body.error).toBe('blocked');
    });
});
describe('approval and polling', () => {
    it('approves, hands back a verifiable lease and binds it to the fingerprint', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await approve(h, res.body.requestId);
        const poll = await request(h.app)
            .get(`/v1/lease/${res.body.requestId}`)
            .set('x-poll-token', res.body.pollToken);
        expect(poll.status).toBe(200);
        expect(poll.body.status).toBe('approved');
        const { payload, protectedHeader } = await verifyLease(poll.body.lease, h.publicPem, h.now.value);
        expect(protectedHeader.kid).toBe('vendor-test');
        expect(protectedHeader.alg).toBe('ES256');
        expect(payload.fp).toBe(device.fingerprint);
        expect(payload.mv).toBe(664);
        expect(payload.sub).toBe(poll.body.licenseId);
        expect(payload.aud).toBe('com.zalexdev.pixiebdsm');
        expect(payload.iss).toBe('pixie-license');
        expect(Number(payload.exp) - Number(payload.iat)).toBe(10 * 86_400);
    });
    it('requires the poll token', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await approve(h, res.body.requestId);
        const noToken = await request(h.app).get(`/v1/lease/${res.body.requestId}`);
        expect(noToken.status).toBe(401);
        const wrong = await request(h.app)
            .get(`/v1/lease/${res.body.requestId}`)
            .set('x-poll-token', 'not-the-token');
        expect(wrong.status).toBe(401);
        expect(wrong.body.error).toBe('bad_token');
    });
    it('reports rejection with the reason', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await request(h.app)
            .post('/telegram/webhook')
            .set('x-telegram-bot-api-secret-token', SECRET)
            .send({
            callback_query: {
                id: 'cb',
                from: { id: Number(ADMIN) },
                data: `rj:${res.body.requestId}`,
                message: { message_id: 1, chat: { id: Number(ADMIN) } },
            },
        });
        const poll = await request(h.app)
            .get(`/v1/lease/${res.body.requestId}`)
            .set('x-poll-token', res.body.pollToken);
        expect(poll.body.status).toBe('rejected');
    });
    it('is idempotent: a second approval does not mint a second licence', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await approve(h, res.body.requestId);
        await approve(h, res.body.requestId);
        expect(await h.store.listLicenses()).toHaveLength(1);
        expect(h.telegram.answered.at(-1)?.text).toMatch(/already approved/);
    });
    it('gives a known active device a lease without a second approval', async () => {
        const h = harness();
        const device = newDevice();
        const first = await enroll(h, device);
        await approve(h, first.body.requestId);
        const second = await enroll(h, device);
        expect(second.status).toBe(200);
        expect(second.body.status).toBe('approved');
        expect(second.body.lease).toBeTruthy();
        expect(await h.store.listLicenses()).toHaveLength(1);
    });
});
describe('renewal', () => {
    async function licensed(h) {
        const device = newDevice();
        const res = await enroll(h, device);
        await approve(h, res.body.requestId);
        const license = await h.store.findLicenseByFingerprint(device.fingerprint);
        return { device, licenseId: license.licenseId };
    }
    async function renew(h, device, licenseId) {
        const challenge = await request(h.app)
            .post(`/v1/challenge/${licenseId}`)
            .send({ appVersionCode: 664 });
        const nonce = challenge.body.nonce;
        return request(h.app).post(`/v1/renew/${licenseId}`).send({
            nonce,
            signature: sign(device, `renew:${licenseId}:${nonce}`),
            appVersionCode: 664,
        });
    }
    it('renews with proof of possession and a fresh lease', async () => {
        const h = harness();
        const { device, licenseId } = await licensed(h);
        const before = (await h.store.getLicense(licenseId)).expiresAt;
        h.now.value += 6 * 86_400_000;
        const res = await renew(h, device, licenseId);
        expect(res.status).toBe(200);
        const { payload } = await verifyLease(res.body.lease, h.publicPem, h.now.value);
        expect(payload.fp).toBe(device.fingerprint);
        expect(Number(payload.iat)).toBe(Math.floor(h.now.value / 1000));
        const after = (await h.store.getLicense(licenseId)).expiresAt;
        expect(after).toBeGreaterThan(before);
    });
    it('renews after lease expiry while the licence is active', async () => {
        const h = harness();
        const { device, licenseId } = await licensed(h);
        h.now.value += 30 * 86_400_000;
        const res = await renew(h, device, licenseId);
        expect(res.status).toBe(200);
        expect(res.body.lease).toBeTruthy();
    });
    it('refuses a renewal challenge for a revoked licence', async () => {
        const h = harness();
        const { licenseId } = await licensed(h);
        const license = (await h.store.getLicense(licenseId));
        license.status = 'revoked';
        await h.store.putLicense(license);
        const challenge = await request(h.app)
            .post(`/v1/challenge/${licenseId}`)
            .send({ appVersionCode: 664 });
        expect(challenge.status).toBe(403);
        expect(challenge.body.error).toBe('inactive');
        expect(challenge.body.nonce).toBeUndefined();
    });
    it('refuses renewal with the wrong key', async () => {
        const h = harness();
        const { licenseId } = await licensed(h);
        const impostor = newDevice();
        const res = await renew(h, impostor, licenseId);
        expect(res.status).toBe(401);
        expect(res.body.error).toBe('bad_signature');
    });
    it('refuses renewal with a nonce bound to another licence', async () => {
        const h = harness();
        const a = await licensed(h);
        const b = await licensed(h);
        const challenge = await request(h.app)
            .post(`/v1/challenge/${b.licenseId}`)
            .send({ appVersionCode: 664 });
        const nonce = challenge.body.nonce;
        const res = await request(h.app).post(`/v1/renew/${a.licenseId}`).send({
            nonce,
            signature: sign(a.device, `renew:${a.licenseId}:${nonce}`),
            appVersionCode: 664,
        });
        expect(res.status).toBe(401);
        expect(res.body.error).toBe('bad_nonce');
    });
    it('refuses renewal from a build below the minimum version', async () => {
        const h = harness();
        const { device, licenseId } = await licensed(h);
        const challenge = await request(h.app)
            .post(`/v1/challenge/${licenseId}`)
            .send({ appVersionCode: 664 });
        const nonce = challenge.body.nonce;
        const res = await request(h.app).post(`/v1/renew/${licenseId}`).send({
            nonce,
            signature: sign(device, `renew:${licenseId}:${nonce}`),
            appVersionCode: 600,
        });
        expect(res.status).toBe(426);
    });
});
describe('telegram webhook', () => {
    it('rejects a wrong secret', async () => {
        const h = harness();
        const res = await request(h.app)
            .post('/telegram/webhook')
            .set('x-telegram-bot-api-secret-token', 'wrong-secret-wrong-secret')
            .send({});
        expect(res.status).toBe(401);
    });
    it('ignores callbacks from a non-admin', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await request(h.app)
            .post('/telegram/webhook')
            .set('x-telegram-bot-api-secret-token', SECRET)
            .send({
            callback_query: {
                id: 'cb',
                from: { id: 999 },
                data: `ap:${res.body.requestId}`,
                message: { message_id: 1, chat: { id: 999 } },
            },
        });
        expect((await h.store.getRequest(res.body.requestId)).status).toBe('pending');
        expect(h.telegram.answered.at(-1)?.text).toBe('Not your call');
    });
    it('ignores admin commands from a non-admin', async () => {
        const h = harness();
        await request(h.app)
            .post('/telegram/webhook')
            .set('x-telegram-bot-api-secret-token', SECRET)
            .send({ message: { text: '/list', from: { id: 999 }, chat: { id: 999 } } });
        expect(h.telegram.sent).toHaveLength(0);
    });
    it('revokes and bans, writing a revocation record', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await approve(h, res.body.requestId);
        const license = (await h.store.findLicenseByFingerprint(device.fingerprint));
        await admin(h, `/revoke ${license.licenseId}`);
        expect((await h.store.getLicense(license.licenseId)).status).toBe('revoked');
        expect(await h.store.listRevocations()).toHaveLength(1);
        await admin(h, `/unban ${license.licenseId}`);
        expect((await h.store.getLicense(license.licenseId)).status).toBe('active');
        await admin(h, `/ban ${license.licenseId}`);
        expect((await h.store.getLicense(license.licenseId)).status).toBe('banned');
    });
    it('replaces a device: same licence, new fingerprint, old device cannot renew', async () => {
        const h = harness();
        const oldDevice = newDevice();
        const first = await enroll(h, oldDevice);
        await approve(h, first.body.requestId);
        const license = (await h.store.findLicenseByFingerprint(oldDevice.fingerprint));
        const newDeviceB = newDevice();
        const pending = await enroll(h, newDeviceB);
        await admin(h, `/replace ${license.licenseId} ${pending.body.requestId}`);
        const moved = (await h.store.getLicense(license.licenseId));
        expect(moved.fingerprint).toBe(newDeviceB.fingerprint);
        expect(moved.publicKey).toBe(newDeviceB.spkiB64);
        expect(moved.replacedFrom).toBe(oldDevice.fingerprint);
        const oldChallenge = await request(h.app)
            .post(`/v1/challenge/${license.licenseId}`)
            .send({ appVersionCode: 664 });
        const nonce = oldChallenge.body.nonce;
        const oldRenew = await request(h.app).post(`/v1/renew/${license.licenseId}`).send({
            nonce,
            signature: sign(oldDevice, `renew:${license.licenseId}:${nonce}`),
            appVersionCode: 664,
        });
        expect(oldRenew.status).toBe(401);
        const newChallenge = await request(h.app)
            .post(`/v1/challenge/${license.licenseId}`)
            .send({ appVersionCode: 664 });
        const newNonce = newChallenge.body.nonce;
        const newRenew = await request(h.app).post(`/v1/renew/${license.licenseId}`).send({
            nonce: newNonce,
            signature: sign(newDeviceB, `renew:${license.licenseId}:${newNonce}`),
            appVersionCode: 664,
        });
        expect(newRenew.status).toBe(200);
    });
    it('changes settings and enforces them on the next lease', async () => {
        const h = harness();
        await admin(h, '/set leaseDays 7');
        await admin(h, '/set minVersion 700');
        const settings = h.store.settings();
        expect(settings.leaseDays).toBe(7);
        expect(settings.minVersion).toBe(700);
        const device = newDevice();
        const tooOld = await enroll(h, device, { appVersionCode: 664 });
        expect(tooOld.status).toBe(426);
        const res = await enroll(h, device, { appVersionCode: 700 });
        await approve(h, res.body.requestId);
        const license = (await h.store.findLicenseByFingerprint(device.fingerprint));
        const poll = await request(h.app)
            .get(`/v1/lease/${res.body.requestId}`)
            .set('x-poll-token', res.body.pollToken);
        const { payload } = await verifyLease(poll.body.lease, h.publicPem, h.now.value);
        expect(Number(payload.exp) - Number(payload.iat)).toBe(7 * 86_400);
        expect(license.expiresAt).toBeGreaterThan(h.now.value);
    });
    it('rejects out-of-range settings', async () => {
        const h = harness();
        await admin(h, '/set leaseDays 90');
        await admin(h, '/set minVersion -1');
        expect(h.store.settings().leaseDays).toBe(10);
        expect(h.store.settings().minVersion).toBe(664);
    });
    it('lists pending requests and licences', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await admin(h, '/pending');
        expect(h.telegram.sent.at(-1)?.text).toContain(res.body.requestId);
        await approve(h, res.body.requestId);
        await admin(h, '/list');
        expect(h.telegram.sent.at(-1)?.text).toContain('active');
    });
});
describe('permanent licence', () => {
    it('issues a hundred-year lease with perm, then reverts to the standard lease', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await approve(h, res.body.requestId);
        const poll = await request(h.app)
            .get(`/v1/lease/${res.body.requestId}`)
            .set('x-poll-token', res.body.pollToken);
        const licenseId = poll.body.licenseId;

        await admin(h, `/permanent ${licenseId}`);
        const license = await h.store.getLicense(licenseId);
        expect(license.permanent).toBe(true);
        const claims = JSON.parse(Buffer.from(license.leaseJws.split('.')[1], 'base64url').toString());
        expect(claims.perm).toBe(true);
        expect((claims.exp - claims.iat) / 86_400).toBe(36_500);

        await admin(h, `/temporary ${licenseId}`);
        const after = await h.store.getLicense(licenseId);
        expect(after.permanent).toBe(false);
        const standard = JSON.parse(Buffer.from(after.leaseJws.split('.')[1], 'base64url').toString());
        expect(standard.perm).toBeUndefined();
        expect((standard.exp - standard.iat) / 86_400).toBe(10);
    });

    it('still refuses renewal after a permanent licence is revoked', async () => {
        const h = harness();
        const device = newDevice();
        const res = await enroll(h, device);
        await approve(h, res.body.requestId);
        const poll = await request(h.app)
            .get(`/v1/lease/${res.body.requestId}`)
            .set('x-poll-token', res.body.pollToken);
        const licenseId = poll.body.licenseId;

        await admin(h, `/permanent ${licenseId}`);
        await admin(h, `/revoke ${licenseId}`);
        const challenge = await request(h.app)
            .post(`/v1/challenge/${licenseId}`)
            .send({ publicKey: device.spkiB64, appVersionCode: 664 });
        expect(challenge.status).toBe(403);
        expect(challenge.body.error).toBe('inactive');
    });

    it('requires a licence id', async () => {
        const h = harness();
        await admin(h, '/permanent');
        const last = h.telegram.sent[h.telegram.sent.length - 1];
        expect(last.text).toMatch(/Usage: \/permanent/);
    });
});

describe('key rotation', () => {
    it('signs with the current kid and advertises previous kids', async () => {
        const h = harness();
        const res = await request(h.app).get('/healthz');
        expect(res.body.kid).toBe('vendor-test');
        expect(res.body.prevKids).toEqual([]);
    });
});
