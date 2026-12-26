import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { windowsFontEntries } from './windows-fonts.mjs'

const run = promisify(execFile)
const supportedExtensions = new Set(['.ttf', '.ttc', '.otf', '.otc', '.dfont'])
const collator = new Intl.Collator('zh-CN', { sensitivity: 'base', numeric: true })
const cacheDuration = 30_000
// Saved projects can still refer to the previous presets.
const legacyTypefaces = {
  sans: 'Microsoft YaHei,Noto Sans CJK SC,PingFang SC,sans-serif',
  serif: 'SimSun,Noto Serif CJK SC,Songti SC,serif',
}
let catalog
let expiresAt = 0
let pending

const windowsFontList = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName PresentationCore
$english = [Globalization.CultureInfo]::GetCultureInfo('en-US')
$chinese = [Globalization.CultureInfo]::GetCultureInfo('zh-CN')
$families = @([System.Windows.Media.Fonts]::SystemFontFamilies)
try {
  $userFonts = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Microsoft/Windows/Fonts'
  if (Test-Path -LiteralPath $userFonts -PathType Container) {
    $families += [System.Windows.Media.Fonts]::GetFontFamilies($userFonts)
  }
} catch { [Console]::Error.WriteLine('User fonts: ' + $_.Exception.GetType().Name) }
$entries = foreach ($font in $families) {
  try {
    $face = $font.GetTypefaces() |
      Sort-Object -Property { [Math]::Abs($_.Weight.ToOpenTypeWeight() - 400) + 1000 * [int]($_.Style -ne [System.Windows.FontStyles]::Normal) } |
      Select-Object -First 1
    $glyph = $null
    if (!$face -or !$face.TryGetGlyphTypeface([ref]$glyph) -or !$glyph.FontUri.IsFile) { continue }
    $name = $glyph.FamilyNames[$english]
    if (!$name) { $name = @($glyph.FamilyNames.Values)[0] }
    [pscustomobject]@{ family = $name; label = $glyph.FamilyNames[$chinese]; file = $glyph.FontUri.LocalPath }
  } catch { continue }
}
ConvertTo-Json -InputObject @($entries) -Compress
`

const commandOptions = {
  encoding: 'utf8',
  timeout: 15_000,
  maxBuffer: 16 * 1024 * 1024,
  windowsHide: true,
}

async function readFontEntries() {
  if (process.platform === 'win32') {
    const { stdout, stderr } = await run(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsFontList],
      { ...commandOptions, timeout: 8000 },
    )
    if (stderr.startsWith('User fonts:')) console.warn(stderr.trim().split('\n')[0])
    return JSON.parse(stdout)
  }
  if (process.platform === 'darwin') {
    const { stdout } = await run(
      '/usr/sbin/system_profiler',
      ['-json', 'SPFontsDataType'],
      commandOptions,
    )
    return (JSON.parse(stdout).SPFontsDataType ?? []).flatMap(
      ({ path: file, enabled, typefaces }) =>
        enabled === 'no'
          ? []
          : (typefaces ?? [])
              .filter((face) => face.enabled !== 'no' && face.valid !== 'no')
              .map(({ family, style }) => ({ family, file, style })),
    )
  }
  const { stdout } = await run(
    'fc-list',
    ['--format', '%{family[0]}\\t%{file}\\t%{style[0]}\\n'],
    commandOptions,
  )
  return stdout
    .trimEnd()
    .split('\n')
    .map((line) => {
      const [family, file, style] = line.split('\t')
      return { family, file, style }
    })
}

function asCatalog(entries) {
  const fonts = new Map()
  for (const { family: rawFamily, label, file, style } of entries) {
    const family = rawFamily?.trim().normalize('NFC')
    if (!family || family.startsWith('.') || !file || !path.isAbsolute(file)) continue
    if (!supportedExtensions.has(path.extname(file).toLowerCase())) continue
    const id =
      'local-' + createHash('sha256').update(family.toLowerCase()).digest('hex').slice(0, 20)
    const priority = !style || /^(regular|normal|book|roman)$/iu.test(style) ? 0 : 1
    const previous = fonts.get(id)
    if (!previous || priority < previous.priority)
      fonts.set(id, { id, family, label: label?.trim() || family, file, priority })
  }
  return fonts
}

async function readCatalog() {
  try {
    const fonts = asCatalog(await readFontEntries())
    if (fonts.size || process.platform !== 'win32') return fonts
    console.warn('Windows 字体枚举没有返回可用字体，改为读取字体目录。')
  } catch (error) {
    // Do not log the full child command or paths from stderr.
    const reason = error.killed ? 'timeout' : (error.code ?? error.name)
    console.warn('系统字体枚举失败：', reason)
    if (process.platform !== 'win32') throw error
  }
  const fonts = asCatalog(await windowsFontEntries())
  if (!fonts.size) throw new Error('系统和用户字体目录中均未找到可用字体。')
  return fonts
}

async function fontCatalog() {
  if (catalog && Date.now() < expiresAt) return catalog
  pending ??= readCatalog()
    .then((fonts) => {
      catalog = fonts
    })
    .catch(() => {
      catalog ??= new Map()
    })
    .finally(() => {
      expiresAt = Date.now() + (catalog?.size ? cacheDuration : 5000)
      pending = undefined
    })
  await pending
  return catalog
}

export async function listCaptionFonts() {
  const fonts = await fontCatalog()
  return Array.from(fonts.values(), ({ id, label, family }) => ({ id, label, family })).sort(
    (left, right) => collator.compare(left.label, right.label),
  )
}

export async function captionTypeface(id, size) {
  if (id.startsWith('local-')) {
    const entry = (await fontCatalog()).get(id)
    if (
      entry &&
      (await access(entry.file).then(
        () => true,
        () => false,
      ))
    ) {
      return { font: `${entry.family}, ${size}`, fontfile: entry.file }
    }
  }
  const family = Object.hasOwn(legacyTypefaces, id) ? legacyTypefaces[id] : 'sans-serif'
  return { font: `${family} Bold ${size}` }
}
