#!/usr/bin/env bash
set -euo pipefail
if [[ -z "$WSL_DISTRO_NAME" || $# != 1 ]]; then
  echo 'Run install.cmd --wsl Ubuntu from Windows.' >&2
  exit 1
fi
gateway=$(wslpath -u "$1")
[[ -x "$gateway" ]] || { echo 'Windows Node.js is unavailable from WSL.' >&2; exit 1; }
base="$HOME/.local/share/project-desktop-bridge"
case "$(uname -m)" in
  x86_64) arch=x64; sha=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;;
  aarch64) arch=arm64; sha=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31 ;;
  *) echo 'WSL x64 or ARM64 is required.' >&2; exit 1 ;;
esac
name="node-v24.24.0-linux-$arch"
usable() {
  [[ -x "$1" ]] && "$1" -e 'const [m,n] = process.versions.node.split(".").map(Number); process.exit(m > 24 || m === 24 && n >= 2 ? 0 : 1)' &&
    [[ -f "$(dirname "$(readlink -f "$1")")/../lib/node_modules/npm/bin/npm-cli.js" ]]
}
node=$(command -v node || true)
if ! usable "$node"; then
  node="$base/$name/bin/node"
  if ! usable "$node"; then
    echo 'Downloading a private copy of Node.js 24.24.0 for WSL ...'
    mkdir -p "$base"
    stage=$(mktemp -d "$base/node-XXXXXXXX")
    url="https://nodejs.org/dist/v24.24.0/$name.tar.xz"
    if command -v curl >/dev/null; then
      curl --fail --location --proto '=https' --retry 2 -o "$stage/node.tar.xz" "$url"
    else
      wget --https-only -O "$stage/node.tar.xz" "$url"
    fi
    (cd "$stage" && echo "$sha  node.tar.xz" | sha256sum --check && tar -xJf node.tar.xz)
    mv -T "$stage/$name" "$base/$name"
    unlink "$stage/node.tar.xz"
    rmdir "$stage"
    usable "$node" || { echo 'Node.js verification failed.' >&2; exit 1; }
  fi
fi
exec "$node" scripts/setup.mjs "$gateway"
