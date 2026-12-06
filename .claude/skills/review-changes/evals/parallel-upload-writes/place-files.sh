#!/usr/bin/env bash
set -eu
git apply -3 "$(dirname "$0")/files/change.patch"
