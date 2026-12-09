// Rewrite only graphic-control delays; do not decode/re-quantize indexed pixels.
export function retimeGif(input, delays) {
  const bytes = Buffer.from(input)
  const invalid = () => {
    throw Object.assign(new Error('GIF 帧结构或时长无效。'), { status: 400 })
  }
  if (!['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) || bytes.length < 14) invalid()
  const paletteSize = (flags) => (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0)
  let i = 13 + paletteSize(bytes[10]),
    frame = 0,
    delayAt = null,
    cursor = 0
  const parts = []
  function skipBlocks() {
    while (i < bytes.length) {
      const length = bytes[i++]
      if (!length) return
      i += length
    }
    invalid()
  }
  while (i < bytes.length) {
    const start = i,
      kind = bytes[i++]
    if (kind === 0x3b) {
      if (frame !== delays.length) invalid()
      return parts.length ? Buffer.concat([...parts, bytes.subarray(cursor)]) : bytes
    }
    if (kind === 0x21) {
      const label = bytes[i++]
      if (label === 0xf9) {
        if (bytes[i] !== 4 || bytes[i + 5] !== 0) invalid()
        delayAt = i + 2
      } else if (label === 0x01) delayAt = null // Plain Text consumes a pending control block.
      skipBlocks()
      continue
    }
    if (kind !== 0x2c || i + 9 > bytes.length) invalid()
    const ticks = delays[frame++] / 10
    if (!Number.isInteger(ticks) || ticks < 1 || ticks > 65535) invalid()
    if (delayAt !== null) bytes.writeUInt16LE(ticks, delayAt)
    else {
      bytes.write('GIF89a', 0, 'ascii')
      parts.push(
        bytes.subarray(cursor, start),
        Buffer.from([0x21, 0xf9, 4, 0, ticks & 255, ticks >> 8, 0, 0]),
      )
      cursor = start
    }
    delayAt = null
    i += 9 + paletteSize(bytes[i + 8]) + 1 // Image descriptor, local palette, initial code size.
    skipBlocks()
  }
  invalid()
}
