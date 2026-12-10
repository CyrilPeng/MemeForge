import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const sums = 'SHA256SUMS.txt'
const run = (bin, args, options = {}) =>
  execFileSync(bin, args, { encoding: 'utf8', ...options }).trim()
const gh = (...args) => run('gh', args)
const docker = (...args) => run('docker', args)
async function checksum(filename) {
  const info = await stat(filename)
  assert.ok(info.isFile() && info.size > 0, 'Release 附件为空：' + path.basename(filename))
  const hash = createHash('sha256')
  for await (const data of createReadStream(filename)) hash.update(data)
  return hash.digest('hex')
}

function matches(asset, expected) {
  return asset?.state === 'uploaded' && asset.digest === 'sha256:' + expected
}
function verifyAssets(assets, expected) {
  for (const [name, hash] of Object.entries(expected))
    assert.ok(
      matches(
        assets.find((item) => item.name === name),
        hash,
      ),
      'Release 附件缺失或摘要不符：' + name,
    )
}

export async function verifyPublished(dir, names, assets, image, resolveImage, composeImages) {
  const expected = { [sums]: await checksum(path.join(dir, sums)) }
  const lines = (await readFile(path.join(dir, sums), 'utf8')).trimEnd().split(/\r?\n/)
  assert.equal(lines.length, names.length)
  for (const line of lines) {
    const [, hash, name] = /^([0-9a-f]{64})  (.+)$/.exec(line) ?? []
    assert.ok(names.includes(name) && !Object.hasOwn(expected, name), '无效的已发布校验清单')
    expected[name] = hash
  }
  verifyAssets(assets, expected)
  const compose = path.join(dir, 'compose.yaml')
  assert.equal(await checksum(compose), expected['compose.yaml'])
  assert.equal(composeImages(compose), image + '@' + resolveImage(image))
}

// Only the four managed draft attachments can be replaced. Never move the version tag
// until a fresh listing proves the complete set belongs to the current candidate.
export async function publishDraft(expected, { list, assertDraft, upload, promote, publish }) {
  const existing = await list()
  for (const [name, hash] of Object.entries(expected)) {
    const found = existing.find((item) => item.name === name)
    if (matches(found, hash)) continue
    await assertDraft()
    await upload(name, Boolean(found))
  }
  verifyAssets(await list(), expected)
  await assertDraft()
  await promote()
  verifyAssets(await list(), expected)
  await assertDraft()
  await publish()
}

async function main() {
  const {
    APP_VERSION: version,
    TAG: tag,
    RUNNER_TEMP: tmp,
    GITHUB_REPOSITORY: repo,
    GITHUB_ACTOR: actor,
    GH_TOKEN: token,
  } = process.env
  const installer = 'MemeForge-' + version + '-windows-x64-setup.exe'
  const source = 'MemeForge-' + version + '-source.zip'
  const names = [installer, 'compose.yaml', source]
  const origin = 'ghcr.io/' + repo.toLowerCase()
  const image = origin + ':' + tag
  const notes = path.join(tmp, 'meme-forge-release-notes.md')
  run(process.execPath, ['deploy/release-metadata.mjs', notes])
  const view = () => JSON.parse(gh('release', 'view', tag, '--json', 'databaseId,isDraft,url'))
  let release
  try {
    release = view()
  } catch {
    gh(
      'release',
      'create',
      tag,
      '--draft',
      '--verify-tag',
      '--title',
      'Meme Forge ' + tag,
      '--notes-file',
      notes,
      ...(tag.includes('-') ? ['--prerelease'] : []),
    )
    release = view()
  }
  const list = () =>
    JSON.parse(
      gh('api', 'repos/' + repo + '/releases/' + release.databaseId + '/assets?per_page=100'),
    )
  const assertDraft = () => {
    const current = view()
    assert.ok(
      current.isDraft && current.databaseId === release.databaseId,
      'Release 已被发布或替换，停止更新。',
    )
  }
  const inspect = (reference) => {
    const digest = docker(
      'buildx',
      'imagetools',
      'inspect',
      reference,
      '--format',
      '{{.Manifest.Digest}}',
    )
    assert.match(digest, /^sha256:[0-9a-f]{64}$/)
    return digest
  }
  run('docker', ['login', 'ghcr.io', '--username', actor, '--password-stdin'], { input: token })
  if (!release.isDraft) {
    // Rebuilt installers need not be reproducible. Verify the published cohort without modifying it.
    const dir = await mkdtemp(path.join(tmp, 'published-'))
    gh('release', 'download', tag, '-p', sums, '-p', 'compose.yaml', '--dir', dir)
    await verifyPublished(dir, names, list(), image, inspect, (file) =>
      docker('compose', '-f', file, 'config', '--images'),
    )
    return console.log(release.url)
  }

  const candidate = origin + ':candidate-' + tag
  docker('load', '-i', 'image/meme-forge-linux-amd64.tar.gz')
  docker('tag', 'meme-forge:release-build', candidate)
  docker('push', candidate)
  const digest = inspect(candidate)
  const file = (name) => path.join('release', name)
  run('git', [
    'archive',
    '--format=zip',
    '--prefix=MemeForge-' + tag + '/',
    '--output=' + file(source),
    'HEAD',
  ])
  const compose = (await readFile('compose.yaml', 'utf8')).replace(
    /^    image:.*$/m,
    '    image: ' + image + '@' + digest,
  )
  await writeFile(file('compose.yaml'), compose)
  assert.equal(
    docker('compose', '-f', file('compose.yaml'), 'config', '--images'),
    image + '@' + digest,
  )
  const expected = {}
  for (const name of names) expected[name] = await checksum(file(name))
  await writeFile(file(sums), names.map((name) => expected[name] + '  ' + name + '\n').join(''))
  expected[sums] = await checksum(file(sums))
  await publishDraft(expected, {
    list,
    assertDraft,
    upload: (name, replace) =>
      gh('release', 'upload', tag, file(name), ...(replace ? ['--clobber'] : [])),
    promote: () => {
      docker(
        'buildx',
        'imagetools',
        'create',
        '--prefer-index=false',
        '--tag',
        image,
        origin + '@' + digest,
      )
      assert.equal(inspect(image), digest, '正式镜像与通过验证的候选镜像不一致。')
    },
    publish: () =>
      gh(
        'release',
        'edit',
        tag,
        '--draft=false',
        tag.includes('-') ? '--latest=false' : '--latest',
      ),
  })
  console.log(view().url)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url)
  await main()
