# Gate Watch

**Is the railway gate open?** Gate Watch answers that for level crossings in India. Nobody publishes gate status, so the app works it out: it finds the trains heading for your gate, estimates when each one reaches it, and treats the gate as closed from a few minutes before a train to a couple of minutes after.

- Pick a gate by searching a place name or using your location, then tapping it on the map.
- One clear answer: *Gate likely open · Clear for 18 min*, *Closing soon*, or *Gate likely closed · Opens about 17:07*.
- A live track shows trains approaching the gate, with delays.
- Tap any other gate on the map for its status.
- Installs on a phone as an app (PWA), with optional alerts while it is open.

## How it works

| Piece | File | What it does |
|---|---|---|
| Gate finder | `osm.js` | Finds level crossings and nearby stations from OpenStreetMap (Overpass). |
| Train data | `ntes.js` | Reads live station boards and train timetables from the public NTES site. No key needed. |
| Gate timing | `ntespasses.js` | Learns which trains cross the gate and when, including non-stop ones. |
| Rules | `engine.js` | Turns train times into open / closing soon / closed. |
| Server | `server.js` | Serves the page and the `/api` routes. No npm dependencies. |
| App | `public/` | The single-page app, its manifest, offline worker and icons. |

## Limits you should know

- **Goods trains are not in any public feed.** The gate can be closed when the app says open.
- The "closes 5 min before, opens 2 min after" rule is a default guess; change it under *Advanced settings* when choosing a gate.
- The app reads the NTES website, which has no official API. It is deliberately gentle (cached, one request at a time) and stops if the site asks for a human check. A site redesign can break it, and you are responsible for using it within that site's terms.
- Treat the answer as a helpful estimate, never as a safety signal. Always obey the real gate and signals.

## Run it on your computer

Needs [Node.js 22](https://nodejs.org) or newer. Nothing to install.

```sh
npm start
```

Then open <http://localhost:5178>. To try it without live data: `DATA_SOURCE=demo npm start`.

Optional settings go in a `.env` file; see [`.env.example`](.env.example).

## Deploy

A phone will only install the app, share location or show alerts over **HTTPS**, so put it behind a web server with a certificate. Two ways to run it:

### A. Docker

```sh
docker compose up -d --build
```

The app listens on `127.0.0.1:5178`. Learned routes and timetables are kept in the `gatewatch-data` volume.

### B. Straight on a Linux server (systemd)

```sh
# on the server, with Node 22 installed
git clone https://github.com/prajwal4102/gatewatch /opt/gatewatch
cp /opt/gatewatch/deploy/gatewatch.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now gatewatch
curl http://127.0.0.1:5178/health
```

### HTTPS with Caddy

Point a DNS A record (for example `gate.example.com`) at the server, add the block from [`deploy/Caddyfile.example`](deploy/Caddyfile.example) to `/etc/caddy/Caddyfile`, and run `systemctl reload caddy`. Caddy fetches the certificate by itself.

### Automatic deploys (GitHub Actions)

[`deploy.yml`](.github/workflows/deploy.yml) copies each push on `main` to the server (option B) and restarts the service. It does nothing until you switch it on in the repository's **Settings → Secrets and variables → Actions**:

| Kind | Name | Value |
|---|---|---|
| Variable | `DEPLOY_ENABLED` | `true` |
| Secret | `DEPLOY_HOST` | server address |
| Secret | `DEPLOY_USER` | SSH user that may write `/opt/gatewatch` and run `systemctl` (for example `root`) |
| Secret | `DEPLOY_SSH_KEY` | a private key made only for deploys (`ssh-keygen -t ed25519 -f deploy_key`), with its `.pub` added to the server's `~/.ssh/authorized_keys` |
| Secret | `DEPLOY_KNOWN_HOSTS` | output of `ssh-keyscan -t ed25519 <server address>`, checked against the server |

[`ci.yml`](.github/workflows/ci.yml) runs on every push: syntax check, a start-up test in demo mode, and a container build.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `DATA_SOURCE` | `ntes` | `ntes`, `railradar` (needs `RAILRADAR_API_KEY`) or `demo` |
| `HOST` | `127.0.0.1` | address to listen on |
| `PORT` | `5178` | port to listen on |
| `CACHE_DIR` | `./cache` | where learned routes and timetables are stored |

## Credits

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors. Maps drawn with [Leaflet](https://leafletjs.com). Satellite imagery © Esri.

## Background alerts

Tap the bell in the app to get a message on your phone when the gate is about to close, closes, or opens again, even with the app closed. The server watches each subscribed gate once a minute and sends the alert by Web Push (`push.js`, no outside packages). Its signing key and the list of subscribed phones are kept in `CACHE_DIR` (`push-keys.json`, `push-subs.json`); keep that folder when moving servers or every phone has to turn alerts on again. Alerts need the site to be served over https.
