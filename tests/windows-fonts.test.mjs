import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { temporaryDirectory } from './helpers.mjs'
import { windowsFontEntries } from '../server/windows-fonts.mjs'

// Only the SFNT headers and names are needed. The collection uses absolute offsets.
function face(offset, label, family) {
  const strings = [
    [0x804, 1, label],
    [0x409, 1, family + ' Regular'],
    [0x409, 16, family],
    [0x409, 17, 'Regular'],
  ]
  const header = Buffer.alloc(28)
  header.writeUInt32BE(0x00010000)
  header.writeUInt16BE(1, 4)
  header.write('name', 12)
  header.writeUInt32BE(offset + 28, 20)
  const names = Buffer.alloc(6 + 12 * strings.length)
  names.writeUInt16BE(strings.length, 2)
  names.writeUInt16BE(names.length, 4)
  const data = []
  let size = 0
  for (const [i, [language, id, text]] of strings.entries()) {
    const bytes = Buffer.from(text, 'utf16le').swap16()
    const pos = 6 + i * 12
    for (const [j, n] of [3, 1, language, id, bytes.length, size].entries())
      names.writeUInt16BE(n, pos + j * 2)
    data.push(bytes)
    size += bytes.length
  }
  header.writeUInt32BE(names.length + size, 24)
  return Buffer.concat([header, names, ...data])
}

test('系统枚举不可用时，目录扫描兼容独立字体、字体集合与缺失或损坏的文件', async (t) => {
  const dir = await temporaryDirectory(t)
  const collection = Buffer.alloc(20)
  collection.write('ttcf')
  collection.writeUInt32BE(0x10000, 4)
  collection.writeUInt32BE(2, 8)
  const first = face(20, '猫体', 'Cat')
  collection.writeUInt32BE(20, 12)
  collection.writeUInt32BE(20 + first.length, 16)
  const second = face(20 + first.length, '圆体', 'Round')
  await writeFile(path.join(dir, '样本.TTC'), Buffer.concat([collection, first, second]))
  await writeFile(path.join(dir, 'solo.otf'), face(0, '茶体', 'Tea'))
  await writeFile(path.join(dir, 'broken.ttf'), first.subarray(0, 20))
  const entries = await windowsFontEntries([path.join(dir, 'missing'), dir])
  assert.deepEqual(entries.map((e) => [e.family, e.label, e.style, path.basename(e.file)]).sort(), [
    ['Cat', '猫体', 'Regular', '样本.TTC'],
    ['Round', '圆体', 'Regular', '样本.TTC'],
    ['Tea', '茶体', 'Regular', 'solo.otf'],
  ])
})
