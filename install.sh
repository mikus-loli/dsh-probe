#!/bin/sh
# dsh-probe-agent installer.
#
# Downloads a published build from GitHub releases and registers it as a systemd
# service. Nothing here needs the panel to be reachable: a monitored machine can
# install with outbound HTTPS only, and the agent later upgrades itself from the
# same place.
#
# Usage:
#   curl -fsSL https://github.com/mikus-loli/dsh-probe/releases/latest/download/install.sh | \
#     sudo DSPROBE_SERVER=https://dsh.example.com DSPROBE_TOKEN=<host token> sh
#
# Environment:
#   DSPROBE_SERVER           panel origin (required)
#   DSPROBE_TOKEN            per-host agent token (required)
#   DSPROBE_NAME             display name, defaults to the machine hostname
#   DSPROBE_INTERVAL         report cadence in seconds, default 3
#   DSPROBE_AGENT_VERSION    pin a version instead of the latest release
#   DSPROBE_INSTALL_PATH     binary location, default /usr/local/bin/dsh-probe-agent
set -eu

REPO=${DSPROBE_REPO:-mikus-loli/dsh-probe}
SERVER=${DSPROBE_SERVER:-}
TOKEN=${DSPROBE_TOKEN:-}
NAME=${DSPROBE_NAME:-$(hostname 2>/dev/null || echo unknown)}
INTERVAL=${DSPROBE_INTERVAL:-3}
TARGET=${DSPROBE_INSTALL_PATH:-/usr/local/bin/dsh-probe-agent}

if [ -z "$SERVER" ] || [ -z "$TOKEN" ]; then
  echo "dsh-probe-agent: DSPROBE_SERVER and DSPROBE_TOKEN are required" >&2
  exit 2
fi

# Map the kernel's machine name onto the release matrix's architecture names.
machine=$(uname -m)
case "$machine" in
  x86_64|amd64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  armv7l|armv7) arch=arm7 ;;
  armv6l|armv6) arch=arm6 ;;
  i386|i486|i586|i686) arch=386 ;;
  *) echo "dsh-probe-agent: unsupported architecture $machine" >&2; exit 1 ;;
esac

if [ "$(uname -s)" != "Linux" ]; then
  echo "dsh-probe-agent: only Linux is supported" >&2
  exit 1
fi

# Resolve which agent build to install.
#
# The asset name carries the AGENT version, which is independent of the release
# tag (a panel-only release does not rebuild the agent). So read the agent
# version from the repository and fetch that asset from the latest release —
# deriving it from the tag would ask for a name that was never uploaded.
asset_version=${DSPROBE_AGENT_VERSION:-}
if [ -z "$asset_version" ]; then
  asset_version=$(curl -fsSL "https://raw.githubusercontent.com/$REPO/main/agent/go/version.go" 2>/dev/null \
    | sed -n 's/^const version = "\([^"]*\)".*/\1/p' | head -n 1)
  if [ -z "$asset_version" ]; then
    echo "dsh-probe-agent: could not read the agent version from $REPO; set DSPROBE_AGENT_VERSION" >&2
    exit 1
  fi
  base="https://github.com/$REPO/releases/latest/download"
else
  # A pin names an agent release, which always exists as tag v<version>.
  base="https://github.com/$REPO/releases/download/v${asset_version}"
fi

version=$asset_version
asset="dsh-probe-agent_${asset_version}_linux_${arch}"

echo "dsh-probe-agent: installing ${version} (${arch}) -> ${TARGET}"
tmp="${TARGET}.download"
if ! curl -fsSL "$base/$asset" -o "$tmp"; then
  echo "dsh-probe-agent: download failed: $base/$asset" >&2
  rm -f "$tmp"
  exit 1
fi

# Verify when the release published a checksum list.
if curl -fsSL "$base/SHA256SUMS" -o /tmp/dsh-probe-SHA256SUMS 2>/dev/null; then
  expected=$(awk -v name="$asset" '$2 == name { print $1 }' /tmp/dsh-probe-SHA256SUMS)
  if [ -n "$expected" ]; then
    actual=$(sha256sum "$tmp" | awk '{ print $1 }')
    if [ "$expected" != "$actual" ]; then
      echo "dsh-probe-agent: checksum mismatch (expected $expected, got $actual)" >&2
      rm -f "$tmp"
      exit 1
    fi
  fi
fi

chmod 755 "$tmp"
mv -f "$tmp" "$TARGET"
"$TARGET" --version

# The token goes in an environment file rather than `Environment=` lines in the
# unit: unit properties are readable through the manager API, while a 0600 file
# is not. The token still has to be readable by the service itself, which runs as
# root, so root-only is the correct level.
ENV_DIR=/etc/dsh-probe
mkdir -p "$ENV_DIR"
cat >"$ENV_DIR/agent.env" <<ENVEOF
DSPROBE_SERVER=$SERVER
DSPROBE_TOKEN=$TOKEN
DSPROBE_NAME=$NAME
DSPROBE_INTERVAL=$INTERVAL
# Optional, uncomment as needed:
# DSPROBE_INCLUDE_NICS=eth0,ens*     only count these interfaces
# DSPROBE_EXCLUDE_NICS=docker*,veth* replaces the built-in virtual-NIC defaults
# DSPROBE_PUBLIC_IP=1.2.3.4          report this address instead of probing one
# DSPROBE_INSECURE=1                 accept a self-signed panel certificate
ENVEOF
chmod 700 "$ENV_DIR"
chmod 600 "$ENV_DIR/agent.env"

cat >/etc/systemd/system/dsh-probe-agent.service <<UNIT
[Unit]
Description=DSH probe agent
After=network-online.target
Wants=network-online.target
# RestartSec below is 5s, which spaces restarts wider than systemd's default
# 5-per-10s start limit — so a failing agent would loop forever without ever
# tripping it. Make the limit explicit and generous enough that a genuinely
# transient failure still retries, while a crash loop stops where an operator
# can see it in "systemctl status".
#
# NOTE: this heredoc is unquoted so the install path expands into ExecStart.
# A backtick is therefore command substitution here: never put one in this
# block, or the shell runs it and pastes its output into the unit file.
StartLimitIntervalSec=300
StartLimitBurst=6

[Service]
EnvironmentFile=/etc/dsh-probe/agent.env
ExecStart=$TARGET
Restart=always
RestartSec=5
# Exit code 2 means "misconfigured" (missing server or token): retrying cannot
# fix that, and a silent retry loop hides the problem.
RestartPreventExitStatus=2

[Install]
WantedBy=multi-user.target
UNIT

chmod 644 /etc/systemd/system/dsh-probe-agent.service
systemctl daemon-reload
systemctl enable dsh-probe-agent
# restart, not `enable --now`: on an upgrade the unit is already active, and
# `--now` would leave the previous binary running while the new one sits on disk.
systemctl restart dsh-probe-agent
echo "dsh-probe-agent: started; follow with: journalctl -u dsh-probe-agent -f"
