import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import JSZip from 'jszip'
import { stickerDownloadName } from '../../shared/sticker-download.mjs'
import { until } from './chromium.mjs'
import { received, route } from './workspace-cases.mjs'

const downloadButton = 'dialog[open] .modal-footer button.primary'
const previewImage = 'dialog[open] .sticker-download-preview img'

// Hash the actual blob displayed by the browser, not a fresh server request.
async function previewHash(page) {
  await page.wait(
    '下载预览图完成解码',
    (s) => {
      const img = document.querySelector(s)
      return img?.complete && img.naturalWidth === 240
    },
    previewImage,
  )
  return page.evaluate(async (s) => {
    const response = await fetch(document.querySelector(s).currentSrc)
    const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer())
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  }, previewImage)
}

export async function exportRevision(fx) {
  const { a } = fx
  const first = await fx.tab(a)
  const item = a.plan.stickers[0]
  const check = route(a, '/export-check')
  const pack = route(a, '/export')
  const initial = a.revision
  let mark = first.responses.length
  await first.click('.workspace-actions button', '导出素材包')
  await received(first, mark, check)
  await first.wait(
    '初次预检允许下载',
    (s) => document.querySelector(s)?.disabled === false,
    downloadButton,
  )
  const oldHash = await previewHash(first)

  const second = await fx.tab(a)
  await second.click('.workflow-steps button', '静态表情')
  await second.click('.sticker-preview[aria-label^="' + item.id + ' "]')
  await second.click('.download-options summary', '下载字幕设置')
  await second.click('.caption-options input[type=checkbox]')
  const edit = second.responses.length
  await second.click('.download-options button', '保存为单张设置')
  await received(second, edit, route(a, '/captions'))
  const updated = await fx.api(route(a))
  assert.ok(updated.revision > initial)
  assert.equal(updated.captions.stickers[item.id].enabled, true)

  await first.front()
  if (await first.evaluate((s) => !document.querySelector(s).disabled, downloadButton)) {
    mark = first.responses.length
    await first.click(downloadButton, '下载 ZIP')
    await received(first, mark, pack, 412)
  }
  await first.wait(
    '提示重新预检，旧修订不能下载',
    (s) =>
      document.querySelector(s)?.disabled &&
      document
        .querySelector('dialog[open] [role=alert]')
        ?.textContent.includes('载入最新版本并重新预检'),
    downloadButton,
  )
  assert.deepEqual(await fs.readdir(fx.downloads), [])

  mark = first.responses.length
  await first.click('dialog[open] [role=alert] button', '载入最新版本并重新预检')
  await received(first, mark, check)
  await first.wait(
    '新预检通过后恢复下载',
    (s) => document.querySelector(s)?.disabled === false,
    downloadButton,
  )
  const newHash = await previewHash(first)
  assert.notEqual(newHash, oldHash, '新字幕须实际改变成品预览')
  mark = first.responses.length
  await first.click(downloadButton, '下载 ZIP')
  await received(first, mark, pack)
  const name = await until('浏览器将素材 ZIP 写入临时下载目录', async () =>
    (await fs.readdir(fx.downloads)).find((f) => f.endsWith('.zip')),
  )
  const zip = await JSZip.loadAsync(await fs.readFile(path.join(fx.downloads, name)))
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'))
  assert.equal(manifest.revision, updated.revision)
  const image = await zip.file('main/' + stickerDownloadName(item) + '.png').async('nodebuffer')
  assert.equal(createHash('sha256').update(image).digest('hex'), newHash)
  return '旧预检无下载；重新预检后的 PNG 与浏览器实显预览 SHA-256 一致'
}

export async function singleDownloadRevision(fx) {
  const { a } = fx
  for (const [format, id] of [
    ['png', '01'],
    ['gif', '03'],
  ]) {
    const p = await fx.tab(a)
    await p.click('.workflow-steps button', '静态表情')
    await p.click('.sticker-preview[aria-label^="' + id + ' "]')
    if (format === 'gif') await p.click('.detail-meta .segmented button', 'GIF 动图')
    const filesBefore = await fs.readdir(fx.downloads)
    await fx.api(route(a, '/captions'), 'PUT', {
      stickerId: id,
      settings: { enabled: true, size: 26, font: 'system', position: 'top', outline: 2 },
    })
    const download = route(a, '/stickers/' + id + '/download')
    const mark = p.responses.length
    if (format === 'png') await p.click('.detail-meta button', '下载 PNG')
    else await p.click('.download-options summary', '下载字幕设置')
    await received(p, mark, download, 412)
    await p.wait(
      '过期的单张下载已暂停',
      () => document.querySelector('.detail-meta > button')?.disabled,
    )
    await p.click('dialog[open] [role=alert] button', '载入最新版本')
    await received(p, mark, route(a))
    if (
      format === 'gif' &&
      (await p.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches))
    )
      await p.click('.sticker-download-preview button', '播放预览')
    const preview = await previewHash(p)
    assert.deepEqual(await fs.readdir(fx.downloads), filesBefore, '载入预览不会直接下载')
    await p.click('.detail-meta button', '下载 ' + format.toUpperCase())
    const file = await until('单张下载完成', async () =>
      (await fs.readdir(fx.downloads)).find((name) => name.endsWith('.' + format)),
    )
    assert.equal(
      file,
      stickerDownloadName(a.plan.stickers.find((item) => item.id === id)) + '.' + format,
    )
    assert.equal(
      createHash('sha256')
        .update(await fs.readFile(path.join(fx.downloads, file)))
        .digest('hex'),
      preview,
    )
  }
  return 'PNG 下载和 GIF 预览过期均可恢复，下载文件与重新载入的预览 SHA-256 一致'
}
