import { open, readdir } from 'node:fs/promises'
import path from 'node:path'

const utf16 = new TextDecoder('utf-16be')
const supported = /\.(?:ttf|otf|ttc|otc)$/iu

// Read only the SFNT directory and its name table. Glyph data in a CJK collection
// can be hundreds of megabytes; a catalog lookup should not load it into memory.
async function read(handle, offset, length) {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, offset)
  if (bytesRead !== length) throw new RangeError('Incomplete font table')
  return buffer
}

async function faceNames(handle, offset) {
  const header = await read(handle, offset, 12)
  const count = header.readUInt16BE(4)
  if (!count || count > 256) return
  const directory = await read(handle, offset + 12, count * 16)
  for (let i = 0; i < directory.length; i += 16) {
    if (directory.toString('ascii', i, i + 4) !== 'name') continue
    const length = directory.readUInt32BE(i + 12)
    if (length < 6 || length > 512 * 1024) return
    const table = await read(handle, directory.readUInt32BE(i + 8), length)
    const names = new Map()
    const end = 6 + table.readUInt16BE(2) * 12
    const strings = table.readUInt16BE(4)
    if (end > strings || strings > table.length) return
    for (let n = 6; n < end; n += 12) {
      const platform = table.readUInt16BE(n)
      const language = table.readUInt16BE(n + 4)
      const id = table.readUInt16BE(n + 6)
      if (platform !== 0 && platform !== 3) continue
      if (![1, 2, 16, 17].includes(id)) continue
      const start = strings + table.readUInt16BE(n + 10)
      const size = table.readUInt16BE(n + 8)
      if (!size || size % 2 || size > 1024 || start + size > table.length) continue
      const value = utf16.decode(table.subarray(start, start + size)).trim()
      if (!value || /[\p{Cc}\uFFFD]/u.test(value)) continue
      const variants = names.get(language) ?? {}
      variants[id] = value
      names.set(language, variants)
    }
    // Prefer typographic families, then legacy names; keep the en-US family as the stable ID.
    const primary = [names.get(0x409), names.get(0), ...names.values()].find(
      (v) => v?.[16] || v?.[1],
    )
    const chinese = names.get(0x804)
    if (primary)
      return {
        family: primary[16] || primary[1],
        label: chinese?.[16] || chinese?.[1],
        style: primary[17] || primary[2],
      }
  }
}

async function fontFile(file) {
  const handle = await open(file, 'r')
  try {
    const header = await read(handle, 0, 12)
    let offsets = [0]
    if (header.toString('ascii', 0, 4) === 'ttcf') {
      const count = header.readUInt32BE(8)
      if (count > 128) return []
      const index = await read(handle, 12, count * 4)
      offsets = Array.from({ length: count }, (_, i) => index.readUInt32BE(i * 4))
    }
    const entries = []
    for (const offset of offsets) {
      const face = await faceNames(handle, offset).catch(() => undefined)
      if (face?.family) entries.push({ ...face, file })
    }
    return entries
  } finally {
    await handle.close()
  }
}

export async function windowsFontEntries(
  directories = [
    process.env.SystemRoot && path.join(process.env.SystemRoot, 'Fonts'),
    process.env.LOCALAPPDATA &&
      path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'),
  ],
) {
  const entries = []
  for (const directory of directories) {
    if (!directory || !path.isAbsolute(directory)) continue
    const children = await readdir(directory, { withFileTypes: true }).catch(() => [])
    for (const child of children) {
      if (!child.isFile() || !supported.test(child.name)) continue
      const file = path.join(directory, child.name)
      // An invalid or uninstalled face must not hide other fonts.
      entries.push(...(await fontFile(file).catch(() => [])))
    }
  }
  return entries
}
