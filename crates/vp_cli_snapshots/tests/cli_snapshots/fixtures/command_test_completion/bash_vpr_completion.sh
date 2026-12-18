eval "$(VP_COMPLETE=bash vp)"

# Write each request to the snapshot on fd 3, even if the adapter clears COMPREPLY.
vp() {
    shift # Skip the -- separator.
    printf ' -> index %s' "$_CLAP_COMPLETE_INDEX" >&3
    printf ' <%s>' "$@" >&3
    printf 'candidate'
}

check() {
    local COMP_LINE=$1 COMP_CWORD=$2 COMP_TYPE=9 COMP_WORDBREAKS='=:'
    local COMP_WORDS=(vpr "${@:3}") COMPREPLY=()
    printf '%s' "$COMP_LINE"
    _clap_complete_vpr 3>&1
    printf ' -> %s\n' "${COMPREPLY[0]-no reply}"
}

check 'vpr review-' 1 review-
check 'vpr -C web review-' 3 -C web review-
check 'vpr -Cweb review-' 2 -Cweb review-
check 'vpr -C=web review-' 2 -C=web review-
check 'vpr -C=web build:js' 6 -C = web build : js
check 'vpr -C web build' 2 -C web build
check 'vpr -C=web build' 3 -C = web build
check 'vpr build -- -C web' 4 build -- -C web
check 'vpr -C ~/web review-' 3 -C '~/web' review-
check 'vpr -C name=~/web review-' 5 -C name = '~/web' review-
check 'vpr -C name=x:~/web review-' 3 -C 'name=x:~/web' review-
check 'vpr -C=~/web review-' 4 -C = '~/web' review-
check 'vpr -C ./~/web review-' 3 -C ./~/web review-
check 'vpr -C ./app=~/web review-' 3 -C './app=~/web' review-
check 'vpr -C ./#web review-' 3 -C ./#web review-
check 'vpr -C "team web" review-' 3 -C '"team web"' review-
check 'vpr "-C=team web" review-' 2 '"-C=team web"' review-
check 'vpr $"-C=web" review-' 2 '$"-C=web"' review-

# Exercise the real task completer after checking the adapter's requests.
unset -f vp
check 'vpr -C web review-' 3 -C web review-
check 'vpr -C=web review-' 4 -C = web review-
