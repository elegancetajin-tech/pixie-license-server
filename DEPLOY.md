# Deployment runbook

End-to-end setup for the licence service and the licensed APK. Four accounts:
Telegram, Google, Render, and somewhere to keep two secret files.

Order matters: keys are already generated, the APK already pins the public half,
so do not regenerate the signing key unless you also rebuild the APK.

---

## Fast path: one command

Everything below section 3 is automated by `scripts/provision.mjs`. It opens
the Firestore database with the downloaded key, pushes the repo, creates the
Render service with all env vars, waits for the first deploy, registers the
webhook, and verifies the endpoints.

You supply five values that only an account holder can obtain:

```bash
cp license-server/.pixie-setup.env.example ~/.pixie-setup.env
chmod 600 ~/.pixie-setup.env
$EDITOR ~/.pixie-setup.env
cd license-server && node scripts/provision.mjs
```

| value | where |
|---|---|
| `GITHUB_TOKEN` | <https://github.com/settings/tokens> — classic, scope `repo` |
| `RENDER_API_KEY` | <https://dashboard.render.com/u/settings#api-keys> |
| `TELEGRAM_BOT_TOKEN` | @BotFather → `/newbot` |
| `TELEGRAM_ADMIN_ID` | @userinfobot → `Id` |
| `FIREBASE_SERVICE_ACCOUNT_JSON_FILE` | absolute path to the Firebase key; empty auto-detects the newest `service_account` JSON in `~/Downloads` |

Validate the file without touching anything:

```bash
node scripts/provision.mjs --check
```

If the Render service name is not `pixie-license`, the APK needs a rebuild; the
script prints the exact command when that happens. The sections below are the
manual equivalent and the reference for what the script does.

---

## 0. What is already done

| item | state |
|---|---|
| vendor signing key | `license-server/vendor-2-private-key.pem` (secret) |
| pinned public key | inside the APK, kid `vendor-2` |
| previous key | `vendor-1`, accepted until `2026-12-27T00:00:00Z` |
| release APK | `~/Downloads/pixieBDSm-6.6.4-licensed-release.apk` |
| API URL in APK | `https://pixie-license.onrender.com` |
| release keystore | `~/.android-keys/pixie-release.jks` + `storepass.txt` |

If the Render service ends up on a different hostname, the APK must be rebuilt
with `-PpixieLicenseUrl=https://that-host` (step 6b).

---

## 1. Telegram bot

1. Open **@BotFather** in Telegram, send `/newbot`, pick a name and a username.
2. Copy the token (`123456789:AA...`). This is `TELEGRAM_BOT_TOKEN`.
3. Open **@userinfobot**, send any message, copy the numeric `Id`. This is
   `TELEGRAM_ADMIN_ID`. Only this id can approve devices or run commands.
4. Generate the webhook secret:

```bash
openssl rand -hex 32
```

That is `TELEGRAM_WEBHOOK_SECRET`. Keep it; Telegram sends it back on every
update and the service rejects anything else.

Do not add the bot to a group. It only needs the admin DM.

---

## 2. Firestore

1. <https://console.firebase.google.com> → **Add project**. Analytics off is
   fine. The project id is permanent; it appears in every key and in logs.
2. **Build → Firestore Database → Create database**. Pick a location (it cannot
   be changed later), **Native mode**, start in production mode. The Admin SDK
   bypasses security rules, so no rules edits are needed.
3. **Project settings → Service accounts → Generate new private key**. The
   console downloads a `type: service_account` JSON containing `project_id`,
   `client_email` and `private_key`.
4. Leave the file in `~/Downloads` and let the provisioner find it, or set
   `FIREBASE_SERVICE_ACCOUNT_JSON_FILE` to its absolute path.

There is nothing to create by hand: collections appear on first write, and the
schema is in the README. If the database does not exist, boot fails with the
console URL rather than a raw gRPC error.

Legacy Sheets backend: enable the Sheets API in a Google Cloud project, create
a service account, download its JSON, create a spreadsheet, and share it with
the `client_email` as **Editor**. Set `GOOGLE_SHEETS_ID` and
`GOOGLE_SERVICE_ACCOUNT_JSON` instead; the service creates the tabs on boot.

---

## 3. Render

### Option A — Blueprint

1. Push this tree to a Git repo (the `license-server/` directory is the root).
2. Render dashboard → **New → Blueprint** → select the repo.
3. Render reads `render.yaml`, creates the `pixie-license` web service, and asks
   for the `sync: false` variables.
4. Fill them from the table below.

### Option B — Manual

1. **New → Web Service**, connect the repo, root directory `license-server`.
2. Runtime **Node**, build `npm ci`, start `npm start`, health `/healthz`,
   plan Free.
3. Add the environment variables below.

### Environment variables

| key | value |
|---|---|
| `NODE_ENV` | `production` |
| `TRUST_PROXY` | `1` |
| `LEASE_SIGNING_KID` | `vendor-2` |
| `LEASE_PREV_KIDS` | `vendor-1` |
| `LEASE_KEY_OVERLAP_UNTIL` | `2026-12-27T00:00:00Z` |
| `DEFAULT_MIN_VERSION` | `664` |
| `DEFAULT_LEASE_DAYS` | `10` |
| `DEFAULT_ENROLL_OPEN` | `true` |
| `TELEGRAM_BOT_TOKEN` | from step 1 |
| `TELEGRAM_ADMIN_ID` | numeric id from step 1 |
| `TELEGRAM_WEBHOOK_SECRET` | hex string from step 1 |
| `LEASE_SIGNING_KEY_PEM` | one-line PEM, command below |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | whole JSON file, one line or pretty-printed |
| `FIREBASE_PROJECT_ID` | optional; defaults to `project_id` in the key |

`PORT` is injected by Render; do not set it.

### The signing key value

Render secrets are easiest as one line. This copies the escaped PEM to the
clipboard without printing it:

```bash
cd license-server
node -e 'const fs=require("fs");process.stdout.write(fs.readFileSync("vendor-2-private-key.pem","utf8").replace(/\n/g,"\\n"))' | pbcopy
```

Paste into `LEASE_SIGNING_KEY_PEM`. The service accepts real newlines too.

The Firebase JSON can be pasted exactly as downloaded; JSON whitespace is fine.

**If production starts and exits**, the log names the missing variable. The
config refuses to boot in production without all five secrets and a durable
store — that is intentional, not a bug.

---

## 3b. Deploys

This service was created through the Render API, so the GitHub App is not
installed and a push does **not** trigger a deploy. Use either:

- `node scripts/provision.mjs` — pushes and triggers a deploy, or
- Render dashboard → the service → **Manual Deploy → Deploy latest commit**.

The live deploy's commit is visible in the dashboard and in
`GET /v1/services/<id>/deploys`; `/healthz` does not expose it.

---

## 4. Verify the service

Replace the host if Render assigned a different one.

```bash
curl -s https://pixie-license.onrender.com/healthz | python3 -m json.tool
```

Expected:

```json
{
  "ok": true,
  "version": 2,
  "kid": "vendor-2",
  "prevKids": ["vendor-1"],
  "overlapUntil": "2026-12-27T00:00:00Z",
  "minVersion": 664,
  "storage": "firestore"
}
```

`storage` must be `firestore` (or `sheets` on the legacy backend, `memory` only
before the key is in place). `kid` must be `vendor-2`. If `kid` is `vendor-1`,
the env var did not apply.

```bash
curl -s https://pixie-license.onrender.com/v1/time
```

Expected: JSON with `anchor`, `kid`, `now`, `expiresIn: 300`. The anchor is an
ES256 JWS; `kid` must match the health output.

---

## 5. Register the Telegram webhook

Run once, after the service is live:

```bash
export BOT_TOKEN='123456789:AA...'
export HOOK_SECRET='the hex string'
curl -s "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -d "url=https://pixie-license.onrender.com/telegram/webhook" \
  -d "secret_token=$HOOK_SECRET" \
  -d 'allowed_updates=["message","callback_query"]'
```

Check it:

```bash
curl -s "https://api.telegram.org/bot$BOT_TOKEN/getWebhookInfo" | python3 -m json.tool
```

Expected: `url` set, `pending_update_count: 0`, no `last_error_message`.

Send `/help` to the bot from the admin account. It should answer with the
command list. If it does not, the webhook URL, the secret, or the admin id is
wrong — check Render logs for `bad_secret` or ignored updates.

---

## 6. Install and enrol

### 6a. Use the built APK

```bash
adb install -r ~/Downloads/pixieBDSm-6.6.4-licensed-release.apk
```

If the phone blocks sideloading, allow installs from the file manager used to
copy the APK. The release APK is signed with the pixie release key; uninstall
any earlier debug build first because the signatures differ.

Flow:

1. Launch the app. The hero screen appears; tap through.
2. The activation screen shows the device fingerprint and **Request access**.
3. Tap it. The bot sends **Approve / Reject** to the admin DM.
4. Tap **Approve**. The app polls every 5 seconds and opens itself.
5. The `Licenses` tab now has a row with `status=active`, `expiresAt` ten days
   out, and the lease JWS in `leaseJws`.

### 6b. Rebuild if the host differs

Only if Render assigned something other than `pixie-license.onrender.com`:

```bash
cd pixieBDSm-6.6.4-mirror-download
export ANDROID_HOME="$HOME/Library/Android/sdk"
PASS=$(cat "$HOME/.android-keys/storepass.txt")
./gradlew :app:assembleRelease --offline \
  -PpixieLicenseUrl=https://YOUR-SERVICE.onrender.com \
  -PPIXIE_RELEASE_STORE_FILE="$HOME/.android-keys/pixie-release.jks" \
  -PPIXIE_RELEASE_STORE_PASSWORD="$PASS" \
  -PPIXIE_RELEASE_KEY_ALIAS=pixie \
  -PPIXIE_RELEASE_KEY_PASSWORD="$PASS"
```

The URL must be HTTPS. Debug builds also allow `http://10.0.2.2` and
`http://localhost`; release builds do not.

---

## 7. Acceptance checks

Run these once, in order.

| check | how | expected |
|---|---|---|
| server alive | `GET /healthz` | `ok: true`, `kid: vendor-2`, `storage: firestore` |
| signed time | `GET /v1/time` | `anchor` present, `expiresIn: 300` |
| bot auth | send `/help` from admin | command list |
| non-admin blocked | send `/help` from another account | no reply |
| enrol | install, Request access | bot message with Approve/Reject |
| approve | tap Approve | app opens; `licenses/<id>` document `active` |
| poll token | `GET /v1/lease/<id>` without `x-poll-token` | 401 |
| minimum version | `POST /v1/enroll` with `appVersionCode: 1` | 426 with `minVersion: 664` |
| renewal | wait until ≤4 days left, or revoke then re-approve a test device | new `leaseJws`, `lastRenewAt` updates |
| revoke | `/revoke <licenseId>` | current lease runs to `exp`; renewal then 403 |
| permanent | `/permanent <licenseId>` | `/list` shows `permanent`; app shows the permanent status |
| audit | `/audit 10` | enrol, approve, renew entries |

Do not test revocation on the only production device unless you can re-approve
it: revoking blocks renewal, and the device locks at lease expiry.

---

## 8. Day-two operations

```
/pending
/list 20
/revoke <licenseId>
/ban <licenseId|fingerprint>
/unban <licenseId>
/replace <licenseId> <requestId>
/permanent <licenseId>
/temporary <licenseId>
/settings
/set leaseDays 10
/set enrollOpen false
/set minVersion 664
/audit 20
```

- **Close enrolment** after your devices are approved: `/set enrollOpen false`.
  Known active devices still re-enrol and renew; new fingerprints get 403.
- **Replace a phone**: the new phone taps Request access, then
  `/replace <licenseId> <requestId>` moves the licence. The old phone keeps its
  lease until expiry and then cannot renew.
- **Raise the minimum version** only after shipping a newer APK. Devices below
  it get 426 and a message to update.
- **Permanent licence**: `/permanent <licenseId>` issues a hundred-year lease
  with `perm: true`. The app stops warning and stops renewing. A revoked
  permanent device keeps working until it next contacts the server, possibly
  never; `/temporary` plus a reconnect is the only way back to a bounded lease.
- **Settings survive restarts** because they are written to the
  `settings/state` document.
- **Single instance only.** Do not enable autoscaling; the licence cache, rate
  limiter and nonce mutex are per process.
- **Free tier sleeps.** First request after idle can exceed the app's 15-second
  connect timeout; the activation screen retries.

---

## 8b. Moving a store

Licences, revocations and settings move between backends with one command. It
reads credentials from the environment or `~/.pixie-setup.env`:

```bash
cd license-server
npm run migrate -- --from sheets --to firestore --dry-run
npm run migrate -- --from sheets --to firestore
```

- Existing target licences are skipped; re-running is safe. `--force` overwrites.
- Licence ids, fingerprints, statuses, `permanent` flags and lease JWTs are
  preserved, so approved devices keep their current leases.
- `--with-requests` and `--with-nonces` carry pending approvals and unexpired
  challenges; without them a device simply gets a new challenge.
- Point the Render service at the target backend first, then run the copy, then
  check `/healthz` reports the new `storage`.

---

## 9. Secrets and backups

Keep offline, never in the repo or the APK:

| file | purpose | loss means |
|---|---|---|
| `vendor-2-private-key.pem` | signs leases | cannot issue new leases; must rotate and ship a new APK |
| `vendor-private-key.pem` | previous key, `vendor-1` | cannot sign old-kid leases after rotation |
| `pixie-release.jks` + `storepass.txt` | signs APKs | cannot update installed apps in place |
| Firebase service account JSON | Firestore access | generate a new key in the console, no user impact |
| Telegram bot token | bot control | revoke with BotFather, issue a new token |

Backup copy: `~/Backups/pixieBDSm-6.6.4-2026-11-28/keys/` (mode 0600).

Rotation is a four-step operation; see the README section “Rotating the vendor
key”. Do not rotate while the current APK is the only build in the field.

---

## 10. Troubleshooting

| symptom | cause | fix |
|---|---|---|
| Render deploy exits at boot | missing production secret | read log; set the named variable |
| `/healthz` 502 | service still building or sleeping | wait, retry |
| `/healthz` `storage: memory` | no storage key set | set `FIREBASE_SERVICE_ACCOUNT_JSON`; production should have refused |
| bot silent | webhook not set, wrong secret, wrong admin id | `getWebhookInfo`; re-run step 5 |
| webhook 401 in logs | `secret_token` mismatch | re-register with the exact env value |
| `no (default) database in project` | Firestore not created | create the database in the Firebase console, then redeploy |
| `firestore: … refused the service account` | Firestore API disabled or wrong project | enable the Cloud Firestore API for the key's project |
| app says network unavailable | URL wrong, service down, cold start | open the URL in a browser; retry |
| app says update required | server `minVersion` above 664 | ship a newer APK or lower `/set minVersion` |
| approve does nothing | request already decided or expired in memory | `/pending`; have the device request again |
| lease rejected on device | key regenerated after APK build | rebuild APK with the matching public key |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | different signing key installed | uninstall the old build first |

---

## 11. Local dry run (optional)

Without Telegram or a storage key the server runs on the memory store; good
for checking the wire format, not for real approvals.

```bash
cd license-server
npm ci
npm test
LEASE_SIGNING_KEY_PEM="$(node -e 'const fs=require("fs");process.stdout.write(fs.readFileSync("vendor-2-private-key.pem","utf8").replace(/\n/g,"\\n"))')" \
PORT=8080 NODE_ENV=development node src/server.js
```

Then `curl localhost:8080/healthz` and `curl localhost:8080/v1/time`.

For a full local flow with approvals, set `TELEGRAM_WEBHOOK_SECRET` and
`TELEGRAM_ADMIN_ID` and post a synthetic callback to `/telegram/webhook`; the
integration test used during the build did exactly that.
