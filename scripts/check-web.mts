import { spawnSync } from 'node:child_process'
import pkg from '../package.json' with { type: 'json' }

// Keep the publisher's credentials, model settings and DSH profile out of the test processes.
const env: NodeJS.ProcessEnv = { NO_PROXY: 'localhost,127.0.0.1' }
for (const key of [
  'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'USERPROFILE',
  'CHROME_BIN', 'XDG_CACHE_HOME', 'pnpm_config_store_dir', 'pnpm_config_cache_dir',
]) {
  if (process.env[key]) env[key] = process.env[key]
}

// The shared publish job has pnpm and Chrome but no desktop installation.
const args = ['--test', 'scripts/verify-web.mts']
const cli = `@deepseek-ai/dsh@${pkg.devDependencies['@deepseek-ai/dsh-agent']}`
const result = process.env.GITHUB_ACTIONS === 'true'
  ? spawnSync('pnpm', [`--package=${cli}`, 'dlx', '-c', `node ${args.join(' ')}`], { env, stdio: 'inherit' })
  : spawnSync(process.execPath, args, { env, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
