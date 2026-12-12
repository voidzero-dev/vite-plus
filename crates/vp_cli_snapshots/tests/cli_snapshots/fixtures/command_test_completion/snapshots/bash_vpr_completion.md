# bash_vpr_completion

## `bash --noprofile --norc bash_vpr_completion.sh`

Check the words and cursor that Bash sends to the task completer

```
vpr review- -> index 2 <vp> <run> <review->
vpr -C web review- -> index 4 <vp> <-C> <web> <run> <review->
vpr -Cweb review- -> index 3 <vp> <-Cweb> <run> <review->
vpr -C=web review- -> index 3 <vp> <-C=web> <run> <review->
vpr -C=web build:js -> index 3 <vp> <-C=web> <run> <build:js>
vpr -C web build -> index 2 <vp> <-C> <web> <build>
vpr -C=web build -> index 1 <vp> <-C=web> <build>
vpr build -- -C web -> index 5 <vp> <run> <build> <--> <-C> <web>
vpr -C ~/web review- -> no lookup
vpr -C name=~/web review- -> no lookup
vpr -C name=x:~/web review- -> no lookup
vpr -C=~/web review- -> index 3 <vp> <-C=~/web> <run> <review->
vpr -C ./~/web review- -> index 4 <vp> <-C> <./~/web> <run> <review->
vpr -C ./app=~/web review- -> index 4 <vp> <-C> <./app=~/web> <run> <review->
vpr -C ./#web review- -> index 4 <vp> <-C> <./#web> <run> <review->
vpr -C "team web" review- -> no lookup
vpr "-C=team web" review- -> no lookup
vpr $"-C=web" review- -> no lookup
```
