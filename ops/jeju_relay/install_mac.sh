#!/bin/bash
# Installs the Jeju relay + reverse SSH tunnel as macOS LaunchAgents (run on the home Mac).
# Prerequisite: ~/.cctv-jeju-relay/relay.py exists (see ops/jeju_relay/README.md).
set -euo pipefail

DIR="$HOME/.cctv-jeju-relay"
KEY="${CCTV_ORACLE_KEY:-$HOME/.ssh/cctv_oracle}"
HOST="${CCTV_ORACLE_HOST:-ubuntu@158.179.194.163}"
PORT="${JEJU_RELAY_PORT:-8765}"
PY="$(command -v python3)"
[ -f "$DIR/relay.py" ] || { echo "ERROR: $DIR/relay.py not found"; exit 1; }
[ -f "$KEY" ] || { echo "ERROR: ssh key $KEY not found"; exit 1; }
mkdir -p "$DIR" "$HOME/Library/LaunchAgents"

"$PY" - "$DIR" "$KEY" "$HOST" "$PORT" "$PY" <<'PYEOF'
import os, plistlib, sys
d, key, host, port, py = sys.argv[1:6]
agents = os.path.expanduser("~/Library/LaunchAgents")
def write(label, args, log):
    plist = {
        "Label": label, "ProgramArguments": args, "RunAtLoad": True, "KeepAlive": True,
        "ThrottleInterval": 15, "StandardErrorPath": os.path.join(d, log), "StandardOutPath": os.path.join(d, log),
    }
    with open(os.path.join(agents, label + ".plist"), "wb") as f:
        plistlib.dump(plist, f)
write("com.cctv.jeju-relay", [py, os.path.join(d, "relay.py"), "--port", port], "relay.log")
write("com.cctv.jeju-tunnel", ["/usr/bin/ssh", "-N", "-T", "-i", key,
    "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3", "-o", "ExitOnForwardFailure=yes",
    "-o", "StrictHostKeyChecking=accept-new", "-o", "BatchMode=yes",
    "-R", "127.0.0.1:%s:127.0.0.1:%s" % (port, port), host], "tunnel.log")
PYEOF

UIDN="$(id -u)"
for label in com.cctv.jeju-relay com.cctv.jeju-tunnel; do
  launchctl bootout "gui/$UIDN/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$UIDN" "$HOME/Library/LaunchAgents/$label.plist"
done
sleep 3
echo "relay health: $(curl -s -m 5 "http://127.0.0.1:$PORT/health" || echo FAIL)"
echo "installed. logs: $DIR/relay.log  $DIR/tunnel.log"
