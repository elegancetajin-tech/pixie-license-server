import crypto from 'node:crypto';
import { z } from 'zod';
const EnvSchema = z.object({
    PORT: z.coerce.number().default(8080),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_ADMIN_ID: z.string().default(''),
    TELEGRAM_WEBHOOK_SECRET: z.string().default(''),
    LEASE_SIGNING_KEY_PEM: z.string().default(''),
    LEASE_SIGNING_KID: z.string().default('vendor-2'),
    LEASE_PREV_KIDS: z.string().default('vendor-1'),
    LEASE_KEY_OVERLAP_UNTIL: z.string().default(''),
    GOOGLE_SHEETS_ID: z.string().default(''),
    GOOGLE_SERVICE_ACCOUNT_JSON: z.string().default(''),
    GOOGLE_SHEETS_TAB: z.string().default('Licenses'),
    FIREBASE_SERVICE_ACCOUNT_JSON: z.string().default(''),
    FIREBASE_PROJECT_ID: z.string().default(''),
    FIREBASE_DATABASE_ID: z.string().default(''),
    DEFAULT_LEASE_DAYS: z.coerce.number().int().min(1).max(30).default(10),
    DEFAULT_MIN_VERSION: z.coerce.number().int().min(0).default(664),
    DEFAULT_ENROLL_OPEN: z.enum(['true', 'false']).default('true'),
    TRUST_PROXY: z.string().default('1'),
});
function normalizePem(raw) {
    // Render secrets are single-line; accept both real newlines and \n escapes.
    return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}
export function loadConfig(source = process.env) {
    const env = EnvSchema.parse(source);
    const hasFirestore = Boolean(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    const hasSheets = Boolean(env.GOOGLE_SHEETS_ID && env.GOOGLE_SERVICE_ACCOUNT_JSON);
    if (Boolean(env.GOOGLE_SHEETS_ID) !== Boolean(env.GOOGLE_SERVICE_ACCOUNT_JSON)) {
        throw new Error('GOOGLE_SHEETS_ID and GOOGLE_SERVICE_ACCOUNT_JSON must be set together');
    }
    const storage = hasFirestore ? 'firestore' : hasSheets ? 'sheets' : 'memory';
    if (env.NODE_ENV === 'production') {
        const missing = [
            ['TELEGRAM_BOT_TOKEN', env.TELEGRAM_BOT_TOKEN],
            ['TELEGRAM_ADMIN_ID', env.TELEGRAM_ADMIN_ID],
            ['TELEGRAM_WEBHOOK_SECRET', env.TELEGRAM_WEBHOOK_SECRET],
            ['LEASE_SIGNING_KEY_PEM', env.LEASE_SIGNING_KEY_PEM],
        ].filter(([, value]) => !value).map(([name]) => name);
        if (storage === 'memory') {
            missing.push('FIREBASE_SERVICE_ACCOUNT_JSON (or GOOGLE_SHEETS_ID + GOOGLE_SERVICE_ACCOUNT_JSON)');
        }
        if (missing.length) {
            throw new Error(`missing required secrets: ${missing.join(', ')}`);
        }
        if (env.TELEGRAM_WEBHOOK_SECRET.length < 16) {
            throw new Error('TELEGRAM_WEBHOOK_SECRET must be at least 16 characters');
        }
        if (!/^\d+$/.test(env.TELEGRAM_ADMIN_ID)) {
            throw new Error('TELEGRAM_ADMIN_ID must be the numeric Telegram user id');
        }
    }
    if (env.LEASE_KEY_OVERLAP_UNTIL) {
        const parsed = Date.parse(env.LEASE_KEY_OVERLAP_UNTIL);
        if (Number.isNaN(parsed)) {
            throw new Error('LEASE_KEY_OVERLAP_UNTIL must be an ISO date');
        }
    }
    const prevKids = env.LEASE_PREV_KIDS
        .split(',')
        .map((kid) => kid.trim())
        .filter(Boolean)
        .filter((kid) => kid !== env.LEASE_SIGNING_KID);
    return {
        port: env.PORT,
        env: env.NODE_ENV,
        telegram: {
            botToken: env.TELEGRAM_BOT_TOKEN,
            adminId: env.TELEGRAM_ADMIN_ID,
            webhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
        },
        signing: {
            privateKeyPem: normalizePem(env.LEASE_SIGNING_KEY_PEM),
            kid: env.LEASE_SIGNING_KID,
            prevKids,
            overlapUntil: env.LEASE_KEY_OVERLAP_UNTIL || undefined,
        },
        sheets: {
            spreadsheetId: env.GOOGLE_SHEETS_ID,
            serviceAccountJson: env.GOOGLE_SERVICE_ACCOUNT_JSON,
            tab: env.GOOGLE_SHEETS_TAB,
        },
        firestore: {
            serviceAccountJson: env.FIREBASE_SERVICE_ACCOUNT_JSON,
            projectId: env.FIREBASE_PROJECT_ID || undefined,
            databaseId: env.FIREBASE_DATABASE_ID || undefined,
        },
        storage,
        trustProxy: env.TRUST_PROXY === '1',
        settings: {
            leaseDays: env.DEFAULT_LEASE_DAYS,
            enrollOpen: env.DEFAULT_ENROLL_OPEN === 'true',
            minVersion: env.DEFAULT_MIN_VERSION,
        },
    };
}
export function generateVendorKey(kid = 'vendor-2') {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'P-256',
    });
    return {
        privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        publicSpkiB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        kid,
    };
}
