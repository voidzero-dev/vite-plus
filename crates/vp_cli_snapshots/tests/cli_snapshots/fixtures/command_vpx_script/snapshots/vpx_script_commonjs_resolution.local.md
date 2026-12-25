# vpx_script_commonjs_resolution

In a package with "type": "commonjs", require() finds what import finds: ./lib.js that names lib.ts, a .ts before the compiled .js next to it, and tsconfig paths. With the tsconfig module nodenext, Node.js 22.23.4, 24.22.1, and 26.12.1 run main.ts as CommonJS, and 22.18.0 runs it as an ES module.

## `vpx ./main.ts`

The import declarations become require() calls on Node.js 22.23.4

```
./lib.js -> lib.ts
./compiled.js -> compiled.ts
@lib/alias -> lib/alias.ts
```

## `VP_NODE_VERSION=22.18.0 vpx ./main.ts`

```
./lib.js -> lib.ts
./compiled.js -> compiled.ts
@lib/alias -> lib/alias.ts
```

## `VP_NODE_VERSION=24.22.1 vpx ./main.ts`

```
./lib.js -> lib.ts
./compiled.js -> compiled.ts
@lib/alias -> lib/alias.ts
```

## `VP_NODE_VERSION=26.12.1 vpx ./main.ts`

```
./lib.js -> lib.ts
./compiled.js -> compiled.ts
@lib/alias -> lib/alias.ts
```

## `vpx ./require.cts`

require() in a .cts file. A JavaScript file gets the .js file that it names

```
./lib.js -> lib.ts
./compiled.js -> compiled.ts | ./compiled -> compiled.ts
@lib/alias -> lib/alias.ts
../compiled.js in a JavaScript file -> compiled.js
```

## `VP_NODE_VERSION=22.18.0 vpx ./require.cts`

The off-thread hooks never see require()

```
./lib.js -> lib.ts
./compiled.js -> compiled.ts | ./compiled -> compiled.ts
@lib/alias -> lib/alias.ts
../compiled.js in a JavaScript file -> compiled.js
```
