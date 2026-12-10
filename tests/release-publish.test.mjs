import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { publishDraft, verifyPublished } from '../deploy/publish-release.mjs'
import { temporaryDirectory } from './helpers.mjs'

test('已公开版本重新核验原始附件，无需在本机重建相同安装包', async (t) => {
  const dir = await temporaryDirectory(t)
  const hash = (s) => createHash('sha256').update(s).digest('hex')
  const names = ['installer.exe', 'compose.yaml', 'source.zip']
  const image = 'ghcr.io/example/fixture:v1',
    digest = 'sha256:' + hash('fixture image')
  const files = {
    'installer.exe': 'first installer',
    'source.zip': 'source',
    'compose.yaml': 'services:\n  test:\n    image: ' + image + '@' + digest + '\n',
  }
  files['SHA256SUMS.txt'] = names.map((name) => hash(files[name]) + '  ' + name + '\n').join('')
  const assets = Object.entries(files).map(([name, bytes]) => ({
    name,
    state: 'uploaded',
    digest: 'sha256:' + hash(bytes),
  }))
  for (const name of ['compose.yaml', 'SHA256SUMS.txt'])
    await writeFile(path.join(dir, name), files[name])
  const verify = (ref = digest) =>
    verifyPublished(
      dir,
      names,
      assets,
      image,
      () => ref,
      () => image + '@' + digest,
    )
  await verify()
  await assert.rejects(verify('sha256:' + hash('another image')), { code: 'ERR_ASSERTION' })
  assets.find(({ name }) => name === 'installer.exe').digest = 'sha256:' + hash('rebuilt')
  await assert.rejects(verify(), /附件缺失或摘要不符/)
})

test('发版草稿上传中断后可携另一批构建结果重跑，整组校验前不动正式镜像', async () => {
  const assets = new Map()
  let failAfter = 1,
    promoteCount = 0,
    published = false
  const operations = []
  const run = (expected, corrupt) =>
    publishDraft(expected, {
      list: () => [...assets.values()],
      assertDraft: () => assert.equal(published, false),
      upload: (name, replace) => {
        assert.equal(replace, assets.has(name))
        if (operations.length === failAfter) throw new Error('模拟上传中断')
        operations.push(name)
        assets.set(name, {
          name,
          state: 'uploaded',
          digest: 'sha256:' + (name === corrupt ? 'bad' : expected[name]),
        })
      },
      promote: () => {
        promoteCount++
      },
      publish: () => {
        published = true
      },
    })
  const first = { installer: 'old', compose: 'old-compose', source: 'source', sums: 'old-sums' }
  const second = { installer: 'new', compose: 'new-compose', source: 'source', sums: 'new-sums' }
  await assert.rejects(run(first), /模拟上传中断/)
  assert.deepEqual(operations, ['installer'])
  assert.equal(promoteCount, 0)
  failAfter = -1
  await assert.rejects(run(second, 'compose'), /摘要不符/)
  assert.equal(promoteCount, 0)
  assert.equal(published, false)
  operations.length = 0
  await run(second)
  assert.deepEqual(operations, ['compose'])
  assert.equal(promoteCount, 1)
  assert.equal(published, true)
})

test('提升镜像或公开草稿中断均可重试，公开前最后核对状态与附件', async () => {
  const expected = { compose: 'good' }
  let state = 'draft',
    digest = 'good',
    uploads = 0,
    edits = 0
  const run = (promote, publish) =>
    publishDraft(expected, {
      list: () => [{ name: 'compose', state: 'uploaded', digest: 'sha256:' + digest }],
      assertDraft: () => assert.equal(state, 'draft', '草稿状态已经变化'),
      upload: () => {
        uploads++
        digest = 'good'
      },
      promote,
      publish: () => {
        edits++
        return publish()
      },
    })
  const publish = () => {
    state = 'public'
  }
  await assert.rejects(
    run(() => {
      throw Error('镜像摘要不符')
    }, publish),
    /镜像摘要/,
  )
  await assert.rejects(
    run(() => {
      digest = 'wrong'
    }, publish),
    /附件缺失或摘要不符/,
  )
  assert.equal(edits, 0)
  await assert.rejects(
    run(() => {
      state = 'public'
    }, publish),
    /状态已经变化/,
  )
  assert.equal(edits, 0)
  state = 'draft'
  await assert.rejects(
    run(
      () => {},
      () => {
        throw Error('暂未公开')
      },
    ),
    /暂未公开/,
  )
  await run(() => {}, publish)
  assert.equal(state, 'public')
  assert.equal(uploads, 1)
})
