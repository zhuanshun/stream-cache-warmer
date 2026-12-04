#!/usr/bin/env bash
set -euo pipefail

repo="zhuanshun/stream-cache-warmer"
no_start=0
for argument in "$@"; do
  case "$argument" in
    --no-start) no_start=1 ;;
    --help)
      printf 'Stream Cache Warmer Linux + Docker installer\n\nbash install.sh [--no-start]\n\nHLS_WARMER_DIR: 安装目录，默认 ~/stream-cache-warmer\nHLS_WARMER_URLS: 可选，多行 URL\nHLS_WARMER_SPEED_MIB: 可选，总限速 MiB/s，0 表示不限速\n'
      exit 0 ;;
    *) printf '未知参数：%s\n' "$argument" >&2; exit 1 ;;
  esac
done
fail() { printf '安装未完成：%s\n' "$*" >&2; exit 1; }
[[ "$(uname -s)" == "Linux" ]] || fail "此安装入口用于 Linux；Windows 请按 README 直接运行 Node.js。"

speed="${HLS_WARMER_SPEED_MIB:-}"
if [[ -n "$speed" ]]; then
  [[ "$speed" =~ ^[0-9]+([.][0-9]+)?$ ]] || fail "限速必须是非负数字，单位 MiB/s。"
  rate="$(awk -v value="$speed" 'BEGIN { if (value > 1000000) exit 1; printf "%.0f", value * 1048576 }')" || fail "限速不能超过 1000000 MiB/s。"
fi
if [[ "$no_start" == "0" ]]; then
  command -v docker >/dev/null 2>&1 || fail "未找到 Docker。请安装 Docker Engine 和 Docker Compose 后重新运行。"
  docker compose version >/dev/null 2>&1 || fail "未找到 docker compose 插件。"
  docker info >/dev/null 2>&1 || fail "无法访问 Docker 服务；请确认服务已启动，且当前用户有 Docker 权限。"
fi

script_source="${BASH_SOURCE[0]:-}"
script_dir=""
if [[ -n "$script_source" && -f "$script_source" ]]; then
  script_dir="$(cd -- "$(dirname -- "$script_source")" && pwd -P)"
fi
archive=""
trap 'if [[ -n "$archive" && -f "$archive" ]]; then rm -f -- "$archive"; fi' EXIT
if [[ -n "$script_dir" && -f "$script_dir/compose.yaml" && -f "$script_dir/src/cli.mjs" && -z "${HLS_WARMER_DIR:-}" ]]; then
  app_dir="$script_dir"
else
  app_dir="${HLS_WARMER_DIR:-${HOME}/stream-cache-warmer}"
  [[ "$app_dir" != "/" && "$app_dir" != "$HOME" && ! -L "$app_dir" ]] || fail "安装目录无效，请使用单独的程序目录。"
  if [[ -e "$app_dir" ]]; then
    [[ -f "$app_dir/compose.yaml" && -f "$app_dir/src/cli.mjs" && -f "$app_dir/install.sh" ]] || fail "目标目录已存在且不是程序目录，拒绝覆盖：$app_dir"
    printf '检测到已安装目录，保留现有程序、配置和进度。\n'
  else
    command -v curl >/dev/null 2>&1 || fail "未找到 curl。"
    command -v tar >/dev/null 2>&1 || fail "未找到 tar。"
    archive="$(mktemp "${TMPDIR:-/tmp}/stream-cache-warmer.XXXXXXXX.tar.gz")"
    printf '正在下载 Stream Cache Warmer…\n'
    curl -fsSL --retry 3 "https://github.com/$repo/archive/refs/heads/main.tar.gz" -o "$archive"
    (umask 077; mkdir -p -- "$app_dir")
    tar -xzf "$archive" --strip-components=1 -C "$app_dir"
  fi
fi
cd -- "$app_dir"
app_dir="$(pwd -P)"
[[ -f config.json ]] || { cp config.example.json config.json; chmod 644 config.json; }
[[ -f urls.txt ]] || { cp urls.example.txt urls.txt; chmod 644 urls.txt; }
if [[ -n "${HLS_WARMER_URLS:-}" ]]; then printf '\n%s\n' "$HLS_WARMER_URLS" >> urls.txt; fi
if [[ -n "$speed" ]]; then
  grep -Eq '"maxBytesPerSecond"[[:space:]]*:' config.json || fail "现有 config.json 未显式设置 maxBytesPerSecond，请手动添加该字段。"
  temporary="$(mktemp "$app_dir/.config.XXXXXXXX")"
  sed -E "s/(\"maxBytesPerSecond\"[[:space:]]*:[[:space:]]*)-?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?/\1$rate/" config.json > "$temporary"
  chmod 644 "$temporary"
  mv -f -- "$temporary" config.json
fi

new_password=""
if [[ ! -f .env ]]; then
  new_password="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
  (umask 077; printf 'WARMER_UI_PASSWORD=%s\nWARMER_UI_PORT=8787\nWARMER_UI_BIND=0.0.0.0\n' "$new_password" > .env)
elif ! grep -Eq '^WARMER_UI_PASSWORD=.+' .env; then
  new_password="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
  printf '\nWARMER_UI_PASSWORD=%s\n' "$new_password" >> .env
fi
chmod 600 .env
stored_password="$(sed -n 's/^WARMER_UI_PASSWORD=//p' .env | tail -n 1)"
[[ "${#stored_password}" -ge 12 ]] || fail ".env 中的管理密码少于 12 位，请修改 WARMER_UI_PASSWORD 后再启动。"
if [[ "$no_start" == "0" && -s downloads/history.log ]]; then
  fail "检测到本目录已有 Node 下载历史。为避免 Docker 新数据卷导致重复下载，本次不启动。请继续使用原 Node --ui，或先按 README 迁移旧状态。"
fi
printf '\n程序目录：%s\n' "$app_dir"
if [[ "$no_start" == "1" ]]; then
  printf '配置已准备，服务未启动。启动命令：cd "%s" && docker compose up -d --build\n' "$app_dir"
else
  docker compose run --rm --build warmer node src/cli.mjs --ui --check
  docker compose up -d --build --wait --wait-timeout 120
  printf '\nStream Cache Warmer 已启动。\n访问地址：http://<服务器IP>:8787（如已修改端口，请使用 .env 中的端口）\n'
fi
if [[ -n "$new_password" ]]; then printf '管理密码：%s\n' "$new_password"; else printf '管理密码：请查看 %s/.env 中的 WARMER_UI_PASSWORD。\n' "$app_dir"; fi
printf '在网页中拖入 TXT 文件或粘贴 URL，即可批量导入。\n查看日志：cd "%s" && docker compose logs -f --tail=100\n' "$app_dir"
