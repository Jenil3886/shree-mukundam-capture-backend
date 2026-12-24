# Transactional email providers

Status: reviewed and approved for code deployment; Brevo activation and real delivery tests still require separate approval.

`EMAIL_PROVIDER=smtp` (also the default when absent) retains the existing SMTP
implementation and its `SMTP_URL`/`SMTP_FROM` settings. `SHREE_DEV_MAIL_DIR`
continues to override delivery only in permitted local development/test mode.
There are no new dependencies or frontend secrets.

`EMAIL_PROVIDER=brevo` selects the backend HTTPS adapter. It never falls back to
SMTP if Brevo is missing configuration or fails. Setup, recovery, invitations
and security notices use the shared existing mail interface and HTML/text
templates. Existing Studio link generation and authorization are unchanged.

## Live findings on December 24, 2026

The findings below initially concerned `shree_capture`. The Owner subsequently
changed the saved production database to `shree_capture_api` and explicitly
confirmed keeping that choice. The active database now reports
`setupRequired:true`; the Owner must complete initial setup manually after email
delivery works. No database selector or account/password was changed by the agent.
Brevo activation was separately approved and `EMAIL_PROVIDER=brevo` is now saved.
The initial `/account` verification returned 403 with a transactional-only key;
verification now uses the one-day transactional statistics endpoint so no Account
permission is required.

- Intended production database confirmed by the Owner: `shree_capture`.
- Render's saved MongoDB configuration and the existing Compass connection
  resolve to the same Atlas cluster. A fresh read-only `{}` query against
  `shree_capture.users`, projecting only role/status/email/date, returned no
  records. The current login and recovery implementation reads this collection.
  An initial view of legacy `workspaceAccounts` and `workspaceInvitations` also
  showed no records; these were not changed.
- The production audit contains successful logins on December 18–21 and failed
  logins on December 24. The cause/history of account absence has **not** been
  established; these observations do not establish deletion or its cause.
- The public bootstrap-status endpoint returns `setupRequired:false`. Other
  existing studio data can deliberately close bootstrap even without a current
  account. Do not reopen setup, bypass it, recreate an Owner, restore data or
  modify migration markers as an email fix.
- Recovery requests at 10:41:53Z and 10:42:14Z failed during SMTP verification
  with `ETIMEDOUT`. The configured Gmail connection uses port 465; the backend
  is a Render Free web service. Render blocks outbound SMTP ports 25/465/587 on
  that plan: <https://render.com/docs/free#other-limitations>.
- Recovery verifies the transport before checking account eligibility. Its 503
  therefore does not establish that an Owner exists or is recovery-eligible.

Brevo fixes the transport path and does not create accounts. After email
verification, recovery for an absent account intentionally returns a generic
accepted response without sending a reset. Establish the existing Owner's
account history through separately authorized investigation before approving
any account remediation. No production account changes were made here.

## Brevo setup — Owner actions

1. Sign in to the intended Brevo account and confirm transactional sending is
   enabled. Resolve any pending activation with Brevo support. Do not purchase
   a plan as part of this change.
2. Under **Settings → Senders, Domains, IPs**, authenticate a sending domain you
   control using the exact DNS records Brevo supplies. Do not invent DNS values
   or change DNS without the domain owner's approval.
3. Under **Senders**, create/confirm the approved sender address and name. Complete
   Brevo's sender verification yourself. This step can generate a verification
   email; it was not performed by the implementation agent.
4. Under **SMTP & API → API keys**, generate a dedicated backend API key (not an
   SMTP key). Use the minimum permissions supporting transactional email send
   only. The non-sending verification uses the same transactional scope. Choose
   Restricted access: Transactional email = All; other resources = None. Brevo
   currently requires All for transactional sending. No Account permission is needed. If Brevo requires authorized
   IPs, authorize the backend's actual Render outbound IPs without disabling
   existing account security. Do not paste the key into chat or either frontend.
5. Enter the key directly in **shree-capture-api → Environment** using Render's
   secret field. Production activation and sending still require Owner approval.

Official references:

- <https://developers.brevo.com/reference/quickstart-reference>
- <https://developers.brevo.com/docs/getting-started-with-senders-and-domains>
- <https://help.brevo.com/hc/en-us/articles/208836149-Create-a-new-sender-From-name-and-From-email>
- <https://developers.brevo.com/reference/get-aggregated-smtp-report>
- <https://developers.brevo.com/reference/send-transac-email>

## Exact Render changes, after approval

Backend service only: `shree-capture-api` (`srv-dcdthguk1f9s739s7kh0`).

| Variable          | Approved activation value                                        |
| ----------------- | ---------------------------------------------------------------- |
| `EMAIL_PROVIDER`  | `brevo`                                                          |
| `BREVO_API_KEY`   | Private API key entered directly by Owner                        |
| `EMAIL_FROM`      | Exact verified sender email address, without display-name syntax |
| `EMAIL_FROM_NAME` | `Shree Capture` (or approved sender name)                        |

Preserve `MONGODB_URI`, `MONGODB_DB=shree_capture`, the Owner allowlist,
`STUDIO_ORIGIN=https://studio-shreecapture.onrender.com`,
`STUDIO_APP_URL=https://studio-shreecapture.onrender.com`, session, CORS,
Cloudinary, document and backup settings. Preserve existing SMTP settings for
rollback until the Owner separately decides how to retire the blocked transport.
Neither frontend needs an email variable. Never create `VITE_BREVO_API_KEY`.

Build: `npm ci --include=dev && npm run build`. Start: `npm start`.
Health check remains `/healthz`. No new service, disk, paid plan or scheduler.

## Verification and activation sequence

1. Code commit, push and deployment were approved on December 24. Obtain separate
   approval to activate Brevo after the private key and verified sender are ready.
   Deploying the adapter alone does not select Brevo.
2. Owner configures the key and verified sender privately. Coordinate the code
   deployment and environment activation; verify the deployed commit and saved
   environment selection without revealing the key.
3. The Owner-only **System Health → Email → Verify** action performs only an
   authenticated HTTPS `GET https://api.brevo.com/v3/smtp/statistics/aggregatedReport?days=1`. It does not send
   email. The existing cooldown, Owner authorization and no-store responses
   remain. Page loads do not call the provider. A successful check verifies API
   authentication, not sender approval, quota, inbox delivery or account existence.
4. Obtain separate approval for one real recipient/message before any delivery
   test. The send endpoint is `POST https://api.brevo.com/v3/smtp/email`; HTTP 201
   plus `messageId` means provider acceptance, not inbox delivery. The Owner
   confirms receipt and official Studio routing. Do not send recovery for an
   account known to be absent and call its generic 202 a delivery success.
5. Once the existing Owner account issue is separately resolved, the Owner
   requests and completes their own reset. Do not handle their password/token.
   Continue authenticated production testing after manual sign-in.

Both HTTPS requests have a 10-second abort deadline, prohibit redirects and do
not automatically retry sends (avoiding duplicates). Bodies/keys/recipients/token
links and provider error text are not logged. Error logs carry only safe stage,
request ID, allowlisted error code and HTTP status. Authentication failures are
unavailable; rate limiting is degraded in System Health. The UI clears its busy
state on errors and retains the address for correction/retry; its existing
45-second request limit bounds failures even when the network stalls.

## Local testing and rollback

Use `EMAIL_PROVIDER=smtp` with existing local SMTP settings, or the existing
private development mailbox. Provider tests inject synthetic `fetch` responses
and never use real credentials or send mail. Database regression tests require
an isolated **loopback** replica set and create randomly named test databases.

```
npm run lint
npm run typecheck
npm run build
NODE_ENV=test node --import tsx --test tests/emailDelivery.test.ts
IAM_TEST_MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=rs0' npm test
```

Rollback the provider selection to `smtp` and redeploy the previously verified
backend commit if necessary, preserving every database/document/backup/key.
Gmail SMTP on port 465 will remain blocked on Render Free; this rollback restores
the old configuration, not working email delivery. Revoke the inadvertently
disclosed Gmail app password privately; its value is not reproduced here.

## Local verification results

- Backend lint, TypeScript and build: passed.
- Full backend suite with the local replica set and isolated Chrome: 118 passed,
  zero failed, one separately gated copy/replay test skipped. This includes all
  nine new provider tests. Evidence: `../output/production-release/brevo-backend-full-browser-regression.log`.
- System Health browser/authorization suite: three passed, zero failed. It checks
  the Brevo label metadata, Owner-only verification, no checks on page load,
  cooldown and no email/media mutations.
- Full Studio browser suite: 34 passed, zero failed, zero skipped. The added
  recovery 503 case confirms the button re-enables, the email remains and
  “Sending link…” disappears before a successful synthetic retry.
- Local provider tests made no live API calls. Subsequent approved production
  activation and delivery attempts are recorded separately in
  `../output/production-release/BREVO-ACTIVATION.md`. No password reset or
  account mutation was performed by the agent. Initial setup remains user-controlled.
