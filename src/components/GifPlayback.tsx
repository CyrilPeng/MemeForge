import { useEffect, useRef, useState, type RefObject } from 'react'
import type { FrameReplacement } from './GifFrameRedraw'
import type { FrameOffset } from '../types'

export default function GifPlayback({
  timeline,
  timing,
  offsets,
  replacement,
  onError,
}: {
  timeline: RefObject<HTMLDivElement | null>
  timing: number[]
  offsets: Record<number, FrameOffset>
  replacement?: FrameReplacement
  onError: (message: string) => void
}) {
  const surface = useRef<HTMLCanvasElement>(null)
  const [frame, setFrame] = useState(0)

  useEffect(() => {
    const context = surface.current?.getContext('2d')
    const images = timeline.current?.querySelectorAll('img')
    if (!context || images?.length !== timing.length) {
      onError('无法启动预览，请重新打开动图。')
      return
    }
    let stopped = false
    let timer = window.setTimeout(() => {
      stopped = true
      onError('帧加载超时，请检查网络后重新播放。')
    }, 15000)
    const total = timing.reduce((sum, delay) => sum + delay, 0)
    const play = (start: number) => {
      if (stopped) return
      // Use the loop clock to prevent a late timer from slowing down every subsequent frame.
      const elapsed = (performance.now() - start) % total
      let index = 0
      let end = timing[index]
      while (end <= elapsed) {
        index++
        end += timing[index]
      }
      const image = images[index]
      const scale = 240 / Math.max(image.naturalWidth, image.naturalHeight)
      const width = image.naturalWidth * scale
      const height = image.naturalHeight * scale
      context.clearRect(0, 0, 240, 240)
      const { x, y } = offsets[index + 1] ?? { x: 0, y: 0 }
      context.drawImage(image, (240 - width) / 2 + x, (240 - height) / 2 + y, width, height)
      setFrame(index + 1)
      timer = window.setTimeout(() => play(start), Math.ceil(end - elapsed))
    }

    // Decode the timeline itself so pending replacements and already loaded frames work offline.
    const ready = Array.from(images, async (image, index) => {
      image.loading = 'eager'
      if (image.complete && !image.naturalWidth) image.src = image.src
      try {
        await image.decode()
      } catch {
        throw new Error('第 ' + (index + 1) + ' 帧加载失败，请检查图片或网络后重新播放。')
      }
    })
    void Promise.all(ready)
      .then(() => {
        clearTimeout(timer)
        play(performance.now())
      })
      .catch((error: Error) => {
        if (!stopped) onError(error.message)
      })
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [timeline, timing, replacement, offsets, onError])

  return (
    <figure className="gif-playback">
      <canvas
        className="checkerboard"
        ref={surface}
        width={240}
        height={240}
        aria-label="动图预览"
        role="img"
      />
      <figcaption>
        {frame ? '播放中 · 第 ' + frame + ' / ' + timing.length + ' 帧' : '正在准备预览…'}
      </figcaption>
    </figure>
  )
}
