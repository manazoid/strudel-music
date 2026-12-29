import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { render } from './render.mjs'
import { master } from './master.mjs'
import { ffmpeg } from './media.mjs'
import { analyze } from './references.mjs'
import { review } from './review.mjs'

const json = file => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })

export function readScore(path) {
  if (!path?.endsWith('.strudel')) throw Error('Expected a .strudel score and matching .json file')
  return { code: readFileSync(path, 'utf8'), meta: json(path.slice(0, -8) + '.json') }
}

function barRanges(numbers) {
  const ranges = []
  for (const n of numbers) {
    const last = ranges.at(-1)
    if (last && last[1] + 1 === n) last[1] = n
    else ranges.push([n, n])
  }
  return ranges.map(([a, b]) => a === b ? a : a + '–' + b).join(', ')
}

function compare(meta, info, old, prev) {
  const changes = [], mixEdits = []
  for (const [field, fallback] of [['bars'], ['bpm'], ['beatsPerBar', 4], ['seed', 1729]]) {
    const from = old[field] ?? fallback
    const to = meta[field] ?? fallback
    if (from !== to) changes.push(field + ': ' + from + ' → ' + to)
  }
  for (const name of new Set([...old.layers, ...meta.layers])) {
    const a = prev.parts[old.layers.indexOf(name)]
    const b = info.parts[meta.layers.indexOf(name)]
    if (!a || !b) {
      changes.push(name + (a ? ' removed' : ' added'))
      continue
    }
    const changed = [], balance = [], controls = new Set(), deltas = new Set()
    let edits = 0
    const withoutMix = bar => bar?.map(([at, duration, params]) =>
      [at, duration, params.filter(([key]) => !['gain', 'postgain', 'pan'].includes(key))])
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (JSON.stringify(a[i]) === JSON.stringify(b[i])) continue
      if (JSON.stringify(withoutMix(a[i])) !== JSON.stringify(withoutMix(b[i]))) {
        changed.push(i + 1)
        continue
      }
      balance.push(i + 1)
      for (const [j, event] of a[i].entries()) {
        const from = Object.fromEntries(event[2]), to = Object.fromEntries(b[i][j][2])
        const keys = ['gain','postgain','pan'].filter(key => JSON.stringify(from[key]) !== JSON.stringify(to[key]))
        if (!keys.length) continue
        edits++
        for (const key of keys) {
          controls.add(key)
          if (key === 'pan') continue
          const ratio = to[key] / from[key]
          deltas.add(Number.isFinite(ratio) && ratio > 0 ? Math.round(2000 * Math.log10(ratio)) / 100 : null)
        }
      }
    }
    if (changed.length) changes.push(name + ' changed bars ' + barRanges(changed))
    if (balance.length) {
      const bars = barRanges(balance)
      changes.push(name + ' gain/pan only in bars ' + bars)
      const edit = { layer: name, bars, events: edits, controls: [...controls] }
      if (controls.size === 1 && deltas.size === 1 && !deltas.has(null)) edit.gainChangeDb = [...deltas][0]
      mixEdits.push(edit)
    }
    if (!changed.length && !balance.length) changes.push(name + ' unchanged events')
  }
  return { changes, mixEdits }
}

export async function checkScore(score, against) {
  const result = await render({ ...score, check: true })
  const { parts, ...info } = result
  if (against) {
    const prev = await render({ ...against, check: true })
    Object.assign(info, compare(score.meta, result, against.meta, prev))
  }
  info.seconds = info.frames / info.rate
  if (!info.repeats) info.warning = 'Events change on pass two. The export freezes pass one. Check the last bar.'
  return info
}

// Finish the entire take in a private staging directory before making it visible.
export async function produce({ code, meta }, output, { stems, lufs, gainDb, fxDir, profile } = {}) {
  const parent = dirname(output)
  const checkNew = () => {
    if (existsSync(output)) throw Error('Choose a new take directory. Already exists: ' + output)
  }
  checkNew()
  if (profile && !profile.quartiles) throw Error('Use a profile produced by analyze')
  if (lufs !== undefined && gainDb !== undefined) throw Error('Choose target LUFS or match gain, not both')
  mkdirSync(parent, { recursive: true })
  const tmp = mkdtempSync(join(parent, '.strudel-'))
  const take = join(tmp, 'take')
  try {
    mkdirSync(take)
    const info = await render({ code, meta, dir: tmp, stems })
    const report = master(join(tmp, 'mix.wav'), take, { lufs, fxDir, gainDb })
    if (!report.ok || report.master.frames !== info.frames) throw Error('Audio checks failed')
    if (stems) {
      mkdirSync(join(take, 'stems'))
      // One shared gain. Float stems sum back to the master, even if a solo peak exceeds unity.
      for (const [i, layer] of meta.layers.entries()) {
        ffmpeg(['-i', join(tmp, 'orbit-' + i + '.wav'), '-af', 'volume=' + report.gainDb + 'dB',
          '-c:a', 'pcm_f32le', join(take, 'stems', layer + '.wav')])
      }
    }
    const measured = (await analyze([join(take, 'loop.ogg')], { seconds: 300 })).tracks[0]
    const full = { ...report, render: info, measured, profile: profile ?? null }
    writeFileSync(join(take, 'score.strudel'), code)
    save(join(take, 'score.json'), meta)
    save(join(take, 'report.json'), full)
    review([take], join(take, 'listen.html'))
    checkNew()
    renameSync(take, output)
    return full
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// A calibration exercise that tests the browser, synth, codecs, meters and review page.
export async function doctor() {
  const tmp = mkdtempSync(join(tmpdir(), 'strudel-test-'))
  try {
    const meta = { title: 'Calibration', brief: 'Check audio chain', bars: 2, bpm: 120, layers: ['tone'] }
    const code = 'setcpm(120/4)\nnote("c4 f4").s("sine").adsr(".02:.12:.3:.18").room(.1).orbit(0)'
    const report = await produce({ code, meta }, join(tmp, 'probe'))
    return { ok: report.ok, node: process.version, chrome: report.render.chrome, encoder: report.encoder,
      frames: report.ogg.frames, repeats: report.render.repeats, warnings: report.warnings }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export const help = [
  'strudel-music                    Start the local MCP server on stdio',
  '  setup [codex | claude | --json] Check the runtime and register it (default Codex) or print MCP config',
  '  doctor                         Run a four-second test render',
  '  analyze INPUT... --out profile.json [--seconds 180] [--limit N]',
  '  check SCORE.strudel [--against PREVIOUS.strudel]',
  '  render SCORE.strudel --out NEW_DIR [--stems] [--lufs=-18 | --match TAKE_DIR] [--fx-dir DIR] [--profile profile.json]',
  '  review TAKE_DIR... --out NEW_FILE.html',
  'Each trusted score needs a matching .json brief.',
].join('\n')

export async function cli([command, ...args]) {
  if (command === '--help' || command === '-h') return console.log(help)
  if (command === 'doctor' && !args.length) return console.log(JSON.stringify(await doctor(), null, 2))
  const options = {}
  const fields = { analyze: ['out','seconds','limit'], check: ['against'],
    render: ['out','lufs','match','fx-dir','profile'], review: ['out'] }
  if (!Object.hasOwn(fields, command)) throw Error(help)
  for (const name of fields[command]) options[name] = { type: 'string' }
  if (command === 'render') {
    options.stems = { type: 'boolean' }
    const i = args.indexOf('--lufs')
    if (i !== -1 && /^-\d/.test(args[i + 1])) args.splice(i, 2, '--lufs=' + args[i + 1])
  }
  const { values: v, positionals: files } = parseArgs({ args, options, allowPositionals: true })
  const number = x => x === undefined ? undefined : Number(x)
  if (!files.length || (command !== 'check' && !v.out)) throw Error(help)
  if (command === 'review') return review(files.map(p => resolve(p)), resolve(v.out))
  if (command === 'analyze') {
    if (!v.out.endsWith('.json')) throw Error('Choose a new .json file for the profile')
    const data = await analyze(files.map(p => resolve(p)), { seconds: number(v.seconds), limit: number(v.limit) })
    mkdirSync(dirname(v.out), { recursive: true })
    save(v.out, data)
    return console.log(data.summary.count + ' tracks → ' + v.out)
  }
  if (files.length !== 1) throw Error(help)
  const score = readScore(files[0])
  if (command === 'check') {
    const info = await checkScore(score, v.against && readScore(v.against))
    console.log(score.meta.title + ' · ' + score.meta.bars + ' bars · ' + info.seconds + ' s · ' + info.events + ' events')
    if (info.warning) console.warn(info.warning)
    if (info.changes) console.log(info.changes.join('\n'))
    return
  }
  const gainDb = v.match === undefined ? undefined : json(join(v.match, 'report.json')).gainDb
  if (v.match !== undefined && !Number.isFinite(gainDb)) throw Error('Missing gain in previous report')
  const report = await produce(score, resolve(v.out), {
    stems: v.stems, lufs: number(v.lufs), fxDir: v['fx-dir'] && resolve(v['fx-dir']),
    profile: v.profile && json(v.profile).summary, gainDb,
  })
  console.log(report.ogg.lufs + ' LUFS · ' + report.ogg.truePeakDbtp + ' dBTP · ' + report.ogg.frames + ' frames')
  for (const warning of report.warnings) console.warn(warning)
  if (!report.render.repeats) console.warn('Events change on pass two. The export freezes pass one.')
  console.log(resolve(v.out, 'listen.html'))
}
