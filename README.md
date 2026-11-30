# pixieBDSm licence service

Hybrid licensing for the sideloaded `com.zalexdev.pixiebdsm` APK.

The app gets a ten-day ES256 lease bound to a P-256 key that lives in Android
Keystore. Approval happens once, in Telegram. Records live in Firestore.
The APK carries only the vendor public keys, so it can verify a lease but never
mint one.

```
┌────────────┐  challenge → signed nonce  ┌──────────────────┐
│  Android   │ ─────────────────────────► │  Render API      │
│  Keystore  │                            │  Node.js         │
│  P-256     │ ◄───────────────────────── │  Express 5       │
└────────────┘  ES256 lease + time anchor └───────┬──────────┘
      │                                           │
      │ verify with pinned vendor key             │ Approve / Reject
      │ run offline until exp                     ▼
      │                                   ┌──────────────────┐
      └──────────────────────────────────►│  Telegram bot    │
                                          └──────────────────┘
                                                  │
                                                  ▼
                                          ┌──────────────────┐
                                          │  Firestore       │
                                          └──────────────────┘
```

## Layout

```
license-server/
├── src/
│   ├── app.js        HTTP routes, Telegram webhook, admin commands
│   ├── config.js     env parsing, production secret checks
│   ├── crypto.js     fingerprint, device signature check, ES256 signer
│   ├── server.js     process entry
│   ├── firestore.js  Firestore client, load-on-boot, write-through store
│   ├── sheets.js     legacy Sheets API wrapper
│   ├── memory-store.js  in-memory store the durable backends extend
│   ├── store.js      backend selection (Firestore / Sheets / memory)
│   ├── telegram.js   Bot API client (and a null client for tests)
│   ├── types.js      shared defaults
│   └── util.js       ids, hashing, mutex
├── scripts/keys.js   vendor keypair generator
├── test/             80 tests: enrolment, webhook auth, leases, renewal,
│                     revocation, device binding, admin commands, storage
├── .env.example
└── render.yaml
```

Plain JavaScript, ESM, Node 20+. No build step.

Android side, under `app/src/main/java/com/zalexdev/pixiebdsm/license/`:

| file | job |
|---|---|
| `DeviceKey.java` | Keystore P-256 keypair, SPKI export, fingerprint, nonce signing |
| `LeaseVerifier.java` | JWS parse, pinned public keys, ES256 verify, claim checks |
| `LicenseClient.java` | time / enrol challenge / enrol / poll / renew challenge / renew |
| `LicenseStore.java` | encrypted lease cache, signed time anchor, effective clock |
| `LicenseManager.java` | state machine, renewal, warnings, WorkManager |
| `LicenseWorker.java` | daily check + notification |
| `ActivationActivity.java` | enrol / pending / renew / update-required screen |

## Flow

1. The app generates a P-256 keypair in Android Keystore. The private key is
   non-exportable; the public key is SPKI DER, base64.
2. `POST /v1/enroll/challenge` returns a one-time nonce.
3. `POST /v1/enroll` submits the public key, the nonce and a signature over
   `enroll:<fingerprint>:<nonce>`. The server checks the signature, then stores
   a pending request keyed by `base64url(SHA-256(SPKI))` — the **fingerprint**.
   The bot sends the admin Approve/Reject buttons.
4. The admin taps Approve. The API creates one licence for that fingerprint and
   signs a lease.
5. The app polls `GET /v1/lease/:requestId` with its one-time poll token,
   receives the JWS, verifies it against the pinned vendor key, checks `fp`
   against its own Keystore fingerprint, and stores it.
6. Until `exp` the app runs with no network. Four days before expiry it calls
   `POST /v1/challenge/:licenseId`, signs the nonce over
   `renew:<licenseId>:<nonce>`, and posts `POST /v1/renew/:licenseId`.
7. If the app cannot renew before expiry, licensed features lock. When the
   device is online again, renewal unlocks it without a second approval,
   provided the licence is still `active`.

Every refresh also fetches `GET /v1/time`, a short-lived signed anchor. The app
records the server time against `elapsedRealtime`, so changing the wall clock
cannot move the lease clock.

## Policy

| item | value |
|---|---|
| lease length | 10 days from server time (`leaseDays` setting, 1–30) |
| renewal window | app renews when ≤ 4 days remain |
| warnings | lease days 5, 7 and 9 — launch dialog and WorkManager notification |
| offline behaviour | full function until `exp`; no network check per launch |
| expiry | activities and services route to activation until a renewal lands |
| renewal after expiry | allowed while licence status is `active` |
| revocation | current lease stays valid until `exp`; no renewal after that |
| ban | blocks enrolment and renewal; current lease still runs to `exp` |
| permanent licence | no expiry, no renewal, no warnings; opt-in per licence with `/permanent` |
| devices per licence | one fingerprint, enforced by lookup and by the `fp` claim |
| reinstall, same Keystore key | fresh lease issued without another approval |
| reinstall, key lost | new fingerprint, new approval required |
| minimum version | `minVersion` setting and `mv` claim, HTTP 426 below it |

The lease is valid on exactly one device because the `fp` claim is checked
against the local Keystore key. Copying the lease file to another phone fails
the fingerprint check. Copying it to another install with the same Keystore key
is the same device as far as the system can tell.

## Storage

Firestore is the default. `FIREBASE_SERVICE_ACCOUNT_JSON` present selects it;
`GOOGLE_SHEETS_ID` + `GOOGLE_SERVICE_ACCOUNT_JSON` selects the legacy Sheets
backend; neither runs on the in-memory store, which loses everything on
restart.

| collection | document id | fields |
|---|---|---|
| `licenses` | `licenseId` | `fingerprint`, `publicKey`, `status`, `issuedAt`, `expiresAt`, `lastRenewAt`, `label`, `appVersion`, `replacedFrom`, `notes`, `leaseJws` |
| `requests` | `requestId` | `fingerprint`, `publicKey`, `pollTokenHash`, `status`, `createdAt`, `decidedAt`, `decidedBy`, `licenseId`, `label`, `appVersion`, `reason` |
| `nonces` | `value` | `purpose`, `binding`, `expiresAt`, `createdAt`, `usedAt` |
| `settings` | `state` | `leaseDays`, `minVersion`, `enrollOpen`, `updatedAt` |
| `audit` | auto | `id`, `ts`, `actor`, `action`, `target`, `detail` |
| `revocations` | auto | `licenseId`, `fingerprint`, `reason`, `at`, `actor` |

Collections are created on first write; there is no migration step. Licences,
requests and nonces are loaded once at boot into the process cache. Every
mutation writes to Firestore first and only then updates the cache, so a failed
write cannot leave the process believing a licence exists when the database does
not. Audit and revocation reads query Firestore directly, so they survive a
restart. Expired nonces are pruned at boot (Firestore TTL policies need a
billing account; the code does the cleanup itself).

Sheets remains available with the same contract and the same write-before-cache
rule; the tabs and headers are created on first boot and rows are mapped by
header name.

### Moving a store

`npm run migrate` copies licences, revocations and settings from one backend to
another. It reads credentials from the environment or from
`~/.pixie-setup.env` (`--env-file`), and accepts `*_FILE` paths.

```bash
# what would move, and from where
npm run migrate -- --from sheets --to firestore --dry-run

# the real copy
npm run migrate -- --from sheets --to firestore

# also carry pending requests and unexpired nonces
npm run migrate -- --from sheets --to firestore --with-requests --with-nonces
```

Existing target licences are skipped, so re-running is safe; `--force`
overwrites them. Licence ids, fingerprints, statuses, `permanent`, lease JWTs
and revocation history are preserved, so devices keep their current leases.

## Setup

### 1. Vendor key

```bash
cd license-server
npm ci
npm run keys -- --kid vendor-2 --out vendor-2-private-key.pem
```

That prints:

- `LEASE_SIGNING_KEY_PEM` — put in Render secrets only. Never in the APK,
  never in Telegram, never in the database.
- the `kid` and SPKI base64 — goes into `LeaseVerifier.KIDS` in the APK.
- `key_fingerprint` — for your records.

This tree is already wired to the key in `vendor-2-private-key.pem`; the
matching public constant is in the APK. If you generate a new pair, replace both
the Render secret and the Java constant and rebuild the APK.

Private keys are gitignored. Move them out of the working tree once they are in
Render; if one is lost, generate a new pair and ship a new APK.

### 2. Telegram

1. Create a bot with @BotFather, copy the token.
2. Get your numeric id from @userinfobot; that is `TELEGRAM_ADMIN_ID`.
3. Pick a random `TELEGRAM_WEBHOOK_SECRET` (32+ chars).
4. After the service is live, register the webhook:

```bash
curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
  -d "url=https://YOUR-SERVICE.onrender.com/telegram/webhook" \
  -d "secret_token=$TELEGRAM_WEBHOOK_SECRET"
```

The service rejects any update whose `x-telegram-bot-api-secret-token` header
does not match, and any callback or command from a user id other than the
admin.

### 3. Firestore

1. <https://console.firebase.google.com> → **Add project**.
2. **Build → Firestore Database → Create database**, location permanent,
   **Native mode**, production rules (the Admin SDK bypasses rules anyway).
3. **Project settings → Service accounts → Generate new private key**. A
   `type: service_account` JSON downloads.
4. Paste the whole JSON as one line into `FIREBASE_SERVICE_ACCOUNT_JSON`. The
   project id comes from the key; `FIREBASE_PROJECT_ID` only overrides it.

The Admin SDK needs no rules changes and no per-document setup. If the key's
service account lacks access, the server names the missing Firestore API and
the console URL on boot instead of printing a raw gRPC error.

Legacy: set `GOOGLE_SHEETS_ID` and `GOOGLE_SERVICE_ACCOUNT_JSON` instead, and
share the spreadsheet with the service account `client_email` as **Editor**.

With neither backend the service still runs, with memory as the only record —
fine for a smoke test, wrong for production.

### 4. Render

Use `render.yaml` as a Blueprint, or create a Web Service manually:

```
build:  npm ci
start:  npm start
health: /healthz
```

Set every variable from `.env.example`. `NODE_ENV=production` makes the process
refuse to start without the Telegram token, admin id, webhook secret and signing
key.

### 5. APK

```bash
cd pixieBDSm-6.6.4-mirror-download
ANDROID_HOME=$HOME/Library/Android/sdk ./gradlew :app:assembleRelease --offline \
  -PpixieLicenseUrl=https://YOUR-SERVICE.onrender.com
```

`LICENSE_BASE_URL` is a `buildConfigField`; the default in `app/build.gradle`
is the placeholder host. A release build refuses `http://`; a debug build also
accepts `http://10.0.2.2`, `http://127.0.0.1` and `http://localhost` for local
testing.

Release signing reads `pixie-release.properties` (gitignored) or the
`PIXIE_KEYSTORE_*` environment variables. Without them the release build is
unsigned and `assembleRelease` fails at the signing step; use `assembleDebug`
for a testable APK.

### 6. First run

Install the APK, tap through the hero screen, and the activation screen appears.
Tap **Request access**. Approve in Telegram. The app polls every five seconds
and opens when the lease arrives.

## API

| method | path | auth | purpose |
|---|---|---|---|
| `GET` | `/healthz` | none | liveness, signing `kid`, policy |
| `GET` | `/v1/time` | none | signed server-time anchor, 5-minute TTL |
| `POST` | `/v1/enroll/challenge` | public key body | one-time enrolment nonce |
| `POST` | `/v1/enroll` | key + nonce + signature | pending request, or a lease for a known active device |
| `GET` | `/v1/lease/:requestId` | `x-poll-token` | pending / rejected / approved + JWS |
| `POST` | `/v1/challenge/:licenseId` | none | one-time renewal nonce, 5-minute TTL |
| `POST` | `/v1/renew/:licenseId` | nonce + device signature | new JWS |
| `POST` | `/telegram/webhook` | Telegram secret header | approvals and admin commands |

Lease claims:

```json
{
  "iss": "pixie-license",
  "aud": "com.zalexdev.pixiebdsm",
  "sub": "lic_…",
  "iat": 1700000000,
  "exp": 1700864000,
  "jti": "…",
  "fp": "base64url(sha256(spki))",
  "mv": 664,
  "v": 2
}
```

Header: `{"alg":"ES256","kid":"vendor-2","typ":"JWT"}`.

Time anchor: `typ: "pixie-time"`, claim `now`, `exp = iat + 300`.

## Telegram admin

```
/help                    command list
/pending                 waiting requests
/list [n]                licences, newest first
/revoke <licenseId>      stop renewal, current lease runs out
/ban <licenseId|fp>      revoke + block enrolment
/unban <licenseId>       restore
/replace <licenseId> <requestId>   move a licence to a new device key
/permanent <licenseId>   no expiry, no renewal, no warnings
/temporary <licenseId>   back to the standard lease
/settings                current policy and key ids
/set leaseDays <1-30>    runtime policy change
/set enrollOpen <bool>   close enrolment for new devices
/set minVersion <code>   minimum accepted versionCode
/audit [n]               recent actions
```

Approve/Reject buttons carry `ap:<requestId>` / `rj:<requestId>`. A second tap
is a no-op: the request is no longer `pending`.

`/replace` keeps the licence id, swaps the fingerprint and public key, and
issues a fresh lease to the new device. The old device keeps its current lease
until expiry and then cannot renew.

`/permanent` sets `permanent: true`, issues a hundred-year lease carrying
`perm: true`, and clears the day counter. The app shows `Permanent licence — no
renewal needed`, never warns and never schedules a renewal. `/temporary`
restores the standard lease on the next renewal. A revoked permanent licence
keeps working until the device next contacts the server, which may be never —
only `/temporary` plus a reconnect bounds it. Use it for devices you intend to
stop managing, not as a substitute for approval.

## Security controls

- ES256 with a maintained library (`jose`); no hand-rolled signature code on
  the server.
- Private signing key only in Render secrets. The APK has the public keys and
  the `kid` map; `LeaseVerifier` rejects any other `kid` and enforces the
  previous-key sunset date.
- Device identity is a Keystore P-256 public key. No IMEI, serial, ANDROID_ID or
  advertising id is read.
- Enrolment and renewal each require a fresh server nonce signed by the device
  key. Nonces are one-time and expire in five minutes.
- Enrolment validates that the submitted key is EC P-256 SPKI before storing it.
- Webhook secret compared in constant time; admin id checked on every callback
  and command; request decisions run under a mutex so an approve/reject race
  cannot issue two leases.
- Rate limits: enrol 10/hour/IP, poll 60/min/IP, challenge and renew 20/hour/IP,
  webhook 120/min/IP. `trust proxy` is on because Render terminates TLS.
- Helmet headers, 16 KB JSON body limit, no `x-powered-by`.
- Audit log for enrol, approve, reject, renew, renew-after-expiry, revoke, ban,
  unban, replace, setting changes and webhook failures.
- R8 is enabled for release builds. The licence code uses no reflection, so no
  keep rules are needed; `org.json`, OkHttp, WorkManager and
  `androidx.security` ship their own consumer rules.
- `EncryptedSharedPreferences` holds the lease; if a device cannot create the
  master key the app falls back to private prefs. The lease is signed either
  way, so this is a privacy downgrade, not a licensing bypass.

## Clock policy

The app never trusts the wall clock alone.

- `GET /v1/time` returns a signed anchor. The app verifies it with the pinned
  vendor key and stores `anchorServerMs` next to `SystemClock.elapsedRealtime()`
  and the boot count.
- Within the same boot: `now = anchorServerMs + (elapsedNow - anchorElapsedMs)`.
  Wall-clock edits have no effect.
- After a reboot, `elapsedRealtime` restarts, so the app uses
  `now = max(wallNow, lastServerMs)`. A clock set back cannot go below the last
  server time seen; a clock set forward can expire a lease early, and the
  activation screen tells the user to fix the date and time.
- A wall-derived high-water mark is never persisted. That is what made earlier
  designs lock users out permanently after a bad clock.

## Documented limits

**Offline revocation delay.** A revoked or banned licence keeps working until
its current lease expires — up to 10 days plus 5 minutes of clock skew. There is
no online check at launch by design. Shortening the lease shortens the window;
it also increases server load and the chance a legitimately offline user locks
out.

**Clock tampering.** Within a boot, `elapsedRealtime` is monotonic and the
anchor governs. Across reboots the wall clock is the only source, bounded below
by the last server time seen. A user who can reboot and set the clock forward
can expire a lease early; a rooted user can also patch the APK. No client-side
scheme prevents that.

**Not uncrackable.** Anyone who controls the device can patch `LicenseManager`,
hook the verifier, or rebuild the APK without the gate. The design protects
against lease copying between devices and against forged leases without the
vendor key. It does not, and cannot, protect against the owner of the phone.

**Firestore quotas.** The free tier allows 50,000 reads, 20,000 writes and
20,000 deletes per day, 1 GiB stored. One enrol or renewal costs one document
write plus one nonce write; polling reads from memory. At 20,000 writes/day that
is roughly 10,000 renewals — far beyond a sideloaded app's install base. Boot
reads every licence, request and nonce once; keep the collection under a few
thousand documents. Move to Postgres before that.

**Sheets quotas (legacy).** Roughly 300 requests/minute/project and 60/minute/user.
Every licence update is one write, serialised through a mutex at about one write
per second.

**Single instance.** Licences, requests and nonces are cached in process and
loaded at boot; pending requests and unused nonces survive a restart. Do not
scale to multiple Render instances: the rate limiter, the nonce mutex and the
cache are per process, so two instances can consume the same nonce and disagree
about a licence written by the other.

**Render free tier.** The service sleeps after inactivity. The first request
after sleep takes a cold-start delay; the app's 15-second connect timeout may
need a retry. Pending requests and nonces do not survive the restart.

**Telegram dependency.** New approvals and admin commands need Telegram. Issued
leases do not. If Telegram is unreachable the API still serves polls and
renewals; the approval message is simply not delivered, and the request stays
pending until it is.

**Settings persistence.** `/set` writes the `settings/state` document and the
memory cache. On boot the service reads the document; if it is missing or
unreadable the defaults in `config.js` apply (`leaseDays: 10`, `enrollOpen:
true`, `minVersion: 664`).

**Audit retention.** The in-memory buffer keeps the last 5,000 entries;
Firestore keeps everything. A failed audit write logs and continues — licensing
does not stop because the log is unavailable.

**One licence per fingerprint.** Each approved device gets its own `licenseId`.
There is no shared team key.

## Tests

```bash
cd license-server
npm test
```

80 tests cover:

- non-P-256 and junk keys rejected at enrolment challenge and enrolment
- pending request created, admin notified, buttons carry the right request id
- repeat enrol returns the same request with a fresh poll token
- webhook secret missing/wrong → 401
- non-admin callback and non-admin command ignored
- lease verifies against the vendor public key, `alg`/`kid`/`iss`/`aud`/`fp`/
  `mv` checked, ten-day `exp`
- tampered payload rejected
- wrong poll token → 401, unknown request → 404
- approval replay does not create a second licence
- rejection reported to the device
- renewal with a valid device signature; replayed nonce rejected; wrong device
  signature rejected; nonce after five minutes rejected
- renewal after expiry allowed while active, audited as `renew_after_expiry`
- revoked licence cannot renew even with a nonce fetched before revocation
- revoked lease still verifies until expiry (the documented offline window)
- banned fingerprint cannot enrol; unban restores
- known active device re-enrols without a second approval, even while
  enrolment is closed
- minimum version enforced on enrol and renew with 426 + `minVersion`
- signed time anchor verifies and is refused after its TTL
- backend selection: Firestore > Sheets > memory, production refuses memory,
  malformed keys rejected before serving
- permanent licence: `perm` claim, hundred-year `exp`, `/permanent` and
  `/temporary` toggles, revocation still blocks renewal
- migration: licences, revocations and settings copy; re-runs skip; `force`
  overwrites; dry runs write nothing; requests and nonces opt-in
- Firestore store: load on boot, write-before-cache, nonce consume + rollback,
  settings and audit across a restart, revocations newest-first, missing
  database explained, invalid document ids rejected
- Sheets store: header mapping, write-before-cache, 429 retry, serialised writes
- `/list`, `/set leaseDays` clamp, `/set enrollOpen`, `/set minVersion`,
  `/replace`, audit trail

## Rotating the vendor key

1. `npm run keys -- --kid vendor-3 --out vendor-3-private-key.pem`.
2. Put the new private PEM in Render and set `LEASE_SIGNING_KID=vendor-3`.
3. Move the old kid into `LEASE_PREV_KIDS` (comma-separated) and set
   `LEASE_KEY_OVERLAP_UNTIL` to 30 days out.
4. Add the new public SPKI to `LeaseVerifier.KIDS` in the APK, with the same
   sunset date on the previous key, and ship the APK update.

Old leases keep verifying on old and new APKs until the overlap date. After it,
the previous key is refused by both the server (no longer signing) and the APK
(sunset passed).

Current defaults: signing `vendor-2`, previous `vendor-1` accepted until
`2026-12-27T00:00:00Z` (epoch ms `1798329600000`).
