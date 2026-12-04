# Getting Started

A local copy needs Node 26, npm 12, Docker, and Docker Compose. The project is an npm workspace: shared types live in `core`, the API and worker live in `server`, and the Angular UI lives in `ui`.

## Bring up a local copy

```sh
npm ci
cp server/.env.example server/.env
cp ui/.env.example ui/.env
docker compose -f docker-compose.development.yml up -d --wait
npm run db:migrate
```

Then, in separate terminals:

```sh
npm run start:server
npm run start:worker
npm run start:ui
```

Open [http://localhost:4200](http://localhost:4200). The API listens on port 3000, and the development account is `stakeout` / `stakeout-development-password`.

That same Compose file also starts PostgreSQL on 5432, Browserless on 3030, and Authentik on 9000. If you would rather run the whole stack in Docker:

```sh
docker compose -f docker-compose.full.yml up -d --build --wait
```

## First sign-in

Choose **Sign in** in the navbar. Local username and password stay available even when single sign-on is configured, so the form is still there if the directory is not.

![Sign-in dialog](images/login.png)

After you are in, **Dashboards** is the home view. **Edit** shows up on a dashboard only when your role can manage dashboards, and **Administration** shows up only when your role can manage the system. New local users start as viewers until an administrator assigns another role.

Profile is where you set the theme, layout, refresh interval, and password. If you also need to link a directory account, see [SSO and SCIM](SSO-and-SCIM).

![Profile](images/profile.png)
