# Stakeout

Stakeout monitors HTTP/HTTPS services and shows status, history, response times, and screenshots on shared dashboards. Public dashboards are visible without an account; private dashboards and editing require a signed-in account.

User documentation lives on the [wiki](https://github.com/preston/stakeout/wiki). The pages in `doc/wiki/` are the source; `npm run publish-wiki` copies them to GitHub.

![Dashboard](doc/dashboard.png)

![Administration](doc/administration.png)

## Layout

npm workspaces under one lockfile. Use Node 26, npm 12, Docker, and Docker Compose.

| Workspace | Role |
| --- | --- |
| `core` | Shared API types |
| `server` | Express API, Prisma/PostgreSQL, check worker |
| `ui` | Angular app (nginx in production) |

## Development

```sh
npm ci
cp server/.env.example server/.env
cp ui/.env.example ui/.env
docker compose -f docker-compose.development.yml up -d --wait
npm run db:migrate
```

In separate terminals:

```sh
npm run start:server
npm run start:worker
npm run start:ui
```

Open [localhost:4200](http://localhost:4200). API on 3000. Dev login: `stakeout` / `stakeout-development-password`. Compose also starts PostgreSQL (5432), Browserless (3030), and Authentik (9000).

Authentik console: [localhost:9000/if/admin/](http://localhost:9000/if/admin/) with `akadmin@localhost` / `password`. The blueprint user `administrator@localhost` / `password` is only an identity-provider account (its password does not have to meet Stakeout’s 12-character local password rule). SSO appears on the sign-in dialog when the SSO variables in `server/.env` are set. Local username and password sign-in stays available.

Or run everything in Docker:

```sh
docker compose -f docker-compose.full.yml up -d --build --wait
```

## Commands

| Command | Purpose |
| --- | --- |
| `npm run build` | Build core, server, UI |
| `npm test` | Server + UI tests |
| `npm run db:migrate` | Apply migrations |
| `npm run db:migrate:dev` | Create a new migration |
| `npm run db:catalogs` | Refresh migration catalogs (commit with the SQL) |
| `npm run db:seed` | Example dashboards/services |
| `npm run verify:worker` | Check worker heartbeat, scheduler progress and observation freshness |
| `npm run capture-screenshots` | Capture 1600×1600 wiki screenshots into gitignored `private/screenshots/` |
| `npm run promote-wiki-screenshots` | Copy those PNGs into `doc/wiki/images/` |
| `npm run publish-wiki` | Sync `doc/wiki/` to the GitHub wiki |
| `docker compose -f docker-compose.development.yml up -d --wait` / `down` | Dev Postgres, Browserless, and Authentik |
| `docker compose -f docker-compose.full.yml up -d --build --wait` / `down` | Full local stack |

After adding a migration, run `db:migrate:dev` then `db:catalogs`, and commit both. Don't edit deployed migrations.

## Configuration

| Variable | Meaning |
| --- | --- |
| `STAKEOUT_SERVER_DATABASE_URL` | PostgreSQL URL (required) |
| `STAKEOUT_SERVER_BOOTSTRAP_USERNAME` / `PASSWORD` | Create admin if missing (password ≥ 12 chars) |
| `PORT` | API port (default 3000) |
| `STAKEOUT_SERVER_CHROME_URL` | Browserless base URL |
| `STAKEOUT_SERVER_CHROME_TOKEN` | Optional Browserless token |
| `STAKEOUT_SERVER_WORKER_CONCURRENCY` | Parallel availability checks (default 3) |
| `STAKEOUT_SERVER_SCREENSHOT_WORKER_CONCURRENCY` | Parallel screenshot jobs (default 1) |
| `STAKEOUT_SERVER_CORS_ORIGIN` | Allowed UI origins (default `http://localhost:4200`) |
| `STAKEOUT_SERVER_TRUST_PROXY` | Proxy hop count or IP/CIDR list (default false) |
| `STAKEOUT_SERVER_PUBLIC_URL` | Optional absolute origin used in alert screenshot links |
| `STAKEOUT_SERVER_SMTP_HOST` / `PORT` / `USERNAME` / `PASSWORD` / `FROM` | SMTP for email destinations. Host and From are required together. Port defaults to 587 (465 uses TLS). Destinations store only recipients. |
| `STAKEOUT_SERVER_SSO_*` / `STAKEOUT_SERVER_SESSION_SECRET` / `STAKEOUT_SERVER_UI_BASE_URL` | Optional OpenID Connect. All of issuer, client id, client secret, redirect URL, and session secret are required together. |
| `STAKEOUT_SERVER_BOOTSTRAP_ADMINISTRATOR_EMAILS` | Verified emails granted Administrator on SSO sign-in |
| `STAKEOUT_SERVER_SSO_SCIM_ID_CLAIM` | Immutable provisioning identifier claim for the configured issuer (default `oid`). No email fallback. |
| `STAKEOUT_SERVER_SCIM_BEARER_TOKEN` | Optional SCIM bearer token (32+ characters). Unset means `/scim/v2` returns 503. |
| `STAKEOUT_UI_SERVER_URL` | Browser-facing API URL |
| `STAKEOUT_UI_TITLE` | Dashboard title |

Signed-in users receive effective `permissions` on `GET /auth/session`. `stakeout.system.manage` grants every privilege. Roles and groups are managed under Administration. SCIM can provision users and groups; role assignment stays in Stakeout. A user may have both a local password and an SSO link. Existing local users link from Profile after confirming their current password; the link expires after ten minutes and is bound to that session. Sign-in identifies an SSO identity by issuer and subject, never by email or username. Automatic SCIM linking requires an active provisioned account and its matching immutable identifier. Administrator bootstrap requires `email_verified: true`. Built-in roles may be renamed but cannot be deleted.

Behind a reverse proxy, set `STAKEOUT_SERVER_TRUST_PROXY` to the trusted hop count (e.g. `1`). Production cookies need HTTPS.

## Usage

Sign in, then enable **Edit** when your role includes dashboard management. Administration (users, groups, roles, and alert destinations) requires system management. New local users receive the Viewer role until an administrator assigns another. Destinations (webhook, Slack, Discord, Zulip, or email) can be attached to any dashboard by someone who can manage dashboards; creating destinations requires system management. Alerts fire after the dashboard's confirmation count on down, and on degraded or recovery when those switches are on. Pausing monitoring or changing a service target clears an open alert without a recovery notice. Alert events and per-destination deliveries are committed with the accepted observation. Delivery retries for 24 hours, starting after one minute and doubling up to one hour (at most 64 attempts). Each service/destination retains event order; disabling or deleting a destination cancels its pending deliveries. Delivery is at-least-once: use the stable webhook `event_id` to deduplicate after a remote acceptance followed by a worker crash. Administration shows attempts, errors and final outcomes. Delivery does not wait for a failure screenshot; links use only the same incident’s image and are included only while the dashboard remains public. Captured time and failed attempts appear separately in the UI.

A dashboard's **Public** switch controls anonymous access. Private boards, including their screenshots, return not found until you sign in. **Kiosk** appends `kiosk=true`, hides navigation, and stays in view mode. **Exit** returns to the normal view. A private kiosk still needs a signed-in browser session.

Services can assert the response body with a case-sensitive text match, a JSONPath (optional expected value), or XPath 1.0 over XML (the XPath kind is labeled `xquery`). An invalid or expired TLS certificate is a down check. Certificate verification stays on.

Availability checks run while the worker is up. Per-dashboard monitoring settings control intervals, pauses, and retention. Live screenshots are captured only when someone is viewing Overview with previews and auto-refresh on. A confirmed failure can store a separate failure image without replacing the last good preview.

History views: **Overview**, **Timeline**, **Services**, and **Events**. Filters and selections live in the URL. Uptime is time-weighted Up / (Up + Degraded + Down); unknown and paused time are excluded. Coverage shows how much of the range has known data.

## Database and API upgrade

The [audit remediation checklist](doc/audit-remediation.json) maps every approved finding to its implementation, regressions and deployment checks.

The historical `20261204000000_audit_remediation` SQL is pinned to its original applied checksum (`2bc5bd56a6e99d2adda18dd5029ee36df786df45909664ac230ae12bd332fb05`). Delivery-state changes and the incident backfill belong to the separate `20261204010000_alert_delivery_and_incident_upgrade` migration. Never edit an applied migration or overwrite its ledger checksum to bypass startup validation.

The API applies forward Prisma migrations under a database lock. Applied migration files and ledger checksums remain unchanged. Fresh databases replay the same history. Existing Prisma development schemas upgrade in place; no command automatically resets a database. Unmanaged Rails databases are refused and require an explicit, separately planned data transition. Before the username uniqueness migration, conflicting case-insensitive SCIM usernames cause an actionable error; resolve the duplicate development identities without merging users and retry. If another migration error created a failed ledger record, inspect and repair it explicitly with Prisma before retrying.

The development Authentik provider uses stable `user_uuid` subjects and an immutable `oid` claim from Authentik `user.uid`, matching the default SCIM `externalId`; the OIDC subject remains `user.uuid`. If the subject format changed, keep a separate working local administrator, then explicitly recreate affected development SSO accounts or clear their stale issuer/subject association and revoke their sessions before linking again from Profile. Recreating accounts removes their preferences and role/group assignments; record and reapply those deliberately. No identity is automatically merged or reset. Do not copy these development secrets into production.

Active development alerts without an incident ID receive one and request fresh failure captures in the follow-up migration. Existing incident IDs and capture requests are preserved. Older failure images remain unassociated; a later recovery uses the new incident ID. Pre-upgrade notification failures have no durable delivery records to reconstruct.

API mutations require JSON with flat dashboard/service bodies. `.json` path negotiation, `format=json` special handling, form bodies, permissive boolean strings, Ruby base64 image formatting, and inline binary mutation responses have been removed. Existing field names remain. Service lists return `{services, pagination}`, default and maximum 100 rows per page; `text` searches on the server and `ids` selects at most 100 IDs. Image bytes are served only by screenshot endpoints.

Screenshot URLs now contain `/screenshots/v2/`. Protected images use `private, no-store`; public images require revalidation. Purge any intermediary cache that previously cached immutable screenshot URLs when deploying this change. Previously downloaded copies cannot be recalled.

## Worker health

`/health` checks API/database connectivity and `/status` checks API/database connectivity. `/health/worker` returns only `ok` or `unhealthy` with HTTP 200/503. Privileged `/system/health` supplies instance heartbeats, scheduler checkpoints and overdue observations. Workers heartbeat every ten seconds (stale after 30 seconds); scheduler progress is stale after three minutes. Paused and unconfigured targets are excluded; checks become overdue after the greater of three intervals or 60 seconds. Normal idle workers remain healthy. Compose uses an instance ID file and `node dist/cli.js verify worker` to detect a stopped or stalled worker independently of the API.

## Images

```sh
docker build -f ui/Dockerfile -t p3000/stakeout-ui:latest .
docker build -f server/Dockerfile -t p3000/stakeout-server:latest .
```

API and worker share the server image. Default command bootstraps the DB and starts the API; run the worker with `node dist/worker.js`.

Drone builds and tests against PostgreSQL 18, then publishes amd64/arm64 images. Master updates `latest`.

## License

Copyright © 2011–2027 Preston Lee. Apache 2.0.
