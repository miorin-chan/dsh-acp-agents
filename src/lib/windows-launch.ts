/** Resolve npm launchers to executable argv without evaluating batch code. */
import fs from 'node:fs/promises'
import { win32 as path } from 'node:path'

export class WindowsLaunchError extends Error {}

type Argv = [string, ...string[]]
interface Launch {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}

function searchDirectories({ cwd, env }: Launch): string[] {
  // DSH merges Windows overrides case-insensitively, last entry wins.
  let value = process.env.PATH ?? ''
  for (const [key, override] of Object.entries(env)) {
    if (key.toUpperCase() === 'PATH') value = override
  }
  return (value.match(/(?:"[^"]*"|[^;"]+)+/gu) ?? [])
    .map(part => part.trim().replace(/^"(.*)"$/u, '$1'))
    .filter(Boolean)
    .map(dir => path.resolve(cwd, dir))
}

async function fileSize(file: string): Promise<number | undefined> {
  try {
    const info = await fs.stat(file)
    return info.isFile() ? info.size : undefined
  } catch {
    return undefined
  }
}

// Recognize the two ordinary npm cmd-shim forms. Only the package-relative
// target is data. Never forward shell fragments, environment changes or flags.
function packageEntry(dir: string, source: string): string | undefined {
  const lines = source.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  const invocation = lines.pop() ?? ''
  const prologue = lines.join(' ').toLowerCase()
  const header = '@echo off goto start :find_dp0 set dp0=%~dp0 exit /b :start setlocal call :find_dp0'
  const native = prologue === header
  if (!native && !prologue.startsWith(`${header} `)) return undefined
  const nodeSetup = /^if exist "%dp0%\\node\.exe" \( set "_prog=%dp0%\\node\.exe" \) else \( set "_prog=node" (?:set pathext=%pathext:;\.js;=;% )?\)$/u
  if (!native && !nodeSetup.test(prologue.slice(header.length + 1))) return undefined

  const target = native
    ? /^"%dp0%\\([^"]+\.exe)"\s+%\*$/iu.exec(invocation)?.[1]
    : /^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & (?:set pathext=%pathext:;\.js;=;% & )?"%_prog%"\s+"%dp0%\\([^"]+)"\s+%\*$/iu.exec(invocation)?.[1]
  if (!target || /[\x00-\x1f%:/<>|?*]/u.test(target)) return undefined
  const [root, ...parts] = target.split('\\')
  const local = root === '..' && path.basename(dir).toLowerCase() === '.bin'
    && path.basename(path.dirname(dir)).toLowerCase() === 'node_modules'
  if (!local && root.toLowerCase() !== 'node_modules') return undefined
  if (parts.length < 2 || parts.some(part => !part || /[. ]$/u.test(part))) return undefined
  if (!native && !['', '.js', '.mjs', '.cjs'].includes(path.extname(target).toLowerCase())) return undefined
  return path.join(dir, target)
}

async function shimArgv(file: string, size: number, directories: string[], args: readonly string[]): Promise<Argv> {
  const dir = path.dirname(file)
  const name = path.basename(file).slice(0, -4).toLowerCase()
  // npm ships its own npm.cmd and npx.cmd. Their stable CLI paths are known
  // independently of the version-specific prefix lookup in those scripts.
  const cli = name === 'npm' || name === 'npx' ? path.join(dir, 'node_modules', 'npm', 'bin', `${name}-cli.js`) : undefined
  const entry = cli && await fileSize(cli) !== undefined ? cli
    : size <= 16_384 ? packageEntry(dir, await fs.readFile(file, 'utf8')) : undefined
  if (!entry) throw new WindowsLaunchError('unsupported Windows .cmd launcher; configure the executable or node.exe with the agent script as its first argument')
  if (await fileSize(entry) === undefined) throw new WindowsLaunchError('npm agent entry is missing; reinstall the agent or configure its executable')
  if (path.extname(entry).toLowerCase() === '.exe') return [entry, ...args]
  for (const root of new Set([dir, ...directories])) {
    const node = path.join(root, 'node.exe')
    if (await fileSize(node) !== undefined) return [node, entry, ...args]
  }
  throw new WindowsLaunchError('node.exe not found beside the npm launcher or on PATH; install Node.js or set the agent PATH')
}

/** Keep native launches with DSH. Only search for shims on PATH or at an explicit path. */
export async function windowsAcpArgv(launch: Launch): Promise<Argv> {
  const { command, args, cwd } = launch
  const original: Argv = [command, ...args]
  if (/\.(exe|com)$/iu.test(command)) return original
  if (/\.bat$/iu.test(command)) throw new WindowsLaunchError('unsupported Windows .bat launcher; configure the agent executable directly')
  const directories = searchDirectories(launch)
  const candidates = /[\\/:]/u.test(command)
    ? [path.resolve(cwd, command)]
    : directories.map(dir => path.join(dir, command))
  const explicit = /\.cmd$/iu.test(command)
  for (const base of candidates) {
    const file = explicit ? base : `${base}.cmd`
    const [size, exe, com] = await Promise.all([
      fileSize(file),
      explicit ? undefined : fileSize(`${base}.exe`),
      explicit ? undefined : fileSize(`${base}.com`),
    ])
    if (exe !== undefined || com !== undefined) return original
    if (size !== undefined) return shimArgv(file, size, directories, args)
  }
  if (explicit) throw new WindowsLaunchError('Windows .cmd launcher not found; check the agent command and PATH')
  return original
}
