import { describe, expect, it, vi } from 'vitest';
import { SheetsStore } from '../src/store.js';
import { withRetry, isRetryable, } from '../src/sheets.js';
class FakeSheets {
    tabs = new Map();
    writes = [];
    async ensureTabs(specs) {
        for (const spec of specs) {
            if (!this.tabs.has(spec.title))
                this.tabs.set(spec.title, [spec.header]);
        }
    }
    async read(title) {
        return (this.tabs.get(title) ?? []).map((row) => [...row]);
    }
    async append(title, values) {
        const rows = this.tabs.get(title) ?? [];
        rows.push(values.map(String));
        this.tabs.set(title, rows);
        this.writes.push({ title, kind: 'append', values });
        return rows.length;
    }
    async update(title, row, values) {
        const rows = this.tabs.get(title) ?? [];
        rows[row - 1] = values.map(String);
        this.tabs.set(title, rows);
        this.writes.push({ title, kind: 'update', values });
    }
    row(title, index) {
        return (this.tabs.get(title) ?? [])[index] ?? [];
    }
}
function license(overrides = {}) {
    return {
        licenseId: 'lic_1',
        fingerprint: 'fp-1',
        publicKey: 'pk-1',
        status: 'active',
        issuedAt: 1_000,
        expiresAt: 2_000,
        lastRenewAt: 1_500,
        label: 'Pixel',
        appVersion: '6.6.4',
        ...overrides,
    };
}
function requestRow(overrides = {}) {
    return {
        requestId: 'req_1',
        fingerprint: 'fp-1',
        publicKey: 'pk-1',
        pollTokenHash: 'hash',
        status: 'pending',
        createdAt: 1_000,
        ...overrides,
    };
}
describe('SheetsStore', () => {
    it('creates every tab with a header row', async () => {
        const api = new FakeSheets();
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        for (const title of ['Licenses', 'Requests', 'Nonces', 'Settings', 'Audit', 'Revocations']) {
            expect(api.tabs.has(title)).toBe(true);
            expect(api.row(title, 0).length).toBeGreaterThan(0);
        }
    });
    it('loads licences, requests and settings from the sheet', async () => {
        const api = new FakeSheets();
        const seed = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await seed.init();
        await seed.putLicense(license());
        await seed.putRequest(requestRow());
        await seed.updateSettings({ leaseDays: 7, enrollOpen: false, minVersion: 700 });
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        const loaded = (await store.getLicense('lic_1'));
        expect(loaded.fingerprint).toBe('fp-1');
        expect(loaded.label).toBe('Pixel');
        expect(loaded.status).toBe('active');
        expect(loaded.expiresAt).toBe(2_000);
        expect((await store.getRequest('req_1')).pollTokenHash).toBe('hash');
        expect(store.settings()).toEqual({ leaseDays: 7, enrollOpen: false, minVersion: 700 });
    });
    it('appends a new licence once, then updates the same row', async () => {
        const api = new FakeSheets();
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        await store.putLicense(license());
        const firstRow = api.row('Licenses', 1);
        expect(firstRow[0]).toBe('lic_1');
        await store.putLicense(license({ status: 'revoked', leaseJws: 'jws' }));
        expect(api.writes.filter((w) => w.title === 'Licenses' && w.kind === 'append')).toHaveLength(1);
        expect(api.row('Licenses', 1)[3]).toBe('revoked');
        expect(api.row('Licenses', 1)[11]).toBe('jws');
        expect(api.row('Licenses', 2)).toEqual([]);
    });
    it('persists a request decision without appending a duplicate', async () => {
        const api = new FakeSheets();
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        await store.putRequest(requestRow());
        await store.putRequest(requestRow({ status: 'approved', decidedBy: 'tg:1', licenseId: 'lic_1' }));
        expect(api.writes.filter((w) => w.title === 'Requests' && w.kind === 'append')).toHaveLength(1);
        expect(api.row('Requests', 1)[4]).toBe('approved');
        expect(api.row('Requests', 1)[8]).toBe('lic_1');
    });
    it('marks a nonce used in the sheet, and refuses a second take', async () => {
        const api = new FakeSheets();
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        await store.putNonce({
            value: 'n-1',
            purpose: 'enroll',
            binding: 'fp-1',
            expiresAt: 10_000,
            createdAt: 1_000,
        });
        const taken = await store.takeNonce('n-1', 'enroll', 'fp-1', 5_000);
        expect(taken?.usedAt).toBe(5_000);
        expect(api.row('Nonces', 1)[5]).toBe('5000');
        expect(await store.takeNonce('n-1', 'enroll', 'fp-1', 6_000)).toBeUndefined();
    });
    it('refuses a nonce bound to a different identity or purpose', async () => {
        const api = new FakeSheets();
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        await store.putNonce({
            value: 'n-1',
            purpose: 'enroll',
            binding: 'fp-1',
            expiresAt: 10_000,
            createdAt: 1_000,
        });
        expect(await store.takeNonce('n-1', 'renew', 'fp-1', 5_000)).toBeUndefined();
        expect(await store.takeNonce('n-1', 'enroll', 'fp-2', 5_000)).toBeUndefined();
        expect(await store.takeNonce('n-1', 'enroll', 'fp-1', 20_000)).toBeUndefined();
    });
    it('upserts settings rows instead of appending duplicates', async () => {
        const api = new FakeSheets();
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        await store.updateSettings({ leaseDays: 5 });
        await store.updateSettings({ leaseDays: 6 });
        expect(api.writes.filter((w) => w.title === 'Settings' && w.kind === 'append')).toHaveLength(1);
        expect(api.row('Settings', 1).slice(0, 2)).toEqual(['leaseDays', '6']);
    });
    it('appends audit entries and revocations', async () => {
        const api = new FakeSheets();
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        await store.audit({
            id: 'aud_1',
            ts: 1,
            actor: 'tg:1',
            action: 'approve',
            target: 'fp',
            detail: 'ok',
        });
        await store.addRevocation({
            licenseId: 'lic_1',
            fingerprint: 'fp',
            reason: 'revoke',
            at: 2,
            actor: 'tg:1',
        });
        expect(api.row('Audit', 1)[2]).toBe('tg:1');
        expect(api.row('Revocations', 1)[0]).toBe('lic_1');
    });
    it('keeps serving from memory when the audit tab write fails', async () => {
        const api = new FakeSheets();
        const store = new SheetsStore({ leaseDays: 10, enrollOpen: true, minVersion: 664 }, api);
        await store.init();
        api.append = vi.fn(async () => {
            throw new Error('quota');
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await store.audit({
            id: 'aud_1',
            ts: 1,
            actor: 'tg:1',
            action: 'approve',
            target: 'fp',
            detail: 'ok',
        });
        spy.mockRestore();
        expect((await store.listAudit(5))[0].id).toBe('aud_1');
    });
});
describe('withRetry', () => {
    it('treats 429 and 5xx as retryable', () => {
        expect(isRetryable({ response: { status: 429 } })).toBe(true);
        expect(isRetryable({ code: 503 })).toBe(true);
        expect(isRetryable({ response: { status: 400 } })).toBe(false);
        expect(isRetryable(new Error('boom'))).toBe(false);
    });
    it('retries 429 with backoff and then succeeds', async () => {
        const delays = [];
        let calls = 0;
        const value = await withRetry(async () => {
            calls += 1;
            if (calls < 3)
                throw { response: { status: 429 } };
            return 'ok';
        }, {
            sleep: async (ms) => {
                delays.push(ms);
            },
        });
        expect(value).toBe('ok');
        expect(calls).toBe(3);
        expect(delays).toHaveLength(2);
        expect(delays[0]).toBeGreaterThanOrEqual(250);
        expect(delays[1]).toBeGreaterThanOrEqual(500);
    });
    it('gives up after the attempt budget', async () => {
        let calls = 0;
        await expect(withRetry(async () => {
            calls += 1;
            throw { response: { status: 500 } };
        }, { attempts: 4, sleep: async () => undefined })).rejects.toBeTruthy();
        expect(calls).toBe(4);
    });
    it('does not retry a 4xx', async () => {
        let calls = 0;
        await expect(withRetry(async () => {
            calls += 1;
            throw { response: { status: 403 } };
        })).rejects.toBeTruthy();
        expect(calls).toBe(1);
    });
});
