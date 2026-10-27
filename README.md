# Khanico Mobile

Custom warehouse/inventory mobile PWA integrating with Odoo 17/18, built to replace the commercial "Ventor" app for this deployment.

## Structure

- `client/` — the PWA (Vite + TypeScript)
- `server/` — Node/Express backend-for-frontend (BFF) that holds the Odoo API key and exposes a REST API to the client
- `shared/` — TypeScript types shared between client and server
- `docs/` — operational docs: Zebra DataWedge profile setup, and [trusting the HTTPS certificate on devices](docs/device-certificate-setup.md)

## Setup

```bash
npm install
cp server/.env.example server/.env   # then fill in real Odoo credentials
npm run dev:server                   # http://localhost:3001
npm run dev:client                   # http://localhost:5173
```

Or, without Node installed, run both with hot reload in Docker, alongside the production stack:

```bash
# server/.env.test.local holds the settings for this instance (point it at a staging Odoo)
docker compose -f docker-compose.dev.yml -p khanico-mobile-dev up -d   # http://<server>:5173
```

## Security

The Odoo API key lives only in `server/.env` (gitignored) and is never sent to the browser. The PWA has its own independent login, decoupled from Odoo credentials.

## Deployment

See [DEPLOY.md](DEPLOY.md) for deploying via Docker Compose.
