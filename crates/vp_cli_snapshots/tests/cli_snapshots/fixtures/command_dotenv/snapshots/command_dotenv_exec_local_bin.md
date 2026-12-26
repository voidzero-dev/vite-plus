# command_dotenv_exec_local_bin

vp dotenv exec finds a command of node_modules/.bin by name, as vp exec does.

## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

# @type=url
API_URL=http://localhost:3000
'`


## `vpt write-file node_modules/.bin/print-api-url '#'\!'/usr/bin/env node
console.log(process.env.API_URL, ...process.argv.slice(2));
'`


## `vpt chmod +x node_modules/.bin/print-api-url`


## `vp dotenv exec -- print-api-url --deploy`

the command gets the value of the schema and its own arguments

```
http://localhost:3000 --deploy
```

## `vpt write-file packages/app/.env.schema '# @defaultSensitive=false
# ---

# @type=url
API_URL=http://localhost:4000
'`


## `vp -C packages/app dotenv exec -- print-api-url`

a workspace package finds the command of the root

```
http://localhost:4000
```
