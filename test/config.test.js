import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';
import { MemoryStore } from '../src/memory-store.js';

const PROD_SECRETS = {
    TELEGRAM_BOT_TOKEN: '123:token',
    TELEGRAM_ADMIN_ID: '7600607243',
    TELEGRAM_WEBHOOK_SECRET: '0123456789abcdef0123456789abcdef',
    LEASE_SIGNING_KEY_PEM: 'pem',
};

describe('config storage selection', () => {
    it('defaults to the memory store', () => {
        expect(loadConfig({}).storage).toBe('memory');
    });

    it('selects firestore when the Firebase key is present', () => {
        const config = loadConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: '{}' });
        expect(config.storage).toBe('firestore');
        expect(config.firestore.serviceAccountJson).toBe('{}');
    });

    it('prefers firestore when both backends are configured', () => {
        const config = loadConfig({
            FIREBASE_SERVICE_ACCOUNT_JSON: '{}',
            GOOGLE_SHEETS_ID: 'sheet',
            GOOGLE_SERVICE_ACCOUNT_JSON: '{}',
        });
        expect(config.storage).toBe('firestore');
    });

    it('selects sheets on the legacy pair', () => {
        const config = loadConfig({
            GOOGLE_SHEETS_ID: 'sheet',
            GOOGLE_SERVICE_ACCOUNT_JSON: '{}',
        });
        expect(config.storage).toBe('sheets');
    });

    it('rejects a half-configured Sheets backend', () => {
        expect(() => loadConfig({ GOOGLE_SHEETS_ID: 'sheet' }))
            .toThrow(/must be set together/);
    });

    it('refuses production without a durable store', () => {
        expect(() => loadConfig({ NODE_ENV: 'production', ...PROD_SECRETS }))
            .toThrow(/FIREBASE_SERVICE_ACCOUNT_JSON/);
    });

    it('accepts production with a Firebase key', () => {
        const config = loadConfig({
            NODE_ENV: 'production',
            ...PROD_SECRETS,
            FIREBASE_SERVICE_ACCOUNT_JSON: '{}',
        });
        expect(config.storage).toBe('firestore');
    });

    it('reports the project id override', () => {
        const config = loadConfig({
            FIREBASE_SERVICE_ACCOUNT_JSON: '{}',
            FIREBASE_PROJECT_ID: 'pixie-prod',
        });
        expect(config.firestore.projectId).toBe('pixie-prod');
    });
});

describe('createStore', () => {
    it('falls back to memory when no backend is configured', async () => {
        const store = await createStore(loadConfig({}));
        expect(store).toBeInstanceOf(MemoryStore);
    });

    it('refuses a malformed Firebase key before serving', async () => {
        const config = loadConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: '{' });
        await expect(createStore(config)).rejects.toThrow(/not valid JSON/);
    });

    it('refuses a key with no credentials', async () => {
        const config = loadConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"x"}' });
        await expect(createStore(config)).rejects.toThrow(/client_email/);
    });
});
