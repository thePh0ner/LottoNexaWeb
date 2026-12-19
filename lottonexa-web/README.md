# LottoNexa — website + results server (no mobile app)
One Node service (no dependencies) that serves the website at `/` and the API under `/v1`. The mobile app is a separate project and is not part of this deployment.

## Run locally
```
ADMIN_TOKEN=<24+ chars> MAGAYO_KEY=<key> FREE_VIP=1 PUBLIC_URL=http://localhost:8787 DATA_FILE=./db.json node server/server.js
```
## Deploy on Fly.io (see fly.toml)
```
# edit fly.toml: unique app name in `app` and in PUBLIC_URL
fly auth login
fly launch --no-deploy --copy-config
fly volumes create lottonexa_data --size 1 --region ewr
fly secrets set ADMIN_TOKEN=<24+ random chars> MAGAYO_KEY=<your key>
fly deploy
fly scale count 1
```
Then open `https://<app>.fly.dev` (the website) and `/v1/status` (what has been collected).

## Notes
- New York comes from data.ny.gov in the browser; FL/GA/TN/NJ/TX are collected by the server from magayo every 5 minutes (only after each draw time, only if magayo's draw date matches), stored on the volume, and served to the site.
- History builds from the day collection starts. `POST /admin/backfill` (Bearer ADMIN_TOKEN) `{"state":"GA","from":"2026-01-01","to":"2026-12-18"}` fetches older days (one magayo call per game per day) and `POST /admin/results` imports a CSV.
- To update the site: replace `server/site/index.html` and redeploy.
- Tests: `npm test`; `node tests/pick-engine.test.js` for the analysis engine (it reads the engine from the site file).
