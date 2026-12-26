autoload -Uz compinit
compinit -i -D
. "$VP_HOME/env"

# Capture the candidates passed to Zsh instead of opening its interactive menu.
_describe() {
    print -rl -- "${(@P)3}"
}

words=(vp run review-)
CURRENT=3
${=_comps[vp]}
words=(vpr -C web review-)
CURRENT=4
${=_comps[vpr]}
