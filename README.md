# Olive Uptime

Olive Uptime checks your internet-facing endpoints every minute. When one stops answering as expected, it sends a Slack message. The history is on a dashboard behind your own identity provider.

It is self-hosted and runs as one small container. Olive Uptime is an open source project by [Olive Security](https://olive-security.be).

[![CI](https://github.com/yopazerbot/olive-uptime/actions/workflows/ci.yml/badge.svg)](https://github.com/yopazerbot/olive-uptime/actions/workflows/ci.yml)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-dark.png">
  <img src="docs/dashboard-light.png" alt="The dashboard: one sentence with the current state, one row per endpoint with bars for the last 7 days, and the list of incidents." width="100%">
</picture>

## What it does

- It requests each endpoint on an interval (60 seconds by default) and compares the answer with what you expect: the HTTP status, the body, fields in a JSON body.
- It reads the TLS certificate of every HTTPS endpoint. The check fails when the certificate expires within 14 days.
- It sends one Slack message when an endpoint is down (3 failed checks in a row) and one when it answers again (2 good checks in a row).
- It keeps 90 days of results in one SQLite file.
- It shows the current state, response times, certificates and incidents on a dashboard. Sign-in runs through OpenID Connect, for example with Microsoft Entra ID.
- It comes with a watchdog: an optional Cloudflare Worker that sends a Slack message when the monitor itself stops answering.

## How it works

```mermaid
flowchart LR
  you["You"]
  idp["Identity provider<br/>(Entra ID)"]
  subgraph host["Your host (Railway, Docker)"]
    monitor["Olive Uptime<br/>checks, alarms, dashboard"]
    db[("SQLite file<br/>in /data")]
    monitor --- db
  end
  sites["Your endpoints"]
  slack["Slack channel"]
  watchdog["Watchdog<br/>Cloudflare Worker<br/>every 5 minutes"]
  you -->|dashboard| monitor
  you -.->|sign-in| idp
  monitor -->|request every minute| sites
  monitor -->|down, up again| slack
  watchdog -->|"GET /health"| monitor
  watchdog -->|monitor does not answer| slack
  slack ~~~ pad[" "]
  classDef blank fill:none,stroke:none
  class pad blank
```

| | |
| --- | --- |
| Runtime | One Node.js 24 process, no build step |
| Dependencies | 2 (`openid-client` for the login, `yaml` for the config file) |
| Storage | The SQLite module that ships with Node.js, one file |
| Image | Distroless, no shell, runs as a non-root user |
| Endpoints | One YAML file, `config.yaml` |
| Secrets | Environment variables |

## Try the demo

The demo shows the dashboard with made-up endpoints and 90 days of generated history. Nothing is requested over the network. It needs Node.js 24.

```sh
git clone https://github.com/yopazerbot/olive-uptime.git
cd olive-uptime
npm install
npm run demo
```

Open http://localhost:8080.

## Set up your own monitor

### 1. Make a private copy and list your endpoints

Your list of endpoints shows what you run, so it belongs in a private repository. Create an empty private repository and push a copy of this one to it:

```sh
git clone https://github.com/yopazerbot/olive-uptime.git my-monitor
cd my-monitor
git remote rename origin upstream
git remote add origin https://github.com/<you>/my-monitor.git
git push -u origin main
```

Then replace the example in `config.yaml` with your endpoints:

```yaml
endpoints:
  - name: shop.example
    group: Shop
    url: https://shop.example/

  - name: www.shop.example
    group: Shop
    url: https://www.shop.example/
    expect: redirect

  - name: shop.example health
    group: Shop
    url: https://shop.example/healthz
    expect:
      status: 200
      json:
        ok: true

  - name: staging.shop.example
    group: Test
    url: https://staging.shop.example/
    expect: 401
    alarm: false
    interval: 5m
```

A change to the endpoints is a commit to your repository. The monitor reads the file when it starts and refuses to start when the file has a mistake. The message names the endpoint and the mistake.

A newer version of Olive Uptime comes in with `git pull upstream main`.

### 2. Create the login

The dashboard uses OpenID Connect. These steps are for Microsoft Entra ID.

1. In the Microsoft Entra admin center, open **App registrations** and choose **New registration**.
2. Name: for example "Uptime monitor". Supported account types: **Accounts in this organizational directory only**.
3. Redirect URI: platform **Web**, value `https://status.example.com/auth/callback` (your dashboard address followed by `/auth/callback`). Choose **Register**.
4. On the **Overview** page, copy two values. **Application (client) ID** becomes `OIDC_CLIENT_ID`. **Directory (tenant) ID** goes into `OIDC_ISSUER_URL`: `https://login.microsoftonline.com/<tenant-id>/v2.0`.
5. Open **Certificates & secrets** and choose **New client secret**. Copy the **Value**. It becomes `OIDC_CLIENT_SECRET`. Note the expiry date: the sign-in stops working on that day.
6. Decide who gets in. After step 5, every account in your tenant can sign in, guests included. To limit that, open **Enterprise applications**, select the app, set **Properties > Assignment required** to **Yes**, and add people under **Users and groups**.

For a second lock inside the monitor, set `OIDC_ALLOWED_SUBJECTS` to a comma-separated list of user Object IDs. The monitor then refuses every other account, whatever Entra ID allows.

Another provider needs OpenID Connect discovery, the authorization code flow with PKCE and a client secret. The redirect URI is always `PUBLIC_URL` followed by `/auth/callback`.

### 3. Create the Slack webhook

1. Open https://api.slack.com/apps and create an app from scratch, or select an app you already use for alarms.
2. Open **Incoming Webhooks** and activate them.
3. Choose **Add New Webhook to Workspace** and select the channel.
4. Copy the webhook URL. It becomes `SLACK_WEBHOOK_URL`.

The messages look like this:

```
:red_circle: shop.example (Shop) does not answer as expected
HTTP 503 (expected 200)
Since today at 13:00. 3 checks in a row failed.
https://shop.example/
Open the dashboard

:large_green_circle: shop.example (Shop) answers again
Down for 18 minutes. Started today at 13:00.
```

Slack shows the times in the time zone of the reader.

### 4. Deploy

#### On Railway

1. Create a project and a service from your private repository. Railway builds the `Dockerfile`.
2. Add a volume to the service, mounted at `/data`.
3. Set the variables from the [table below](#environment-variables). Add `RAILWAY_RUN_UID=0`: Railway mounts volumes for the root user, and the image runs as another user.
4. In the service settings, set the healthcheck path to `/health`.
5. Under networking, add your domain (for example `status.example.com`) with target port 8080, and create the DNS record Railway shows.
6. Set `PUBLIC_URL` to that address.

#### With Docker

```sh
docker build -t olive-uptime .

docker run -d --name olive-uptime \
  -p 8080:8080 \
  -v olive-uptime-data:/data \
  -e PUBLIC_URL=https://status.example.com \
  -e OIDC_ISSUER_URL=https://login.microsoftonline.com/<tenant-id>/v2.0 \
  -e OIDC_CLIENT_ID=<client-id> \
  -e OIDC_CLIENT_SECRET=<client-secret> \
  -e SLACK_WEBHOOK_URL=<webhook-url> \
  olive-uptime
```

The image holds your `config.yaml`. Build it again after a change to the endpoints.

The container speaks plain HTTP on port 8080. Put a reverse proxy with TLS in front of it: `PUBLIC_URL` must start with `https://`.

### 5. Add the watchdog (optional)

The monitor cannot send an alarm when it is down itself. The watchdog is a Cloudflare Worker that requests `/health` every 5 minutes. After 2 failed requests in a row it sends a Slack message, and one more when the monitor answers again. It fits in the free Workers plan.

```sh
cd watchdog
npx wrangler login
# Put the address of your monitor in wrangler.jsonc (MONITOR_HEALTH_URL).
npx wrangler deploy
npx wrangler secret put SLACK_WEBHOOK_URL
```

Use the address your host gave the monitor (on Railway: `*.up.railway.app`). With a domain that runs through your own Cloudflare zone, a firewall or bot rule on that zone can block the request of the Worker.

## config.yaml

| Setting | Default | Meaning |
| --- | --- | --- |
| `title` | `Uptime monitor` | Name on the dashboard |
| `history-days` | `90` | Days of history to keep (1 to 365) |
| `defaults` | | Settings for every endpoint: any of the six at the bottom of the next table |
| `endpoints` | | The list of endpoints |

Settings of one endpoint:

| Setting | Default | Meaning |
| --- | --- | --- |
| `name` | required | Name on the dashboard and in Slack |
| `url` | required | Address to request, `http://` or `https://` |
| `group` | `Endpoints` | Heading on the dashboard |
| `expect` | `200` | What a good answer looks like, see below |
| `method` | `GET` | `GET` or `HEAD` |
| `headers` | none | Request headers, as names with values |
| `interval` | `60s` | Time between two checks (10s to 24h) |
| `timeout` | `10s` | A check without an answer in this time fails (1s to 60s) |
| `alarm` | `true` | `false` keeps the endpoint on the dashboard without Slack messages |
| `alarm-after` | `3` | Failed checks in a row before the endpoint counts as down |
| `recover-after` | `2` | Good checks in a row before it counts as up again |
| `certificate-days` | `14` | The check fails when the certificate expires within this many days. `0` switches this off. |

Forms of `expect`:

| Form | A good answer |
| --- | --- |
| `expect: 200` | Has this HTTP status |
| `expect: [200, 204]` | Has one of these statuses |
| `expect: redirect` | Is a redirect (301, 302, 303, 307 or 308) |
| `expect: { status: 200, body: ok }` | Has this status and exactly this body |
| `expect: { body-contains: ready }` | Has this text somewhere in the body |
| `expect: { json: { ok: true } }` | Is JSON with these fields. Nested fields are written as nested YAML. |

Redirects are followed, 5 at most, and the last answer is compared. With a redirect status in `expect`, the redirect itself is compared and not followed.

A value such as a token does not belong in the file. Write `${NAME}` in a `url` or a header, and the monitor takes the value from the environment variable `NAME`:

```yaml
  - name: shop.example internal status
    url: https://shop.example/internal/status
    headers:
      Authorization: Bearer ${SHOP_TOKEN}
```

The dashboard and the Slack messages show the placeholder, never the value.

## Environment variables

| Variable | Needed | Meaning |
| --- | --- | --- |
| `PUBLIC_URL` | yes | Address of the dashboard, for example `https://status.example.com`. Sign in on this address: a sign-in that starts on another address of the same monitor does not complete. |
| `OIDC_ISSUER_URL` | yes | Issuer of the identity provider. Entra ID: `https://login.microsoftonline.com/<tenant-id>/v2.0` |
| `OIDC_CLIENT_ID` | yes | Client ID of the app registration |
| `OIDC_CLIENT_SECRET` | yes | Client secret of the app registration |
| `SLACK_WEBHOOK_URL` | no | Slack incoming webhook. Without it, alarms are written to the log only. |
| `OIDC_ALLOWED_SUBJECTS` | no | Comma-separated list. Only accounts whose `sub` or `oid` claim is in the list get in. |
| `OIDC_PROVIDER_NAME` | no | Text on the sign-in button: "Sign in with Microsoft" |
| `OIDC_SCOPES` | no | Default `openid profile email` |
| `SESSION_HOURS` | no | Length of a dashboard session. Default 8. |
| `DASHBOARD_LOGIN` | no | `off` removes the login. Everyone who can reach the address then sees the dashboard. Meant for a private network. |
| `PORT` | no | Default 8080 |
| `DATA_DIR` | no | Folder of the SQLite file. `/data` in the image. |
| `CONFIG_PATH` | no | Path of the config file. `/app/config.yaml` in the image. |

Without the four login variables the monitor does not start.

## Security

| Topic | What the monitor does |
| --- | --- |
| Dashboard | Read-only. Endpoints change only through `config.yaml`. |
| Login | Authorization code flow with PKCE, state and nonce. The signature of the ID token is checked against the keys of the issuer. |
| Sessions | A random 256-bit value in a `__Host-` cookie (`Secure`, `HttpOnly`, `SameSite=Lax`). The database keeps a SHA-512 hash of it. A session lasts 8 hours. Signing out deletes it on the server. |
| Open routes | `/health` answers `{"status":"up"}` or `{"status":"down"}`. The sign-in page with its stylesheet, script and fonts is open too. Every other route asks for a session. |
| Secrets | They come from environment variables. Headers from `config.yaml` are sent to the configured address only. A redirect to another host does not get them. |
| Browser | A content security policy without inline scripts or styles, no framing, no referrer to other sites, no caching of pages or data, HSTS. |
| Supply chain | Base images are pinned by digest and GitHub Actions by commit. Dependabot proposes the updates. |

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Limits

- Checks come from one place: where the monitor runs. A network problem at that place looks like an outage.
- An endpoint behind a country block or bot protection answers the monitor the way it answers any visitor from that place, often with 403. Expect that status, or check a route that is not blocked.
- Slack is the only alarm channel.
- There is no public status page. The dashboard is for people who sign in.
- Run one instance. The history is one SQLite file.
- Requests are GET or HEAD. A body is read up to 1 MB.
- Node.js 24 labels its SQLite module as experimental. The image pins the Node.js version, and the tests cover the storage.

## Development

```sh
npm install
npm test        # no network needed
npm run demo
```

| Path | Content |
| --- | --- |
| `src/config.js` | Reads and checks `config.yaml` |
| `src/check.js` | One check of one endpoint |
| `src/monitor.js` | Intervals, the down and up decision, data for the dashboard |
| `src/slack.js` | Alarm messages |
| `src/auth.js` | OpenID Connect login and sessions |
| `src/http.js` | Web server and routes |
| `src/store.js` | SQLite storage |
| `public/` | Dashboard stylesheet, script and fonts |
| `watchdog/` | The Cloudflare Worker |
| `scripts/demo.js` | The demo |

Issues and pull requests are welcome. A change in behaviour needs a test.

## Licence

Apache License 2.0, see [LICENSE](LICENSE). Copyright 2026 Olive Security.

The dashboard uses the typefaces Inter and Inter Tight under the SIL Open Font License 1.1. The licence texts are in `public/fonts`.
