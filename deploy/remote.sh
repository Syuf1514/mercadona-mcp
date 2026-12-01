#!/bin/bash
# Deploy remote mode (README, "Remote mode") to a Debian box you can SSH into (sudo) that already runs Caddy.
#
#   deploy/remote.sh [--apply] [--with-session] [--set-passphrase] [--caddy]
#
#   (no flags)        dry run: shows what would change, changes nothing
#   --apply           do it: install nodejs, user, app, systemd service; restart the service
#   --with-session    also copy this Mac's ~/.mercadona-mcp/{session,config}.json to the box
#   --set-passphrase  generate a new owner passphrase, set it on the box and save it on this Mac in
#                     ~/.mercadona-mcp/remote-passphrase.txt (mode 600); it is never printed
#   --caddy           add the "$MCP_HOST { reverse_proxy 127.0.0.1:$PORT }" site to /etc/caddy/Caddyfile
#                     (validated, old file kept as Caddyfile.bak-<time>, Caddy reloaded; needs DNS first)
#
# Settings: MCP_HOST (public name, e.g. mcp.example.com), SSH_HOST (ssh host or alias), optional SSH_CONFIG
# (an ssh config file) and PORT (8787). Set them in the environment or in deploy/remote.env (gitignored), e.g.
#   MCP_HOST=mcp.example.com
#   SSH_HOST=my-server
#
# What runs on the box: system user "mercadona" (no shell, no home login), app in /opt/mercadona-mcp (root-owned,
# read-only to the service), data in /var/lib/mercadona-mcp (mode 700), systemd unit with sandboxing
# (ProtectSystem=strict, NoNewPrivileges, no capabilities, 256 MB memory cap), listening on 127.0.0.1 only.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
[[ -f $ROOT/deploy/remote.env ]] && source "$ROOT/deploy/remote.env"
: "${MCP_HOST:?set MCP_HOST, e.g. in deploy/remote.env}" "${SSH_HOST:?set SSH_HOST, e.g. in deploy/remote.env}"
SSH_CONFIG=${SSH_CONFIG:-}
PORT=${PORT:-8787}
APP=/opt/mercadona-mcp
DATA=/var/lib/mercadona-mcp
LOCAL_HOME=${MERCADONA_MCP_HOME:-$HOME/.mercadona-mcp}

APPLY=0 SESSION=0 PASSPHRASE=0 CADDY=0
for a in "$@"; do
  case $a in
    --apply) APPLY=1 ;;
    --with-session) SESSION=1 ;;
    --set-passphrase) PASSPHRASE=1 ;;
    --caddy) CADDY=1 ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag $a" >&2; exit 2 ;;
  esac
done
SSH=(ssh ${SSH_CONFIG:+-F "$SSH_CONFIG"} "$SSH_HOST")
say() { printf '%s\n' "$*" >&2; }
run() { if (( APPLY )); then "$@"; else say "[dry-run] $*"; fi; }
remote() { if (( APPLY )); then "${SSH[@]}" "$1"; else say "[dry-run] on box: $1"; fi; }

(( APPLY )) && say "== APPLY on $SSH_HOST" || say "== DRY RUN (add --apply)"
"${SSH[@]}" true || { say "cannot SSH to $SSH_HOST"; exit 69; }

UNIT=$(cat <<EOF
[Unit]
Description=Mercadona MCP server (remote mode)
After=network-online.target
Wants=network-online.target

[Service]
User=mercadona
Group=mercadona
WorkingDirectory=$APP
Environment=NODE_ENV=production
Environment=MCP_PUBLIC_URL=https://$MCP_HOST
Environment=HOST=127.0.0.1
Environment=PORT=$PORT
Environment=MERCADONA_MCP_HOME=$DATA
ExecStart=/usr/bin/node $APP/src/cli.js http
Restart=on-failure
RestartSec=5
MemoryMax=256M
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ReadWritePaths=$DATA
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
SystemCallArchitectures=native
SystemCallFilter=@system-service
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
)

say "1. nodejs, user, directories"
remote "command -v node >/dev/null || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q nodejs >/dev/null; node --version; \
  id mercadona >/dev/null 2>&1 || sudo useradd --system --home-dir $DATA --shell /usr/sbin/nologin mercadona; \
  sudo install -d -o root -g root -m 755 $APP; sudo install -d -o mercadona -g mercadona -m 700 $DATA"

say "2. app files -> $APP (without tests and the desktop-only browser login dependency)"
RSYNC=(rsync -rltz --delete --chmod=D755,F644 --exclude .git --exclude test --exclude deploy --exclude node_modules/playwright-core --exclude node_modules/.bin/playwright-core
       --rsync-path="sudo rsync" -e "ssh ${SSH_CONFIG:+-F $SSH_CONFIG}" "$ROOT/" "$SSH_HOST:$APP/")
if (( APPLY )); then "${RSYNC[@]}"; sudo_owner="sudo chown -R root:root $APP"; "${SSH[@]}" "$sudo_owner"
else "${RSYNC[@]}" -n --itemize-changes | sed -n '1,15p' >&2; say "  (rsync dry run, first lines)"; fi

say "3. systemd unit mercadona-mcp.service"
if (( APPLY )); then
  printf '%s\n' "$UNIT" | "${SSH[@]}" "sudo tee /etc/systemd/system/mercadona-mcp.service >/dev/null && sudo systemctl daemon-reload"
else say "[dry-run] would write the unit:"; printf '%s\n' "$UNIT" | sed 's/^/    /' >&2; fi

if (( SESSION )); then
  say "4. copy Mercadona session + config from $LOCAL_HOME"
  for f in session.json config.json; do
    [[ -f $LOCAL_HOME/$f ]] || { say "  missing $LOCAL_HOME/$f"; exit 69; }
    if (( APPLY )); then "${SSH[@]}" "sudo install -o mercadona -g mercadona -m 600 /dev/stdin $DATA/$f" < "$LOCAL_HOME/$f"
    else say "[dry-run] copy $f"; fi
  done
fi

if (( PASSPHRASE )); then
  say "5. new owner passphrase (saved to $LOCAL_HOME/remote-passphrase.txt, not printed)"
  if (( APPLY )); then
    umask 077
    openssl rand -base64 24 | tr -d '/+=' | cut -c1-24 > "$LOCAL_HOME/remote-passphrase.txt"
    "${SSH[@]}" "cd / && sudo -u mercadona env MERCADONA_MCP_HOME=$DATA node $APP/src/cli.js set-passphrase -" < "$LOCAL_HOME/remote-passphrase.txt"
  else say "[dry-run] generate + set passphrase"; fi
fi

say "6. (re)start service"
remote "sudo systemctl enable --now mercadona-mcp >/dev/null 2>&1; sudo systemctl restart mercadona-mcp; sleep 2; systemctl is-active mercadona-mcp; curl -fsS http://127.0.0.1:$PORT/healthz"

if (( CADDY )); then
  say "7. Caddy site $MCP_HOST"
  CUR=$("${SSH[@]}" "sudo cat /etc/caddy/Caddyfile")
  if grep -q "^$MCP_HOST {" <<<"$CUR"; then say "  already there"
  else
    OUT=$(printf '%s\n\n# mercadona-mcp: remote MCP server (~/Developer/mercadona-mcp, deploy/remote.sh). No access log.\n%s {\n\tencode zstd gzip\n\theader {\n\t\tStrict-Transport-Security "max-age=31536000"\n\t\tX-Content-Type-Options "nosniff"\n\t\tReferrer-Policy "no-referrer"\n\t\t-Server\n\t}\n\treverse_proxy 127.0.0.1:%s\n}\n' "$CUR" "$MCP_HOST" "$PORT")
    diff -u <(printf '%s\n' "$CUR") <(printf '%s\n' "$OUT") | tail -n +3 >&2 || true
    if (( APPLY )); then
      stamp=$(date -u +%Y%m%d-%H%M%S)
      printf '%s\n' "$OUT" | "${SSH[@]}" "cat > /tmp/Caddyfile.new && sudo -u caddy caddy validate --adapter caddyfile --config /tmp/Caddyfile.new >/dev/null 2>&1 && sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-$stamp && sudo install -m 644 /tmp/Caddyfile.new /etc/caddy/Caddyfile && sudo systemctl reload caddy && rm -f /tmp/Caddyfile.new" \
        || { say "Caddyfile did not validate or Caddy did not reload; old file still in place"; exit 69; }
      say "  Caddy reloaded (backup /etc/caddy/Caddyfile.bak-$stamp)"
    fi
  fi
fi
say "done."
