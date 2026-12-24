# Shree Capture release readiness

**Production decision — NO-GO pending isolated Render acceptance.** Local
verification passed. Keep the current production revisions until the staging
checks pass and deployment has been approved.

## Completed locally

| Area                    | Result                                                                                                                                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automated tests         | Public navigation 1/1, Studio 8/8 including Chrome controls, backend 17/17 including replica-set integration. Lint, type-check and build passed in all three repositories on Node 24.24.0.                                                                                                              |
| Application startup (historical) | The former combined launcher started all three services twice using a disposable local database. Shutdown between starts released app ports 3001, 5175 and 5181. The shared MongoDB replica set remained available.                                                                                              |
| Estimates               | Chrome verified decimal amounts without leading zeroes, invalid time validation, AM/PM and overnight/multi-day scheduling, deliverable quantity and details, saving and opening a revision, and the generated PDF.                                                                                      |
| Studio modules          | Opened dashboard, clients, enquiries, estimates, bookings, calendar, delivery, payments, expenses, profit and loss, settings, team/access and website photos. Business tests covered booking changes, payment and vendor ledgers, delivery transitions, schedules, permissions and immutable documents. |
| Hosted Studio           | Chrome tested the locally built Render bundles over HTTPS with third-party cookies blocked. Login, deep links, refresh, cookie flags, multi-tab logout, stream-driven expiry, listener shutdown and recovery, and draft restoration passed.                                                             |
| Public and editor       | Main photography routes and an anonymous browser enquiry from a different HTTPS origin passed. One enquiry persisted in a disposable database. Chrome verified portfolio image replacement with a test storage adapter.                                                                                 |
| Access and legacy links | In-memory mail captured the reset and invitation messages and both links completed in Chrome. Role restrictions held. The legacy reset handoff preserved the path, query and fragment. The public handoff preserved the editor account-switch request.                                                  |
| Release hygiene         | Compared changed and untracked project files with sensitive local environment values and checked for credential patterns, private keys, logs and test artifacts. No matches in release-candidate files. Fixture passwords are synthetic.                                                                |

The isolated local previews are [Studio](http://localhost:5181/studio/login)
and [the photography website](http://localhost:5175/). The Studio preview
uses a clean QA database with outbound mail and storage disabled.

## Commit and deployment plan

1. **API repository.** Separate estimate command validation and tests from
   same-origin hosting, auth/API reliability, release tests and runbooks.
2. **Studio repository.** Keep estimate controls, deliverables and their
   tests together. Place API/session changes, editor links and the legacy
   handoff in a separate commit. Review shared control and branding hunks
   before staging.
3. **Public repository.** Separate enquiry styling from same-origin editor
   integration and the header regression. Keep generated bundles, scratch
   files, environment files and browser artifacts outside the commits.
4. Once authorized, publish the selected revisions. Use the final Studio and
   portfolio SHAs in the API service. Rehearse the same three revisions on
   QA. Deploy production API first, public Static Site second and legacy
   handoff last. Keep the previous successful deploys and their configuration
   available for rollback.

## Required before release

Follow the [Render dashboard settings, staging values and rollback procedure](RENDER-SAME-ORIGIN.md).
The local tests used a disposable MongoDB replica-set database, a test storage
adapter and an in-memory mail transport.

- Verify canonical login, cookie scope, deep links, session streams and
  recovery through Render’s HTTPS edge. Test waking the QA API from idle
  if the service uses the Free plan.
- Replace a QA photo through the editor with isolated Cloudinary credentials.
  Check that the saved photo loads after refresh and appears on the QA
  public site.
- Receive reset and invitation emails through the real QA SMTP integration.
  Open both messages, complete the flows and check the invited role.
- Submit a QA enquiry from the QA public origin and verify it in QA Studio.
  Verify the Static Site SPA rewrites and the legacy handoff.

Read-only production checks showed the public homepage and API health route
available. The canonical Studio login and legacy reset URLs returned 404.
The public robots and sitemap URLs also returned 404 before release.
No production records were modified.
