#!/usr/bin/env bash
# FAKEMBY one-click installer
#   curl -fsSL https://raw.githubusercontent.com/MakkaPakka518/FAKEMBY/main/install.sh | bash
# Locks to a release tag (vX.Y.Z), verifies SHA256SUMS, installs a dedicated
# unprivileged systemd service and writes .env with a random TOKEN_SECRET.
# Interactive: asks for the open port and the PANEL admin password
# (not an Emby account password — Emby accounts are created in the panel).
# Non-interactive: FAKEMBY_PORT=8096 FAKEMBY_PANEL_PASSWORD=xxx bash install.sh
# Dry run:         bash install.sh --dry-run   (prints the plan, changes nothing)
# Pin version:     FAKEMBY_VERSION=2.1.5 bash install.sh
set -euo pipefail

REPO="MakkaPakka518/FAKEMBY"
INSTALL_DIR="${FAKEMBY_DIR:-/opt/fakemby}"
SERVICE_USER="${FAKEMBY_USER:-fakemby}"
TMP=""
cleanup() { [ -n "$TMP" ] && rm -rf "$TMP" || true; }
trap cleanup EXIT
DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

say() { printf '%s\n' "$*"; }
die() { printf '错误: %s\n' "$*" >&2; exit 1; }

# --- read answers from the terminal even when piped via curl | bash ---
ask() { # ask <prompt> <default> -> echoes answer
  local prompt="$1" def="${2:-}" ans=""
  if [ -n "${FAKEMBY_NONINTERACTIVE:-}" ] || [ ! -r /dev/tty ]; then echo "$def"; return; fi
  printf '%s' "$prompt" > /dev/tty
  IFS= read -r ans < /dev/tty || ans=""
  echo "${ans:-$def}"
}
ask_secret() { # ask_secret <prompt> -> echoes answer (no echo on tty)
  local prompt="$1" ans=""
  if [ ! -r /dev/tty ]; then echo ""; return; fi
  printf '%s' "$prompt" > /dev/tty
  IFS= read -r -s ans < /dev/tty || ans=""
  printf '\n' > /dev/tty
  echo "$ans"
}

EXISTING_ENV=""
[ -f "$INSTALL_DIR/.env" ] && EXISTING_ENV="$INSTALL_DIR/.env"

PORT="${FAKEMBY_PORT:-}"
PANEL_PASSWORD="${FAKEMBY_PANEL_PASSWORD:-}"
RELEASE_VERSION="${FAKEMBY_VERSION:-}"

if [ -z "$RELEASE_VERSION" ]; then
  command -v curl >/dev/null 2>&1 || die "需要 curl"
  RELEASE_VERSION="$(curl -fsSL "https://raw.githubusercontent.com/$REPO/main/VERSION" 2>/dev/null | tr -d '[:space:]' || true)"
fi
case "$RELEASE_VERSION" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "无法确定发布版本（VERSION=$RELEASE_VERSION）；可设置 FAKEMBY_VERSION=2.1.5 后重试" ;;
esac
RELEASE_TAG="v$RELEASE_VERSION"

if [ -n "$EXISTING_ENV" ] && [ -z "$PORT" ] && [ -z "$PANEL_PASSWORD" ]; then
  say "检测到已有安装 ($INSTALL_DIR)，将升级程序到 $RELEASE_TAG 并保留数据与原配置（端口/面板密码不变）。"
  PORT="$(grep -E '^PORT=' "$EXISTING_ENV" | cut -d= -f2- || true)"
else
  if [ -z "$PORT" ]; then
    PORT="$(ask '开放端口 [8096]: ' 8096)"
  fi
  case "$PORT" in (*[!0-9]*|'') die "端口必须是数字: $PORT";; esac
  if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then die "端口超出范围: $PORT"; fi
  if [ -z "$PANEL_PASSWORD" ]; then
    while :; do
      PANEL_PASSWORD="$(ask_secret '面板管理密码（进 ip:端口 面板用，不是 Emby 账号密码）: ')"
      [ -n "$PANEL_PASSWORD" ] || { say "面板管理密码不能为空"; continue; }
      CONFIRM="$(ask_secret '再输一次确认: ')"
      [ "$PANEL_PASSWORD" = "$CONFIRM" ] && break
      say "两次输入不一致，重来"
    done
  fi
fi
[ -n "$PORT" ] || PORT=8096

NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -p 'process.versions.node' 2>/dev/null || echo 0)"
  NODE_MAJOR="${NODE_VER%%.*}"; NODE_MINOR="$(echo "$NODE_VER" | cut -d. -f2)"
  if [ "${NODE_MAJOR:-0}" -gt 22 ] || { [ "${NODE_MAJOR:-0}" -eq 22 ] && [ "${NODE_MINOR:-0}" -ge 5 ]; }; then
    NODE_BIN="$(command -v node)"
  fi
fi

say ""
say "== FAKEMBY 安装计划 =="
say "安装目录: $INSTALL_DIR"
say "发布版本: $RELEASE_TAG（校验 SHA256）"
say "开放端口: $PORT"
say "面板密码: 已设置（不在此显示）"
say "运行用户: $SERVICE_USER（systemd 低权限运行）"
say "Node: ${NODE_BIN:-未找到 >=22.5，将自动安装 Node 24 到 $INSTALL_DIR/node}"
say "服务托管: $(command -v systemctl >/dev/null 2>&1 && echo systemd || echo 'nohup（无 systemd）')"
if [ "$DRY_RUN" = 1 ]; then say "(--dry-run: 未做任何修改)"; exit 0; fi

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 && SUDO="sudo" || die "需要 root 或 sudo 权限"
fi

# --- install Node 24 locally if needed ---
if [ -z "$NODE_BIN" ]; then
  if [ -f /etc/alpine-release ] && command -v apk >/dev/null 2>&1; then
    $SUDO apk add --no-cache nodejs curl tar >/dev/null
    NODE_BIN="$(command -v node)"
  else
    case "$(uname -m)" in
      x86_64|amd64) ARCH=x64;;
      aarch64|arm64) ARCH=arm64;;
      *) die "不支持的架构: $(uname -m)，请手动装 Node >=22.5 后重跑";;
    esac
    NODE_VER="v24.11.0"
    say "下载 Node $NODE_VER ($ARCH)…"
    TMP="$(mktemp -d)"
    curl -fsSL "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-$ARCH.tar.xz" -o "$TMP/node.tar.xz" \
      || curl -fsSL "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-$ARCH.tar.gz" -o "$TMP/node.tar.gz" \
      || die "Node 下载失败"
    $SUDO mkdir -p "$INSTALL_DIR/node"
    if [ -f "$TMP/node.tar.xz" ]; then
      $SUDO tar -xJf "$TMP/node.tar.xz" -C "$INSTALL_DIR/node" --strip-components=1
    else
      $SUDO tar -xzf "$TMP/node.tar.gz" -C "$INSTALL_DIR/node" --strip-components=1
    fi
    rm -rf "$TMP"; TMP=""
    NODE_BIN="$INSTALL_DIR/node/bin/node"
  fi
fi
say "Node: $($NODE_BIN --version) ($NODE_BIN)"

# --- download pinned release and verify checksums (keep data/ and .env on upgrade) ---
$SUDO mkdir -p "$INSTALL_DIR/data"
[ -n "$TMP" ] || TMP="$(mktemp -d)"
say "下载 FAKEMBY $RELEASE_TAG…"
curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/tags/$RELEASE_TAG" -o "$TMP/src.tar.gz" \
  || die "下载 $RELEASE_TAG 失败，请确认维护者已发布该 tag（或检查网络）"
curl -fsSL "https://raw.githubusercontent.com/$REPO/$RELEASE_TAG/SHA256SUMS" -o "$TMP/SHA256SUMS" \
  || die "下载 SHA256SUMS 失败，无法校验更新包"
tar -xzf "$TMP/src.tar.gz" -C "$TMP"
SRC_DIR="$(find "$TMP" -maxdepth 1 -type d -name 'FAKEMBY-*' | head -1)"
[ -n "$SRC_DIR" ] && [ -f "$SRC_DIR/server.js" ] && [ -f "$SRC_DIR/updater.js" ] || die "下载包内容异常"
( cd "$SRC_DIR" && sha256sum -c "$TMP/SHA256SUMS" ) || die "发布包 SHA256 校验失败，已中止安装"
if [ "$(tr -d '[:space:]' < "$SRC_DIR/VERSION")" != "$RELEASE_VERSION" ]; then die "发布包版本与预期不一致"; fi
$SUDO install -m 644 "$SRC_DIR/server.js" "$INSTALL_DIR/server.js"
$SUDO install -m 644 "$SRC_DIR/updater.js" "$INSTALL_DIR/updater.js"
$SUDO install -m 644 "$SRC_DIR/package.json" "$INSTALL_DIR/package.json"
$SUDO install -m 644 "$SRC_DIR/VERSION" "$INSTALL_DIR/VERSION"
$SUDO install -m 644 "$SRC_DIR/CHANGELOG.md" "$INSTALL_DIR/CHANGELOG.md"
[ -f "$SRC_DIR/docker-compose.yml" ] && $SUDO install -m 644 "$SRC_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.yml"
rm -rf "$TMP"; TMP=""

# --- config (only written on first install / explicit overrides) ---
if [ -z "$EXISTING_ENV" ] || [ -n "${FAKEMBY_PORT:-}" ] || [ -n "${FAKEMBY_PANEL_PASSWORD:-}" ]; then
  TOKEN_SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  if [ -n "$EXISTING_ENV" ]; then
    TOKEN_SECRET="$(grep -E '^TOKEN_SECRET=' "$EXISTING_ENV" | cut -d= -f2- || echo "$TOKEN_SECRET")"
    [ -z "${FAKEMBY_PANEL_PASSWORD:-}" ] && PANEL_PASSWORD="$(grep -E '^PANEL_PASSWORD=' "$EXISTING_ENV" | cut -d= -f2- || true)"
  fi
  $SUDO tee "$INSTALL_DIR/.env" >/dev/null <<EOF
PORT=$PORT
HOST=0.0.0.0
PANEL_PASSWORD=$PANEL_PASSWORD
TOKEN_SECRET=$TOKEN_SECRET
DATA_DIR=$INSTALL_DIR/data
SERVER_NAME=czzy
EOF
fi
$SUDO chmod 600 "$INSTALL_DIR/.env"

# --- dedicated low-privilege user ---
SERVICE_GROUP="$SERVICE_USER"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    $SUDO useradd --system --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin "$SERVICE_USER" \
      || $SUDO useradd -r -d "$INSTALL_DIR" -s /usr/sbin/nologin "$SERVICE_USER" \
      || die "创建运行用户 $SERVICE_USER 失败"
  elif command -v adduser >/dev/null 2>&1; then
    $SUDO adduser -S -D -H -h "$INSTALL_DIR" -s /sbin/nologin "$SERVICE_USER" || die "创建运行用户 $SERVICE_USER 失败"
  else
    die "系统缺少 useradd/adduser，无法创建低权限运行用户"
  fi
fi
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
$SUDO chown "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR"
$SUDO chown -R "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR/data" "$INSTALL_DIR/.env"
$SUDO chown "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR/server.js" "$INSTALL_DIR/updater.js" "$INSTALL_DIR/package.json" "$INSTALL_DIR/VERSION" "$INSTALL_DIR/CHANGELOG.md" 2>/dev/null || true
[ -f "$INSTALL_DIR/docker-compose.yml" ] && $SUDO chown "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR/docker-compose.yml" || true

# --- service ---
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  $SUDO tee /etc/systemd/system/fakemby.service >/dev/null <<EOF
[Unit]
Description=FAKEMBY (fake Emby backed by MacCMS source)
After=network-online.target
Wants=network-online.target

[Service]
User=$SERVICE_USER
Group=$SERVICE_GROUP
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$INSTALL_DIR/.env
ExecStart=$NODE_BIN $INSTALL_DIR/server.js
Restart=always
RestartSec=3
KillMode=process
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$INSTALL_DIR

[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable fakemby >/dev/null 2>&1 || true
  $SUDO systemctl restart fakemby
else
  if [ -f "$INSTALL_DIR/fakemby.pid" ] && kill -0 "$(cat "$INSTALL_DIR/fakemby.pid")" 2>/dev/null; then
    kill "$(cat "$INSTALL_DIR/fakemby.pid")" || true; sleep 1
  fi
  if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null 2>&1; then
    (cd "$INSTALL_DIR" && runuser -u "$SERVICE_USER" -- sh -c 'set -a; . ./.env; set +a; nohup "$1" server.js >> fakemby.log 2>&1 & echo $! > fakemby.pid' sh "$NODE_BIN")
  else
    (cd "$INSTALL_DIR" && set -a && . ./.env && set +a && \
      nohup "$NODE_BIN" server.js >> "$INSTALL_DIR/fakemby.log" 2>&1 & echo $! > "$INSTALL_DIR/fakemby.pid")
  fi
  say "无 systemd，已用 nohup 启动（日志 $INSTALL_DIR/fakemby.log）"
fi

# --- firewall (best effort; cloud security group still needs manual open) ---
if command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -qi 'Status: active'; then
  $SUDO ufw allow "$PORT/tcp" >/dev/null 2>&1 && say "ufw 已放行 $PORT/tcp" || true
elif command -v firewall-cmd >/dev/null 2>&1 && $SUDO firewall-cmd --state >/dev/null 2>&1; then
  $SUDO firewall-cmd --permanent --add-port="$PORT/tcp" >/dev/null 2>&1 && \
    $SUDO firewall-cmd --reload >/dev/null 2>&1 && say "firewalld 已放行 $PORT/tcp" || true
fi

# --- health check ---
sleep 2
if curl -fsS -m 5 "http://127.0.0.1:$PORT/System/Info/Public" >/dev/null 2>&1; then
  say "服务自检通过 ✓"
else
  say "警告: 本机自检未通过，看日志: journalctl -u fakemby -n 50（或 $INSTALL_DIR/fakemby.log）"
fi

IP="$(curl -fsS -m 4 https://api.ipify.org 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo '你的VPSIP')"
say ""
say "== 安装完成（v$RELEASE_VERSION）=="
say "面板地址: http://$IP:$PORT  （用刚才设置的面板管理密码登录）"
say "公网部署强烈建议套 HTTPS 反向代理（Caddy/Nginx），并保留强面板密码。"
say "下一步: 进面板创建 Emby 账号密码（可创建多个），在 Infuse/VidHub/SenPlayer/Rex"
say "        添加服务器 http://$IP:$PORT，用面板里创建的账号登录。"
say "之后升级可直接在面板点「在线更新」，无需重跑安装脚本。"