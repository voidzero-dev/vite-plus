# jest_dom_v8_browser_type_order

Check whether jest-dom 8 resolves the upstream declaration-order conflict with Vitest 5.1.

## `vpt json-edit package.json devDependencies.vitest 5.1.2`


## `vpt json-edit package.json devDependencies.@vitest/browser-preview 5.1.2`


## `vpt json-edit package.json devDependencies.@testing-library/jest-dom 8.0.0`


## `vpt json-edit package.json devDependencies.@testing-library/dom 10.4.1`


## `vp install --ignore-scripts`


## `node verify.mjs`

```
vitest: browser-first=true, Node jest-dom type errors=2
vitest: browser-first=false, Node jest-dom type errors=0
Release blocker reproduced: browser and jest-dom declaration order changes Node matcher types
```
