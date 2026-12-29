import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'

export function review(dirs, file) {
  if (!file.endsWith('.html')) throw Error('Use an .html file for review')
  const takes = dirs.map(dir => {
    const read = name => readFileSync(join(dir, name), 'utf8')
    const meta = JSON.parse(read('score.json'))
    const report = JSON.parse(read('report.json'))
    if (!report.ok) throw Error('Cannot review failed take ' + dir)
    const path = relative(dirname(file), dir).split(sep).map(encodeURIComponent).join('/')
    return {
      path: path ? path + '/' : '', label: basename(dir), meta, report, code: read('score.strudel'),
      gameplay: existsSync(join(dir, 'gameplay.wav')), stems: existsSync(join(dir, 'stems')),
    }
  })
  const template = readFileSync(new URL('listen.html', import.meta.url), 'utf8')
  const data = JSON.stringify(takes).replaceAll('<', '\\u003c')
  writeFileSync(file, template.replace('/*TAKES*/', () => data), { flag: 'wx' })
}
