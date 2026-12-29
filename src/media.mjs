import { spawnSync } from 'node:child_process'
import { path as encoder } from '@seankit/ffmpeg'
import { path as probe } from '@seankit/ffprobe'

// 300 s of stereo float PCM at 48 kHz takes 110 MiB.
function run(tool, executable, args, input) {
  const result = spawnSync(executable || tool, args, {
    input, maxBuffer: 128 * 1024 ** 2, timeout: 90000, windowsHide: true,
  })
  if (result.error?.code === 'ENOENT')
    throw Error(`Missing ${tool} for ${process.platform}-${process.arch}. Enable npm optional dependencies or add ${tool} to PATH.`)
  if (result.error) throw result.error
  const stderr = result.stderr.toString()
  if (result.status !== 0) throw Error(`${tool} failed: ${stderr.trim().slice(-800) || result.signal}`)
  return { stdout: result.stdout, stderr }
}

export function ffmpeg(args, { input } = {}) {
  return run('ffmpeg', encoder, ['-hide_banner', '-nostats', '-nostdin', '-xerror', '-y', ...args], input)
}

export function ffprobe(args) {
  return JSON.parse(run('ffprobe', probe, ['-v', 'error', '-of', 'json', ...args]).stdout)
}
