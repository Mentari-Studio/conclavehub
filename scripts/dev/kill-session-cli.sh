#!/usr/bin/env bash
# Kills the CLI of one session the hard way, as a crash would, to see it start again.
# Usage: scripts/dev/kill-session-cli.sh <first 8 characters of the session id>
set -euo pipefail

[[ "${1:-}" =~ ^[a-f0-9]{8}$ ]] || { echo "usage: $0 <first 8 characters of the session id>" >&2; exit 1; }

pid=$(tmux -L conclavehub list-panes -t "conclavehub-$1" -F '#{pane_pid}')
[[ "$pid" =~ ^[0-9]+$ ]] || { echo "no single pane for session $1" >&2; exit 1; }
ps -o pid=,args= -p "$pid" | cut -c1-80
kill -KILL "$pid"
echo "killed at $(date +%T)"
