# bash_vpr_completion

## `vpt write-file web/package.json '{"name":"web","scripts":{"review-web":"vpt print web"}}'`


## `bash --noprofile --norc bash_vpr_completion.sh`

Check the Bash cursor and words, then complete vpr through the real vp binary

```
vpr review- -> index 2 <vp> <run> <review-> -> candidate
vpr -C web review- -> index 4 <vp> <-C> <web> <run> <review-> -> candidate
vpr -Cweb review- -> index 3 <vp> <-Cweb> <run> <review-> -> candidate
vpr -C=web review- -> index 3 <vp> <-C=web> <run> <review-> -> candidate
vpr -C=web build:js -> index 3 <vp> <-C=web> <run> <build:js> -> candidate
vpr -C web build -> index 2 <vp> <-C> <web> <build> -> candidate
vpr -C=web build -> index 1 <vp> <-C=web> <build> -> candidate
vpr build -- -C web -> index 5 <vp> <run> <build> <--> <-C> <web> -> candidate
vpr -C ~/web review- -> no reply
vpr -C name=~/web review- -> no reply
vpr -C name=x:~/web review- -> no reply
vpr -C=~/web review- -> index 3 <vp> <-C=~/web> <run> <review-> -> candidate
vpr -C ./~/web review- -> index 4 <vp> <-C> <./~/web> <run> <review-> -> candidate
vpr -C ./app=~/web review- -> index 4 <vp> <-C> <./app=~/web> <run> <review-> -> candidate
vpr -C ./#web review- -> index 4 <vp> <-C> <./#web> <run> <review-> -> candidate
vpr -C "team web" review- -> no reply
vpr "-C=team web" review- -> no reply
vpr $"-C=web" review- -> no reply
vpr -C web review- -> review-web
vpr -C=web review- -> review-web
```
