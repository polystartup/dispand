#!/usr/bin/env bash
# Pushes what build-tart.sh made in <dir> as a Tart image, the way `tart push` lays it out, and prints
# its digest. It only reads those files: it runs nothing from the build. <ref> is `<repository>:<tag>[,<tag>...]`; each <key>=<value> is a manifest annotation,
# and an argument starting with `--` goes to oras (`--plain-http` for a local registry).
# Needs oras (logged in to the registry) and python3.
# Usage: push-tart.sh <dir> <ref> [<key>=<value>...] [oras options]
set -euo pipefail
dir="$1"
ref="$2"
shift 2
cd "$dir"
parts=(disk.[0-9][0-9][0-9])
options=()
for arg; do
  case "$arg" in
    --*) options+=("$arg") ;;
    # -I: nothing imported from <dir>, which is the build's output.
    *) python3 -I -c 'import json,sys; a=json.load(open("annotations.json")); k,v=sys.argv[1].split("=",1); a["$manifest"][k]=v; json.dump(a,open("annotations.json","w"))' "$arg" ;;
  esac
done
printf '%s' '{"architecture":"arm64","os":"linux","config":{"Labels":{"org.cirruslabs.tart.disk.format":"raw"}}}' >oci-config.json
oras push "$ref" "${options[@]}" --format go-template='{{.digest}}' \
  --config oci-config.json:application/vnd.oci.image.config.v1+json --annotation-file annotations.json \
  config.json:application/vnd.cirruslabs.tart.config.v1 \
  "${parts[@]/%/:application/vnd.cirruslabs.tart.disk.v2}" \
  nvram.bin:application/vnd.cirruslabs.tart.nvram.v1
