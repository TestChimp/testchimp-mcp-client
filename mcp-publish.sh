#!/usr/bin/env bash
# Publishes server.json to the MCP registry. Run after `npm publish`.
# Logs in every time (the registry login is short-lived) with the testchimp.io DNS key.
set -euo pipefail
cd "$(dirname "$0")"

KEY="${MCP_REGISTRY_KEY:-$HOME/.config/mcp-publisher/testchimp-ed25519.pem}"
# The macOS openssl cannot read ed25519 keys.
OPENSSL="${OPENSSL:-/opt/homebrew/opt/openssl@3/bin/openssl}"

fail() { echo "mcp-publish: $*" >&2; exit 1; }

command -v mcp-publisher >/dev/null || fail "mcp-publisher not found (brew install mcp-publisher)"
[ -x "$OPENSSL" ] || fail "openssl 3 not found at $OPENSSL (brew install openssl@3)"
[ -f "$KEY" ] || fail "key not found at $KEY"

# server.json must name the version in package.json, and that version must be on npm.
VERSION="$(node -p 'require("./package.json").version')"
node -e '
  const s = require("./server.json"), v = process.argv[1];
  const got = [s.version, ...s.packages.map((p) => p.version)];
  if (got.some((g) => g !== v)) { console.error("mcp-publish: server.json has " + got.join(", ") + " but package.json has " + v); process.exit(1); }
' "$VERSION"
for attempt in 1 2 3 4 5 6; do
  [ "$(npm view "@testchimp/cli@$VERSION" version 2>/dev/null || true)" = "$VERSION" ] && break
  [ "$attempt" = 6 ] && fail "@testchimp/cli@$VERSION is not on npm. Run npm publish first."
  echo "Waiting for npm to show $VERSION..."
  sleep 10
done

mcp-publisher validate
PRIVATE_KEY="$("$OPENSSL" pkey -in "$KEY" -noout -text | grep -A3 'priv:' | tail -n +2 | tr -d ' :\n')"
[ "${#PRIVATE_KEY}" = 64 ] || fail "could not read an ed25519 private key from $KEY"
mcp-publisher login dns --domain testchimp.io --private-key "$PRIVATE_KEY"
mcp-publisher publish
echo "Published io.testchimp/qa $VERSION to the MCP registry."
