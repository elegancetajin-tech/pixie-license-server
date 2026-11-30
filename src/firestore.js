import { Firestore } from '@google-cloud/firestore';

import { MemoryStore, plain } from './memory-store.js';

const COLLECTIONS = {
    licenses: 'licenses',
    requests: 'requests',
    nonces: 'nonces',
    settings: 'settings',
    audit: 'audit',
    revocations: 'revocations',
};

/** A Firestore document id cannot contain '/', and must not be empty. */
function docId(value) {
    const id = String(value ?? '');
    if (!id || id.includes('/')) throw new Error(`invalid document id: ${JSON.stringify(value)}`);
    return id;
}

function firestoreError(error, projectId) {
    const code = Number(error?.code);
    if (code === 5 || /NOT_FOUND/.test(String(error?.message))) {
        return new Error(
            `firestore: no (default) database in project ${projectId} — create one at\n`
            + `  https://console.firebase.google.com/project/${projectId}/firestore`,
        );
    }
    if (code === 7 || /PERMISSION_DENIED/.test(String(error?.message))) {
        return new Error(
            `firestore: ${projectId} refused the service account — enable the Cloud Firestore API\n`
            + `  https://console.cloud.google.com/apis/library/firestore.googleapis.com?project=${projectId}`,
        );
    }
    return error;
}

/**
 * Builds the client from the service account JSON. The project id comes from
 * the key itself unless FIREBASE_PROJECT_ID overrides it.
 */
export function openFirestore({ serviceAccountJson, projectId, databaseId } = {}) {
    let credentials = serviceAccountJson;
    if (typeof credentials === 'string') {
        try {
            credentials = JSON.parse(credentials);
        } catch {
            throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON');
        }
    }
    if (!credentials?.client_email || !credentials?.private_key) {
        throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is missing client_email or private_key');
    }
    const project = projectId || credentials.project_id;
    if (!project) {
        throw new Error('firestore: no project id in the key and FIREBASE_PROJECT_ID is empty');
    }
    const db = new Firestore({
        projectId: project,
        credentials,
        ...(databaseId ? { databaseId } : {}),
        ignoreUndefinedProperties: true,
    });
    return { db, projectId: project };
}

/**
 * Firestore is the durable record; memory is a read cache.
 *
 * Same contract as SheetsStore: every mutation is written first and only then
 * applied to the cache, so a failed write cannot leave the process believing a
 * licence exists when the database does not. Reads for licences and requests
 * come from the cache, which is loaded once at boot; audit and revocations are
 * queried directly so they survive restarts.
 *
 * Single instance only, same as the Sheets backend. The cache is not
 * invalidated by another process.
 */
export class FirestoreStore extends MemoryStore {
    db;
    projectId;

    constructor(settings, db, projectId = 'unknown') {
        super(settings);
        this.db = db;
        this.projectId = projectId;
    }

    async init() {
        let licenses;
        let requests;
        let nonces;
        let settings;
        try {
            [licenses, requests, nonces, settings] = await Promise.all([
                this.db.collection(COLLECTIONS.licenses).get(),
                this.db.collection(COLLECTIONS.requests).get(),
                this.db.collection(COLLECTIONS.nonces).get(),
                this.db.collection(COLLECTIONS.settings).doc('state').get(),
            ]);
        } catch (error) {
            throw firestoreError(error, this.projectId);
        }

        licenses.forEach((doc) => {
            const data = doc.data();
            const status = String(data.status ?? '');
            this.licenses.set(doc.id, {
                licenseId: doc.id,
                fingerprint: String(data.fingerprint ?? ''),
                publicKey: String(data.publicKey ?? ''),
                status: status === 'revoked' || status === 'banned' ? status : 'active',
                issuedAt: Number(data.issuedAt) || 0,
                expiresAt: Number(data.expiresAt) || 0,
                lastRenewAt: Number(data.lastRenewAt) || 0,
                label: data.label,
                appVersion: data.appVersion,
                replacedFrom: data.replacedFrom,
                notes: data.notes,
                leaseJws: data.leaseJws,
                permanent: data.permanent === true,
            });
        });

        requests.forEach((doc) => {
            const data = doc.data();
            const status = String(data.status ?? '');
            this.requests.set(doc.id, {
                requestId: doc.id,
                fingerprint: String(data.fingerprint ?? ''),
                publicKey: String(data.publicKey ?? ''),
                pollTokenHash: String(data.pollTokenHash ?? ''),
                status: status === 'approved' || status === 'rejected' ? status : 'pending',
                createdAt: Number(data.createdAt) || 0,
                decidedAt: Number(data.decidedAt) || undefined,
                decidedBy: data.decidedBy,
                licenseId: data.licenseId,
                label: data.label,
                appVersion: data.appVersion,
                reason: data.reason,
            });
        });

        nonces.forEach((doc) => {
            const data = doc.data();
            this.nonces.set(doc.id, {
                value: doc.id,
                purpose: data.purpose === 'enroll' ? 'enroll' : 'renew',
                binding: String(data.binding ?? ''),
                expiresAt: Number(data.expiresAt) || 0,
                createdAt: Number(data.createdAt) || 0,
                usedAt: Number(data.usedAt) || undefined,
            });
        });

        if (settings.exists) {
            const data = settings.data() ?? {};
            const leaseDays = Number(data.leaseDays);
            const minVersion = Number(data.minVersion);
            this.current = {
                leaseDays: Number.isInteger(leaseDays) && leaseDays >= 1 && leaseDays <= 30
                    ? leaseDays
                    : this.current.leaseDays,
                minVersion: Number.isInteger(minVersion) && minVersion >= 0
                    ? minVersion
                    : this.current.minVersion,
                enrollOpen: typeof data.enrollOpen === 'boolean'
                    ? data.enrollOpen
                    : this.current.enrollOpen,
            };
        }

        await this.pruneNonces();
    }

    /** Nonces are worthless an hour past expiry; deleting keeps reads small. */
    async pruneNonces() {
        const cutoff = Date.now() - 3_600_000;
        const stale = [...this.nonces.values()]
            .filter((nonce) => nonce.expiresAt < cutoff)
            .slice(0, 400);
        if (!stale.length) return;
        const batch = this.db.batch();
        for (const nonce of stale) {
            batch.delete(this.db.collection(COLLECTIONS.nonces).doc(docId(nonce.value)));
            this.nonces.delete(nonce.value);
        }
        try {
            await batch.commit();
        } catch (error) {
            // The cache stays consistent either way; the next boot retries.
            console.error('nonce prune failed:', error.message);
        }
    }

    async putLicense(license) {
        await this.db.collection(COLLECTIONS.licenses)
            .doc(docId(license.licenseId))
            .set(plain(license));
        await super.putLicense(license);
    }

    async putRequest(request) {
        await this.db.collection(COLLECTIONS.requests)
            .doc(docId(request.requestId))
            .set(plain(request));
        await super.putRequest(request);
    }

    async putNonce(nonce) {
        await this.db.collection(COLLECTIONS.nonces)
            .doc(docId(nonce.value))
            .set(plain(nonce));
        await super.putNonce(nonce);
    }

    async consumeNonce(value, purpose, binding, now) {
        const nonce = await super.consumeNonce(value, purpose, binding, now);
        if (!nonce) return undefined;
        try {
            // update() rather than set(): a nonce that is not in the database
            // must fail the request instead of being recreated here.
            await this.db.collection(COLLECTIONS.nonces).doc(docId(nonce.value)).update({ usedAt: now });
        } catch (error) {
            nonce.usedAt = undefined; // nothing was consumed; the client may retry
            throw error;
        }
        return nonce;
    }

    async updateSettings(patch) {
        const next = { ...this.current, ...patch };
        await this.db.collection(COLLECTIONS.settings).doc('state').set(
            { ...plain(next), updatedAt: Date.now() },
            { merge: true },
        );
        this.current = next;
        return this.settings();
    }

    async audit(entry) {
        await super.audit(entry);
        try {
            await this.db.collection(COLLECTIONS.audit).add(plain(entry));
        } catch (error) {
            // Licensing must not stop because the log is unavailable. The
            // memory buffer still holds the last 5,000 entries.
            console.error('audit write failed:', error.message);
        }
    }

    async listAudit(limit) {
        try {
            const snapshot = await this.db.collection(COLLECTIONS.audit)
                .orderBy('ts', 'desc')
                .limit(limit)
                .get();
            return snapshot.docs.map((doc) => doc.data());
        } catch (error) {
            console.error('audit read failed:', error.message);
            return super.listAudit(limit);
        }
    }

    async addRevocation(revocation) {
        await this.db.collection(COLLECTIONS.revocations).add(plain(revocation));
        await super.addRevocation(revocation);
    }

    async listRevocations() {
        try {
            const snapshot = await this.db.collection(COLLECTIONS.revocations)
                .orderBy('at', 'desc')
                .limit(200)
                .get();
            return snapshot.docs.map((doc) => doc.data());
        } catch (error) {
            console.error('revocation read failed:', error.message);
            return super.listRevocations();
        }
    }
}
