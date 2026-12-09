# Shree Mukundam Capture API

Use Node.js 22.18 or newer and npm. Copy `.env.example` to `.env`, start
MongoDB or configure an Atlas database, then run `npm ci` and `npm run dev`.
The API listens at `http://localhost:3001/api` by default. Start the frontend
separately and use the exact browser origin in `SITE_ORIGIN`. Keep the frontend
and API on the same hostname locally (for example, use `localhost` for both).

- `MONGODB_URI` and `MONGODB_DB` select the database. Its user needs read and
  write access and permission to create collections and indexes.
- `STUDIO_ADMIN_EMAILS` accepts comma-separated approved addresses. Change the
  list and restart the server to revoke access for a removed address.
- `SMTP_URL` and `SMTP_FROM` configure a mail provider and verified sender.
  Use `smtps://USER:PASSWORD@HOST:465` or `smtp://USER:PASSWORD@HOST:587`.
  URL-encode credentials and disable sign-in link rewriting so the fragment
  is preserved. Links expire after 15 minutes and work once.
- Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and
  `CLOUDINARY_API_SECRET` for your Cloudinary product environment.

In production, run `npm run build` followed by `npm start`. Terminate TLS at
the hosting platform or reverse proxy. Serve the frontend and API on the same
HTTPS site, using either a reverse proxy for `/api` or same-site subdomains.
The API uses a host-only Secure session cookie and accepts credentials from
the configured frontend origin. Configure `TRUST_PROXY_HOPS` only when the
proxy replaces incoming forwarding headers.

## Photo persistence

The server seeds missing placements from `server/seedData.ts`, a snapshot
of the frontend's placement IDs and bundled image metadata. No frontend files
are needed at server startup. Bundled `/images/...` sources stay on the frontend
origin. Update the snapshot when registering new placements and preserve IDs
for existing placements. Seeding never overwrites a saved replacement.

Uploads accept static JPEG, PNG and WebP up to 8 MB and 40 megapixels. A save
replaces a MongoDB placement only when the submitted revision still matches.
Before removing a superseded Cloudinary asset, the server checks for other
references. If an upload or write outcome is uncertain, the server retains
the asset and logs its public ID. Confirm that no placement references it
before manual cleanup.

Run `npm run format`, `npm run format:check`, `npm run lint`,
`npm run typecheck`, and `npm run build` to verify the API.
