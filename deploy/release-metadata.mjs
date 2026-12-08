import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

function readSourceFile(name) {
  return readFileSync(new URL('../' + name, import.meta.url), 'utf8')
}

const { version } = JSON.parse(readSourceFile('package.json'))
assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u)
const lock = JSON.parse(readSourceFile('package-lock.json'))
assert.equal(lock.version, version, '请同步更新 package-lock.json 的版本。')
assert.equal(lock.packages[''].version, version, '请同步更新锁文件根包的版本。')

const tag = 'v' + version
if (process.env.GITHUB_REF_TYPE === 'tag')
  assert.equal(process.env.GITHUB_REF_NAME, tag, 'Git 标签必须与 package.json 中的版本一致。')

const sections = readSourceFile('CHANGELOG.md').replace(/\r\n/g, '\n').split(/^## /m)
const matching = sections.filter((section) => section.split('\n', 1)[0].trim() === tag)
assert.equal(matching.length, 1, 'CHANGELOG.md 需要包含唯一的 ## ' + tag + '。')
const notes = matching[0].split('\n').slice(1).join('\n').trim()
assert.ok(notes, '请填写 ' + tag + ' 的更新说明。')

if (process.env.GITHUB_OUTPUT)
  appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + version + '\ntag=' + tag + '\n')
if (process.argv[2]) writeFileSync(process.argv[2], notes + '\n')
console.log('发行版本 ' + tag)
