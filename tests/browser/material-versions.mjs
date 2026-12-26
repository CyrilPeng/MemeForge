import assert from 'node:assert/strict'
import { received, route } from './workspace-cases.mjs'

export async function materialVersions(fx) {
  const { a } = fx
  const phone = await fx.tab(a, true)
  const [general, original, latest] = a.materialVersions.cover
  const history = '#material-cover .material-history-toggle'
  const versions = route(a, '/materials/cover/versions')
  const restore = '.material-history button'
  await phone.click('.workflow-steps button', '上架物料')
  await phone.click(history)
  await phone.wait(
    '核对三张预览，微信投稿只能选回另一份微信图',
    (current, ordinary) => {
      const list = document.querySelector('dialog[open] .material-history')
      const rows = [...(list?.querySelectorAll('li') ?? [])]
      return (
        rows.length === 3 &&
        rows.every((row) => row.querySelector('img').naturalWidth === 240) &&
        list.querySelector('[aria-current] img')?.getAttribute('src') === current &&
        list.querySelectorAll('button:enabled').length === 1 &&
        rows.some(
          (row) =>
            row.querySelector('img').getAttribute('src') === ordinary &&
            row.textContent.includes('普通模式') &&
            !row.querySelector('button'),
        )
      )
    },
    latest.url,
    general.url,
  )
  assert.ok(
    await phone.evaluate(() => {
      const dialog = document.querySelector('dialog[open]')
      return (
        innerWidth === 390 &&
        document.documentElement.scrollWidth <= innerWidth &&
        dialog.scrollWidth <= dialog.clientWidth + 1
      )
    }),
    '窄屏物料历史不能横向溢出',
  )

  await fx.api(route(a, '/captions'), 'PUT', {
    stickerId: '03',
    settings: { enabled: true, size: 24, font: 'system', position: 'top', outline: 2 },
  })
  const mark = phone.responses.length
  await phone.click(restore)
  await received(phone, mark, versions + '/' + original.id, 409)
  await phone.wait('保留历史窗口并提示重新核对', () =>
    document.querySelector('dialog[open] [role=alert]')?.textContent.includes('已更新'),
  )
  assert.equal(fx.get(a).materials.cover.id, latest.id)

  for (const version of [original, latest, general]) {
    if (version === general) {
      await phone.click('.materials-panel .mode-switch input')
      await phone.wait(
        '切换普通模式',
        () => document.querySelector('.materials-panel .mode-switch input')?.checked === false,
      )
    }
    if (version !== original) await phone.click(history)
    const start = phone.responses.length
    await phone.click(
      version === general ? '.material-history li:last-child button' : restore,
      '恢复这版',
    )
    await received(phone, start, versions + '/' + version.id)
    await phone.wait(
      '卡片和下载链接都指向已恢复图片',
      (url) =>
        !document.querySelector('dialog[open]') &&
        document.querySelector('#material-cover .material-preview img')?.getAttribute('src') ===
          url &&
        document.querySelector('#material-cover a[download]')?.getAttribute('href') === url,
      version.url,
    )
    const project = fx.get(a)
    assert.equal(project.materials.cover.id, version.id)
    assert.deepEqual(
      project.materialVersions.cover.map(({ id }) => id),
      [general.id, original.id, latest.id],
    )
    assert.equal(project.jobs.length, 0)
  }
  return '390×844，核对用途、旧窗口冲突、微信与普通物料恢复、下载链接及历史保留，零模型调用'
}
