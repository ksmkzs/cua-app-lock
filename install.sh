#!/bin/sh
# install.sh             copy the lock to ~/.local/share/cua-app-lock and add its filter to the CUA proxy
#                        (cua-context-profile), when that is installed
# install.sh uninstall   remove both again (apps that are locked at that moment become free)
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
dest=${CUA_APP_LOCK_HOME:-$HOME/.local/share/cua-app-lock}
proxy=${CUA_PROXY_HOME:-$HOME/.local/share/cua-proxy}
state=${CUA_APP_LOCK_DIR:-$HOME/Library/Application Support/cua-app-lock}
link=$proxy/filters.d/60-app-lock.mjs
case ${1:-install} in
  install)
    mkdir -p "$dest"
    cp "$here/app-lock.mjs" "$here/cua-filter.mjs" "$dest/"
    chmod 755 "$dest/app-lock.mjs"
    echo "installed: $dest"
    if [ -d "$proxy/filters.d" ]; then
      ln -sf "$dest/cua-filter.mjs" "$link"
      echo "CUA filter added to $proxy (used by sessions started from now on)"
      grep -q turnEnded "$proxy/proxy.mjs" 2>/dev/null || echo "note: this cua-proxy does not report the end of a turn yet; until it is updated, apps are freed on disconnect and after the idle time only"
    else
      echo "CUA proxy not found at $proxy: only the commands are available ($dest/app-lock.mjs). Install cua-context-profile and run this again."
    fi
    ;;
  uninstall)
    rm -f "$link"
    rm -rf "$dest" "$state"
    echo "removed: $dest and $state"
    ;;
  *) echo "usage: install.sh [install | uninstall]" >&2; exit 64 ;;
esac
