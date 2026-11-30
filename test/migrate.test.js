import { describe, expect, it } from 'vitest';

import { migrateStores } from '../src/migrate.js';
import { MemoryStore } from '../src/memory-store.js';

const SETTINGS = { leaseDays: 10, enrollOpen: true, minVersion: 664 };

const license = (overrides = {}) => ({
    licenseId: 'lic-1',
    fingerprint: 'fp-1',
    publicKey: 'pk-1',
    status: 'active',
    issuedAt: 1_000,
    expiresAt: 2_000,
    lastRenewAt: 1_000,
    label: 'phone',
    appVersion: '6.6.4',
    leaseJws: 'a.b.c',
    ...overrides,
});

function seededSource() {
    const source = new MemoryStore(SETTINGS);
    source.licenses.set('lic-1', license());
    source.licenses.set('lic-2', license({
        licenseId: 'lic-2', fingerprint: 'fp-2', permanent: true, status: 'active',
    }));
    source.licenses.set('lic-3', license({
        licenseId: 'lic-3', fingerprint: 'fp-3', status: 'revoked',
    }));
    source.revocations.push({
        licenseId: 'lic-3', fingerprint: 'fp-3', reason: 'refund', at: 1_500, actor: 'tg:admin',
    });
    source.requests.set('req-1', {
        requestId: 'req-1', fingerprint: 'fp-9', publicKey: 'pk-9',
        pollTokenHash: 'hash', status: 'pending', createdAt: 1_200,
    });
    source.nonces.set('nonce-live', {
        value: 'nonce-live', purpose: 'renew', binding: 'lic-1',
        expiresAt: Date.now() + 60_000, createdAt: Date.now(),
    });
    source.nonces.set('nonce-dead', {
        value: 'nonce-dead', purpose: 'renew', binding: 'lic-1',
        expiresAt: Date.now() - 60_000, createdAt: Date.now() - 120_000,
    });
    source.current = { leaseDays: 14, enrollOpen: false, minVersion: 700 };
    return source;
}

describe('migrateStores', () => {
    it('copies licences, revocations and settings', async () => {
        const source = seededSource();
        const target = new MemoryStore(SETTINGS);

        const result = await migrateStores(source, target);

        expect(result.licenses.written).toBe(3);
        expect((await target.getLicense('lic-1')).fingerprint).toBe('fp-1');
        expect((await target.getLicense('lic-2')).permanent).toBe(true);
        expect((await target.getLicense('lic-3')).status).toBe('revoked');
        expect(await target.listRevocations()).toHaveLength(1);
        expect(target.settings()).toEqual({ leaseDays: 14, enrollOpen: false, minVersion: 700 });
        expect(result.summary).toEqual({ licenses: 3, active: 2, permanent: 1 });
    });

    it('is safe to re-run', async () => {
        const source = seededSource();
        const target = new MemoryStore(SETTINGS);
        await migrateStores(source, target);
        const second = await migrateStores(source, target);

        expect(second.licenses.written).toBe(0);
        expect(second.licenses.skipped).toBe(3);
        expect(second.revocations.written).toBe(0);
        expect(second.revocations.skipped).toBe(1);
        expect((await target.listLicenses())).toHaveLength(3);
    });

    it('overwrites with force', async () => {
        const source = seededSource();
        const target = new MemoryStore(SETTINGS);
        target.licenses.set('lic-1', license({ status: 'revoked', fingerprint: 'old' }));

        await migrateStores(source, target, { force: true });

        const migrated = await target.getLicense('lic-1');
        expect(migrated.status).toBe('active');
        expect(migrated.fingerprint).toBe('fp-1');
    });

    it('writes nothing on a dry run', async () => {
        const source = seededSource();
        const target = new MemoryStore(SETTINGS);

        const result = await migrateStores(source, target, { dryRun: true });

        expect(result.licenses.written).toBe(3);
        expect(await target.listLicenses()).toHaveLength(0);
        expect(target.settings()).toEqual(SETTINGS);
    });

    it('copies requests and live nonces only when asked', async () => {
        const source = seededSource();
        const target = new MemoryStore(SETTINGS);

        await migrateStores(source, target, { requests: true, nonces: true });

        expect((await target.getRequest('req-1')).status).toBe('pending');
        expect(target.nonces.has('nonce-live')).toBe(true);
        expect(target.nonces.has('nonce-dead')).toBe(false);
    });

    it('leaves requests and nonces behind by default', async () => {
        const source = seededSource();
        const target = new MemoryStore(SETTINGS);

        await migrateStores(source, target);

        expect(await target.getRequest('req-1')).toBeUndefined();
        expect(target.nonces.size).toBe(0);
    });
});
