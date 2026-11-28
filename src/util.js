import crypto from 'node:crypto';
/** A promise-chain mutex. One writer at a time, FIFO. */
export class Mutex {
    tail = Promise.resolve();
    run(fn) {
        const next = this.tail.then(fn, fn);
        this.tail = next.catch(() => undefined);
        return next;
    }
}
export function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
export function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString('base64url');
}
export function sha256(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}
export function newId(prefix, bytes = 12) {
    return `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;
}
export function newLicenseId() {
    return newId('lic', 9);
}
export function newRequestId() {
    return newId('req', 12);
}
export function newAuditId() {
    return newId('aud', 9);
}
