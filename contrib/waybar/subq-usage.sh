#!/bin/sh
# Waybar module: SubQ proxy pool status.
# One localhost request per tick; no per-key API calls, no token spend.
PROXY="${SUBQ_PROXY:-http://127.0.0.1:8093}"

STATUS=$(curl -sf --max-time 1 "$PROXY/status") || {
    printf '{"text":"sq --","tooltip":"SubQ proxy unreachable at %s","class":"err"}\n' "$PROXY"
    exit 0
}

printf '%s' "$STATUS" | jq -c --arg __proxy "$PROXY" '
  . as $s
  | ([.keys[] | select(.status == "ok" or .status == "cooldown")] | length) as $alive
  | (if .totalKeys > 0 then ($alive * 100 / .totalKeys | floor) else 0 end) as $pct
  | (.keys[.activeIndex] // {}) as $cur
  | {
      text: ("sq " + ($alive | tostring) + "/" + (.totalKeys | tostring)),
      tooltip: (
        "SubQ proxy  " + $__proxy + "\n"
        + "current key: #" + ($s.activeIndex | tostring)
        + " " + ($cur.mask // "?")
        + " " + ($cur.status // "?")
        + (if ($cur.cooldownRemainingSec // 0) > 0 then " (" + ($cur.cooldownRemainingSec | tostring) + "s cooldown)" else "" end)
        + " · " + ($cur.requests // 0 | tostring) + " req\n"
        + "unexhausted: " + ($alive | tostring) + "/" + ($s.totalKeys | tostring)
        + "  (cooldown " + ($s.cooldown | tostring)
        + ", invalid " + ($s.invalid | tostring)
        + ", exhausted " + ($s.exhausted | tostring) + ")\n"
        + "pool left: " + ($pct | tostring) + "% ≈ " + ($alive | tostring) + " keys\n"
        + "requests: " + ($s.totalRequests | tostring) + " total · "
        + ($s.totalFailovers | tostring) + " failovers\n"
        + ([$s.keys[]
            | "#" + (.index | tostring) + " " + .status + " "
              + (.requests | tostring) + "req"
              + (if .active then " ←" else "" end)]
           | join("\n"))
      ),
      class: (
        if $alive == 0 then "crit"
        elif $pct < 25 then "crit"
        elif $pct < 60 then "warn"
        else "ok" end
      )
    }
  '
