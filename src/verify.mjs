// Check the same local MCP interface the agent receives, in a disposable music folder.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const home = mkdtempSync(join(tmpdir(), 'strudel-check-'))
const client = new Client({ name: 'strudel-check', version: '1' })
const transport = new StdioClientTransport({
  command: process.execPath, args: [join(import.meta.dirname, 'mcp.mjs')], cwd: home,
  env: { ...process.env, STRUDEL_HOME: home },
})
const names = ['guide', 'doctor', 'analyze_references', 'open_take', 'check_score', 'render', 'audition', 'review']
const request = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 300000 })
async function call(name, args) {
  const result = await request(name, args)
  const text = result.content[0].text
  if (result.isError) throw Error(text)
  return JSON.parse(text)
}

async function checkPlayer(file) {
  const { launch } = await import('./render.mjs')
  const browser = await launch()
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 640 } })
    page.setDefaultTimeout(5000)
    await page.goto(pathToFileURL(file).href)
    const grid = page.locator('.grid').first()
    await page.waitForFunction(() => document.querySelector('audio').readyState >= 2)
    await grid.press('ArrowRight')
    assert.equal(await grid.getAttribute('aria-valuenow'), '2')
    await grid.press('Home')
    assert.equal(await grid.getAttribute('aria-valuenow'), '1')
    for (const selector of ['#versions button:last-child', '#parts button:first-child']) {
      await page.waitForFunction(() => document.querySelector('audio').readyState >= 2)
      // Seek and switch inside one event, before the next timeupdate can run.
      const delta = await page.evaluate(id => {
        const audio = document.querySelector('audio')
        audio.currentTime += 0.14
        const at = audio.currentTime
        document.querySelector(id).click()
        return audio.currentTime - at
      }, selector)
      assert.ok(Math.abs(delta) < .005, 'Playback jumped by ' + delta + ' seconds')
    }
    await page.waitForFunction(() => document.querySelector('audio').readyState >= 2)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  } finally {
    await browser.close()
  }
}

async function workflow() {
  const meta = { title: 'Calibration', brief: 'Check the mix', bpm: 112, bars: 2, layers: ['bass','keys'] }
  const code = 'setcpm(112/4)\nstack(note("c2").s("sine").gain(.4).orbit(0), note("e4 g4").s("triangle").gain(.2).orbit(1))'
  const first = { code, meta, take: 'test-a', stems: true }
  const a = await call('render', first)
  assert.ok(a.ok && a.repeats && a.files.every(path => existsSync(path)))
  const original = join(home, first.take, 'score.strudel')
  const revised = code.replace('gain(.4)', 'gain("<.4 .2>")')
  const diff = await call('check_score', { code: revised, meta, against: first.take })
  assert.equal(diff.mixEdits[0].bars, '2')
  assert.equal(diff.mixEdits[0].gainChangeDb, -6.02)
  const next = { ...first, take: 'test-b', code: revised }
  for (const bad of [first, { ...next, match_gain: first.take }, { ...next, take: '../invalid' },
      { ...next, code: code.replace('sine', 'missing_synth') }]) {
    assert.ok((await request('render', bad)).isError, 'Invalid render accepted')
    assert.ok(!existsSync(join(home, next.take)))
  }
  assert.equal(readFileSync(original, 'utf8'), code)
  const b = await call('render', { ...next, matchGain: first.take })
  assert.equal(b.gainDb, a.gainDb)
  assert.equal(b.ogg.frames, a.ogg.frames)
  const loop = join(home, first.take, 'loop.ogg')
  const analysis = await call('analyze_references', { inputs: [loop] })
  assert.equal(analysis.count, 1)
  const clip = await request('audition', { take: first.take, source: 'seam', seconds: 1 })
  assert.equal(clip.content[1]?.type, 'audio')
  assert.equal(Buffer.from(clip.content[1].data, 'base64').length, 48044)
  renameSync(join(home, next.take), join(home, 'Previous Take'))
  const { takes } = await call('open_take')
  assert.ok(takes.includes('Previous Take'))
  const page = await call('review', { takes, name: 'compare' })
  assert.ok(readFileSync(page.file, 'utf8').includes('Previous%20Take/'))
  await checkPlayer(page.file)
  truncateSync(loop, 100)
  assert.ok((await request('review', { takes, name: 'truncated' })).isError)
  assert.ok(!existsSync(join(home, 'truncated.html')))
  renameSync(loop, loop + '.bak')
  assert.ok((await request('review', { takes, name: 'incomplete' })).isError)
  assert.ok(!existsSync(join(home, 'incomplete.html')))
  const damaged = await call('open_take', { take: first.take })
  assert.equal(damaged.code, code)
  assert.equal(damaged.ok, false)
  assert.match(damaged.warnings[0], /loop\.ogg/)
}

try {
  await client.connect(transport)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...names].sort())
  assert.match((await request('guide')).content[0].text, /setcpm/)
  // Failures after the handshake normally concern the browser or the score.
  // Reinstalling packages blindly would hide the real cause.
  process.exitCode = 2
  const result = await call('doctor')
  assert.ok(result.ok && result.repeats && result.frames === 192000, 'Calibration failed')
  if (process.argv.includes('--full')) await workflow()
  console.log('Ready · MCP ' + client.getServerVersion().version + ' · ' + tools.length + ' tools · Node ' + result.node +
    ' · Chrome ' + result.chrome + ' · ' + result.encoder)
  process.exitCode = 0
} catch (error) {
  console.error(process.argv.includes('--full') ? error.stack : error.message)
  process.exitCode ||= 1
} finally {
  await client.close()
  rmSync(home, { recursive: true, force: true })
}
