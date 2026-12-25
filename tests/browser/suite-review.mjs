import assert from 'node:assert/strict'
import { listen, scope } from './fixture.mjs'
import { received, route } from './workspace-cases.mjs'

const issue = { id: '08', format: 'gif', frame: 7, message: '第七帧手腕位置突变' }

async function checkMobileWidth(page) {
  const overflow = await page.evaluate(() => {
    const dialog = document.querySelector('dialog[open]')
    return Math.max(
      document.documentElement.scrollWidth - innerWidth,
      dialog.scrollWidth - dialog.clientWidth,
    )
  })
  assert.ok(overflow <= 1, '手机页面或弹窗横向溢出 ' + overflow + ' 像素')
}

export async function suiteReview(fx) {
  return scope(async (defer) => {
    const { a } = fx
    const original = a.stickers[issue.id].gif.id
    const calls = []
    const baseUrl = await listen(defer, async (req, res) => {
      const chunks = []
      for await (const part of req) chunks.push(part)
      calls.push(req.url)
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/images/edits') {
        const png = await fetch(fx.origin + a.stickers['01'].png.url, {
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        })
        assert.ok(png.ok)
        const b64_json = Buffer.from(await png.arrayBuffer()).toString('base64')
        return res.end(JSON.stringify({ data: [{ b64_json }] }))
      }
      assert.equal(req.url, '/chat/completions')
      const { messages, model } = JSON.parse(Buffer.concat(chunks))
      assert.equal(model, 'vision-fixture')
      const included = messages.at(-1).content.some(({ text }) => {
        const entry = text && JSON.parse(text)
        return (
          entry?.id === issue.id &&
          entry.format === issue.format &&
          entry.frameNumbers.includes(issue.frame)
        )
      })
      const content = JSON.stringify({ issues: included ? [issue] : [] })
      res.end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
    await fx.api('/api/settings', 'PUT', {
      vision: { baseUrl, model: 'vision-fixture' },
      image: { baseUrl },
    })

    const desktop = await fx.tab(a)
    await desktop.click('.workspace-actions button', '整套创作')
    await desktop.wait('试做估算已显示', () => !!document.querySelector('.suite-estimate'))
    await desktop.click('.suite-modes button', '仅质检')
    await desktop.wait('本地质检估算已显示', () => !!document.querySelector('.suite-estimate'))
    await desktop.click('.suite-row label', '视觉模型质检')
    await desktop.wait('仅质检估算就绪', () =>
      document.querySelector('.suite-estimate')?.textContent.includes('vision-fixture'),
    )
    assert.deepEqual(calls, [])
    await desktop.click('.suite-footer button', '开始质检')
    await desktop.click('.suite-status button', '查看质检报告')
    const job = fx.get(a).jobs[0]
    const index = job.findings.findIndex((finding) => finding.message === issue.message)
    assert.ok(index >= 0)
    assert.equal(job.findings[index].assetId, original)
    const item = '.suite-report li:nth-child(' + (index + 1) + ')'
    const endpoint = route(a, '/jobs/' + job.id + '/findings/' + index)
    async function toggle(page, label) {
      await page.wait(
        '报告与任务估算均已显示',
        (s) =>
          document.querySelector(s)?.textContent.includes('第 7 帧') &&
          !!document.querySelector('.suite-estimate'),
        item,
      )
      const mark = page.responses.length
      await page.click(item + ' button', label)
      await received(page, mark, endpoint)
    }
    await toggle(desktop, '忽略')
    assert.equal(fx.get(a).jobs[0].findings[index].ignored, true)

    const phone = await fx.tab(a, true)
    await phone.click('.suite-status button', '查看质检报告')
    await toggle(phone, '撤回忽略')
    assert.equal(fx.get(a).jobs[0].findings[index].ignored, false)
    await phone.wait(
      '撤回后报告已刷新',
      (s) =>
        !document.querySelector(s)?.textContent.includes('撤回忽略') &&
        !!document.querySelector('.suite-estimate'),
      item,
    )
    await checkMobileWidth(phone)
    await phone.click(item + ' button', '查看修复')
    await phone.wait('跳转到第 7 帧并滚入手机可视区域', () => {
      const button = document.querySelector('.gif-timeline [aria-pressed=true]')
      if (!button || !document.querySelector('.gif-redraw textarea')) return false
      const rect = button.getBoundingClientRect()
      return (
        button.getAttribute('aria-label').startsWith('第 7 帧') &&
        button.contains(
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
        )
      )
    })
    await checkMobileWidth(phone)
    const edit = route(a, '/stickers/' + issue.id + '/gif-frames')
    await phone.type('.gif-redraw textarea', '把手腕画低一点')
    await phone.click('.gif-redraw button', '查看调用估算')
    await phone.wait('重绘估算包含当前帧与相邻帧', () =>
      document.querySelector('.gif-redraw-quote')?.textContent.includes('7、6、8'),
    )
    assert.ok(!calls.includes('/images/edits'))
    await phone.click('.gif-redraw button', '确认重绘第 7 帧')
    await phone.wait('预览尚未替换原图', () => !!document.querySelector('.gif-comparison'))
    assert.equal(fx.get(a).stickers[issue.id].gif.id, original)
    const mark = phone.responses.length
    await phone.click('.gif-frame-editor button', '采用第 7 帧并保存新版本')
    await received(phone, mark, edit)
    assert.notEqual(fx.get(a).stickers[issue.id].gif.id, original)
    assert.equal(calls.filter((url) => url === '/images/edits').length, 1)
    await phone.wait('新版本已生效', () => !document.querySelector('.gif-comparison'))
    await phone.key('Escape')
    await phone.click('.workspace-actions button', '整套创作')
    await phone.wait(
      '旧报告标注已替换并隐藏修复按钮',
      (s) =>
        document.querySelector(s + ' small')?.textContent.includes('已替换') &&
        !document.querySelector(s + ' button'),
      item,
    )
    return '桌面忽略后在手机撤回，定位第 7 帧，确认重绘后采用新版本，原报告标注已替换'
  })
}
