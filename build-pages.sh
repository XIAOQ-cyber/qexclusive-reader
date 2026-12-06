#!/bin/bash
# 把 public/ 同步到 docs/，供 GitHub Pages（分支 main / 目录 docs）托管
set -e
cd "$(dirname "$0")"
rm -rf docs
cp -r public docs
echo "docs/ 已更新：$(find docs -type f | wc -l) 个文件"
