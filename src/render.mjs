import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createWriteStream } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pipeline } from 'node:stream/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Use a local Chrome if possible. Only fetch a browser when a score actually needs it.
export async function launch() {
  const options = { headless: true, chromiumSandbox: true }
  if (process.env.CHROME_PATH)
    return chromium.launch({ ...options, executablePath: process.env.CHROME_PATH })
  if (process.env.STRUDEL_BROWSER !== 'chromium') {
    try {
      return await chromium.launch({ ...options, channel: 'chrome' })
    } catch (error) {
      if (!/not found|doesn.t exist|not installed/i.test(error.message)) throw error
    }
  }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (!/doesn.t exist/.test(error.message)) throw error
    const here = dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'))
    execFileSync(process.execPath, [join(here, 'cli.js'), 'install', 'chromium',
      '--only-shell', '--no-remove', '--no-progress'], {
      timeout: 240000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    return chromium.launch(options)
  }
}

export function validate(meta) {
  const { title, brief, bars, bpm, beatsPerBar = 4, layers, sections = [], seed } = meta
  const named = x => typeof x === 'string' && x.trim().length > 0
  if (!named(title) || !named(brief)) throw Error('Provide a title and brief')
  if (!Number.isInteger(bars) || bars < 1 || !Number.isFinite(bpm) || bpm < 30 || bpm > 300)
    throw Error('Use an integer number of bars and 30–300 BPM')
  if (!Array.isArray(layers) || !layers.length || layers.length > 12 ||
      layers.some(x => !named(x) || !/^[a-z][a-z0-9_-]{0,62}$/.test(x) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(x)) ||
      new Set(layers).size !== layers.length) throw Error('Use 1–12 distinct layer slugs, e.g. bass, keys')
  if (!Number.isInteger(beatsPerBar) || beatsPerBar < 1 || beatsPerBar > 12)
    throw Error('Use 1–12 beats per bar')
  const seconds = bars * beatsPerBar * 60 / bpm
  if (seconds < 0.4) throw Error('Loudness metering requires at least 0.4 seconds')
  if (seconds > 300 || seconds * layers.length > 1440)
    throw Error('Over the offline render budget. Shorten the take or reduce the number of layers.')
  if (seed != null && (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff))
    throw Error('seed must be an unsigned 32-bit integer')
  if (!Array.isArray(sections) || sections.some(({ name, bar }, i) => !named(name) ||
      !Number.isInteger(bar) || bar > bars || (i === 0 ? bar !== 1 : bar <= sections[i - 1].bar)))
    throw Error('Sections should be named and start at increasing bar numbers, starting at bar 1')
}

// WAVE_FORMAT_IEEE_FLOAT stereo. Keep all headroom until mastering.
function header(frames, rate) {
  const h = Buffer.alloc(44)
  h.write('RIFF'); h.writeUInt32LE(36 + frames * 8, 4)
  h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16)
  h.writeUInt16LE(3, 20); h.writeUInt16LE(2, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 8, 28)
  h.writeUInt16LE(8, 32); h.writeUInt16LE(32, 34)
  h.write('data', 36); h.writeUInt32LE(frames * 8, 40)
  return h
}

async function *wave(page, orbit, { frames, rate }) {
  yield header(frames, rate)
  const count = 262144
  for (let start = 0; start < frames; start += count) {
    const data = await page.evaluate(args => window.readPCM(...args), [orbit, start, count])
    const buffer = Buffer.from(data, 'base64')
    if (buffer.length !== Math.min(count, frames - start) * 8) throw Error('Truncated PCM transfer')
    yield buffer
  }
}

export async function render({ code, meta, dir, stems = false, check = false }) {
  validate(meta)
  if (!code?.trim() || code.length > 131072) throw Error('Expected 1–131072 characters of trusted Strudel code')
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('engine.mjs', import.meta.url))],
    bundle: true, write: false, globalName: 'engine', format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const browser = await launch()
  const timeout = setTimeout(() => browser.close(), 240000)
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', acceptDownloads: false })
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    page.on('console', msg => {
      if (msg.type() === 'error' || msg.text().includes('could not load AudioWorklet')) errors.push(msg.text())
    })
    // An intercepted, secure context gives AudioWorklets a local origin without a web server.
    const origin = 'https://studio.invalid/'
    await page.context().route('**/*', route => route.request().url() === origin
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' })
      : route.abort())
    await page.goto(origin)
    await page.context().setOffline(true)
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const info = await page.evaluate(args => window.engine.play(args), { code, meta, check })
    if (errors.length) throw Error([...new Set(errors)].join('\n'))
    if (!check) {
      for (let i = -1; i < (stems ? meta.layers.length : 0); i++) {
        const name = i < 0 ? 'mix' : 'orbit-' + i
        await pipeline(wave(page, i, info), createWriteStream(join(dir, name + '.wav'), { flags: 'wx' }))
      }
    }
    return { ...info, chrome: browser.version() }
  } finally {
    clearTimeout(timeout)
    await browser.close()
  }
}
