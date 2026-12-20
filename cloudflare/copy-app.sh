#!/bin/sh
# Copies the app into the Worker's static folder. Run from the repo root after changing index.html.
# The bank build serves Chart.js, SheetJS and JSZip itself (cloudflare/public/dev/vendor,
# copied from the npm packages after checking their published integrity hashes), so the
# page loads no third-party script except Plaid Link.
set -e
mkdir -p cloudflare/public/dev
cp icon-180.png icon-180-dark.png icon-512.png icon-512-dark.png manifest.webmanifest sw.js cloudflare/public/dev/
sed -e 's#https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js#vendor/chart.umd.min.js#' \
    -e 's#https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js#vendor/xlsx.full.min.js#' \
    -e 's#https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js#vendor/jszip.min.js#' \
    index.html > cloudflare/public/dev/index.html
# On the bank server the app lives at /dev/ but sign-in pages are at the site root:
# let the Home Screen app cover the whole site so sign-in stays inside it.
sed -i -e 's#"start_url": "./"#"start_url": "/dev/"#' -e 's#"scope": "./"#"scope": "/"#' cloudflare/public/dev/manifest.webmanifest
if grep -q 'cdnjs.cloudflare.com' cloudflare/public/dev/index.html; then echo "copy-app: a CDN script was not replaced" >&2; exit 1; fi
