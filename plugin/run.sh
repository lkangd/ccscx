#!/bin/sh
# Runs dist/ccscx.js on a Node 22+, even when a repo's version manager put an older `node` first on
# PATH: PATH's node if it's new enough, else the newest Node 22+ a version manager installed.
#
#   sh run.sh <ccscx args>          plugin/.mcp.json runs `sh run.sh mcp`
MIN=22000000
root=$(cd "$(dirname "$0")" && pwd)

# A number that orders `vX.Y.Z` and `X.Y.Z` versions, or nothing.
key() {
  v=${1#v}
  a=${v%%.*} r=${v#*.}
  b=${r%%.*} c=${r#*.}
  c=${c%%[!0-9]*}
  for x in "$a" "$b" "$c"; do
    case $x in '' | *[!0-9]*) return 1 ;; esac
  done
  echo $((a * 1000000 + b * 1000 + c))
}

# Keeps `$1` in pick if it's a Node 22+ newer than the current pick. `$2`, a version from its install
# directory's name, skips running the old ones.
best=0 pick=
consider() {
  [ -x "$1" ] || return
  if [ -n "$2" ] && k=$(key "$2") && [ "$k" -lt "$MIN" ]; then return; fi
  k=$(key "$("$1" --version 2>/dev/null)") || return
  if [ "$k" -ge "$MIN" ] && [ "$k" -gt "$best" ]; then best=$k pick=$1; fi
}

fail() {
  echo "ccscx: node-unsupported: $1" >&2
  exit 1
}

# `$1`'s version for a message.
shown() {
  v=
  [ -x "$1" ] && v=$("$1" --version 2>/dev/null)
  echo "${v:-not a runnable node}"
}

if [ -n "$CCSCX_NODE" ]; then
  consider "$CCSCX_NODE"
  [ -n "$pick" ] || fail "CCSCX_NODE is $CCSCX_NODE ($(shown "$CCSCX_NODE")), but ccscx needs Node 22 or later. Point CCSCX_NODE at a Node 22+, or unset it."
  exec "$pick" "$root/dist/ccscx.js" "$@"
fi

path_node=$(command -v node 2>/dev/null)
[ -n "$path_node" ] && consider "$path_node"
if [ -z "$pick" ]; then
  data=${XDG_DATA_HOME:-$HOME/.local/share}
  for n in \
    "${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin/node \
    "${VOLTA_HOME:-$HOME/.volta}"/tools/image/node/*/bin/node \
    "${ASDF_DATA_DIR:-$HOME/.asdf}"/installs/nodejs/*/bin/node \
    "${MISE_DATA_DIR:-$data/mise}"/installs/node/*/bin/node; do
    d=${n%/bin/node}
    consider "$n" "${d##*/}"
  done
  for fnm in ${FNM_DIR:+"$FNM_DIR"} "$HOME/Library/Application Support/fnm" "$data/fnm" "$HOME/.fnm"; do
    for n in "$fnm"/node-versions/*/installation/bin/node; do
      d=${n%/installation/bin/node}
      consider "$n" "${d##*/}"
    done
  done
  for brew in ${HOMEBREW_PREFIX:-/opt/homebrew /usr/local}; do
    for n in "$brew"/bin/node "$brew"/opt/node@*/bin/node; do
      consider "$n"
    done
  done
fi
if [ -z "$pick" ]; then
  if [ -n "$path_node" ]; then found="the node on PATH is $path_node ($(shown "$path_node"))"; else found="there is no node on PATH"; fi
  fail "ccscx needs Node 22 or later, but $found, and nvm, fnm, volta, asdf, mise and Homebrew have none. Install Node 22+, or set CCSCX_NODE to one."
fi
exec "$pick" "$root/dist/ccscx.js" "$@"
