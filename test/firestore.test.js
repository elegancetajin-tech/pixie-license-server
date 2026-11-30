import { describe, expect, it } from 'vitest';

import { FirestoreStore, openFirestore } from '../src/firestore.js';

const SETTINGS = { leaseDays: 10, enrollOpen: true, minVersion: 664 };

/**
 * Minimal Firestore double: collections of plain documents, document refs,
 * single-field orderBy, limit, batch delete, and injectable write failures.
 */
function fakeFirestore(seed = {}, options = {}) {
    const data = new Map();
    for (const [name, docs] of Object.entries(seed)) {
        data.set(name, new Map(Object.entries(docs)));
    }
    let seq = 0;

    const collectionData = (name) => {
        if (!data.has(name)) data.set(name, new Map());
        return data.get(name);
    };
    const writesBlocked = (name) => Boolean(options.failWrite?.(name));

    const docRef = (store, id, name) => ({
        id,
        async get() {
            const value = store.get(id);
            return { id, exists: value !== undefined, data: () => (value ? { ...value } : undefined) };
        },
        async set(value, setOptions) {
            if (writesBlocked(name)) throw new Error('write blocked');
            store.set(id, setOptions?.merge ? { ...(store.get(id) ?? {}), ...value } : { ...value });
        },
        async update(value) {
            if (writesBlocked(name)) throw new Error('write blocked');
            if (!store.has(id)) {
                const error = new Error('5 NOT_FOUND');
                error.code = 5;
                throw error;
            }
            store.set(id, { ...store.get(id), ...value });
        },
        __delete() {
            store.delete(id);
        },
    });

    const query = (store, state = {}) => ({
        orderBy(field, direction) {
            return query(store, { ...state, field, direction });
        },
        limit(count) {
            return query(store, { ...state, limit: count });
        },
        async get() {
            let rows = [...store.entries()].map(([id, value]) => ({ id, data: () => ({ ...value }) }));
            if (state.field) {
                const sign = state.direction === 'desc' ? -1 : 1;
                rows.sort((a, b) => (Number(a.data()[state.field]) - Number(b.data()[state.field])) * sign);
            }
            if (state.limit) rows = rows.slice(0, state.limit);
            return { docs: rows, forEach: (fn) => rows.forEach(fn), size: rows.length, empty: rows.length === 0 };
        },
    });

    const db = {
        collection(name) {
            const store = collectionData(name);
            return {
                ...query(store),
                doc: (id) => docRef(store, id, name),
                async add(value) {
                    if (writesBlocked(name)) throw new Error('write blocked');
                    const id = `auto${++seq}`;
                    store.set(id, { ...value });
                    return { id };
                },
            };
        },
        batch() {
            const pending = [];
            return {
                delete(ref) {
                    pending.push(ref);
                },
                async commit() {
                    for (const ref of pending) ref.__delete();
                },
            };
        },
        raw: data,
    };
    return db;
}

const seedLicense = {
    licenseId: 'lic-1',
    fingerprint: 'fp-1',
    publicKey: 'pk-1',
    status: 'active',
    issuedAt: 1_000,
    expiresAt: 2_000,
    lastRenewAt: 1_000,
    label: 'phone',
    leaseJws: 'a.b.c',
};

describe('FirestoreStore', () => {
    it('loads licences, requests, nonces and settings at init', async () => {
        const db = fakeFirestore({
            licenses: { 'lic-1': seedLicense },
            requests: {
                'req-1': {
                    requestId: 'req-1', fingerprint: 'fp-1', publicKey: 'pk-1',
                    pollTokenHash: 'hash', status: 'pending', createdAt: 500,
                },
            },
            nonces: {
                'nonce-1': {
                    purpose: 'enroll', binding: 'fp-1',
                    expiresAt: Date.now() + 60_000, createdAt: Date.now(),
                },
            },
            settings: { state: { leaseDays: 7, minVersion: 700, enrollOpen: false } },
        });
        const store = new FirestoreStore(SETTINGS, db, 'test-project');
        await store.init();

        expect((await store.getLicense('lic-1')).label).toBe('phone');
        expect((await store.findPendingByFingerprint('fp-1')).requestId).toBe('req-1');
        expect(store.nonces.has('nonce-1')).toBe(true);
        expect(store.settings()).toEqual({ leaseDays: 7, minVersion: 700, enrollOpen: false });
    });

    it('writes a licence before the cache sees it', async () => {
        const db = fakeFirestore({}, { failWrite: (name) => name === 'licenses' });
        const store = new FirestoreStore(SETTINGS, db, 'test-project');
        await store.init();

        await expect(store.putLicense({ ...seedLicense })).rejects.toThrow('write blocked');
        expect(store.licenses.has('lic-1')).toBe(false);
    });

    it('keeps the permanent flag across a reload', async () => {
        const db = fakeFirestore();
        const first = new FirestoreStore(SETTINGS, db, 'test-project');
        await first.init();
        await first.putLicense({ ...seedLicense, permanent: true });

        const second = new FirestoreStore(SETTINGS, db, 'test-project');
        await second.init();
        expect((await second.getLicense('lic-1')).permanent).toBe(true);
    });

    it('persists a licence and reloads it in a new instance', async () => {
        const db = fakeFirestore();
        const first = new FirestoreStore(SETTINGS, db, 'test-project');
        await first.init();
        await first.putLicense({ ...seedLicense });

        const second = new FirestoreStore(SETTINGS, db, 'test-project');
        await second.init();
        expect((await second.getLicense('lic-1')).fingerprint).toBe('fp-1');
    });

    it('consumes a nonce once and marks it used in the database', async () => {
        const db = fakeFirestore();
        const store = new FirestoreStore(SETTINGS, db, 'test-project');
        await store.init();
        const now = Date.now();
        await store.putNonce({
            value: 'nonce-2', purpose: 'renew', binding: 'lic-1',
            expiresAt: now + 60_000, createdAt: now,
        });

        const taken = await store.takeNonce('nonce-2', 'renew', 'lic-1', now);
        expect(taken).toBeDefined();
        expect(db.raw.get('nonces').get('nonce-2').usedAt).toBe(now);

        expect(await store.takeNonce('nonce-2', 'renew', 'lic-1', now)).toBeUndefined();
    });

    it('rolls the used mark back when the nonce write fails', async () => {
        const db = fakeFirestore({}, { failWrite: (name) => name === 'nonces' });
        const store = new FirestoreStore(SETTINGS, db, 'test-project');
        await store.init();
        const now = Date.now();
        store.nonces.set('nonce-3', {
            value: 'nonce-3', purpose: 'enroll', binding: 'fp-1',
            expiresAt: now + 60_000, createdAt: now,
        });

        await expect(store.takeNonce('nonce-3', 'enroll', 'fp-1', now)).rejects.toThrow('write blocked');
        expect(store.nonces.get('nonce-3').usedAt).toBeUndefined();
    });

    it('persists settings across instances', async () => {
        const db = fakeFirestore();
        const first = new FirestoreStore(SETTINGS, db, 'test-project');
        await first.init();
        await first.updateSettings({ enrollOpen: false, leaseDays: 14 });

        const second = new FirestoreStore(SETTINGS, db, 'test-project');
        await second.init();
        expect(second.settings()).toEqual({ leaseDays: 14, enrollOpen: false, minVersion: 664 });
    });

    it('keeps audit entries across a restart', async () => {
        const db = fakeFirestore();
        const first = new FirestoreStore(SETTINGS, db, 'test-project');
        await first.init();
        await first.audit({ id: 'a1', ts: 100, actor: 'admin', action: 'approve', target: 'lic-1', detail: '' });

        const second = new FirestoreStore(SETTINGS, db, 'test-project');
        await second.init();
        const entries = await second.listAudit(10);
        expect(entries).toHaveLength(1);
        expect(entries[0].action).toBe('approve');
    });

    it('does not fail a request when the audit write fails', async () => {
        const db = fakeFirestore({}, { failWrite: (name) => name === 'audit' });
        const store = new FirestoreStore(SETTINGS, db, 'test-project');
        await store.init();

        await expect(store.audit({
            id: 'a2', ts: 200, actor: 'admin', action: 'revoke', target: 'lic-1', detail: '',
        })).resolves.toBeUndefined();
        expect(store.audits).toHaveLength(1);
    });

    it('persists revocations and lists newest first', async () => {
        const db = fakeFirestore();
        const store = new FirestoreStore(SETTINGS, db, 'test-project');
        await store.init();
        await store.addRevocation({ licenseId: 'lic-1', fingerprint: 'fp-1', reason: 'lost', at: 100, actor: 'admin' });
        await store.addRevocation({ licenseId: 'lic-2', fingerprint: 'fp-2', reason: 'refund', at: 200, actor: 'admin' });

        const list = await store.listRevocations();
        expect(list.map((entry) => entry.licenseId)).toEqual(['lic-2', 'lic-1']);
    });

    it('explains a missing database instead of leaking the raw error', async () => {
        const db = fakeFirestore();
        const missing = async () => {
            const error = new Error('5 NOT_FOUND');
            error.code = 5;
            throw error;
        };
        db.collection = () => ({ get: missing, doc: () => ({ get: missing }) });
        const store = new FirestoreStore(SETTINGS, db, 'pixie-test');
        await expect(store.init()).rejects.toThrow(/no \(default\) database in project pixie-test/);
    });

    it('rejects document ids that contain a slash', async () => {
        const db = fakeFirestore();
        const store = new FirestoreStore(SETTINGS, db, 'test-project');
        await store.init();
        await expect(store.putLicense({ ...seedLicense, licenseId: 'a/b' }))
            .rejects.toThrow(/invalid document id/);
    });
});

describe('openFirestore', () => {
    it('rejects a malformed key', () => {
        expect(() => openFirestore({ serviceAccountJson: '{' })).toThrow(/not valid JSON/);
    });

    it('rejects a key without credentials', () => {
        expect(() => openFirestore({ serviceAccountJson: '{"project_id":"x"}' }))
            .toThrow(/missing client_email or private_key/);
    });
});
