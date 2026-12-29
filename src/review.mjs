import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { validate } from './render.mjs'
import { ffprobe } from './media.mjs'

const stat = path => lstatSync(path, { throwIfNoEntry: false })

// Check the files on disk even when an older export has a successful report.
export function readTakeFile(dir, name) {
  const file = join(dir, name)
  const info = stat(file)
  if (!info?.isFile() || !info.size || info.size > 2 ** 20) throw Error('Invalid take file: ' + file)
  return readFileSync(file, 'utf8')
}

export function checkPlayback(dir, meta, report) {
  validate(meta)
  const bars = report?.render?.perBar
  const cps = meta.bpm / (60 * (meta.beatsPerBar ?? 4))
  const frames = Math.round(meta.bars / cps * 48000)
  if (!report?.ok || report.sampleRate !== 48000 || report.ogg?.frames !== frames ||
      !Array.isArray(report.warnings) || !Number.isFinite(report.ogg.lufs) ||
      !Number.isFinite(report.ogg.truePeakDbtp) || typeof report.render?.repeats !== 'boolean' ||
      !Array.isArray(bars) || bars.length !== meta.layers.length ||
      bars.some(counts => !Array.isArray(counts) || counts.length !== meta.bars ||
        counts.some(n => !Number.isInteger(n) || n < 0)))
    throw Error('The score and render report do not match in ' + dir)
  const audio = (name, codec, expected = frames) => {
    const file = join(dir, name)
    const info = stat(file)
    const bytes = codec === 'pcm_s24le' ? 6 : codec === 'pcm_f32le' ? 8 : 0
    if (!info?.isFile() || info.size < expected * bytes + 44)
      throw Error('Missing or incomplete audio: ' + file)
    const [stream] = ffprobe(['-protocol_whitelist', 'file', '-f', name.split('.').at(-1),
      '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,channels,sample_rate,duration', file]).streams
    // Older ffprobe versions include encoder padding in the MP3 duration.
    const tolerance = codec === 'mp3' ? .05 : 1 / 48000
    if (stream?.codec_name !== codec || stream.channels !== 2 || Number(stream.sample_rate) !== 48000 ||
        !(Math.abs(Number(stream.duration) - expected / 48000) <= tolerance))
      throw Error('Audio format or duration does not match the report: ' + file)
  }
  audio('master.wav', 'pcm_s24le')
  audio('loop.ogg', 'vorbis')
  audio('seam.wav', 'pcm_s24le', Math.min(192000, frames * 2))
  audio('preview.mp3', 'mp3')
  const gameplay = stat(join(dir, 'gameplay.wav'))
  if (gameplay) audio('gameplay.wav', 'pcm_s24le', 384000)
  const stems = stat(join(dir, 'stems'))
  if (stems) {
    if (!stems.isDirectory()) throw Error('Invalid stems folder in ' + dir)
    for (const layer of meta.layers) audio(join('stems', layer + '.wav'), 'pcm_f32le')
  }
  return { gameplay: !!gameplay, stems: !!stems }
}

export function review(dirs, file) {
  if (!file.endsWith('.html')) throw Error('Use an .html file for review')
  const takes = dirs.map(dir => {
    const meta = JSON.parse(readTakeFile(dir, 'score.json'))
    const report = JSON.parse(readTakeFile(dir, 'report.json'))
    const paths = checkPlayback(dir, meta, report)
    const path = relative(dirname(file), dir).split(sep).map(encodeURIComponent).join('/')
    return {
      path: path ? path + '/' : '', label: basename(dir), meta, report,
      code: readTakeFile(dir, 'score.strudel'), ...paths,
    }
  })
  const template = readFileSync(new URL('listen.html', import.meta.url), 'utf8')
  const data = JSON.stringify(takes).replaceAll('<', '\\u003c')
  writeFileSync(file, template.replace('/*TAKES*/', () => data), { flag: 'wx' })
}
