import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Clapperboard, Download, LoaderCircle, X } from 'lucide-react'
import Modal from './Modal'
import GifTimingFields from './GifTimingFields'
import GifReview from './GifReview'
import { AnimationFields, isCompleteDesign } from './AnimationDesigns'
import { api, post, readImageFile } from '../api'
import { isLoopbackUrl, sameServiceOrigin } from '../../shared/loopback.mjs'
import { acceptsReferenceImages } from '../../shared/image-capabilities.mjs'
import { describeCost, estimateCost } from '../../shared/model-cost.mjs'
import type { AnimationDesign, JobParameters, Settings } from '../types'

type Options = Required<
  Pick<JobParameters, 'gifMode' | 'motion' | 'frames' | 'delay' | 'duration' | 'autoPlan'>
>

type QuickGifJob = {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  stage: 'queued' | 'planning' | 'base' | 'drawing' | 'encoding' | 'finished'
  prompt: string
  error?: string
  resultUrl?: string
  lastSuccessfulUrl?: string
  gifMode: Options['gifMode']
  frames: number
  retryEstimate: { imageCalls: number; planningCalls: number }
  animation?: AnimationDesign
}

type QuickGifEstimate = { imageCalls: number; planningCalls: number; estimateId: string }

const stageLabels: Record<QuickGifJob['stage'], string> = {
  queued: '正在排队',
  planning: '正在规划动作',
  base: '正在准备底图',
  drawing: '正在绘制动作帧',
  encoding: '正在合成 GIF',
  finished: '生成完成',
}

function describeEstimate(settings: Settings, estimate: QuickGifJob['retryEstimate']) {
  const { imageCalls: image, planningCalls: chat } = estimate
  if (!image && !chat) return '仅在本机处理。'
  const planning = chat ? `，LLM 规划 ${chat} 次` : ''
  const cost = describeCost(estimateCost(settings, { image, chat }))
  return `${settings.profileName} · 生图 ${image} 次${planning} · ${cost}。`
}

export default function QuickGifModal({
  settings,
  onClose,
}: {
  settings: Settings
  onClose: () => void
}) {
  const supportsStoryboard = settings.canDraw && acceptsReferenceImages(settings.image)
  const [prompt, setPrompt] = useState('')
  const [image, setImage] = useState<{ name: string; dataUrl: string }>()
  const [options, setOptions] = useState<Options>({
    gifMode: supportsStoryboard ? 'storyboard' : 'motion',
    motion: 'bounce',
    frames: 8,
    delay: 150,
    duration: 1000,
    autoPlan: settings.canPlan,
  })
  const [animation, setAnimation] = useState<AnimationDesign>()
  const [job, setJob] = useState<QuickGifJob | null>(null)
  const [submitted, setSubmitted] = useState<{
    id: string
    prompt: string
    options: Options
    reference?: string
  }>()
  const [play, setPlay] = useState(!matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const appliedJob = useRef('')
  const generating = job?.status === 'running' || job?.status === 'queued'
  const busy = loading || sending || generating
  const result = job?.resultUrl ?? job?.lastSuccessfulUrl
  const retryable = job?.status === 'failed' || job?.status === 'cancelled'
  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    async function refresh() {
      try {
        const current = await api<QuickGifJob | null>('/quick-gif/jobs/latest', {
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        setJob(current)
      } catch (failure) {
        if (!controller.signal.aborted) setError((failure as Error).message)
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
          if (generating) timer = window.setTimeout(() => void refresh(), 950)
        }
      }
    }
    timer = window.setTimeout(() => void refresh(), generating ? 700 : 0)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [generating])
  useEffect(() => {
    if (job?.status === 'completed' && job.id === submitted?.id && appliedJob.current !== job.id) {
      appliedJob.current = job.id
      setAnimation(job.animation)
    }
  }, [job?.id, job?.status, job?.animation, submitted?.id])
  const nativeConfigured =
    settings.gif.endpoint &&
    ((settings.image.hasApiKey &&
      sameServiceOrigin(settings.image.baseUrl, settings.gif.endpoint)) ||
      isLoopbackUrl(settings.gif.endpoint))
  const calls =
    Number(!image) +
    (options.gifMode === 'ai'
      ? options.frames
      : Number(options.gifMode === 'native' || options.gifMode === 'storyboard'))
  const needsImage =
    (!image && !settings.canDraw) || (options.gifMode === 'native' && !nativeConfigured)
  const storyboard = options.gifMode === 'storyboard'
  const automaticDesign = storyboard && options.autoPlan && settings.canPlan && !animation
  const estimate = { imageCalls: calls, planningCalls: Number(automaticDesign) }
  const invalidDesign = storyboard && Boolean(animation && !isCompleteDesign(animation))
  const previousResult =
    result &&
    (!job?.resultUrl ||
      job.id !== submitted?.id ||
      submitted.prompt !== prompt.trim() ||
      submitted.reference !== image?.dataUrl ||
      submitted.options !== options ||
      JSON.stringify(job.animation) !== JSON.stringify(storyboard ? animation : undefined))

  async function selectImage(file: File) {
    setReading(true)
    setError('')
    try {
      setImage({ name: file.name, dataUrl: await readImageFile(file) })
      setAnimation(undefined)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setReading(false)
    }
  }

  async function generate(retry = false) {
    setSending(true)
    setError('')
    try {
      const { imageCalls, planningCalls } = retry && job ? job.retryEstimate : estimate
      const settingsVersion = imageCalls || planningCalls ? settings.version : undefined
      let next: QuickGifJob
      if (retry && job) {
        const quote = await post<QuickGifEstimate>(`/quick-gif/jobs/${job.id}/retry/estimate`, {
          settingsVersion,
        })
        next = await post<QuickGifJob>(`/quick-gif/jobs/${job.id}/retry`, {
          settingsVersion,
          estimateId: quote.estimateId,
        })
      } else {
        const body = {
          ...options,
          settingsVersion,
          autoPlan: automaticDesign,
          animation: storyboard ? animation : undefined,
          prompt,
          dataUrl: image?.dataUrl,
        }
        const quote = await post<QuickGifEstimate>('/quick-gif/estimate', body)
        next = await post<QuickGifJob>('/quick-gif/jobs', { ...body, estimateId: quote.estimateId })
      }
      if (!retry)
        setSubmitted({
          id: next.id,
          prompt: prompt.trim(),
          reference: image?.dataUrl,
          options,
        })
      setJob(next)
    } catch (failure) {
      setError((failure as Error).message)
      void api<QuickGifJob | null>('/quick-gif/jobs/latest')
        .then(setJob)
        .catch(() => {})
    } finally {
      setSending(false)
    }
  }

  async function cancel() {
    if (!job) return
    setError('')
    setSending(true)
    try {
      await post(`/quick-gif/jobs/${job.id}/cancel`)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal title="单张动图" onClose={onClose} wide>
      <div className="quick-gif-layout">
        <div>
          <label className="field">
            {image ? '动作描述' : '画面和动作'}
            <textarea
              rows={3}
              disabled={busy}
              maxLength={1200}
              value={prompt}
              onChange={(event) => {
                setPrompt(event.target.value)
                setAnimation(undefined)
              }}
              placeholder={
                image
                  ? '例如：抬起左爪，挥两下后放回去'
                  : '例如：戴薄荷围巾的橘猫抬起左爪，挥两下后放回去'
              }
            />
          </label>
          <label className="field">
            上传静态图 <span className="optional">可选</span>
            <input
              type="file"
              disabled={busy || reading}
              accept="image/png,image/jpeg,image/webp"
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void selectImage(file)
              }}
            />
          </label>
          {image && (
            <div className="quick-reference">
              <img src={image.dataUrl} alt="已选静态图" width={48} height={48} />
              <span>{image.name}</span>
              <button
                className="icon-button"
                aria-label="移除静态图"
                disabled={busy}
                onClick={() => {
                  setImage(undefined)
                  setAnimation(undefined)
                }}
              >
                <X aria-hidden="true" size={17} />
              </button>
            </div>
          )}
          <details className="advanced-settings">
            <summary>
              {storyboard
                ? `动图设置 · ${options.frames} 帧 / ${options.duration / 1000} 秒`
                : options.gifMode === 'motion'
                  ? `整图预览动效 · ${options.frames} 帧`
                  : `动图设置 · ${options.frames} 帧`}
              <ChevronDown aria-hidden="true" size={16} />
            </summary>
            <div className="advanced-content">
              <label className="field">
                动图制作方式
                <select
                  disabled={busy}
                  value={options.gifMode}
                  onChange={(event) => {
                    const gifMode = event.target.value as Options['gifMode']
                    setOptions({
                      ...options,
                      gifMode,
                      frames:
                        gifMode === 'storyboard' && options.frames % 4 !== 0 ? 8 : options.frames,
                    })
                  }}
                >
                  <option value="storyboard" disabled={!supportsStoryboard}>
                    AI 动作分镜
                  </option>
                  <option value="motion">整图预览动效</option>
                  <option value="ai" disabled={!supportsStoryboard}>
                    AI 逐帧生成
                  </option>
                  <option value="native" disabled={!nativeConfigured}>
                    原生 GIF 接口
                  </option>
                </select>
              </label>
              {options.gifMode === 'motion' && (
                <label className="field">
                  动作
                  <select
                    disabled={busy}
                    value={options.motion}
                    onChange={(event) =>
                      setOptions({ ...options, motion: event.target.value as Options['motion'] })
                    }
                  >
                    <option value="bounce">弹跳</option>
                    <option value="sway">摇摆</option>
                    <option value="shake">抖动</option>
                  </select>
                </label>
              )}
              <GifTimingFields
                {...options}
                storyboard={storyboard}
                disabled={busy}
                onChange={(change) => setOptions({ ...options, ...change })}
              />
              {storyboard && settings.canPlan && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={options.autoPlan}
                    disabled={busy}
                    onChange={(event) => {
                      setOptions({ ...options, autoPlan: event.target.checked })
                      setAnimation(undefined)
                    }}
                  />
                  用 LLM 完善动作描述
                </label>
              )}
            </div>
          </details>
          {!supportsStoryboard && options.gifMode === 'motion' && (
            <p className="field-note">连接支持参考图编辑的生图服务后，可绘制 AI 动作分镜。</p>
          )}
          {storyboard && animation && (
            <details className="advanced-settings">
              <summary>
                查看和编辑动作分镜
                <ChevronDown aria-hidden="true" size={16} />
              </summary>
              <div className="advanced-content">
                <AnimationFields design={animation} disabled={busy} onChange={setAnimation} />
                {invalidDesign && (
                  <p className="field-note" role="status">
                    请填写四段不同的动作。
                  </p>
                )}
              </div>
            </details>
          )}
        </div>
        <div>
          <div className="detail-preview checkerboard quick-preview">
            {result && play ? (
              <img src={result} alt="生成的 GIF 循环动图" width={240} height={240} />
            ) : (
              <span>
                <Clapperboard aria-hidden="true" size={32} />
                <small>
                  {result ? '预览已暂停' : generating ? stageLabels[job.stage] : '生成后在这里预览'}
                </small>
              </span>
            )}
          </div>
          {previousResult && (
            <p className="field-note" role="status">
              当前显示上一次生成的动图。
            </p>
          )}
          {result && (
            <div className="quick-download">
              <button className="button small secondary" onClick={() => setPlay(!play)}>
                {play ? '暂停预览' : '播放预览'}
              </button>
              <a className="button small secondary" href={result} download="sticker.gif">
                <Download aria-hidden="true" size={15} />
                下载 GIF
              </a>
            </div>
          )}
          {result && <GifReview key={result} url={result} />}
        </div>
      </div>
      {generating && (
        <p className="field-note" role="status">
          {stageLabels[job.stage]}，可关闭窗口，稍后回来取结果。
        </p>
      )}
      {retryable && (
        <div className="error-box" role="status">
          <p>{job.error}</p>
          <p>
            重试上次的
            {
              { ai: 'AI 逐帧', storyboard: 'AI 分镜', native: '原生 GIF', motion: '本地动效' }[
                job.gifMode
              ]
            }{' '}
            · {job.frames} 帧 · {describeEstimate(settings, job.retryEstimate)}
            {job.gifMode === 'ai' && '已完成的单帧未保留，本次会重绘全部帧。'}
          </p>
          <button
            className="button small secondary"
            disabled={sending}
            onClick={() => void generate(true)}
          >
            按此估算重试上次任务
          </button>
        </div>
      )}
      <p className="field-note">
        {needsImage
          ? '请上传图片使用本地动效，或先在「模型连接」配置生图服务。'
          : '当前新任务 · ' + describeEstimate(settings, estimate)}
      </p>
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      <footer className="modal-footer">
        {generating ? (
          <div className="button-row">
            <button className="button secondary" onClick={onClose}>
              后台继续
            </button>
            <button className="button secondary" disabled={sending} onClick={() => void cancel()}>
              取消生成
            </button>
          </div>
        ) : (
          <span>240 × 240 · 循环 GIF</span>
        )}
        <button
          className="button primary"
          disabled={busy || reading || invalidDesign || needsImage || (!prompt.trim() && !image)}
          onClick={() => void generate()}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={16} className="spin" />
          ) : (
            <Clapperboard aria-hidden="true" size={16} />
          )}
          {busy ? '生成中…' : '生成动图预览'}
        </button>
      </footer>
    </Modal>
  )
}
