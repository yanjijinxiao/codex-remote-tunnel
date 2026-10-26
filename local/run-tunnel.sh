#!/bin/bash
set -u

export CODEX_SSH_TARGET="${CODEX_SSH_TARGET:-codex-remote-control}"
TUNNEL_TARGET="${CODEX_SSH_TUNNEL_TARGET:-codex-remote-tunnel}"
export CODEX_SOCKS_PORT="${CODEX_SOCKS_PORT:-1080}"

# The supervisor waits for an occupied port instead of terminating its owner.
exec /usr/bin/python3 "$HOME/.codex/remote-tunnel/supervise.py" tunnel \
  /usr/bin/ssh \
  -N \
  -o BatchMode=yes \
  -o ConnectTimeout=10 \
  -o ConnectionAttempts=1 \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -o TCPKeepAlive=yes \
  "$TUNNEL_TARGET"
