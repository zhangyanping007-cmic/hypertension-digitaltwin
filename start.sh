#!/usr/bin/env bash
# 高血压模拟病人数字人智能体 · Linux 启动脚本
# 用法：
#   1) 配置密钥：cp .env.example .env 并编辑 .env 填入 DEEPSEEK_API_KEY
#   2) 启动：bash start.sh          （默认端口 3000）
#      指定端口：PORT=8080 bash start.sh
set -e
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "[提示] 未找到 .env，将使用环境变量 DEEPSEEK_API_KEY（如未设置则进入本地规则模式）"
fi

PORT="${PORT:-3000}"
echo "启动服务（HTTPS）：https://0.0.0.0:${PORT}"
exec node server.js
