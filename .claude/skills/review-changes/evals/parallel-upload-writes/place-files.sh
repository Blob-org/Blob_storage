#!/usr/bin/env bash
set -eu
git apply "$(dirname "$0")/files/change.patch"
