#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

target=$1
shift
cli=$1
for file in "$@"; do
  elf=$(readelf -W -l -d -V "$file")
  glibc=$(sed -nE 's/.*Name: (GLIBC_[^ ]+).*/\1/p' <<< "$elf" | sort -V | tail -n 1)
  echo "$file requires ${glibc:-no glibc symbols}"

  if [[ "$target" == *-gnu ]]; then
    if [[ -z "$glibc" ]] || ! printf '%s\n' "$glibc" GLIBC_2.17 | sort -V -C; then
      echo "::error::$file must target glibc 2.17 or earlier."
      exit 1
    fi
  else
    if [[ -n "$glibc" || "$elf" == *'[libc.so.6]'* ]]; then
      echo "::error::$file must not depend on glibc."
      exit 1
    fi
    # Node loads the addon dynamically. Only the standalone CLI must be static.
    if [[ "$file" == "$cli" && ( "$elf" == *INTERP* || "$elf" == *'(NEEDED)'* ) ]]; then
      echo "::error::$file must be statically linked."
      exit 1
    fi
  fi
done
