#!/bin/sh
# 启动 JingChuan Reading（本机网页 App）
cd "$(dirname "$0")" || exit 1
if curl -s -o /dev/null http://127.0.0.1:3000/api/health 2>/dev/null; then
  echo "已经在运行：http://127.0.0.1:3000"
  exit 0
fi
PORT=3000 nohup node server.mjs > /tmp/jingchuan-reading.log 2>&1 &
sleep 1
echo "已启动：http://127.0.0.1:3000"
