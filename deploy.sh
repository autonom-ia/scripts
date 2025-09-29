#!/usr/bin/env bash
set -euo pipefail

# Simple deploy helper for Samsung Endless scraper (Serverless Framework)
# Always deploys to prod using the Layer configured in serverless.yml.
# Usage:
#   ./deploy.sh

if ! command -v serverless >/dev/null 2>&1 && ! command -v sls >/dev/null 2>&1; then
  echo "Error: serverless CLI not found. Install with: npm i -g serverless" >&2
  exit 1
fi

STAGE="prod"

# Deployment timestamp (UTC ISO8601)
DEPLOY_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export DEPLOY_TS
echo "Deploying stage=$STAGE at DEPLOY_TS=$DEPLOY_TS"

# Prefer 'sls' if available
SLS_BIN="$(command -v sls || command -v serverless)"

# Always run from the directory containing this script
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Ensure Layer deps are installed (like SAAS flow)
if [ -f "layers/deps/nodejs/package.json" ]; then
  if [ ! -d "layers/deps/nodejs/node_modules" ] || [ -z "$(ls -A layers/deps/nodejs/node_modules 2>/dev/null || true)" ]; then
    echo "Installing layer dependencies (layers/deps/nodejs) ..."
    (cd layers/deps/nodejs && npm install --omit=dev --no-audit --no-fund)
  fi
fi

# Write build artifact with deploy timestamp (read at runtime by lambda)
VERSION_FILE="$SCRIPT_DIR/version.json"
GIT_SHA="$(git rev-parse --short HEAD 2>/dev/null || echo 'nogit')"
echo "{\"deployTs\":\"$DEPLOY_TS\",\"git\":\"$GIT_SHA\"}" > "$VERSION_FILE"
echo "Wrote $VERSION_FILE"

# Headless=true is forced in lambda.js; deploy ZIP with provided Chromium layer
"$SLS_BIN" deploy \
  --stage "$STAGE" \
  --conceal

API_URL=$("$SLS_BIN" info --stage "$STAGE" 2>/dev/null | awk '/endpoints:/ {p=1; next} p && NF {print}' | sed -n '1p')
if [[ -n "$API_URL" ]]; then
  echo "\nDeployed. DEPLOY_TS=$DEPLOY_TS"
  echo "Example curl:" 
  echo "curl -X POST '$API_URL' -H 'content-type: application/json' --data '{\"searchQuery\":\"SM-S938BZKKZTO\",\"postalCode\":\"31140450\"}'"
fi
