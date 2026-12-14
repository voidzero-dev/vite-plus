_clap_reassemble_words() {
    if [[ "$COMP_WORDBREAKS" != *:* ]]; then
        return
    fi
    local i j=0 line=$COMP_LINE
    words=()
    _CLAP_COMPLETE_INDEX=0
    for ((i = 0; i < ${#COMP_WORDS[@]}; i++)); do
        if ((i > 0 && j > 0)) && [[ "${COMP_WORDS[i]}" == :* || "${words[j-1]}" == *: ]] && [[ "$line" != [[:blank:]]* ]]; then
            words[j-1]="${words[j-1]}${COMP_WORDS[i]}"
        else
            words[j]="${COMP_WORDS[i]}"
            ((j++))
        fi
        if ((i == COMP_CWORD)); then
            _CLAP_COMPLETE_INDEX=$((j - 1))
        fi
        line=${line#*"${COMP_WORDS[i]}"}
    done
}

_clap_trim_completions() {
    local cur="${words[_CLAP_COMPLETE_INDEX]}"
    if [[ "$cur" != *:* || "$COMP_WORDBREAKS" != *:* ]]; then
        return
    fi
    local colon_word=${cur%"${cur##*:}"}
    local i=${#COMPREPLY[*]}
    while [[ $((--i)) -ge 0 ]]; do
        COMPREPLY[$i]=${COMPREPLY[$i]#"$colon_word"}
    done
}

_clap_complete_vp() {
    local IFS=$'\013'
    local _CLAP_COMPLETE_INDEX=${COMP_CWORD}
    local _CLAP_COMPLETE_COMP_TYPE=${COMP_TYPE}
    if compopt +o nospace 2> /dev/null; then
        local _CLAP_COMPLETE_SPACE=false
    else
        local _CLAP_COMPLETE_SPACE=true
    fi
    local words=("${COMP_WORDS[@]}")
    _clap_reassemble_words
    COMPREPLY=( $( \
        _CLAP_IFS="$IFS" \
        _CLAP_COMPLETE_INDEX="$_CLAP_COMPLETE_INDEX" \
        _CLAP_COMPLETE_COMP_TYPE="$_CLAP_COMPLETE_COMP_TYPE" \
        _CLAP_COMPLETE_SPACE="$_CLAP_COMPLETE_SPACE" \
        VP_COMPLETE="bash" \
        "vp" -- "${words[@]}" \
    ) )
    if [[ $? != 0 ]]; then
        unset COMPREPLY
    elif [[ $_CLAP_COMPLETE_SPACE == false ]] && [[ "${COMPREPLY-}" =~ [=/:]$ ]]; then
        compopt -o nospace
    fi
    _clap_trim_completions
}

_clap_complete_vpr() {
    local IFS=' ' prefix=(vp) next=1 rest=${COMP_LINE#*"${COMP_WORDS[0]}"}
    local first=${COMP_WORDS[1]-}
    # Recognize a quoted selector without using the stripped text as a path.
    local flag=${first//[\"\'\\\$]/}
    if [ "${flag:0:2}" = -C ]; then
        COMPREPLY=()
        [ "$flag" = "$first" ] || return 0

        # Only a leading -C belongs to the launcher. Keep it before run.
        if [[ ${rest#*-C} == [[:blank:]]* ]]; then
            prefix+=(-C)
            rest=${rest#*-C}
            next=2
        fi

        # Bash can split -C=web into three words. Join adjacent fragments
        # of this argument only, leaving the task for _clap_reassemble_words.
        local arg=${COMP_WORDS[next]-}
        rest=${rest#*"$arg"}
        next=$((next + 1))
        while (( next < ${#COMP_WORDS[@]} )) && [[ -n $rest && $rest != [[:blank:]]* ]]; do
            arg+=${COMP_WORDS[next]}
            rest=${rest#"${COMP_WORDS[next]}"}
            next=$((next + 1))
        done

        # Skip shell syntax instead of guessing which project to query.
        # Bash also expands ~ in name=~/dir and name=other:~/dir,
        # but keeps it literal in -C=~/dir and ./~/dir.
        local syntax=$'\'"\\$`*?[{(!<>|;&'
        local assignment_tilde='^[[:alpha:]_][[:alnum:]_]*[+]?=(.*:)?~'
        if [[ $arg == -C= || $arg == *["$syntax"]* || $arg == *[[:space:]]* ||
              $arg == '#'* || $arg == '~'* || $arg =~ $assignment_tilde ]]; then
            return 0
        fi
        prefix+=("$arg")
    fi

    # Account for both joined fragments and the inserted run. Keep a
    # cursor inside the directory on that argument.
    local COMP_CWORD=$COMP_CWORD
    if (( COMP_CWORD >= next )); then
        COMP_CWORD=$((COMP_CWORD - next + ${#prefix[@]} + 1))
        prefix+=(run)
    elif (( COMP_CWORD >= ${#prefix[@]} )); then
        COMP_CWORD=$((${#prefix[@]} - 1))
    fi
    local COMP_WORDS=("${prefix[@]}" "${COMP_WORDS[@]:next}")
    local COMP_LINE="${prefix[*]}$rest"
    _clap_complete_vp
}

if [[ "${BASH_VERSINFO[0]}" -eq 4 && "${BASH_VERSINFO[1]}" -ge 4 || "${BASH_VERSINFO[0]}" -gt 4 ]]; then
    complete -o nospace -o bashdefault -o nosort -F _clap_complete_vp vp
    complete -o nospace -o bashdefault -o nosort -F _clap_complete_vpr vpr
else
    complete -o nospace -o bashdefault -F _clap_complete_vp vp
    complete -o nospace -o bashdefault -F _clap_complete_vpr vpr
fi
