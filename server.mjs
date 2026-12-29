#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const help = [
  'strudel-music                    Start the local MCP server on stdio',
  '  setup [codex | claude | --json] Check the runtime and register it (default Codex) or print MCP config',
  '  doctor                         Run a four-second test render',
  '  test                           Run end-to-end MCP checks in a temporary music folder',
  '  analyze INPUT... --out profile.json [--seconds 180] [--limit N]',
  '  check SCORE.strudel [--against PREVIOUS.strudel]',
  '  render SCORE.strudel --out NEW_DIR [--stems] [--lufs=-18 | --match TAKE_DIR] [--fx-dir DIR] [--profile profile.json]',
  '  review TAKE_DIR... --out NEW_FILE.html',
  'Each trusted score needs a matching .json brief.',
].join('\n')

const source = join(import.meta.dirname, 'src')
const base = resolve(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'strudel-music')
const run = (binary, args, cwd) => execFileSync(binary, args, {
  cwd, windowsHide: true, stdio: ['ignore', 2, 2],
})

// Keep a stable absolute path even when a package manager upgrades Node in place.
function nodePath() {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir) || dir.includes('node_modules')) continue
    const path = join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
    if (existsSync(path) && realpathSync(path) === process.execPath) return path
  }
  return process.execPath
}

// Probe the real stdio endpoint, including its SDK and the actual tool registry.
// A startup failure can be repaired from the lock file. A rejected score cannot.
function probe(dir, full) {
  const result = spawnSync(process.execPath, [join(dir, 'verify.mjs'), ...(full ? ['--full'] : [])], {
    encoding: 'utf8', windowsHide: true, timeout: 600000,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const error = Error(result.stderr.trim().slice(-1800) || 'MCP check failed')
    error.incomplete = result.status === 1
    throw error
  }
  console.error(result.stdout.trim())
}

// Keep a verified server outside npx's disposable cache. Do not disturb a
// registered installation while fetching and testing its replacement.
function install(check, full) {
  const files = readdirSync(source).filter(name => /\.(mjs|html)$|^package(-lock)?\.json$/.test(name)).sort()
  const hash = createHash('sha256').update(process.platform + process.arch)
  for (const name of files) hash.update(name).update(readFileSync(join(source, name)))
  const target = join(base, hash.digest('hex').slice(0, 16))
  const existing = existsSync(target)
  if (existing && files.every(name => existsSync(join(target, name)) &&
      (!check || readFileSync(join(target, name)).equals(readFileSync(join(source, name)))))) {
    try {
      if (check) probe(target, full)
      return target
    } catch (error) {
      if (!error.incomplete) throw error
    }
  }
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const tmp = mkdtempSync(join(base, '.install-'))
  try {
    console.error(existing ? 'Repairing the local Strudel runtime…' : 'Preparing the local Strudel runtime…')
    for (const name of files) copyFileSync(join(source, name), join(tmp, name))
    const args = ['ci', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund', '--prefer-offline']
    const npm = process.env.npm_execpath
    if (npm?.endsWith('npm-cli.js')) run(process.execPath, [npm, ...args], tmp)
    else run('npm', args, tmp)
    if (check) probe(tmp, full)
    // Keep an incomplete installation for recovery. Only generated files live here.
    const backup = existing && join(mkdtempSync(join(base, '.replaced-')), 'previous')
    if (backup) renameSync(target, backup)
    try {
      renameSync(tmp, target)
    } catch (error) {
      if (backup && !existsSync(target)) renameSync(backup, target)
      if (existing || !existsSync(join(target, 'mcp.mjs'))) throw error
      if (check) probe(target, full)
    }
    return target
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const managed = file => file && /^[a-f0-9]{16}[/\\]mcp\.mjs$/.test(relative(base, file))
function customConfig() {
  throw Error('A custom strudel-music server is already registered. Its settings were left intact. Use setup --json to see the new command.')
}

const envKeys = ['STRUDEL_HOME', 'STRUDEL_BROWSER', 'CHROME_PATH', 'PLAYWRIGHT_BROWSERS_PATH']

// Inspect settings before testing a new version. The browser used by an
// existing client can differ from the one found in the installer's shell.
function readCodex(binary, command) {
  let output
  try {
    output = execFileSync(binary, ['mcp', 'get', 'strudel-music', '--json'], { encoding: 'utf8', stdio: 'pipe' })
  } catch (error) {
    if (/No MCP server named ['"]strudel-music['"]/.test(error.stderr || '')) return
    throw Error('Could not inspect the Codex MCP settings. No registration was changed.')
  }
  const config = JSON.parse(output)
  const t = config.transport
  if (config.enabled === false)
    throw Error('Strudel Music is disabled in Codex. Its settings were left intact.')
  if (t.type !== 'stdio' || t.command !== command || t.args.length !== 1 || !managed(t.args[0])) customConfig()
  for (const key of envKeys) if (t.env?.[key] != null) process.env[key] = t.env[key]
  return config
}

// Re-adding a server in Codex resets its environment and per-tool settings.
function registerCodex(binary, command, server, env, config) {
  if (config) {
    const t = config.transport
    if (t.args[0] === server && Object.keys(env).every(key => env[key] === t.env?.[key])) return
    if (t.cwd || t.env_vars?.length || config.enabled_tools || config.disabled_tools ||
        config.startup_timeout_sec != null || config.tool_timeout_sec != null ||
        Object.keys(t.env || {}).some(key => !Object.hasOwn(env, key))) customConfig()
  }
  const options = Object.entries(env).flatMap(([key, value]) => ['--env', key + '=' + value])
  run(binary, ['mcp', 'add', 'strudel-music', ...options, '--', command, server])
}

// Claude Code rejects duplicate names. Only upgrade a plain user registration
// made by this installer. Leave project servers and custom environments alone.
function registerClaude(command, server) {
  const add = file => run('claude', ['mcp', 'add', '--scope', 'user', 'strudel-music', '--', command, file], base)
  let config
  try {
    config = execFileSync('claude', ['mcp', 'get', 'strudel-music'], {
      cwd: base, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return add(server)
  }
  const old = config.match(/^\s*Args: (.+)$/m)?.[1]?.trim()
  if (!/Scope: User config/.test(config)) return add(server)
  if (old === server && config.includes('Command: ' + command)) return
  if (!managed(old) || !config.includes('Command: ' + command + '\n') ||
      /Environment:|Env:/.test(config)) customConfig()
  run('claude', ['mcp', 'remove', '--scope', 'user', 'strudel-music'], base)
  try {
    add(server)
  } catch (error) {
    add(old)
    throw error
  }
}

async function main(args) {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 12)) throw Error('Use Node.js 22.12 or newer')
  if (['--help', '-h'].includes(args[0])) return console.log(help)
  const setup = args[0] === 'setup', test = args[0] === 'test', client = args[1] || 'codex'
  if ((test && args.length > 1) ||
      (args.length && !['setup', 'test', 'doctor', 'analyze', 'check', 'render', 'review'].includes(args[0]))) throw Error(help)
  let binary = client
  if (setup && (args.length > 2 || !['codex', 'claude', '--json'].includes(client)))
    throw Error('Usage: strudel-music setup [codex | claude | --json]')
  if (setup && client !== '--json') {
    try { execFileSync(binary, ['--version'], { stdio: 'ignore' }) }
    catch (error) {
      const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
      if (error.code !== 'ENOENT' || client !== 'codex' || process.platform !== 'darwin' || !existsSync(bundled))
        throw Error('Cannot run ' + client + ' on PATH. Use setup --json for another MCP client.')
      binary = bundled
      execFileSync(binary, ['--version'], { stdio: 'ignore' })
    }
  }
  const command = setup && nodePath()
  const config = setup && client === 'codex' && readCodex(binary, command)
  const dir = install(setup || test, test)
  if (test) return
  const server = join(dir, 'mcp.mjs')
  if (!args.length) return import(pathToFileURL(server))
  if (!setup) {
    const { cli } = await import(pathToFileURL(join(dir, 'studio.mjs')))
    return cli(args, help)
  }
  const env = Object.fromEntries(envKeys.filter(key => process.env[key]).map(key => [key, process.env[key]]))
  if (client === '--json') {
    const entry = { command, args: [server] }
    if (Object.keys(env).length) entry.env = env
    console.log(JSON.stringify({ mcpServers: { 'strudel-music': entry } }, null, 2))
    return
  }
  if (client === 'claude') registerClaude(command, server)
  else registerCodex(binary, command, server, env, config)
  console.log('Strudel Music is ready. Start a new session and ask for an original game loop.')
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
