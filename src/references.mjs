import { createWriteStream, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import FFT from 'fft.js'
import yauzl from 'yauzl'
import { ffmpeg, ffprobe } from './media.mjs'

const audio = new Set(['.mp3', '.flac', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.aiff', '.aif', '.webm'])
const maxBytes = 512 * 1024 ** 2, maxTracks = 128
const rate = 24000, windowSize = 1024, hop = 240 // 100 spectral frames per second
// Reject playlists and remote protocols even for mislabeled files.
const inputOptions = ['-protocol_whitelist', 'file', '-format_whitelist',
  'mp3,flac,wav,aiff,ogg,mov,mp4,m4a,3gp,3g2,mj2,aac,matroska,webm']

function localPath(input) {
  if (typeof input !== 'string' || !isAbsolute(input) || /^[/\\]{2}/.test(input) ||
      (process.platform === 'win32' && !/^[a-z]:[/\\]/i.test(input)))
    throw Error('Expected an absolute local path')
  let path = resolve(input)
  // Use the physical macOS temp roots without traversing their system aliases.
  if (process.platform === 'darwin' && /^\/(tmp|var)(\/|$)/.test(path)) path = '/private' + path
  let { root } = parse(path)
  for (const part of path.slice(root.length).split(sep)) {
    root = join(root, part)
    if (lstatSync(root).isSymbolicLink()) throw Error(`Symbolic links are not supported: ${root}`)
  }
  return path
}

function* files(dir) {
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('._') || name === '__MACOSX') continue
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) yield* files(path)
    else if (stat.isFile()) yield path
  }
}

async function* archiveMembers(path, label) {
  const dir = mkdtempSync(join(tmpdir(), 'strudel-refs-'))
  const local = join(dir, 'input')
  try {
    // A member name is only a display label. Never use it to construct a path.
    const zip = await yauzl.openPromise(path, { decodeStrings: false })
    for await (const entry of zip.eachEntry()) {
      const name = yauzl.getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, false)
      const type = (entry.externalFileAttributes >>> 16) & 0o170000
      if ((type && type !== 0o100000) || name.endsWith('/') || name.split('/').includes('__MACOSX') ||
          basename(name).startsWith('._') || !audio.has(extname(name).toLowerCase())) continue
      const source = `${label}!${name}`
      if (entry.isEncrypted() || entry.uncompressedSize > maxBytes)
        throw Error(`${source} exceeds 512 MiB or is encrypted`)
      if (![0, 8].includes(entry.compressionMethod)) throw Error(`Unsupported ZIP compression: ${source}`)
      // yauzl checks the uncompressed size during inflation. Check the CRC as we stream.
      const stream = await zip.openReadStreamPromise(entry)
      let crc = 0
      stream.on('data', chunk => { crc = crc32(chunk, crc) })
      await pipeline(stream, createWriteStream(local, { mode: 0o600 }))
      if (crc !== entry.crc32) throw Error(`CRC mismatch: ${source}`)
      yield [local, source]
    }
  } catch (error) {
    throw Error(`Cannot read ZIP ${label}: ${error.message}`, { cause: error })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function* sources(inputs) {
  for (const input of inputs) {
    const root = localPath(input)
    const directory = lstatSync(root).isDirectory()
    let found = false
    for (const path of directory ? files(root) : [root]) {
      const stat = lstatSync(path)
      if (!stat.isFile()) throw Error(`Expected a regular file: ${path}`)
      const label = directory ? relative(root, path) : basename(path)
      const ext = extname(path).toLowerCase()
      if (audio.has(ext)) {
        if (stat.size > maxBytes) throw Error(`${label} exceeds 512 MiB`)
        found = true
        yield [path, label]
      } else if (ext === '.zip') {
        for await (const member of archiveMembers(path, label)) {
          found = true
          yield member
        }
      }
    }
    if (!found) throw Error(`No supported audio found in ${input}`)
  }
}

// Preserve the original report's ties-to-even rounding. Exact binary ties at
// two decimal places can only occur at multiples of 1/8.
function nearestEven(value) {
  const n = Math.round(value)
  return n - value === 0.5 && n % 2 ? n - 1 : n
}
const round = value => Number.isInteger(value * 8) ? nearestEven(value * 100) / 100 : Number(value.toFixed(2))

function decode(path, seconds) {
  const info = ffprobe([...inputOptions, '-select_streams', 'a:0', '-show_entries', 'stream=duration:format=duration', path])
  if (!info.streams?.length) throw Error('No audio stream')
  const duration = Number(info.streams[0].duration || info.format?.duration)
  // Measure EBU R128 on the original channel layout before making a mono mix for the FFT.
  const { stdout, stderr } = ffmpeg([...inputOptions, '-t', String(seconds), '-i', path,
    '-map', '0:a:0', '-t', String(seconds), '-af', 'ebur128=framelog=verbose',
    '-ac', '1', '-ar', String(rate), '-f', 'f32le', '-'])
  const samples = new Float32Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 4)
  if (samples.length < windowSize || !samples.every(Number.isFinite)) throw Error('Audio too short or invalid')
  const log = stderr.split('Summary:').at(-1)
  const loudness = Number(log.match(/I:\s+(-?[\d.]+) LUFS/)?.[1])
  const spread = Number(log.match(/LRA:\s+([\d.]+) LU/)?.[1])
  if (!Number.isFinite(loudness) || !Number.isFinite(spread)) throw Error('Cannot read FFmpeg ebur128 summary')
  const length = samples.length / rate
  return {
    duration_s: Number.isFinite(duration) && duration > 0 ? round(duration) : null,
    analyzed_s: round(length),
    lufs: loudness > -70 ? loudness : null,
    lra_lu: length >= 3 && loudness > -70 ? spread : null,
    ...texture(samples),
  }
}

const mean = data => data.reduce((sum, value) => sum + value, 0) / data.length

function percentile(sorted, fraction) {
  const index = (sorted.length - 1) * fraction
  const a = sorted[Math.floor(index)], b = sorted[Math.ceil(index)]
  const t = index % 1
  return t < 0.5 ? a + (b - a) * t : b - (b - a) * (1 - t)
}

function rhythm(flux, length) {
  const pulse = { bpm: null, alternate_bpm: null, strength: null }
  const envelope = flux.map((x, i) => ((flux[i - 1] ?? 0) + 2 * x + (flux[i + 1] ?? 0)) / 4)
  const baseline = percentile(envelope.slice().sort(), 0.5)
  const average = mean(envelope)
  const deviation = Math.sqrt(mean(envelope.map(value => (value - average) ** 2)))
  const cutoff = Math.max(1e-4, baseline * 1.6, baseline + deviation * 0.5)
  let count = 0, previous = -8
  for (let i = 1; i < envelope.length - 1; i++) {
    const value = envelope[i]
    if (i - previous >= 8 && value > cutoff && value > envelope[i - 1] && value >= envelope[i + 1]) {
      count++
      previous = i // Suppress repeated detections within 80 ms.
    }
  }
  if (length >= 8 && count >= 8) {
    const x = envelope.map(value => Math.max(0, value - baseline))
    const offset = mean(x)
    for (let i = 0; i < x.length; i++) x[i] -= offset
    const energy = x.reduce((sum, value) => sum + value * value, 0)
    // Refine autocorrelation peaks to fractions of a hop within 60–180 BPM.
    const scores = []
    for (let lag = 32; lag <= 101; lag++) {
      let sum = 0
      for (let i = lag; i < x.length; i++) sum += x[i] * x[i - lag]
      scores[lag] = sum / energy
    }
    const candidates = []
    for (let lag = 33; lag <= 100; lag++) {
      const left = scores[lag - 1], peak = scores[lag], right = scores[lag + 1]
      if (left < peak && peak >= right) {
        const period = lag + 0.5 * (left - right) / (left - 2 * peak + right)
        const bpm = nearestEven(6000 / period)
        if (bpm >= 60 && bpm <= 180) candidates.push({ peak, bpm })
      }
    }
    candidates.sort((a, b) => b.peak - a.peak || b.bpm - a.bpm)
    if (candidates.length) {
      const { peak, bpm } = candidates[0]
      pulse.strength = round(Math.max(0, peak))
      if (peak >= 0.25) {
        pulse.bpm = bpm
        pulse.alternate_bpm = candidates.find(c => c.peak >= Math.max(0.25, 0.7 * peak) &&
          Math.abs(c.bpm - bpm) > 0.05 * bpm)?.bpm ?? null
      }
    }
  }
  return { onsets_per_s: round(count / length), pulse }
}

const fft = new FFT(windowSize)
const taper = Float64Array.from({ length: windowSize }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (windowSize - 1)))

function texture(samples) {
  const frame = new Float64Array(windowSize), spectrum = new Float64Array(2 * windowSize)
  const last = new Float64Array(windowSize / 2 + 1)
  const flux = new Float64Array(1 + Math.floor((samples.length - windowSize) / hop))
  const power = [0, 0, 0]
  let magnitude = 0, weighted = 0
  for (let i = 0; i < flux.length; i++) {
    for (let j = 0; j < windowSize; j++) frame[j] = samples[i * hop + j] * taper[j]
    fft.realTransform(spectrum, frame)
    let change = 0
    for (let k = 0; k < last.length; k++) {
      const hz = k * rate / windowSize
      const energy = spectrum[2 * k] ** 2 + spectrum[2 * k + 1] ** 2
      const amplitude = Math.sqrt(energy)
      magnitude += amplitude
      weighted += amplitude * hz
      power[hz < 250 ? 0 : hz < 2000 ? 1 : 2] += energy
      const compressed = Math.log1p(amplitude)
      change += Math.max(0, compressed - last[k])
      last[k] = compressed
    }
    flux[i] = i ? change / last.length : 0
  }
  const total = power[0] + power[1] + power[2]
  const [low_pct, mid_pct, high_pct] = power.map(value => total ? round(100 * value / total) : null)
  return {
    ...rhythm(flux, samples.length / rate),
    centroid_hz: total ? nearestEven(weighted / magnitude) : null,
    low_pct, mid_pct, high_pct,
  }
}

function summarize(tracks) {
  const quartiles = {}
  let pulse_count = 0
  for (const key of ['duration_s', 'lufs', 'lra_lu', 'centroid_hz', 'low_pct', 'mid_pct', 'high_pct', 'onsets_per_s', 'pulse_bpm']) {
    const data = tracks.map(track => key === 'pulse_bpm' ? track.pulse.bpm : track[key])
      .filter(value => value !== null).sort((a, b) => a - b)
    if (key === 'pulse_bpm') pulse_count = data.length
    quartiles[key] = data.length ? [0.25, 0.5, 0.75].map(p => nearestEven(percentile(data, p) * 100) / 100) : null
  }
  const ambiguous_count = tracks.filter(t => t.pulse.alternate_bpm !== null).length
  return { count: tracks.length, pulse_count, ambiguous_count, quartiles }
}

export async function analyze(inputs, { seconds = 180, limit } = {}) {
  if (!Array.isArray(inputs) || !inputs.length) throw Error('No inputs')
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300 ||
      (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > maxTracks)))
    throw Error('seconds must be 1–300 and limit must be 1–128')
  const tracks = []
  for await (const [path, source] of sources(inputs)) {
    if (tracks.length >= maxTracks) throw Error(`Over ${maxTracks} tracks. Select fewer inputs or use limit`)
    try {
      tracks.push({ source, ...decode(path, seconds) })
    } catch (error) {
      throw Error(`${source}: ${error.message}`, { cause: error })
    }
    if (tracks.length === limit) break
  }
  return { schema: 1, summary: summarize(tracks), tracks }
}
