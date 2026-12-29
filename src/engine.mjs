// Runs in a fresh Chrome page, never in the Node process.
import * as core from '@strudel/core'
import * as mini from '@strudel/mini'
import { transpiler } from '@strudel/transpiler'
import {
  getFrequencyFromValue, getSound, getSuperdoughAudioController, initAudio, registerSynthSounds, setAudioContext,
  setLogger, webaudioOutput,
} from '@strudel/webaudio'

const rate = 48000
const tail = 10 * rate

function events(pattern, bars, cps, layers, offset = 0) {
  const result = []
  const perBar = layers.map(() => Array(bars).fill(0))
  const sounds = new Set()

  for (let bar = 0; bar < bars; bar++) {
    for (const hap of pattern.queryArc(bar + offset, bar + offset + 1, { _cps: cps })) {
      if (!hap.hasOnset()) continue
      hap.ensureObjectValue()
      const v = hap.value
      const { orbit, s = 'triangle' } = v
      const fail = msg => { throw Error(`Bar ${bar + 1}: ${msg}`) }
      if (!Number.isInteger(orbit) || orbit < 0 || orbit >= layers.length)
        fail(`each part needs .orbit(0..${layers.length - 1}), got ${orbit}`)
      if (typeof s !== 'string' || !getSound(s) || v.bank || v.source || v.ir || s === 'bus')
        fail(`use a built-in synth, got ${s}`)
      if (v.noise > 0) fail('use a separate s("pink") layer instead of .noise() with SuperDough 1.4')
      if (v.note != null || v.freq != null) {
        const frequency = getFrequencyFromValue(v)
        if (!(frequency > 0 && frequency < rate / 2)) fail('invalid oscillator frequency')
      }
      if (v.channels != null || v.bus != null || v.duckorbit != null || v.cps != null || v.cpm != null)
        fail('use independent orbits and one fixed tempo')
      if (Object.values(v).some(x => typeof x === 'number' && !Number.isFinite(x)))
        fail('non-finite pattern value')
      if (result.length >= 20000) fail('too many events for an offline take')
      // SuperDough channels start at one. Give every orbit its own stereo pair.
      hap.value = { ...v, channels: [orbit * 2 + 1, orbit * 2 + 2] }
      sounds.add(s)
      perBar[orbit][bar]++
      result.push(hap)
    }
  }
  for (const [i, counts] of perBar.entries()) {
    if (!offset && !counts.some(Boolean)) throw Error(`No events for orbit ${i} (${layers[i]})`)
  }
  result.sort((a, b) => a.whole.begin - b.whole.begin)
  return { result, perBar, sounds: [...sounds] }
}

async function prepareRooms() {
  // SuperDough builds each room impulse in another asynchronous offline context.
  // Starting our clock before those convolvers are ready loses the first reflections.
  const rooms = Object.values(getSuperdoughAudioController().nodes)
    .map(orbit => orbit.reverbNode).filter(Boolean)
  const until = performance.now() + 10000
  while (rooms.some(room => !room.buffer)) {
    if (performance.now() > until) throw Error('Timed out preparing reverb')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function synthesize(result, cps, layerCount, frames) {
  const ctx = new OfflineAudioContext(layerCount * 2, frames + tail, rate)
  setAudioContext(ctx)
  setLogger(msg => { if (/error:/i.test(msg)) throw Error(msg) })
  await initAudio({ maxPolyphony: result.length + 1 })
  // Schedule a small rolling window. Otherwise Chrome processes every future
  // oscillator and filter even at the beginning of a long arrangement.
  let audio, cursor = 0
  for (let until = 3; cursor < result.length; until += 3) {
    while (cursor < result.length) {
      const hap = result[cursor]
      const seconds = Number(hap.whole.begin) / cps
      if (seconds >= until) break
      await webaudioOutput(hap, seconds, cps)
      cursor++
    }
    await prepareRooms()
    const pause = cursor < result.length ? ctx.suspend(until - 0.1) : null
    if (audio) await ctx.resume()
    else audio = ctx.startRendering()
    if (pause) await pause
  }
  return audio
}

export async function play({ code, meta, check }) {
  // Seed the impulse responses and noise buffers as well as score-side choices.
  let state = meta.seed ?? 1729
  Math.random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296)
  const { bpm, bars, beatsPerBar = 4, layers } = meta
  const cps = bpm / (60 * beatsPerBar)
  const frames = Math.round(bars / cps * rate)
  const tempos = []
  await core.evalScope(core, mini, { setcpm: value => tempos.push(value) })
  registerSynthSounds()
  const { pattern } = await core.evaluate(code, transpiler)
  if (tempos.length !== 1 || tempos[0] !== bpm / beatsPerBar)
    throw Error(`Expected one setcpm(${bpm}/${beatsPerBar})`)
  if (!core.isPattern(pattern)) throw Error('End the score with one pattern, e.g. stack(...)')
  const { result, perBar, sounds } = events(pattern, bars, cps, layers)
  const second = events(pattern, bars, cps, layers, bars).result
  const repeats = result.length === second.length && result.every((hap, i) =>
    hap.whole.begin.add(bars).equals(second[i].whole.begin) &&
    hap.duration.equals(second[i].duration) &&
    JSON.stringify(hap.value) === JSON.stringify(second[i].value))
  const info = { rate, frames, events: result.length, sounds, perBar, repeats }
  if (check) {
    // Keep exact score events in memory for comparing revisions, not in the audio report.
    const parts = layers.map(() => Array.from({ length: bars }, () => []))
    for (const hap of result) {
      const { orbit, channels, ...event } = hap.value
      parts[orbit][Math.floor(hap.whole.begin)].push([
        hap.whole.begin.toFraction(), hap.duration.toFraction(), Object.entries(event).sort(([a],[b]) => a.localeCompare(b)),
      ])
    }
    return { ...info, parts }
  }

  const audio = await synthesize(result, cps, layers.length, frames)
  const channels = []
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const data = audio.getChannelData(c)
    // Fold releases, delays and reverb from the end back onto the downbeat.
    // This also works for a short loop whose tail spans several turns.
    for (let i = frames; i < data.length; i++) {
      if (i > data.length - 0.05 * rate && Math.abs(data[i]) > 0.0001)
        throw Error(`Orbit ${c >> 1} still ringing after 10s. Shorten its release or feedback.`)
      data[i % frames] += data[i]
    }
    channels.push(data.subarray(0, frames))
  }
  const mix = new Float32Array(frames * 2)
  info.peak = []
  for (let j = 0; j < channels.length; j += 2) {
    let peak = 0
    const l = channels[j], r = channels[j + 1]
    for (let i = 0; i < frames; i++) {
      peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]))
      mix[i * 2] += l[i]
      mix[i * 2 + 1] += r[i]
    }
    if (!Number.isFinite(peak) || peak < 1e-7) throw Error(`Invalid or silent orbit ${j / 2}`)
    info.peak.push(peak)
  }
  // Transfer bounded chunks. No server, file access or browser downloads.
  window.readPCM = async (orbit, start, count) => {
    const end = Math.min(start + count, frames)
    let pcm
    if (orbit < 0) pcm = mix.subarray(start * 2, end * 2)
    else {
      pcm = new Float32Array((end - start) * 2)
      const l = channels[orbit * 2], r = channels[orbit * 2 + 1]
      for (let i = start; i < end; i++) {
        pcm[2 * (i - start)] = l[i]
        pcm[2 * (i - start) + 1] = r[i]
      }
    }
    const reader = new FileReader()
    const done = new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result.split(',')[1])
      reader.onerror = () => reject(reader.error)
    })
    reader.readAsDataURL(new Blob([pcm]))
    return done
  }
  return info
}
