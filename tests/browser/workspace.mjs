import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { fixture, isolated, scope } from './fixture.mjs'
import { workspaceCases } from './workspace-cases.mjs'
import { interfaceCases } from './interface-cases.mjs'
import { suiteReview } from './suite-review.mjs'
import { suiteRepairs } from './suite-repairs.mjs'
import { directRepair } from './direct-repair.mjs'
import { identityScores } from './identity-scores.mjs'
import { gifTiming } from './gif-timing.mjs'
import { gifPosition } from './gif-position.mjs'
import { materialVersions } from './material-versions.mjs'

import { captionMerge, exportRevision, singleDownloadRevision } from './export-case.mjs'

const cases = {
  ...workspaceCases,
  ...interfaceCases,
  'suite-review': suiteReview,
  'suite-repairs': suiteRepairs,
  'direct-repair': directRepair,
  'identity-scores': identityScores,
  'gif-timing': gifTiming,
  'gif-position': gifPosition,
  'material-versions': materialVersions,
  'export-revision': exportRevision,
  'single-download-revision': singleDownloadRevision,
  'caption-merge': captionMerge,
}
const names = Object.keys(cases)
const help = [
  'node tests/browser/workspace.mjs              运行全部浏览器回归（当前工作区须先完成构建）',
  'node tests/browser/workspace.mjs --case NAME  仅运行指定用例，可重复使用 --case',
  'node tests/browser/workspace.mjs --list       列出用例，不启动浏览器',
  'node tests/browser/workspace.mjs --self-test  用临时静态页面验证驱动，不加载 Meme Forge',
  '可选 BROWSER_PATH：Chromium、Chrome 或 Edge 可执行文件的绝对路径。',
].join('\n')

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return console.log(help)
  if (args.length === 1 && args[0] === '--list') return console.log(names.join('\n'))
  if (args.length === 1 && args[0] === '--self-test') {
    const { selfTest } = await import('./self-test.mjs')
    await selfTest()
    return console.log(
      'PASS driver self-test：390×844、组合输入/换行、双向 Tab、请求闸门、取消预览、双标签存储、跨源拦截、异常负对照、临时目录清理（非产品集成）。',
    )
  }
  const selected = []
  for (let i = 0; i < args.length; i += 2) {
    assert.ok(
      args[i] === '--case' && Object.hasOwn(cases, args[i + 1]),
      '未知参数或用例。\n' + help,
    )
    assert.ok(!selected.includes(args[i + 1]), '用例重复：' + args[i + 1])
    selected.push(args[i + 1])
  }
  if (!selected.length) selected.push(...names)
  try {
    await access(new URL('../../dist/index.html', import.meta.url))
  } catch (error) {
    throw Error('请先构建当前工作区；未找到 dist/index.html。此脚本不会启动现有服务或执行构建。', {
      cause: error,
    })
  }
  const failed = []
  await isolated(async (browser, root) => {
    for (const name of selected) {
      const start = performance.now()
      try {
        const evidence = await scope(async (defer) => {
          const fx = await fixture({ browser, root }, name, defer)
          const evidence = await cases[name](fx)
          fx.check()
          return evidence
        })
        console.log(
          'PASS ' +
            name +
            ' (' +
            Math.round(performance.now() - start) +
            ' ms)' +
            (evidence ? ' — ' + evidence : ''),
        )
      } catch (error) {
        failed.push(name)
        console.error('FAIL ' + name, error)
      }
    }
  })
  console.log('浏览器回归：' + (selected.length - failed.length) + '/' + selected.length + ' 通过')
  if (failed.length) throw new Error('失败用例：' + failed.join(', '))
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
