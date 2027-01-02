# HF Master Pinger

A Cloudflare Worker that keeps chosen Hugging Face Spaces awake, checks that n8n can reach its database, and restarts n8n when it cannot. It runs on the Workers free plan and holds no Hugging Face slot.

## What it does

One Cron Trigger runs at minute 7 of every hour (UTC):

1. Read the stage of every public Space of the account.
2. Call n8n's `/healthz/readiness`. This request also keeps n8n awake.
3. After 3 failures in a row, restart n8n, at most twice until it is ready again.
4. Call `/healthz` on the other Spaces in `KEEP_AWAKE`. Free Spaces sleep after 48 hours without use, and a Space can also stop earlier.
5. After 2 failed calls in a row to one of those Spaces, send its stage and its last answer to Discord. Those Spaces are never restarted.

Alerts go to a Discord webhook when a problem starts, when it changes, and when n8n is ready again. A Space in `KEEP_AWAKE` gets one alert when it stops answering and one when it answers again. A paused Space is skipped without an alert.

## When a restart is held

A free account can run 3 Spaces at once. If all 3 slots are in use and another Space is asleep, a restart could let that Space take n8n's slot. The Worker then holds the restart and names the sleeping Space. Pause that Space and the restart goes ahead on the next run.

n8n is never restarted while it is building, starting, paused or asleep, or when its stage cannot be read. Private Spaces are not visible to the Worker.

## Configuration

Variables in `wrangler.jsonc`:

| Variable | Meaning |
| --- | --- |
| `DRY_RUN` | Only `"false"` turns restarts on. Any other value reports them without requesting them |
| `N8N_READINESS_URL` | The readiness address to check |
| `KEEP_AWAKE` | JSON array of the other Spaces to keep awake |
| `PING_EVERY_HOURS` | How often to call them, in hours |

Set `DRY_RUN` to `"true"` during an n8n upgrade, so a database migration is not interrupted.

Secrets, entered with `pnpm exec wrangler secret put <NAME>`:

| Secret | Meaning |
| --- | --- |
| `HF_RESTART_TOKEN` | A fine-grained Hugging Face token with write access to the n8n Space only |
| `DISCORD_WEBHOOK_URL` | Where alerts are sent |

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm dev --var DRY_RUN:true
```

With `pnpm dev` running, trigger one run by hand. It calls the real Spaces. Start it with `--var DRY_RUN:true`, so it cannot restart anything:

```bash
curl "http://localhost:8787/cdn-cgi/local/scheduled"
```

## Deployment

Deploys are run by hand with `pnpm run deploy`. Merging to `main` deploys nothing.

## License

MIT
