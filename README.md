# subq-proxy

A tiny local OpenAI-compatible proxy for [SubQ](https://subq.ai) that puts **one endpoint in front of many API keys** and rotates between them automatically.

Point any OpenAI-compatible client at `http://127.0.0.1:8093/v1` and it gets:

- **Sticky drain-first key rotation** – keeps using the active key until it fails, then moves on.
- **Transparent failover** on `402` (out of credits), `401` (invalid key), `429` (rate limit) and `5xx`, retrying the request on the next healthy key.
- **Streaming passthrough** – SSE responses are piped straight through with zero buffering.
- **SubQ parameter normalization** – drops `temperature` when it is not `1` and drops `reasoning_effort: "none"`, both of which SubQ Savant rejects.
- **Pool status** at `GET /status` (and `GET /health`) as JSON, plus `POST /reset` to clear cooldowns and exhausted/invalid marks.

Clients only ever see the proxy, never your keys. Run it locally (below), or [on Cloudflare](#run-it-on-cloudflare) to reach it from a phone or anywhere else.

## Requirements

- Node.js 18+ (uses the built-in `fetch`)
- `curl` and `flock` (util-linux) for the keep-alive watcher
- `jq` only if you use the optional Waybar module

## Install

```sh
mkdir -p ~/.local/bin
install -m 755 subq-proxy ~/.local/bin/subq-proxy
install -m 755 subq-proxy-watch ~/.local/bin/subq-proxy-watch
```

Create your keys file, one key per line (blank lines and `#` comments are ignored, duplicates are dropped):

```sh
mkdir -p ~/.config
cat > ~/.config/subq-keys.txt <<'KEYS'
# primary
sk-proj-...
# backup
sk-proj-...
KEYS
chmod 600 ~/.config/subq-keys.txt
```

Run it:

```sh
~/.local/bin/subq-proxy
```

It listens on `127.0.0.1:8093` by default and logs to stderr. The keys file is re-read automatically whenever it changes (mtime check), so you can add or remove keys without restarting.

## Configuration

All via environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SUBQ_PROXY_HOST` | `127.0.0.1` | Bind address |
| `SUBQ_PROXY_PORT` | `8093` | Bind port |
| `SUBQ_UPSTREAM` | `https://api.subq.ai` | Upstream base URL |
| `SUBQ_KEYS_FILE` | `~/.config/subq-keys.txt` | Keys file |
| `SUBQ_STATE_FILE` | `~/.config/subq-proxy-state.json` | Persisted pool state |

## Endpoints

- `GET /health`, `GET /status` – pool JSON: per-key mask/status/cooldown/requests, active index, totals.
- `POST /reset` – clear all cooldowns and exhausted/invalid marks, reset active key to `#0`.
- Everything else – proxied to the upstream, e.g. `POST /v1/chat/completions`.

## Run it on Cloudflare

`worker/` is the same idea as a Cloudflare Worker: one `https://…/v1` address, locked with your own token, with your SubQ keys kept as a Worker secret. A key that runs out is remembered in KV and tried again after 6 hours. Everything else stays in memory, so a normal request adds no storage calls.

```sh
cd worker
cp wrangler.example.jsonc wrangler.jsonc            # then fill in your account id, KV id and domain
wrangler kv namespace create subq-state             # gives you the KV id
wrangler deploy
wrangler secret put KEYS < ~/.config/subq-keys.txt
openssl rand -hex 24 | tee ~/.config/subq-worker.key | wrangler secret put TOKEN
```

Clients then use `https://your.domain/v1` with the token as their API key. `GET /status` shows how many keys are healthy.

## Pointing pi at it

Add a provider to `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "subq": {
      "baseUrl": "http://127.0.0.1:8093/v1",
      "api": "openai-completions",
      "apiKey": "proxy",
      "models": [
        {
          "id": "subq-savant-latest",
          "name": "SubQ Savant",
          "reasoning": true,
          "input": ["text", "image"],
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "contextWindow": 4000000,
          "maxTokens": 128000
        }
      ]
    }
  }
}
```

`apiKey` is a placeholder – the proxy injects the real key. Add other model ids your SubQ account exposes (for example `subq-savant-1.4`) as extra entries in `models`.

## Keep-alive

`subq-proxy-watch` restarts the proxy if it dies or the machine reboots. It takes a `flock` so only one watcher ever runs, health-checks `http://127.0.0.1:8093/health` every 5 seconds, and caps its log at ~2 MB.

```sh
~/.local/bin/subq-proxy-watch &
```

The log goes to `~/.cache/subq-proxy.log`.

### systemd user unit

A ready-made unit is in `contrib/systemd/subq-proxy.service`:

```sh
mkdir -p ~/.config/systemd/user
cp contrib/systemd/subq-proxy.service ~/.config/systemd/user/
systemctl --user enable --now subq-proxy
```

### sway / i3

Without systemd, add this to your sway/i3 config:

```
exec ~/.local/bin/subq-proxy-watch
```

## Optional: Waybar module

`contrib/waybar/subq-usage.sh` prints a Waybar JSON module showing how many keys are alive, the current key and per-key status. It makes one localhost request per tick and spends no tokens.

```sh
install -m 755 contrib/waybar/subq-usage.sh ~/.config/waybar/subq-usage.sh
```

`~/.config/waybar/config.jsonc`:

```jsonc
"custom/subq": {
    "exec": "~/.config/waybar/subq-usage.sh",
    "return-type": "json",
    "interval": 5,
    "signal": 6,
    "format": "{}",
    "on-click": "pkill -RTMIN+6 waybar"
}
```

Add `"custom/subq"` to `modules-right` (or `modules-left`), and `~/.config/waybar/style.css`:

```css
#custom-subq.ok   { color: #a3be8c; }
#custom-subq.warn { color: #ebcb8b; }
#custom-subq.crit { color: #bf616a; }
#custom-subq.err  { color: #7c7c7c; }
```

## Security notes

- The proxy binds to `127.0.0.1` by default. Do not expose it publicly without adding your own auth – anyone who can reach it can spend your credits.
- Your keys file is only read by the proxy. Keep it `chmod 600`; it is never sent to clients.
- The state file stores only key masks and counters, never the keys themselves.

## License

MIT
