/**
 * Store-to-store copy used by scripts/migrate.mjs and by the tests.
 *
 * Licences, revocations and settings always copy. Requests and nonces are
 * opt-in: they are short-lived, and a device re-enrols or re-challenges by
 * itself. A target document is skipped unless `force` is set, so the command
 * is safe to re-run.
 */
export async function migrateStores(source, target, options = {}) {
    const { force = false, dryRun = false, requests = false, nonces = false } = options;

    const licenses = await source.listLicenses();
    const revocations = await source.listRevocations();
    const settings = source.settings();

    const existingLicenses = new Set((await target.listLicenses()).map((license) => license.licenseId));
    const existingRevocations = new Set((await target.listRevocations())
        .map((revocation) => `${revocation.licenseId}:${revocation.at}`));

    const result = {
        licenses: { written: 0, skipped: 0 },
        revocations: { written: 0, skipped: 0 },
        requests: { written: 0, skipped: 0 },
        nonces: { written: 0, skipped: 0 },
        settings: false,
        dryRun,
    };

    for (const license of licenses) {
        if (existingLicenses.has(license.licenseId) && !force) {
            result.licenses.skipped += 1;
            continue;
        }
        if (!dryRun) await target.putLicense(license);
        result.licenses.written += 1;
    }

    for (const revocation of revocations) {
        const key = `${revocation.licenseId}:${revocation.at}`;
        if (existingRevocations.has(key) && !force) {
            result.revocations.skipped += 1;
            continue;
        }
        if (!dryRun) await target.addRevocation(revocation);
        result.revocations.written += 1;
    }

    if (requests) {
        for (const request of await source.listRequests()) {
            const existing = await target.getRequest(request.requestId);
            if (existing && !force) {
                result.requests.skipped += 1;
                continue;
            }
            if (!dryRun) await target.putRequest(request);
            result.requests.written += 1;
        }
    }

    if (nonces) {
        const now = Date.now();
        for (const nonce of source.nonces.values()) {
            if (nonce.expiresAt < now) continue;
            const existing = target.nonces.get(nonce.value);
            if (existing && !force) {
                result.nonces.skipped += 1;
                continue;
            }
            if (!dryRun) await target.putNonce(nonce);
            result.nonces.written += 1;
        }
    }

    if (!dryRun) {
        await target.updateSettings(settings);
        result.settings = true;
    }

    result.summary = {
        licenses: (await target.listLicenses()).length,
        active: (await target.listLicenses()).filter((license) => license.status === 'active').length,
        permanent: (await target.listLicenses()).filter((license) => license.permanent).length,
    };
    return result;
}
