import { GoogleSheetsApi } from './sheets.js';
import { DEFAULT_SETTINGS, } from './types.js';
import { Mutex, newAuditId } from './util.js';
const LICENSE_HEADER = [
    'licenseId', 'fingerprint', 'publicKey', 'status', 'issuedAt', 'expiresAt',
    'lastRenewAt', 'label', 'appVersion', 'replacedFrom', 'notes', 'leaseJws',
];
const REQUEST_HEADER = [
    'requestId', 'fingerprint', 'publicKey', 'pollTokenHash', 'status',
    'createdAt', 'decidedAt', 'decidedBy', 'licenseId', 'label', 'appVersion', 'reason',
];
const NONCE_HEADER = ['value', 'purpose', 'binding', 'expiresAt', 'createdAt', 'usedAt'];
const SETTINGS_HEADER = ['key', 'value', 'updatedAt'];
const AUDIT_HEADER = ['id', 'ts', 'actor', 'action', 'target', 'detail'];
const REVOCATION_HEADER = ['licenseId', 'fingerprint', 'reason', 'at', 'actor'];
const text = (value) => (value == null ? '' : String(value));
const num = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
};
const optional = (value) => {
    const out = text(value);
    return out === '' ? undefined : out;
};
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
        if (!nonce)
            return undefined;
        if (nonce.usedAt)
            return undefined;
        if (nonce.purpose !== purpose)
            return undefined;
        if (nonce.binding !== binding)
            return undefined;
        if (nonce.expiresAt < now)
            return undefined;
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
        if (this.audits.length > 5000)
            this.audits.splice(0, this.audits.length - 5000);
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
function licenseRow(license) {
    return [
        license.licenseId, license.fingerprint, license.publicKey, license.status,
        license.issuedAt, license.expiresAt, license.lastRenewAt,
        license.label ?? '', license.appVersion ?? '', license.replacedFrom ?? '',
        license.notes ?? '', license.leaseJws ?? '',
    ];
}
function requestRow(request) {
    return [
        request.requestId, request.fingerprint, request.publicKey, request.pollTokenHash,
        request.status, request.createdAt, request.decidedAt ?? '', request.decidedBy ?? '',
        request.licenseId ?? '', request.label ?? '', request.appVersion ?? '',
        request.reason ?? '',
    ];
}
function nonceRow(nonce) {
    return [
        nonce.value, nonce.purpose, nonce.binding, nonce.expiresAt,
        nonce.createdAt, nonce.usedAt ?? '',
    ];
}
function settingValue(value) {
    if (typeof value === 'boolean')
        return value ? 'true' : 'false';
    return String(value);
}
/**
 * Sheets is the durable record; memory is a read cache.
 *
 * Every mutation is written first and only then applied to the cache, so a
 * failed write cannot leave the process believing a licence exists when the
 * sheet does not. Writes are serialised by the API wrapper and retried on 429.
 *
 * Single instance only. The cache is not invalidated by other processes, and
 * the append row numbers are process-local.
 */
export class SheetsStore extends MemoryStore {
    api;
    rows = {
        licenses: new Map(),
        requests: new Map(),
        nonces: new Map(),
        settings: new Map(),
    };
    specs;
    licenseTab;
    constructor(settings, api, licenseTab = 'Licenses') {
        super(settings);
        this.api = api;
        this.licenseTab = licenseTab;
        this.specs = [
            { title: licenseTab, header: LICENSE_HEADER },
            { title: 'Requests', header: REQUEST_HEADER },
            { title: 'Nonces', header: NONCE_HEADER },
            { title: 'Settings', header: SETTINGS_HEADER },
            { title: 'Audit', header: AUDIT_HEADER },
            { title: 'Revocations', header: REVOCATION_HEADER },
        ];
    }
    async init() {
        await this.api.ensureTabs(this.specs);
        const [licenses, requests, nonces, settings] = await Promise.all([
            this.api.read(this.licenseTab),
            this.api.read('Requests'),
            this.api.read('Nonces'),
            this.api.read('Settings'),
        ]);
        this.loadLicenses(licenses);
        this.loadRequests(requests);
        this.loadNonces(nonces);
        this.loadSettings(settings);
    }
    loadLicenses(rows) {
        rows.slice(1).forEach((row, index) => {
            const licenseId = text(row[0]);
            if (!licenseId)
                return;
            const status = text(row[3]);
            this.licenses.set(licenseId, {
                licenseId,
                fingerprint: text(row[1]),
                publicKey: text(row[2]),
                status: status === 'revoked' || status === 'banned' ? status : 'active',
                issuedAt: num(row[4]),
                expiresAt: num(row[5]),
                lastRenewAt: num(row[6]),
                label: optional(row[7]),
                appVersion: optional(row[8]),
                replacedFrom: optional(row[9]),
                notes: optional(row[10]),
                leaseJws: optional(row[11]),
            });
            this.rows.licenses.set(licenseId, index + 2);
        });
    }
    loadRequests(rows) {
        rows.slice(1).forEach((row, index) => {
            const requestId = text(row[0]);
            if (!requestId)
                return;
            const status = text(row[4]);
            this.requests.set(requestId, {
                requestId,
                fingerprint: text(row[1]),
                publicKey: text(row[2]),
                pollTokenHash: text(row[3]),
                status: status === 'approved' || status === 'rejected' ? status : 'pending',
                createdAt: num(row[5]),
                decidedAt: num(row[6]) || undefined,
                decidedBy: optional(row[7]),
                licenseId: optional(row[8]),
                label: optional(row[9]),
                appVersion: optional(row[10]),
                reason: optional(row[11]),
            });
            this.rows.requests.set(requestId, index + 2);
        });
    }
    loadNonces(rows) {
        rows.slice(1).forEach((row, index) => {
            const value = text(row[0]);
            if (!value)
                return;
            const purpose = text(row[1]);
            this.nonces.set(value, {
                value,
                purpose: purpose === 'enroll' ? 'enroll' : 'renew',
                binding: text(row[2]),
                expiresAt: num(row[3]),
                createdAt: num(row[4]),
                usedAt: num(row[5]) || undefined,
            });
            this.rows.nonces.set(value, index + 2);
        });
    }
    loadSettings(rows) {
        const found = new Map();
        rows.slice(1).forEach((row, index) => {
            const key = text(row[0]);
            if (!key)
                return;
            found.set(key, text(row[1]));
            this.rows.settings.set(key, index + 2);
        });
        const leaseDays = Number(found.get('leaseDays'));
        const minVersion = Number(found.get('minVersion'));
        const enrollOpen = found.get('enrollOpen');
        this.current = {
            leaseDays: Number.isInteger(leaseDays) && leaseDays >= 1 && leaseDays <= 30
                ? leaseDays
                : this.current.leaseDays,
            minVersion: Number.isInteger(minVersion) && minVersion >= 0
                ? minVersion
                : this.current.minVersion,
            enrollOpen: enrollOpen === undefined ? this.current.enrollOpen : enrollOpen === 'true',
        };
    }
    async putLicense(license) {
        const row = this.rows.licenses.get(license.licenseId);
        if (row) {
            await this.api.update(this.licenseTab, row, licenseRow(license));
        }
        else {
            const appended = await this.api.append(this.licenseTab, licenseRow(license));
            if (!appended)
                throw new Error('Sheets append returned no row number');
            this.rows.licenses.set(license.licenseId, appended);
        }
        await super.putLicense(license);
    }
    async putRequest(request) {
        const row = this.rows.requests.get(request.requestId);
        if (row) {
            await this.api.update('Requests', row, requestRow(request));
        }
        else {
            const appended = await this.api.append('Requests', requestRow(request));
            if (!appended)
                throw new Error('Sheets append returned no row number');
            this.rows.requests.set(request.requestId, appended);
        }
        await super.putRequest(request);
    }
    async putNonce(nonce) {
        const appended = await this.api.append('Nonces', nonceRow(nonce));
        if (!appended)
            throw new Error('Sheets append returned no row number');
        this.rows.nonces.set(nonce.value, appended);
        await super.putNonce(nonce);
    }
    async consumeNonce(value, purpose, binding, now) {
        const nonce = await super.consumeNonce(value, purpose, binding, now);
        if (!nonce)
            return undefined;
        const row = this.rows.nonces.get(nonce.value);
        if (!row) {
            nonce.usedAt = undefined;
            throw new Error('nonce row is missing from the sheet');
        }
        try {
            await this.api.update('Nonces', row, nonceRow(nonce));
        }
        catch (error) {
            nonce.usedAt = undefined; // the client may retry; nothing was consumed
            throw error;
        }
        return nonce;
    }
    async updateSettings(patch) {
        const next = { ...this.current, ...patch };
        const changed = Object.keys(patch);
        for (const key of changed) {
            const values = [key, settingValue(next[key]), Date.now()];
            const row = this.rows.settings.get(key);
            if (row) {
                await this.api.update('Settings', row, values);
            }
            else {
                const appended = await this.api.append('Settings', values);
                if (!appended)
                    throw new Error('Sheets append returned no row number');
                this.rows.settings.set(key, appended);
            }
        }
        this.current = next;
        return this.settings();
    }
    async audit(entry) {
        await super.audit(entry);
        try {
            await this.api.append('Audit', [
                entry.id, entry.ts, entry.actor, entry.action, entry.target, entry.detail,
            ]);
        }
        catch (error) {
            // Licensing must not stop because the audit tab is rate limited. The
            // memory buffer still holds the last 5,000 entries.
            console.error('audit write failed:', error.message);
        }
    }
    async addRevocation(revocation) {
        await this.api.append('Revocations', [
            revocation.licenseId, revocation.fingerprint, revocation.reason,
            revocation.at, revocation.actor,
        ]);
        await super.addRevocation(revocation);
    }
}
export async function createStore(config) {
    if (config.sheets.spreadsheetId && config.sheets.serviceAccountJson) {
        const api = new GoogleSheetsApi(config.sheets.spreadsheetId, config.sheets.serviceAccountJson);
        const store = new SheetsStore(config.settings, api, config.sheets.tab);
        await store.init();
        return store;
    }
    const store = new MemoryStore(config.settings);
    await store.init();
    return store;
}
export { newAuditId };
