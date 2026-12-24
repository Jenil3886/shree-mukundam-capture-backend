# First-party Studio on Render

The production sign-in loop occurred when the Studio at
`studio-shreecapture.onrender.com` used a cross-site fetch to
`shree-capture-api.onrender.com`. Chrome excludes the host-only
`SameSite=Lax` cookie from that cross-site login response. Keep
`SameSite=Lax`, `Secure`, `HttpOnly`, `Path=/` and no `Domain` attribute.

## Choice of hosting

On the existing Studio Static Site, both `/api/workspace/session` and
`/api/photos` returned 404 during validation. There was no live API rewrite
to exercise. Render documents external static rewrites and forwarding of
request bodies and cookies, but the available deployment does not establish
response-cookie handling and unbuffered event streaming through that route.
Do not add an unverified proxy to production.

Use the existing Express Web Service as the canonical authenticated host. No
additional service or domain is required.

| URL                                                        | Served by                             |
| ---------------------------------------------------------- | ------------------------------------- |
| `https://shree-capture-api.onrender.com/studio/login`      | Studio SPA                            |
| `https://shree-capture-api.onrender.com/dashboard`         | Studio SPA                            |
| `https://shree-capture-api.onrender.com/portfolio/?edit=1` | In-context portfolio editor           |
| `https://shree-capture-api.onrender.com/api/…`             | Existing Express API                  |
| `https://shree-capture.onrender.com/`                      | Existing public portfolio Static Site |

The hosted editor uses the same portfolio UI and placement IDs. Both private
apps call the relative `/api` URL and share the same host-only cookie. Studio
Workspace writes still require the exact Studio origin. Hosted portfolio writes
add only that configured origin to the existing portfolio authentication
allowlist, and photo and Studio permissions remain separate. The public enquiry
form keeps the public origin. Its link from the editor preserves the existing
selected category and story.

## Render build and environment settings

The canonical Render production build fetches Studio and the public portfolio
from their `Production` branches once per release, records both exact revisions,
and builds them with their committed lockfiles. `STUDIO_GIT_REF` and
`PORTFOLIO_GIT_REF` pin non-production builds. For a local rehearsal, point the script at already
checked-out sources with `STUDIO_SOURCE_DIR` and `PORTFOLIO_SOURCE_DIR`.

Set `RENDER_STUDIO_DEPLOY_HOOK` in **Settings → Secrets and variables →
Actions → Repository secrets** in both frontend GitHub repositories. Use the
existing canonical API Web Service hook from **Render → shree-capture-api →
Settings → Deploy Hook**. Store the hook directly in GitHub. Frontend CI
triggers that service after its checks pass and verifies the commit on the
canonical and static surfaces. Leave the static services on **On Commit**:
waiting for the entire workflow would deadlock the job that verifies the
static deploy. Gate static builds in Render by using
`npm ci --include=dev && npm run lint && npm run build` in both services.
Set the backend to **After CI Checks Pass**, using its independent verification
workflow. Keep the root directory blank, branch `Production`, and no restrictive
build filters on all three services.

For coordinated API changes, ship backward-compatible backend support first.
Verify the backend revision, then push the frontend. Keep support for the old
contract until all three live manifests agree with the intended release. For a
rollback, use Render's existing release artifacts and check the full revision
tuple. A rebuild of an older backend commit may resolve newer frontend tips.

Check the static sites at `https://studio-shreecapture.onrender.com/build-info.json`
and `https://shree-capture.onrender.com/build-info.json`. In both static
services' **Headers** settings, set `Cache-Control: no-cache` for
`/build-info.json` and `/index.html`. In **Redirects/Rewrites**, save a
**Rewrite** from `/*` to `/index.html` on each static service. A production
probe found the public site's direct `/studio/login` route returning 404.
Verify that path after saving the public site's rule.

Open `https://shree-capture-api.onrender.com/build-info.json` to verify the
resolved Studio, backend, and portfolio commits in the served release. The build
info and HTML are served with `no-store`. Content-hashed assets are immutable.

For PDF-enabled releases, also follow the [PDF runtime deployment guide](DOCUMENT-RUNTIME.md)
and validate the browser sandbox and persistent archive on isolated staging.

**Existing API Web Service** (`shree-capture-api`):

- Build Command: `npm ci --include=dev && npm run build && sh scripts/build-hosted-frontends.sh`
- Start Command: `npm start`
- Health Check Path: `/healthz`
- Set `NODE_VERSION=24.24.0` or use the repo’s `.node-version` with no conflicting dashboard override. Retain the existing MongoDB, SMTP and Cloudinary settings.
- Set the following variables:

```dotenv
NODE_ENV=production
NODE_VERSION=24.24.0
STUDIO_ORIGIN=https://shree-capture-api.onrender.com
SITE_ORIGIN=https://shree-capture.onrender.com
SESSION_COOKIE_SAME_SITE=lax
TRUST_PROXY_HOPS=1
HOSTED_FRONTENDS_DIR=build/frontends
```

Keep `PORT` managed by Render and use `HOST=0.0.0.0` (the default). Preserve
`MONGODB_URI`, `MONGODB_DB`, the approved `STUDIO_ADMIN_EMAILS`, `SMTP_URL`,
`SMTP_FROM` and the three `CLOUDINARY_*` variables in the API service.
The database must support MongoDB transactions. Use a separate database and test
credentials on staging. Configure a verified SMTP sender and disable click
tracking on setup, reset and invitation links so their fragments survive.
Render Free blocks outbound SMTP on ports 25, 465 and 587. If your existing
provider supports STARTTLS on 2525, use
`SMTP_URL=smtp://USER:PASSWORD@SMTP_HOST:2525` and verify actual delivery on
staging. Paid instances can use implicit TLS on 465 or STARTTLS on 587.
URL-encode the credentials. A free service can take about a minute to wake
after idling. Wait for readiness before trying again. [Render Free plan limits](https://render.com/docs/free)

The build script sets the two hosted frontends' `VITE_API_BASE_URL=/api`.
It also sets Studio's public website and editor links and the editor's
`/portfolio/` asset and routing base. No external proxy rule is needed on the
Web Service. Leave `HOSTED_FRONTENDS_DIR` unset on local API development.

**Public Portfolio Static Site** (`shree-capture`)

Use `npm ci --include=dev && npm run lint && npm run build`, set `NODE_VERSION=24.24.0`, and publish `dist`. Keep the `/*` → `/index.html`
SPA rewrite. Set:

```dotenv
VITE_API_BASE_URL=https://shree-capture-api.onrender.com/api
VITE_STUDIO_URL=https://shree-capture-api.onrender.com
VITE_PORTFOLIO_EDITOR_URL=https://shree-capture-api.onrender.com/portfolio/
```

Leave `VITE_PUBLIC_SITE_URL` unset here. Keep the existing build, public URL and
SPA routing. The old public `/studio/login` route hands off to the editor host.
Public photography, enquiries and SEO routes continue to use the public site.

**Legacy Studio Static Site** (`studio-shreecapture`)

Use `npm ci --include=dev && npm run lint && npm run build`, set `NODE_VERSION=24.24.0`, and publish `dist`. Studio access now uses the Express service directly. Keep the legacy Static Site active as a compatibility handoff for saved bookmarks and issued links.

- Keep a **Rewrite** from `/*` to `/index.html` for existing bookmarks and email links.
- The build recognizes the legacy Render hostname and publishes a small handoff
  page instead of a Studio application bundle. It forwards paths, query
  parameters, and fragments to the canonical host, including token fragments
  in older invitation and reset links.
- The canonical Studio link is `https://shree-capture-api.onrender.com/studio/login`.

Vite variables are build-time settings. Rebuild the affected Static Sites after
changing their variables. Use one approved roll out, with the hosted API and
frontends smoke-tested before enabling the two public handoffs. An old browser
session on a different host does not transfer; users sign in once at the
canonical origin.

## Dashboard cleanup and existing links

- Remove `VITE_PUBLIC_SITE_URL` and `VITE_STUDIO_CANONICAL_URL` from the public
  Static Site if present. Keep its absolute API URL. Public photo reads and
  enquiry submissions are anonymous, and the API allows the configured
  public origin for those requests. Keep production photography URLs and route paths on that site. The live
  `/robots.txt` and `/sitemap.xml` both returned 404 before the rollout. This
  release adds no SEO assets.
- On the legacy Static Site, keep the canonical handoff URL. Old
  `VITE_API_BASE_URL`, `VITE_PORTFOLIO_URL` and `VITE_PORTFOLIO_EDITOR_URL`
  values are unnecessary for the handoff build and can be removed.
- Remove any dashboard values for `STUDIO_SOURCE_DIR` and
  `PORTFOLIO_SOURCE_DIR` from the API service. Those are local rehearsal
  overrides. The hosted build script supplies its own frontend variables.
  Keep `SESSION_COOKIE_SAME_SITE=lax` and the application’s existing
  database, mail and storage credentials on the production API only.
- The API generates new reset and invitation links from `STUDIO_ORIGIN`.
  Previously issued links reach the legacy SPA rewrite, then use a browser
  handoff that retains the path, query and token fragment. Token expiry,
  single-use behavior and existing stored accounts still apply. Existing
  cross-origin cookies stay on their original host, so users sign in again.

## Isolated Render rehearsal

1. Use branch `release/render-qa` in all three repositories for this
   rehearsal. Keep the production services on their current revisions and
   branches. Before a separately approved production rollout, record the
   successful deploys, environment values and rewrite rules, and set
   **Auto-Deploy → Off** before publishing to any linked production branch.
   Keep secrets in the dashboard.
2. Use existing isolated Render QA services if available. Otherwise use a
   temporary **Free Web Service** and **Free Static Site** for the rehearsal.
   Suggested names are `shree-capture-api-qa` and `shree-capture-public-qa`.
   Replace the examples below if Render assigns different hostnames.
   Set the public QA service’s **Headers** rule to path `/*`, name
   `X-Robots-Tag`, value `noindex, nofollow`.
3. Apply the same build, start and health settings as above. Set these QA
   values on the QA API Web Service:

   ```dotenv
   STUDIO_ORIGIN=https://shree-capture-api-qa.onrender.com
   SITE_ORIGIN=https://shree-capture-public-qa.onrender.com
   MONGODB_DB=shree_capture_release_qa
   STUDIO_GIT_REF=6e0d553462067d6fb0e4ff859bbd2807c1c30bac
   PORTFOLIO_GIT_REF=75fa715e6ff98132fdcda8d0791dddca11dec3d8
   ```

   Set `MONGODB_URI` to a replica-set connection with access limited to the
   QA database. Set `STUDIO_ADMIN_EMAILS` to a test inbox you control and
   configure `SMTP_URL` and `SMTP_FROM` with a verified test sender. On Free,
   use STARTTLS on port 2525 if supported by your provider. Use the
   `CLOUDINARY_*` credentials for an isolated test product environment.
   Keep any production environment groups unlinked from QA.

4. Set the QA Static Site’s variables and SPA rewrite:

   ```dotenv
   VITE_API_BASE_URL=https://shree-capture-api-qa.onrender.com/api
   VITE_STUDIO_URL=https://shree-capture-api-qa.onrender.com
   VITE_PORTFOLIO_EDITOR_URL=https://shree-capture-api-qa.onrender.com/portfolio/
   ```

5. Deploy the QA API first and wait for `/healthz` to return 200. Check the
   QA API’s `/studio/login` and direct `/dashboard` route. Deploy the QA
   Static Site next. Run the acceptance checks below in Chrome with
   third-party cookies blocked. Open the received reset and invitation
   messages, verify the visible image after replacement and refresh, and
   submit one labelled test enquiry from the QA public URL. Verify the
   enquiry appears in QA Studio. Test wake-up after the QA API has idled,
   as well as recovery after a QA restart.
6. For production, deploy the pinned API revision and bundled frontends
   first. After health and read-only route checks, rebuild the production
   public site with its production values. Deploy the legacy handoff last.
   Leave QA integrations isolated and production records out of release tests.

[Render deploy controls](https://render.com/docs/deploys) ·
[Render Static Site settings](https://render.com/docs/static-sites)

## Acceptance checks

On a staging instance with a disposable database, verify:

1. Direct entry and refresh on Studio and editor routes, including old link
   handoffs with query and fragment intact.
2. Studio login, authenticated session and records, with third-party cookies
   blocked. Check the cookie attributes without copying its value.
3. The Studio link opens the portfolio editor without a second login, editor
   and workspace roles are enforced, and logout revokes both views.
4. Session event streams deliver revocation events, while multipart replacement
   operates against disposable storage.
5. Signup, existing account sign-in, switch account, password recovery and
   invitation links return to their intended views. Public browsing, photos and
   enquiries stay on the existing public host.
6. Requests with an unapproved Origin still fail and unknown API paths return
   API errors rather than SPA HTML.

## Rollback

1. Record the current revisions and environment values for all three services
   before rollout. Keep a tested same-origin bundle and matching backend
   revision available.
2. If the staged rollout fails, leave the public site and legacy handoff on
   their original revisions. Inspect `/healthz` and API responses using
   `X-Request-ID` to locate the matching log entry.
3. After a live rollout, revert the API service to the last working same-origin
   deploy artifact and verify the matching frontend revisions in its manifest.
   Restore link variables and SPA rules if the canonical URL changed, and
   rebuild the Static Sites together. A release on the retired cross-site
   pair leaves Studio sign-in broken under third-party cookie restrictions.
4. In Render, open **Deploys**, choose the prior successful deploy and use
   **Rollback** while its build artifact is retained. Restore the dashboard’s
   saved configuration for subsequent builds and leave auto-deploy off until
   the cause is understood. If the first same-origin release must be reverted
   and there is no known-good same-origin build, restore the previous public
   and API artifacts and expect the legacy Studio login limitation to resume.
   Repeat the smoke tests against the restored services. Keep the database
   and migrations intact.

[Render rollback behavior](https://render.com/docs/rollbacks)

[Render Static Site rewrites](https://render.com/docs/redirects-rewrites) ·
[Render health checks](https://render.com/docs/health-checks)

## Maintenance release gate

Use the [operations runbook](OPERATIONS.md) to confirm the off-host backup and
restore procedure, rotate known exposed credentials, and review health and
logs. Preserve the approved same-origin deployment and the `/healthz` check.
Use an isolated Linux instance with the production-equivalent disk mount
before approving backend document issuance. The owner approves issuance and
production deployment separately. Production rollback should restore the
approved application revision and continue using the existing data and archive.
If data recovery is required, verify the coordinated backup in isolation
before an approved cutover.
