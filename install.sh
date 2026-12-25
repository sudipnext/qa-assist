#!/bin/sh
# Install QAGaze from git (no global npm install):
#   curl -fsSL https://raw.githubusercontent.com/sudipnext/qagaze/main/install.sh | sh
# Clones (or updates) the tool into ~/.qagaze, installs its dependencies (Playwright and axe-core) and, when the
# machine has no browser it can use, a Chromium. Links `qagaze` into ~/.local/bin and copies the agent skill into
# each agent's folder. Override with QAGAZE_HOME (the clone), QAGAZE_BIN (the command's folder), QAGAZE_REPO.
set -e
TODO=""
# Something that's left to the user: said now, and again at the end.
todo() {
  echo "$1" >&2
  TODO="$TODO
  - $1"
}
REPO="${QAGAZE_REPO:-https://github.com/sudipnext/qagaze.git}"
DIR="${QAGAZE_HOME:-$HOME/.qagaze}"
BIN="${QAGAZE_BIN:-$HOME/.local/bin}"

command -v git >/dev/null 2>&1 || { echo "qagaze: git is required" >&2; exit 1; }
if [ -d "$DIR/.git" ]; then
  echo "updating $DIR"
  git -C "$DIR" pull --ff-only --quiet
else
  echo "cloning into $DIR"
  git clone --depth 1 --quiet "$REPO" "$DIR"
fi
mkdir -p "$BIN"
# Absolute from here on: the link below would resolve a relative QAGAZE_HOME from $BIN.
DIR=$(CDPATH= cd -- "$DIR" && pwd)
BIN=$(CDPATH= cd -- "$BIN" && pwd)
ln -sf "$DIR/bin/qagaze" "$BIN/qagaze"
echo "linked $BIN/qagaze"

# Playwright runs every flow, axe-core checks accessibility: both pinned in package.json.
PW_VERSION=$(sed -n 's/.*"@playwright\/test": *"\([^"]*\)".*/\1/p' "$DIR/package.json")
if command -v npm >/dev/null 2>&1 && "$BIN/qagaze" --version >/dev/null 2>&1; then
  echo "installing Playwright ${PW_VERSION:-(version from package.json)}"
  (cd "$DIR" && npm install --omit=dev --no-audit --no-fund --loglevel=error) ||
    todo "npm install failed in $DIR (its message is above): fix that, then run this installer again"
else
  todo "no Node.js >= 20 with npm found: install it (https://nodejs.org), then run this installer again"
fi

# A browser: Playwright's Chromium, unless it (or a system Chrome/Chromium) is already there.
has_browser() {
  (cd "$DIR" && node -e 'import("playwright-core").then((m) => process.exit(require("fs").existsSync(m.chromium.executablePath()) ? 0 : 1), () => process.exit(1))') >/dev/null 2>&1 && return 0
  for b in google-chrome google-chrome-stable chromium chromium-browser chrome brave-browser microsoft-edge; do
    command -v "$b" >/dev/null 2>&1 && return 0
  done
  [ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]
}
if has_browser; then
  echo "browser: found"
elif command -v npx >/dev/null 2>&1; then
  echo "installing Playwright's Chromium"
  (cd "$DIR" && npx -y "playwright@${PW_VERSION:-latest}" install chromium) ||
    todo "Chromium install failed: run npx -y playwright@${PW_VERSION:-latest} install chromium"
fi

"$BIN/qagaze" install-skill || echo "skill install failed; run: qagaze install-skill --agent claude" >&2

case ":$PATH:" in *":$BIN:"*) ;; *) echo "
add $BIN to your PATH, e.g. in ~/.zshrc or ~/.bashrc:
  export PATH=\"$BIN:\$PATH\"" ;; esac
if [ -n "$TODO" ]; then
  echo "
not finished yet:$TODO" >&2
  exit 1
fi
echo "
done. Restart your coding agent, open it in your app's repo and say \"Start QA\".
Updated from an older version? Run \`qagaze update\` in each repo that has a qagaze/ folder."
