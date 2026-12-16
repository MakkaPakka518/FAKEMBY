#!/bin/sh
set -eu
cd /app
child=""
term() {
  [ -n "$child" ] && kill -TERM "$child" 2>/dev/null || true
  [ -n "$child" ] && wait "$child" 2>/dev/null || true
  exit 0
}
trap term TERM INT
while true; do
  node server.js &
  child=$!
  echo "$child" > /app/data/server.pid 2>/dev/null || true
  wait "$child" || true
  child=""
  sleep 1
done
