import { DEFAULT_SETTINGS } from './types.js';
import { Mutex } from './util.js';

/**
 * Process-local store. The durable backends extend this and write through to
 * their database before touching the cache, so the cache never claims a
 * licence exists that the database does not have.
 */
export class MemoryStore {
    licenses = new Map();
    requests = new Map();
    nonces = new Map();
    audits = [];
    revocations = [];
    current;
    nonceLock = new Mutex();

    constructor(settings = DEFAULT_SETTINGS) {
        this.current = { ...settings };
    }

    async init() { }

    async getRequest(requestId) {
        return this.requests.get(requestId);
    }

    async findPendingByFingerprint(fingerprint) {
        return [...this.requests.values()]
            .filter((request) => request.fingerprint === fingerprint && request.status === 'pending')
            .sort((a, b) => b.createdAt - a.createdAt)[0];
    }

    async putRequest(request) {
        this.requests.set(request.requestId, request);
    }

    async listRequests(status) {
        return [...this.requests.values()]
            .filter((request) => !status || request.status === status)
            .sort((a, b) => b.createdAt - a.createdAt);
    }

    async getLicense(licenseId) {
        return this.licenses.get(licenseId);
    }

    async findLicenseByFingerprint(fingerprint) {
        return [...this.licenses.values()].find((license) => license.fingerprint === fingerprint);
    }

    async putLicense(license) {
        this.licenses.set(license.licenseId, license);
    }

    async listLicenses() {
        return [...this.licenses.values()].sort((a, b) => b.issuedAt - a.issuedAt);
    }

    async putNonce(nonce) {
        this.nonces.set(nonce.value, nonce);
    }

    async takeNonce(value, purpose, binding, now) {
        return this.nonceLock.run(() => this.consumeNonce(value, purpose, binding, now));
    }

    /** Check-and-mark inside the nonce lock. Overridden to persist the mark. */
    async consumeNonce(value, purpose, binding, now) {
        const nonce = this.nonces.get(value);
        if (!nonce) return undefined;
        if (nonce.usedAt) return undefined;
        if (nonce.purpose !== purpose) return undefined;
        if (nonce.binding !== binding) return undefined;
        if (nonce.expiresAt < now) return undefined;
        nonce.usedAt = now;
        return nonce;
    }

    settings() {
        return { ...this.current };
    }

    async updateSettings(patch) {
        this.current = { ...this.current, ...patch };
        return this.settings();
    }

    async audit(entry) {
        this.audits.push(entry);
        if (this.audits.length > 5000) this.audits.splice(0, this.audits.length - 5000);
    }

    async listAudit(limit) {
        return this.audits.slice(-limit).reverse();
    }

    async addRevocation(revocation) {
        this.revocations.push(revocation);
    }

    async listRevocations() {
        return [...this.revocations].reverse();
    }
}

/** Firestore rejects undefined; drop those keys rather than send them. */
export function plain(value) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
        if (item !== undefined) out[key] = item;
    }
    return out;
}
