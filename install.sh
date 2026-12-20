#!/bin/sh
# Install QAGaze from git (no global npm install):
#   curl -fsSL https://raw.githubusercontent.com/sudipnext/qagaze/main/install.sh | sh
# Clones (or updates) the tool into ~/.qagaze, installs its dependency (Playwright) and a Chromium for it,
# links `qagaze` into ~/.local/bin and installs the agent skill. Override with QAGAZE_HOME, QAGAZE_BIN,
# QAGAZE_REPO (the QA_ASSIST_* names from before 0.6 still work). A clone from before the rename
# (~/.qa-assist) is updated where it is.
set -e
REPO="${QAGAZE_REPO:-${QA_ASSIST_REPO:-https://github.com/sudipnext/qagaze.git}}"
DIR="${QAGAZE_HOME:-$QA_ASSIST_HOME}"
if [ -z "$DIR" ]; then
  DIR="$HOME/.qagaze"
  [ ! -d "$DIR" ] && [ -d "$HOME/.qa-assist/.git" ] && DIR="$HOME/.qa-assist"
fi
BIN="${QAGAZE_BIN:-${QA_ASSIST_BIN:-$HOME/.local/bin}}"

command -v git >/dev/null 2>&1 || { echo "qagaze: git is required" >&2; exit 1; }
if [ -d "$DIR/.git" ]; then
  echo "updating $DIR"
  git -C "$DIR" pull --ff-only --quiet
else
  echo "cloning into $DIR"
  git clone --depth 1 --quiet "$REPO" "$DIR"
fi
mkdir -p "$BIN"
ln -sf "$DIR/bin/qagaze" "$BIN/qagaze"
echo "linked $BIN/qagaze"
# The command was `qa-assist` before 0.6: drop that link, but only when it's ours (points into this clone).
if [ -L "$BIN/qa-assist" ]; then
  case "$(readlink "$BIN/qa-assist")" in
    "$DIR"/*) rm -f "$BIN/qa-assist" && echo "removed $BIN/qa-assist (the old name; use qagaze)" ;;
  esac
fi

# Playwright, pinned in package.json: the CLI runs every flow with it.
PW_VERSION=$(sed -n 's/.*"@playwright\/test": *"\([^"]*\)".*/\1/p' "$DIR/package.json")
if command -v npm >/dev/null 2>&1; then
  echo "installing Playwright ${PW_VERSION:-(version from package.json)}"
  (cd "$DIR" && npm install --omit=dev --no-audit --no-fund --silent) ||
    echo "npm install failed; run it in $DIR yourself" >&2
else
  echo "npm not found: install Node.js >= 20 (https://nodejs.org), then run: cd $DIR && npm install --omit=dev" >&2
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
    echo "Chromium install failed; run: npx playwright install chromium" >&2
else
  echo "no browser found: after installing Node.js, run: npx playwright install chromium" >&2
fi

"$BIN/qagaze" install-skill || echo "skill install failed; run: qagaze install-skill --agent claude" >&2

case ":$PATH:" in *":$BIN:"*) ;; *) echo "
add $BIN to your PATH, e.g. in ~/.zshrc or ~/.bashrc:
  export PATH=\"$BIN:\$PATH\"" ;; esac
echo "
done: run \`qagaze --help\`, then ask your agent \"Set up QAGaze in this repo\"."
