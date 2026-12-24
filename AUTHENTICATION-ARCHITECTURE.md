# Studio authentication and API reliability

## Findings and changes

| Finding                                                     | Cause and resolution                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production login accepted credentials and then returned 401 | The Render Static Site requested login from a different site. Chrome reported `SchemefulSameSiteLax` when the response attempted to set the host-only session cookie. Studio serves its full SPA and `/portfolio/` editor. A same-origin `/api/*` edge rewrite forwards to the dedicated API. Render edge behavior is a staging release gate. |
| Reloading a client-side route returned 404                  | Render Static Sites need an SPA rewrite. The Studio static service uses ordered API, editor and SPA rewrites. The backend returns temporary legacy UI redirects and JSON API 404s.                                                                                                                                                            |
| Previous local requests had no HTTP response                | The API watcher was down or waiting for a restart. Check the listener, backend log, MongoDB readiness and bootstrap endpoint in that order. Each application starts independently with `npm run dev`.                                                                                                                                         |
| Outages triggered overlapping checks and login redirects    | Both apps checked on a two-second timer and restarted checks on focus and route changes. Studio also polled bootstrap. Each frontend now coalesces verification events, bounds safe-read retries and preserves the current route through an outage.                                                                                           |
| Session changes could be missed after SSE interrupted       | The previous clients permanently closed the stream on error. They now reopen with bounded backoff and recheck. The server re-reads the session and active role every 15 seconds for each session with listeners, which covers revocations from other server instances.                                                                        |
| A role denial could disrupt the session                     | Protected requests signal authentication loss on 401. A 403 from a business endpoint remains a permission error. A 403 on the session endpoint fails closed.                                                                                                                                                                                  |
| Media had a separate request path                           | Workspace, public enquiry, and Studio and portfolio photo upload now use the JSON transport in their own frontend repositories. A multipart body keeps its browser-generated boundary.                                                                                                                                                        |
| Failures were hard to correlate                             | The API returns a server-generated `X-Request-ID`. Exact allowed origins can read it and `Retry-After` through CORS. Error summaries log the ID, module, status and duration.                                                                                                                                                                 |

## Session lifecycle and security boundaries

Studio starts in a checking state. A verified 200 unlocks the authorized
workspace. A confirmed 401 after authentication reports that the session
ended and returns to sign-in, with the original path, query and fragment
retained. The sign-in flow verifies the cookie by reading the session after
login. First-time setup is determined by one bounded bootstrap read per access
screen, with an explicit retry. Reset and invitation links keep their own
routes and server-side validation.

Transient failures leave the page in place and hide protected content. The
workspace and open form state stay mounted for the same verified session.
After reconnecting, a different account or ended session discards the prior
workspace. Photo editing keeps a selected photo draft while the same session
is being verified. Public photography falls back to bundled images if optional
placements are temporarily unavailable.

The browser uses the server's host-only `__Host-workspace` cookie in
production, with Secure, HttpOnly, SameSite=Lax and Path=/. Session IDs are
random, stored hashed in MongoDB, and tied to the account revision, role and
expiry. Local HTTP uses the development cookie through the two localhost
Vite proxies. Browser storage carries a random same-origin change signal
only. It contains no token, password, or account data.

Workspace writes require the exact Studio origin and JSON where applicable.
The portfolio origin is separately scoped, and photo mutations still apply
the backend permission check before parsing a multipart body. Credentialed
CORS is restricted to exact configured origins. Server-side permissions,
account revision checks, token expiry, one-time action links, rate limits,
audit events and command replay protection remain authoritative. Each
protected HTTP request checks the active session regardless of SSE delivery.

## Requests and recovery

- The Studio and public frontends are built independently. The transport and
  session hook have matching small copies in each repository. Public
  photography and enquiries omit session credentials.
- JSON APIs have an eight-second client deadline. Photo replacement and requests that can send SMTP mail allow
  45 seconds. Cancellation propagates from the caller. HTTP status, network
  failure, timeout and invalid response have distinct error types.
- Session and setup reads get two transient retries with 700 ms and 1.8 s
  backoff. A longer `Retry-After` stops the current retry cycle. The user can
  retry or recover on return to the page once connectivity is restored.
  Mutations are submitted once. Existing payment replay keys still cover
  a lost response.
- Session checks run at initial access, after login, at expiry, on relevant
  server and tab events, after coming back online, or on refocus after
  15 seconds. Each tab holds at most one SSE connection and one active
  verification. Reconnection uses 1, 3 and 9 second delays. A stream without
  a heartbeat for 40 seconds is treated as interrupted.
- Enquiries refresh manually and on return to the page. The visible enquiries
  screen also schedules a refresh 30 seconds after a successful read. It
  stops the refresh sequence when the tab is hidden or a read fails.
- `GET /livez` confirms the HTTP process is serving. `GET /healthz` checks
  database readiness within two seconds. Normal startup validates settings,
  binds HTTP, then connects to MongoDB and prepares the app. API traffic
  receives 503 until startup finishes. Shutdown drains active connections.

## Local configuration and troubleshooting

Use the pinned Node.js version and run `npm ci` in each repository.
Start the local MongoDB replica set independently. Configure the backend
and each frontend from their environment examples, then run `npm run dev`
in a separate terminal for each repository. Ctrl+C stops that app.

| Setting                                                                | Local value or purpose                                                                   |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `MONGODB_URI`, `MONGODB_DB`                                            | Writable development replica set and database. Use a different database from production. |
| `SITE_ORIGIN`, `STUDIO_ORIGIN`                                         | `http://localhost:5175` and `http://localhost:5181`                                      |
| `VITE_API_BASE_URL`                                                    | `http://localhost:3001/api` in both frontend development environments.                   |
| `VITE_PORTFOLIO_URL`, `VITE_STUDIO_URL`                                | The matching localhost website and Studio links.                                         |
| `STUDIO_ADMIN_EMAILS`                                                  | Existing approved owner email for initial setup of an empty database.                    |
| `SMTP_URL`, `SMTP_FROM`                                                | Test mail transport and approved sender for setup, password resets and invitations.      |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Development photo storage credentials when exercising uploads.                           |

Diagnose with `curl -i http://127.0.0.1:3001/healthz` and
`curl -i http://localhost:3001/api/workspace/access/bootstrap-status`. A
healthy database returns 200 from both. The unsigned session endpoint
returns 401. If `/livez` responds and `/healthz` returns 503, check database
connectivity. Keep secret values out of screenshots, terminals shared externally
and ticket descriptions. Use the request ID and HTTP status to correlate a
failure.

## Release verification

Backend integration tests use a disposable database on a local MongoDB
replica set. Supply `IAM_TEST_MONGODB_URI` to `npm test`. Studio's suite
also accepts `STUDIO_TEST_CHROME` for Chrome-based tests. Run lint, type-check
and build in all three repositories. Review Studio and its editor served by a separate HTTPS test ingress, forwarding `/api/*` to the HTTPS API, with third-party cookies blocked.

Production is gated on successful staging tests with Render's actual edge
and deploy configuration, MongoDB connectivity, SMTP receipt and disposable
Cloudinary uploads, including cold startup. See the [Render deployment and
rollback guide](RENDER-SAME-ORIGIN.md) for the exact settings and acceptance
checks.

For the HTTPS browser suite, build the hosted apps using the local source
overrides in the Render guide. Use the output directory that contains the
Studio and portfolio builds as `AUTH_TEST_FRONTENDS`. Generate a disposable
self-signed `cert.pem` and `key.pem` in `AUTH_TEST_TLS_DIR` for `studio.test`.
Set `STUDIO_TEST_CHROME` to the Chrome binary and `IAM_TEST_MONGODB_URI` to a disposable loopback replica set, then run `npm run test:auth-browser`.
This suite creates and removes its own database on the configured loopback
replica set. Keep the application’s `.env` outside this test configuration.

## System Health and credential handling

`GET /api/workspace/system-health` uses the existing live Studio session and
requires the Owner role. It returns operational states, timestamps and
measured volume usage with `Cache-Control: private, no-store`. The portfolio
editor, Manager/Admin and Editor permissions do not grant access.

Keep MongoDB, SMTP and Cloudinary credentials in backend or operator secret
configuration. The frontend receives only public build configuration. Backend
service logs use request IDs, event names, versions and safe error codes.
Authentication audit records remain inside the authorized business audit
store. Use the [credential rotation runbook](OPERATIONS.md#credential-rotation-for-the-owner)
for exposed credentials and [monitoring](OPERATIONS.md#availability-and-failures)
for delivery and session incidents.
