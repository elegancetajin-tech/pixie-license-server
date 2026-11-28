# Deployment runbook

End-to-end setup for the licence service and the licensed APK. Four accounts:
Telegram, Google, Render, and somewhere to keep two secret files.

Order matters: keys are already generated, the APK already pins the public half,
so do not regenerate the signing key unless you also rebuild the APK.

---

## Fast path: one command

Everything below section 3 is automated by `scripts/provision.mjs`. It creates
the Sheet tabs, pushes the repo, creates the Render service with all env vars,
waits for the first deploy, registers the webhook, and verifies the endpoints.

You supply six values that only an account holder can obtain:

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
| `GOOGLE_SHEETS_ID` | the id in the spreadsheet URL |
| `GOOGLE_SERVICE_ACCOUNT_JSON_FILE` | absolute path to the downloaded key |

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

## 2. Google Sheets

1. Go to <https://console.cloud.google.com>, create a project (or reuse one).
2. **APIs & Services → Library → Google Sheets API → Enable**.
3. **IAM & Admin → Service Accounts → Create service account**. No roles needed.
4. Open the account → **Keys → Add key → Create new key → JSON**. Download it.
   This file is `GOOGLE_SERVICE_ACCOUNT_JSON`.
5. Create a spreadsheet at <https://sheets.new>. Copy the id from the URL:

```
https://docs.google.com/spreadsheets/d/THIS_PART_IS_THE_ID/edit
```

6. In the spreadsheet, **Share**, paste the service account `client_email`
   (`something@project.iam.gserviceaccount.com`), role **Editor**, send.

The service creates the six tabs and headers on first boot. Do not create them
by hand unless you match the headers exactly; the schema is in the README.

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
| `GOOGLE_SHEETS_TAB` | `Licenses` |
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
| `GOOGLE_SHEETS_ID` | spreadsheet id from step 2 |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | whole JSON file, one line or pretty-printed |

`PORT` is injected by Render; do not set it.

### The signing key value

Render secrets are easiest as one line. This copies the escaped PEM to the
clipboard without printing it:

```bash
cd license-server
node -e 'const fs=require("fs");process.stdout.write(fs.readFileSync("vendor-2-private-key.pem","utf8").replace(/\n/g,"\\n"))' | pbcopy
```

Paste into `LEASE_SIGNING_KEY_PEM`. The service accepts real newlines too.

The Google JSON can be pasted exactly as downloaded; JSON whitespace is fine.

**If production starts and exits**, the log names the missing variable. The
config refuses to boot in production without all six secrets — that is
intentional, not a bug.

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
  "storage": "sheets"
}
```

`storage` must be `sheets`. `kid` must be `vendor-2`. If `kid` is `vendor-1`,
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
| server alive | `GET /healthz` | `ok: true`, `kid: vendor-2`, `storage: sheets` |
| signed time | `GET /v1/time` | `anchor` present, `expiresIn: 300` |
| bot auth | send `/help` from admin | command list |
| non-admin blocked | send `/help` from another account | no reply |
| enrol | install, Request access | bot message with Approve/Reject |
| approve | tap Approve | app opens; `Licenses` row active |
| poll token | `GET /v1/lease/<id>` without `x-poll-token` | 401 |
| minimum version | `POST /v1/enroll` with `appVersionCode: 1` | 426 with `minVersion: 664` |
| renewal | wait until ≤4 days left, or revoke then re-approve a test device | new `leaseJws`, `lastRenewAt` updates |
| revoke | `/revoke <licenseId>` | current lease runs to `exp`; renewal then 403 |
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
- **Settings survive restarts** because they are written to the `Settings` tab.
- **Single instance only.** Do not enable autoscaling; pending requests and
  nonces are in memory and the mutex is per process.
- **Free tier sleeps.** First request after idle can exceed the app's 15-second
  connect timeout; the activation screen retries.

---

## 9. Secrets and backups

Keep offline, never in the repo or the APK:

| file | purpose | loss means |
|---|---|---|
| `vendor-2-private-key.pem` | signs leases | cannot issue new leases; must rotate and ship a new APK |
| `vendor-private-key.pem` | previous key, `vendor-1` | cannot sign old-kid leases after rotation |
| `pixie-release.jks` + `storepass.txt` | signs APKs | cannot update installed apps in place |
| Google service account JSON | Sheets access | create a new key, no user impact |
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
| `/healthz` `storage: memory` | Sheets vars empty | set both; production should have refused |
| bot silent | webhook not set, wrong secret, wrong admin id | `getWebhookInfo`; re-run step 5 |
| webhook 401 in logs | `secret_token` mismatch | re-register with the exact env value |
| `Sheets init failed` | spreadsheet not shared | share with `client_email` as Editor |
| app says network unavailable | URL wrong, service down, cold start | open the URL in a browser; retry |
| app says update required | server `minVersion` above 664 | ship a newer APK or lower `/set minVersion` |
| approve does nothing | request already decided or expired in memory | `/pending`; have the device request again |
| lease rejected on device | key regenerated after APK build | rebuild APK with the matching public key |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | different signing key installed | uninstall the old build first |

---

## 11. Local dry run (optional)

Without Telegram or Sheets the server runs on the memory store; good for
checking the wire format, not for real approvals.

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
