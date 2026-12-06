#!/bin/sh
# 启动公网隧道（临时地址，重启会变）
cd /root/workspace/english-reader || exit 1
# 确保服务在跑
if ! node -e 'fetch("http://127.0.0.1:3000/api/health",{signal:AbortSignal.timeout(2000)}).then(()=>process.exit(0)).catch(()=>process.exit(1))' 2>/dev/null; then
  HOST=0.0.0.0 PORT=3000 nohup node server.mjs > /tmp/jcr.log 2>&1 &
  sleep 2
fi
nohup /tmp/cloudflared tunnel --url http://127.0.0.1:3000 --no-autoupdate > /tmp/cf.log 2>&1 &
sleep 10
grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' /tmp/cf.log | head -1
