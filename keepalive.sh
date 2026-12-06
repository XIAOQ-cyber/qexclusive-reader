#!/bin/bash
# 看门狗：服务挂了就自动拉起来（同一时间只跑一份）
DIR=/root/workspace/english-reader
PIDFILE=/tmp/qex-keepalive.pid
LOG=/tmp/qex-server.log

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
  exit 0
fi
echo $$ > "$PIDFILE"

cd "$DIR" || exit 1
while true; do
  if ! pgrep -f "node server.mjs" > /dev/null 2>&1; then
    HOST=0.0.0.0 PORT=3000 node server.mjs >> "$LOG" 2>&1 &
    sleep 6
  fi
  sleep 20
done
