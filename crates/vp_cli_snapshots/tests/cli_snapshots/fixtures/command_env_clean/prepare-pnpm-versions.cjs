const { execFileSync } = require('node:child_process')
const { mkdirSync } = require('node:fs')
const { join } = require('node:path')

const output = execFileSync('vp', ['env', 'current', 'pnpm', '--json'], { encoding: 'utf8' })
const info = JSON.parse(output)
const pnpmRoot = join(process.env.VP_HOME, 'package_manager/pnpm/.cache-v1')
for (const version of [info.package_manager.version, '0.0.1']) {
  mkdirSync(join(pnpmRoot, version, process.env.VPT_REGISTRY_KEY, 'pnpm'), { recursive: true })
}
