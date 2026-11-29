import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { LeaseSigner } from './crypto.js';
import { createStore } from './store.js';
import { NullTelegram, Telegram } from './telegram.js';
const config = loadConfig();
if (!config.signing.privateKeyPem) {
    console.error('LEASE_SIGNING_KEY_PEM is not set — run `npm run keys` and put the private key in the environment');
    process.exit(1);
}
const store = await createStore(config);
const signer = new LeaseSigner(config.signing.privateKeyPem, config.signing.kid);
const telegram = config.telegram.botToken
    ? new Telegram(config.telegram.botToken)
    : new NullTelegram();
const app = createApp({ config, store, telegram, signer });
const server = app.listen(config.port, () => {
    console.log(`licence server on :${config.port} kid=${signer.kid} ` +
        `prev=${config.signing.prevKids.join(',') || '-'} ` +
        `overlapUntil=${config.signing.overlapUntil ?? '-'} ` +
        `storage=${config.storage} env=${config.env}`);
});
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 8000).unref();
    });
}
