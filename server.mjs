#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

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

// Keep the server outside npx's disposable cache. A new version gets a new directory.
// No npm resolution, network calls or builds on subsequent MCP starts.
function install() {
  const files = readdirSync(source).filter(name => /\.(mjs|html)$|^package(-lock)?\.json$/.test(name)).sort()
  const hash = createHash('sha256').update(process.platform + process.arch)
  for (const name of files) hash.update(name).update(readFileSync(join(source, name)))
  const target = join(base, hash.digest('hex').slice(0, 16))
  if (existsSync(join(target, 'mcp.mjs'))) return target
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const tmp = mkdtempSync(join(base, '.install-'))
  try {
    console.error('Preparing the local Strudel runtime…')
    for (const name of files) copyFileSync(join(source, name), join(tmp, name))
    const args = ['ci', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund', '--prefer-offline']
    const npm = process.env.npm_execpath
    if (npm?.endsWith('npm-cli.js')) run(process.execPath, [npm, ...args], tmp)
    else run('npm', args, tmp)
    try {
      renameSync(tmp, target)
    } catch (error) {
      // Another client may have finished the same install first.
      if (!existsSync(join(target, 'mcp.mjs'))) throw error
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

// Re-adding a server in Codex resets its environment and per-tool settings.
function registerCodex(command, server) {
  let current
  try {
    current = execFileSync('codex', ['mcp', 'get', 'strudel-music', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    // The CLI reports a missing server with a non-zero exit status.
  }
  const options = []
  if (current) {
    const config = JSON.parse(current)
    const t = config.transport
    if (t.type !== 'stdio' || t.args.length !== 1 || !managed(t.args[0])) customConfig()
    if (t.command === command && t.args[0] === server && config.enabled) return
    if (t.cwd || t.env_vars?.length || config.enabled_tools || config.disabled_tools ||
        config.startup_timeout_sec || config.tool_timeout_sec) customConfig()
    for (const [key, value] of Object.entries(t.env || {})) {
      if (!['STRUDEL_HOME', 'STRUDEL_BROWSER', 'CHROME_PATH', 'PLAYWRIGHT_BROWSERS_PATH'].includes(key)) customConfig()
      options.push('--env', key + '=' + value)
    }
  }
  run('codex', ['mcp', 'add', 'strudel-music', ...options, '--', command, server])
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
  const setup = args[0] === 'setup', client = args[1] || 'codex'
  if (setup && (args.length > 2 || !['codex', 'claude', '--json'].includes(client)))
    throw Error('Usage: strudel-music setup [codex | claude | --json]')
  if (setup && client !== '--json') {
    try { execFileSync(client, ['--version'], { stdio: 'ignore' }) }
    catch { throw Error('Cannot run ' + client + ' on PATH. Use setup --json for another MCP client.') }
  }
  const dir = install()
  const server = join(dir, 'mcp.mjs')
  if (!args.length) return import(pathToFileURL(server))
  const { doctor, cli } = await import(pathToFileURL(join(dir, 'studio.mjs')))
  if (!setup) return cli(args)
  console.error('Checking the browser, synth and audio exports…')
  const check = await doctor()
  if (!check.ok || !check.repeats || check.frames !== 192000) throw Error('Calibration failed')
  console.error('Ready · Node ' + check.node + ' · Chrome ' + check.chrome + ' · ' + check.encoder)
  const command = nodePath()
  if (client === '--json') {
    console.log(JSON.stringify({ mcpServers: { 'strudel-music': { command, args: [server] } } }, null, 2))
    return
  }
  if (client === 'claude') registerClaude(command, server)
  else registerCodex(command, server)
  console.log('Strudel Music is ready. Start a new session and ask for an original game loop.')
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
