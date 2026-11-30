import crypto from 'node:crypto';
import { SignJWT, importPKCS8, importSPKI, jwtVerify } from 'jose';
export const ISSUER = 'pixie-license';
export const AUDIENCE = 'com.zalexdev.pixiebdsm';
export const LEASE_TYP = 'JWT';
export const ANCHOR_TYP = 'pixie-time';
/** SHA-256 of the SPKI DER, base64url. This is the device identity. */
export function fingerprintOf(spkiDer) {
    return crypto.createHash('sha256').update(spkiDer).digest('base64url');
}
/**
 * Accepts only an EC P-256 SPKI public key. Anything else is a malformed
 * client, not a device.
 */
export function parseP256Spki(base64) {
    try {
        const der = Buffer.from(base64, 'base64');
        if (der.length < 60 || der.length > 200)
            return undefined;
        const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== 'ec')
            return undefined;
        const curve = key.asymmetricKeyDetails?.namedCurve;
        if (curve && curve !== 'prime256v1')
            return undefined;
        return der;
    }
    catch {
        return undefined;
    }
}
/**
 * Android Keystore signs with SHA256withECDSA, which is DER. Node verifies the
 * same encoding, so no conversion is needed on either side.
 */
export function verifyDeviceSignature(spkiDer, data, signature) {
    try {
        const key = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
        return crypto.verify('sha256', data, key, signature);
    }
    catch {
        return false;
    }
}
/** A hundred years. `perm` tells the app not to warn or schedule renewal. */
export const PERMANENT_DAYS = 36_500;

export class LeaseSigner {
    kid;
    keyPromise;
    constructor(privateKeyPem, kid) {
        this.kid = kid;
        this.keyPromise = importPKCS8(privateKeyPem, 'ES256');
    }
    async sign(claims, now = Date.now()) {
        const key = await this.keyPromise;
        const iat = Math.floor(now / 1000);
        const permanent = Boolean(claims.permanent);
        const days = permanent ? PERMANENT_DAYS : claims.days;
        const exp = iat + Math.round(days * 86_400);
        const jti = crypto.randomUUID();
        const jws = await new SignJWT({
            fp: claims.fingerprint,
            mv: claims.minVersion,
            v: 2,
            ...(permanent ? { perm: true } : {}),
        })
            .setProtectedHeader({ alg: 'ES256', kid: this.kid, typ: LEASE_TYP })
            .setIssuer(ISSUER)
            .setAudience(AUDIENCE)
            .setSubject(claims.licenseId)
            .setIssuedAt(iat)
            .setExpirationTime(exp)
            .setJti(jti)
            .sign(key);
        return { jws, issuedAt: iat, expiresAt: exp, jti };
    }
    /**
     * A signed statement of server time. The app records it against
     * elapsedRealtime, so wall-clock changes cannot move the lease clock. The
     * anchor is a lower bound only: replaying an old one cannot advance time.
     */
    async anchor(now = Date.now()) {
        const key = await this.keyPromise;
        const iat = Math.floor(now / 1000);
        const exp = iat + 300;
        const jws = await new SignJWT({ now: iat })
            .setProtectedHeader({ alg: 'ES256', kid: this.kid, typ: ANCHOR_TYP })
            .setIssuer(ISSUER)
            .setAudience(AUDIENCE)
            .setIssuedAt(iat)
            .setExpirationTime(exp)
            .setJti(crypto.randomUUID())
            .sign(key);
        return { anchor: jws, now: iat, expiresAt: exp };
    }
}
/** Verifies a lease the way the APK does. Used by the tests. */
export async function verifyLease(jws, publicKeyPem, now = Date.now()) {
    const key = await importSPKI(publicKeyPem, 'ES256');
    const { payload, protectedHeader } = await jwtVerify(jws, key, {
        issuer: ISSUER,
        audience: AUDIENCE,
        currentDate: new Date(now),
    });
    if (protectedHeader.typ !== LEASE_TYP)
        throw new Error('not a lease');
    return { payload, protectedHeader };
}
export async function verifyAnchor(jws, publicKeyPem, now = Date.now()) {
    const key = await importSPKI(publicKeyPem, 'ES256');
    const { payload, protectedHeader } = await jwtVerify(jws, key, {
        issuer: ISSUER,
        audience: AUDIENCE,
        currentDate: new Date(now),
    });
    if (protectedHeader.typ !== ANCHOR_TYP)
        throw new Error('not a time anchor');
    return { payload, protectedHeader };
}
