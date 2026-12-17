#!/bin/sh
# Copies the app into the Worker's static folder. Run from the repo root after changing index.html.
set -e
mkdir -p cloudflare/public/dev
cp index.html icon-180.png icon-180-dark.png icon-512.png icon-512-dark.png cloudflare/public/dev/
