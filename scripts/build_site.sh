#!/usr/bin/env bash
# Stage the public site into dist/ (netlify.toml publishes dist).
#
# Allowlist only: a file is public because it is named here, so internal paths
# (scripts/, netlify/functions/, package.json) cannot leak just by being in the repo.
# Add a new page directory or root asset to the lists below when you add it.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

rm -rf dist
mkdir -p dist

# Page directories, published whole (new guides/<slug>/ are picked up automatically).
cp -R about contact privacy api mcp guides fonts .well-known dist/

# Root files.
cp index.html thanks.html styles.css app.js availability.json content.md llms.txt \
   robots.txt sitemap.xml og.png ads_logo.png ads_square.png ads_landscape.png \
   google5a2bc4c035fae0c2.html CNAME .nojekyll dist/
