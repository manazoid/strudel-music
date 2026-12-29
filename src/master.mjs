import { readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { ffmpeg, ffprobe } from './media.mjs'

const RATE = 48000

function floats(bytes) {
  if (bytes.length % 4) throw Error('Truncated float PCM')
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
}

function writeWav(path, samples) {
  // Avoid blocking on a large stdin pipe with synchronous child processes.
  const input = path + '.f32'
  writeFileSync(input, samples, { flag: 'wx' })
  try {
    ffmpeg(['-f', 'f32le', '-ar', String(RATE), '-ac', '2', '-i', input, '-c:a', 'pcm_s24le', path])
  } finally {
    unlinkSync(input)
  }
}

// Meter the decoded stream. Container durations alone can hide codec delay or padding.
function measure(path, codec, expectedFrames) {
  const name = basename(path)
  const [stream] = ffprobe(['-select_streams', 'a:0', '-show_entries',
    'stream=codec_name,channels,sample_rate,duration_ts', path]).streams
  if (stream?.codec_name !== codec || stream.channels !== 2 || Number(stream.sample_rate) !== RATE)
    throw Error(`${name}: expected stereo ${RATE} Hz ${codec}`)
  // Flush the true-peak resampler's delay on the meter branch only. Otherwise a
  // peak in the last few frames can disappear from FFmpeg's summary.
  const { stdout, stderr } = ffmpeg(['-i', path, '-filter_complex',
    '[0:a:0]asplit[pcm][meter];[meter]apad=pad_len=32,ebur128=peak=true:framelog=verbose,anullsink',
    '-map', '[pcm]', '-f', 'f32le', '-'])
  const pcm = floats(stdout)
  const frames = pcm.length / 2
  if (!Number.isInteger(frames) || (codec !== 'mp3' && stream.duration_ts !== frames))
    throw Error(`${name}: declared ${stream.duration_ts} frames, decoded ${frames}`)
  if (expectedFrames !== undefined && expectedFrames !== frames)
    throw Error(`${name}: decoded ${frames} frames, expected ${expectedFrames} from RAW`)
  if (frames < RATE * 0.4) throw Error(`${name}: EBU R128 needs at least 400 ms`)
  let samplePeak = 0
  for (let i = 0; i < pcm.length; i++) samplePeak = Math.max(samplePeak, Math.abs(pcm[i]))
  if (!Number.isFinite(samplePeak)) throw Error(`${name}: NaN or infinity in audio`)
  if (samplePeak < 0.0001) throw Error(`${name}: silent or below -80 dBFS`)
  const lufs = Number(/^\s*I:\s+([-\d.]+) LUFS/m.exec(stderr)?.[1])
  const truePeakDbtp = Number(/^\s*Peak:\s+([-\d.]+) dBFS/m.exec(stderr)?.[1])
  if (!(lufs > -70) || !Number.isFinite(truePeakDbtp))
    throw Error(`${name}: no measurable integrated loudness or true peak`)
  return { pcm, metrics: { frames, lufs, truePeakDbtp, samplePeak } }
}

function checkSeam(pcm, name, warnings, gain = 1) {
  // Compare each channel's jump to its own 99.9th percentile step within 50 ms of either edge.
  const window = RATE / 20 * 2
  let jump = 0, nearbyStep = 0, unusual = false
  for (const ch of [0, 1]) {
    const steps = new Float32Array(window - 2)
    let k = 0
    for (const start of [0, pcm.length - window]) {
      for (let i = start + ch + 2; i < start + window; i += 2)
        steps[k++] = Math.abs(pcm[i] - pcm[i - 2])
    }
    steps.sort()
    const index = (steps.length - 1) * 0.999
    const lo = Math.floor(index)
    const normal = (steps[lo] + (steps[lo + 1] - steps[lo]) * (index - lo)) * gain
    const delta = Math.abs(pcm[ch] - pcm[pcm.length - 2 + ch]) * gain
    if (delta > Math.max(0.02, 5 * normal))
      throw Error(`${name}: discontinuity at loop seam (step ${delta.toFixed(4)})`)
    if (delta > Math.max(0.008, 2.5 * normal)) unusual = true
    jump = Math.max(jump, delta)
    nearbyStep = Math.max(nearbyStep, normal)
  }
  if (unusual) warnings.push(`${name}: unusually large step at loop seam, listen to seam.wav`)
  const quiet = i => Math.max(Math.abs(pcm[i]), Math.abs(pcm[i + 1])) * gain <= 0.0001
  let first = 0, end = pcm.length
  while (first < end && quiet(first)) first += 2
  while (end > first && quiet(end - 2)) end -= 2
  const gap = (first + pcm.length - end) / 2
  const quietMs = Math.round(gap * 100000 / RATE) / 100
  if (gap >= RATE) throw Error(`${name}: at least one second of silence at loop seam`)
  if (quietMs >= 25) warnings.push(`${name}: ${Math.round(quietMs)} ms of silence at loop seam`)
  return { jump, nearbyStep, quietMs }
}

function gameplay(loop, folder) {
  const files = readdirSync(folder, { withFileTypes: true })
    .filter(f => f.isFile() && !f.name.startsWith('.') && /\.wav$/i.test(f.name))
    .map(f => f.name).sort().slice(0, 5)
  if (!files.length) throw Error(`No WAV effects in ${folder}`)
  const mix = new Float32Array(8 * RATE * 2)
  for (let i = 0; i < mix.length; i++) mix[i] = loop[i % loop.length] * 0.525
  for (const [i, file] of files.entries()) {
    const fx = floats(ffmpeg(['-protocol_whitelist', 'file', '-f', 'wav', '-i', join(folder, file),
      '-t', '1.25', '-ar', String(RATE), '-ac', '1', '-f', 'f32le', '-']).stdout)
    if (!fx.length) throw Error(`Empty WAV effect: ${file}`)
    const start = (0.75 + i * 1.5) * RATE
    const fade = Math.min(fx.length, RATE / 100)
    for (let j = 0; j < fx.length; j++) {
      const level = fade > 1 ? Math.min(1, (fx.length - 1 - j) / (fade - 1)) : 1
      const offset = (start + j) * 2
      mix[offset] += fx[j] * 0.35 * level
      mix[offset + 1] += fx[j] * 0.35 * level
    }
  }
  if (mix.some(x => !(Math.abs(x) < 1))) throw Error('Gameplay mix contains invalid samples or clips')
  return mix
}

export function master(rawPath, outDir, { lufs = -18, fxDir, gainDb } = {}) {
  const fixed = gainDb !== undefined
  if (!Number.isFinite(lufs) || lufs <= -70 || lufs > 0) throw Error('lufs must be above -70 and at most 0')
  if (fixed && !Number.isFinite(gainDb)) throw Error('gainDb must be a finite number')
  const { pcm, metrics: raw } = measure(rawPath, 'pcm_f32le')
  const warnings = []
  if (raw.samplePeak >= 1) {
    // Float sums can exceed unity. Three pinned samples in one channel indicate clipping.
    for (let i = 4; i < pcm.length; i++) {
      if (Math.abs(pcm[i]) === 1 && Math.abs(pcm[i - 2]) === 1 && Math.abs(pcm[i - 4]) === 1)
        throw Error('RAW: clipped at full scale for consecutive samples')
    }
    warnings.push('RAW float mix reaches full scale. Check the mix for overload.')
  }
  const wav = join(outDir, 'master.wav'), vorbis = join(outDir, 'loop.ogg'), preview = join(outDir, 'preview.mp3')
  // Leave 0.1 dB for the precision of FFmpeg's summary.
  if (!fixed) gainDb = Math.min(lufs - raw.lufs, -2.1 - raw.truePeakDbtp)
  for (let attempt = 0; ; attempt++) {
    const gain = 10 ** (gainDb / 20)
    if (raw.samplePeak * gain >= 1) throw Error('Insufficient headroom: gain would clip the master')
    const seamWarnings = []
    raw.seam = checkSeam(pcm, 'RAW', seamWarnings, gain)
    ffmpeg(['-i', rawPath, '-af', `volume=${gainDb}dB`, '-c:a', 'pcm_s24le', wav])
    const mix = measure(wav, 'pcm_s24le', raw.frames).metrics
    ffmpeg(['-i', wav, '-c:a', 'libvorbis', '-q:a', '6', '-page_duration', '200000', vorbis,
      '-c:a', 'libmp3lame', '-b:a', '192k', preview])
    const mp3 = measure(preview, 'mp3', raw.frames).metrics
    const { pcm: loop, metrics: ogg } = measure(vorbis, 'vorbis', raw.frames)
    const excess = Math.max(mix.truePeakDbtp + 2.1, ogg.truePeakDbtp + 1.1, mp3.truePeakDbtp + 1.1)
    if (excess > 0) {
      if (fixed || attempt) throw Error('Insufficient true peak headroom after encoding')
      gainDb -= excess + 0.5
      warnings.push('Reduced common gain to preserve headroom after lossy encoding')
      continue
    }
    warnings.push(...seamWarnings)
    if (Math.abs(mix.lufs - lufs) > 0.3) warnings.push(fixed
      ? 'Fixed gain preserved. Loudness differs from the target.'
      : 'Target loudness missed. Check available peak headroom and mix dynamics.')
    if (Math.abs(ogg.lufs - mix.lufs) > 1) throw Error('Vorbis loudness differs from master by more than 1 LU')
    ogg.seam = checkSeam(loop, 'OGG', warnings)
    const half = Math.min(2 * RATE * 2, loop.length)
    const seam = new Float32Array(half * 2)
    seam.set(loop.subarray(-half))
    seam.set(loop.subarray(0, half), half)
    writeWav(join(outDir, 'seam.wav'), seam)
    if (fxDir) writeWav(join(outDir, 'gameplay.wav'), gameplay(loop, fxDir))
    return { ok: true, gainDb, targetLufs: lufs, sampleRate: RATE, warnings, errors: [],
      raw, master: mix, ogg, mp3, encoder: 'ffmpeg/libvorbis' }
  }
}
