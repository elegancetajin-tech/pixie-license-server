import crypto from 'node:crypto';
import fs from 'node:fs';
/**
 * Generates a vendor ES256 keypair.
 *
 *   npm run keys -- --kid vendor-2 --out vendor-2-private-key.pem
 *   npm run keys -- --kid vendor-2 --out vendor-2-private-key.pem --spki-base64
 *
 * The private key goes into Render as LEASE_SIGNING_KEY_PEM (one line, \n
 * escapes are fine). The public key goes into the APK as a kid → SPKI entry
 * in LeaseVerifier.java. Never ship the private key in the APK.
 */
const args = process.argv.slice(2);
const flag = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
};
const kid = flag('--kid') ?? 'vendor-2';
const out = flag('--out');
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicSpkiDer = publicKey.export({ type: 'spki', format: 'der' });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const spkiB64 = publicSpkiDer.toString('base64');
if (args.includes('--spki-base64')) {
    console.log(spkiB64);
}
else if (args.includes('--public-pem')) {
    console.log(publicPem);
}
else {
    if (out) {
        fs.writeFileSync(out, privatePem, { mode: 0o600 });
        console.log(`# private key written to ${out} (mode 0600)`);
    }
    console.log(`kid=${kid}`);
    console.log(`LEASE_SIGNING_KID=${kid}`);
    console.log();
    console.log('# private key — Render secret LEASE_SIGNING_KEY_PEM');
    console.log(`LEASE_SIGNING_KEY_PEM="${privatePem.replace(/\n/g, '\\n')}"`);
    console.log();
    console.log('# public key — APK constant, LeaseVerifier.KIDS');
    console.log(`"${kid}", "${spkiB64}"`);
    console.log();
    console.log('# SHA-256 fingerprint of the vendor public key, for your own records');
    console.log(`key_fingerprint=${crypto.createHash('sha256').update(publicSpkiDer).digest('hex').slice(0, 16)}`);
}
