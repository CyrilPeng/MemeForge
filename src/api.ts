import type { CaptionSettings } from '../shared/sticker-download.mjs'
import type { Asset } from './types'

export class ApiError extends Error {
  status: number
  data: Record<string, unknown>
  constructor(message: string, status: number, data: Record<string, unknown>) {
    super(message)
    this.status = status
    this.data = data
  }
}

export async function api<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${url}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
  })
  let data
  try {
    data = await response.json()
  } catch {
    throw new ApiError('本地服务没有返回数据，请确认 API 服务正在运行。', response.status, {})
  }
  if (!response.ok) throw new ApiError(data.error || '操作未完成，请重试。', response.status, data)
  return data as T
}

export function post<T>(url: string, body: unknown = {}) {
  return api<T>(url, { method: 'POST', body: JSON.stringify(body) })
}
export function put<T>(url: string, body: unknown) {
  return api<T>(url, { method: 'PUT', body: JSON.stringify(body) })
}

export function readImageFile(file: File) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type))
    return Promise.reject(new Error('请选择 PNG、JPEG 或 WebP 图片。'))
  if (file.size > 8 * 1024 * 1024)
    return Promise.reject(new Error('请选择一张不超过 8 MB 的图片。'))
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('无法读取这张图片。'))
    reader.readAsDataURL(file)
  })
}

export async function fileBlob(url: string, signal?: AbortSignal) {
  const response = await fetch(url, { signal })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new ApiError(data.error || '读取导出文件失败，请重试。', response.status, data)
  }
  return response.blob()
}

export async function downloadFile(url: string, filename: string) {
  const href = URL.createObjectURL(await fileBlob(url))
  const link = document.createElement('a')
  link.href = href
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(href), 30000)
}

export function stickerArtworkUrl(asset: Asset) {
  return asset.bakedCaption ? asset.url.split('?')[0] + '/artwork?v=1' : asset.url
}

export function addCaptionQuery(query: URLSearchParams, captions?: CaptionSettings) {
  if (!captions) return
  query.set('captions', captions.enabled ? 'on' : 'off')
  if (!captions.enabled) return
  query.set('position', captions.position)
  query.set('font', captions.font)
  query.set('size', String(captions.size))
  query.set('outline', String(captions.outline))
}

export function stickerDownloadUrl(
  projectId: string,
  stickerId: string,
  format: 'gif' | 'png',
  captions?: CaptionSettings,
  revision?: number,
) {
  const query = new URLSearchParams({ format })
  if (revision !== undefined) query.set('revision', String(revision))
  addCaptionQuery(query, captions)
  return `/api/projects/${projectId}/stickers/${stickerId}/download?${query}`
}
