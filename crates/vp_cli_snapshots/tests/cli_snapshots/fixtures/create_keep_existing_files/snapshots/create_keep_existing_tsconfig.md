# create_keep_existing_tsconfig

## `vpt write-file react-app/vite.config.js 'export default {};
'`


## `cd react-app && vp create vite:application --no-interactive --no-agent --no-editor --no-git --no-hooks --directory . --keep-existing -- --template react-ts`

the existing vite.config.js stays in use

```
● Using package name: react-app
▲ Kept your vite.config.js. The template's Vite config is saved as vite.config.template.ts, which Vite does not load. Copy the settings that you need, then delete it
◇ Scaffolded . with React + TypeScript
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt grep-file react-app/tsconfig.node.json '"include": ["vite.config.js"]'`

the project of the Vite config has the existing file

```
react-app/tsconfig.node.json: found "\"include\": [\"vite.config.js\"]"
```

## `vpt grep-file react-app/tsconfig.node.json '"allowJs": true'`

TypeScript can read a JavaScript config

```
react-app/tsconfig.node.json: found "\"allowJs\": true"
```
