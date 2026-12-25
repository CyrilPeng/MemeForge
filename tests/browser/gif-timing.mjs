import assert from 'node:assert/strict'
import { received, route } from './workspace-cases.mjs'

const input = '.gif-frame-editor input[type=number]'
const control = '.gif-playback-bar button'

export async function gifTiming(fx) {
  const { a } = fx
  const original = a.stickers['03'].gif
  const endpoint = route(a, '/stickers/03/gif-frames')
  const page = await fx.tab(a, true)
  await page.click('.sticker-preview[aria-label^="03 "]')
  await page.click('.detail-meta button', 'GIF 动图')
  assert.ok(!fx.events.some((event) => event.route.endsWith('/frames')))
  await page.cmd('Network.setBlockedURLs', { urls: ['*/frames?frame=4'] })
  await page.click('.gif-review summary')
  await page.wait(
    '初始一轮 1.20 秒，手动播放',
    () =>
      document.querySelector('.gif-playback-bar')?.textContent.includes('一轮 1.20 秒') &&
      !document.querySelector('.gif-playback, .gif-frame-editor > .primary'),
  )
  await page.click(control, '播放预览')
  await page.wait('缺帧时终止预览，提示具体帧号', () =>
    document.querySelector('.gif-review [role=alert]')?.textContent.includes('第 4 帧加载失败'),
  )
  await page.cmd('Network.setBlockedURLs', { urls: [] })
  await page.evaluate((selector) => document.querySelector(selector).focus(), control)
  await page.key('Enter')
  await page.wait('键盘重新播放恢复缺帧', () =>
    document.querySelector('.gif-playback figcaption')?.textContent.includes('第 4 / 8 帧'),
  )
  await page.key('Enter')
  await page.wait('键盘停止后回到逐帧检查', () => !!document.querySelector('.gif-neighbors'))
  await page.type(input, '155')
  await page.wait(
    '非 10 毫秒倍数时禁用播放和保存',
    () =>
      document.querySelector('.gif-playback-bar button').disabled &&
      document.querySelector('.gif-frame-editor > .primary')?.disabled,
  )
  await page.click(control, '重置时长')
  await page.type(input, '170')
  for (const [label, delay] of [
    ['1.5×', 110],
    ['0.75×', 230],
    ['原速', 170],
    ['0.5×', 340],
  ]) {
    await page.click('.gif-speed button', label)
    await page.wait(
      '每个倍速都按手动值计算 ' + label,
      (s, value) => document.querySelector(s).valueAsNumber === value,
      input,
      delay,
    )
  }
  await page.evaluate(async (url) => {
    const image = await (await fetch(url)).blob()
    const files = new DataTransfer()
    files.items.add(new File([image], '替换.png', { type: 'image/png' }))
    const upload = document.querySelector('.gif-frame-editor input[type=file]')
    upload.files = files.files
    upload.dispatchEvent(new Event('change', { bubbles: true }))
  }, a.stickers['01'].png.url)
  await page.wait('本地替换待保存', () => !!document.querySelector('.gif-comparison'))
  await page.click(control, '播放预览')
  await page.wait('第一帧播放待保存的图片', () => {
    const canvas = document.querySelector('.gif-playback canvas')
    const replacement = document.querySelector('.gif-comparison figure:last-child img')
    if (!canvas || !replacement?.naturalWidth) return false
    const reference = document.createElement('canvas')
    reference.width = reference.height = 240
    reference.getContext('2d').drawImage(replacement, 0, 0, 240, 240)
    return canvas.toDataURL() === reference.toDataURL()
  })
  await page.wait(
    '预览连续播放，编辑帧保持选中',
    () =>
      document.querySelector('.gif-playback figcaption')?.textContent.includes('第 2 / 8 帧') &&
      document.querySelector('.gif-frame-select select').value === '1',
  )
  assert.ok(
    await page.evaluate(() => {
      const dialog = document.querySelector('dialog[open]')
      return (
        dialog.scrollWidth <= dialog.clientWidth + 1 &&
        document.documentElement.scrollWidth <= innerWidth
      )
    }),
    '手机预览不能横向溢出',
  )
  await page.click('.gif-review summary')
  await page.wait('折叠停止播放', () => !document.querySelector('.gif-playback'))
  await page.click('.gif-review summary')
  await page.wait(
    '保留调整后的一轮时长',
    () =>
      document.querySelector('.gif-playback-bar')?.textContent.includes('一轮 2.44 秒') &&
      !document.querySelector('.gif-playback'),
  )
  assert.equal(fx.get(a).stickers['03'].gif.id, original.id)
  assert.ok(!fx.events.some((event) => event.route === endpoint))
  const mark = page.responses.length
  const saving = fx.hold('PUT', endpoint)
  await page.click('.gif-frame-editor > .primary', '保存为新 GIF 版本')
  await saving.entered()
  assert.equal(
    await page.evaluate(() => document.querySelectorAll('.gif-review').length),
    1,
    '保存期间只能保留当前编辑器',
  )
  saving.release()
  await received(page, mark, endpoint)
  const sticker = fx.get(a).stickers['03']
  assert.notEqual(sticker.gif.id, original.id)
  assert.ok(sticker.versions.some((version) => version.id === original.id))
  const saved = await fx.api(sticker.gif.url.split('?')[0] + '/frames')
  assert.deepEqual(saved.delays, [340, 300, 300, 300, 300, 300, 300, 300])
  assert.deepEqual(fx.calls, [])
  return '手机调速保留手动时长，预览本地替换，折叠停止，保存版本一轮 2.44 秒，零模型请求'
}
