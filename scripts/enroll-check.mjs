import crypto from 'node:crypto';
import fs from 'node:fs';

const API = process.env.API_URL || 'https://pixie-license.onrender.com';

async function post(path, body) {
    const response = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
}

async function get(path, headers = {}) {
    const response = await fetch(`${API}${path}`, { headers });
    const text = await response.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = publicKey.export({ format: 'der', type: 'spki' });
const publicKeyB64 = spki.toString('base64');
const fingerprint = crypto.createHash('sha256').update(spki).digest('base64url');

const challenge = await post('/v1/enroll/challenge', { publicKey: publicKeyB64 });
console.log('challenge', challenge.status, challenge.body.nonce ? 'nonce ok' : challenge.body);
if (challenge.status !== 200) process.exit(1);

const nonce = challenge.body.nonce;
const signature = crypto.sign('sha256', Buffer.from(`enroll:${fingerprint}:${nonce}`, 'utf8'), privateKey).toString('base64');

const enrol = await post('/v1/enroll', {
    publicKey: publicKeyB64,
    nonce,
    signature,
    label: 'firestore-persistence-check',
    appVersion: '6.6.4',
    appVersionCode: 664,
});
console.log('enrol', enrol.status, enrol.body.status, enrol.body.requestId || enrol.body.error);
if (enrol.status !== 200) process.exit(1);

const poll = await get(`/v1/lease/${enrol.body.requestId}`, { 'x-poll-token': enrol.body.pollToken });
console.log('poll', poll.status, poll.body.status);

const state = {
    api: API,
    publicKey: publicKeyB64,
    fingerprint,
    requestId: enrol.body.requestId,
    pollToken: enrol.body.pollToken,
    createdAt: new Date().toISOString(),
};
fs.writeFileSync('/tmp/pixie-enroll.json', JSON.stringify(state, null, 2));
console.log('state written /tmp/pixie-enroll.json');
console.log('fingerprint', fingerprint);
