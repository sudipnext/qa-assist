#!/bin/sh
# Install qa-assist without npm/npx:
#   curl -fsSL https://raw.githubusercontent.com/sudipnext/qa-assist/main/install.sh | sh
# Clones (or updates) the tool into ~/.qa-assist, links `qa-assist` into ~/.local/bin and installs the
# agent skill. Override with QA_ASSIST_HOME, QA_ASSIST_BIN, QA_ASSIST_REPO.
set -e
REPO="${QA_ASSIST_REPO:-https://github.com/sudipnext/qa-assist.git}"
DIR="${QA_ASSIST_HOME:-$HOME/.qa-assist}"
BIN="${QA_ASSIST_BIN:-$HOME/.local/bin}"

command -v git >/dev/null 2>&1 || { echo "qa-assist: git is required" >&2; exit 1; }
if [ -d "$DIR/.git" ]; then
  echo "updating $DIR"
  git -C "$DIR" pull --ff-only --quiet
else
  echo "cloning into $DIR"
  git clone --depth 1 --quiet "$REPO" "$DIR"
fi
mkdir -p "$BIN"
ln -sf "$DIR/bin/qa-assist" "$BIN/qa-assist"
echo "linked $BIN/qa-assist"

"$BIN/qa-assist" install-skill || echo "skill install failed; run: qa-assist install-skill --agent claude" >&2

case ":$PATH:" in *":$BIN:"*) ;; *) echo "
add $BIN to your PATH, e.g. in ~/.zshrc or ~/.bashrc:
  export PATH=\"$BIN:\$PATH\"" ;; esac
command -v k6 >/dev/null 2>&1 || echo "
k6 not found: https://grafana.com/docs/k6/latest/set-up/install-k6/"
echo "
done: run \`qa-assist --help\`, then ask your agent \"Set up qa-assist in this repo\"."
