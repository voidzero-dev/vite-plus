#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

max_glibc=2.17
target=$1
cli=$2
shift

fail() {
  echo "::error::$1"
  exit 1
}

# Host headers can introduce libc imports without a GLIBC version record.
# Match only known incompatible imports because Node.js provides N-API symbols.
reject_addon_imports() {
  local file=$1 pattern=$2 imports
  [[ "$file" == *.node ]] || return 0

  imports=$(readelf -W --dyn-syms "$file" |
    awk -v pattern="$pattern" '$7 == "UND" && $8 ~ pattern { print $8 }' |
    paste -sd, -)
  if [[ -n "$imports" ]]; then
    fail "$file imports unsupported symbols for $target: $imports"
  fi
}

for file in "$@"; do
  elf=$(readelf -W -l -d -V "$file")
  glibc=$(sed -nE 's/.*Name: (GLIBC_[^ ]+).*/\1/p' <<< "$elf" | sort -V | tail -n 1)
  echo "$file requires ${glibc:-no glibc symbols}"

  if [[ "$target" == *-gnu ]]; then
    if [[ -z "$glibc" ]] || ! printf '%s\n' "$glibc" "GLIBC_$max_glibc" | sort -V -C; then
      fail "$file must target glibc $max_glibc or earlier."
    fi
    reject_addon_imports "$file" '^fcntl64$'
    continue
  fi

  if [[ -n "$glibc" || "$elf" == *'[libc.so.6]'* ]]; then
    fail "$file must not depend on glibc."
  fi
  # Node loads the addon dynamically. Only the standalone musl CLI must be static.
  if [[ "$file" == "$cli" && ( "$elf" == *INTERP* || "$elf" == *'(NEEDED)'* ) ]]; then
    fail "$file must be statically linked."
  fi
  reject_addon_imports "$file" '^__isoc23_'
done
