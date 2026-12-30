import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ImagePlus,
  LoaderCircle,
  MessageCircle,
  PanelRightClose,
  Sparkles,
} from 'lucide-react'
import type { Plan, Project, Settings } from '../types'

const IDEAS = [
  '一只爱摸鱼的社畜柴犬，16 张',
  '社恐小仓鼠，已读不回专用',
  '爱喝奶茶的橘猫，周末躺平',
]

export default function ChatPanel({
  input,
  onInput,
  project,
  settings,
  busy,
  onConnect,
  onSend,
  onApply,
  onUpload,
  onCollapse,
}: {
  input: string
  onInput: (text: string) => void
  project: Project
  settings: Settings
  busy: boolean
  onConnect: () => void
  onSend: (message: string) => Promise<boolean>
  onApply: (plan: Plan) => Promise<void>
  onUpload: (files: FileList) => Promise<void>
  onCollapse: () => void
}) {
  const [applying, setApplying] = useState('')
  const [applyError, setApplyError] = useState('')
  const [error, setError] = useState('')
  const [showIdeas, setShowIdeas] = useState(project.messages.length < 2)
  const scroll = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (followLatest.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight
  }, [project.messages.length, project.chatting])
  async function send() {
    if (!input.trim() || busy || !settings.canPlan) return
    setError('')
    const value = input.trim()
    try {
      if (await onSend(value)) setShowIdeas(false)
    } catch (failure) {
      setError((failure as Error).message)
    }
  }
  async function apply(id: string, plan: Plan) {
    setApplying(id)
    setApplyError('')
    try {
      await onApply(plan)
    } catch (failure) {
      setApplyError((failure as Error).message)
    } finally {
      setApplying('')
    }
  }
  return (
    <aside className="chat-panel" aria-label="AI 创作搭档">
      <header className="chat-header">
        <span className="assistant-logo">
          <Sparkles aria-hidden="true" size={21} />
        </span>
        <div>
          <h2>需求助手</h2>
          <span>
            <i />
            {settings.canPlan ? settings.chat.model : 'LLM 待连接'}
          </span>
        </div>
        <span className="ai-label">AI</span>
        <button className="icon-button" aria-label="收起需求助手" onClick={onCollapse}>
          <PanelRightClose aria-hidden="true" size={17} />
        </button>
      </header>
      <div
        className="chat-scroll"
        ref={scroll}
        onScroll={(event) => {
          const pane = event.currentTarget
          followLatest.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 48
        }}
      >
        <div className="chat-welcome">
          <span className="welcome-icon">
            <MessageCircle aria-hidden="true" size={27} strokeWidth={1.6} />
          </span>
          <h3>描述你的创作需求</h3>
          <p>
            输入角色、主题和想要的表情，
            <br />
            先生成一份可编辑的方案。
          </p>
        </div>
        {showIdeas && settings.canPlan && (
          <div className="idea-buttons">
            <span>示例需求</span>
            {IDEAS.map((idea) => (
              <button
                key={idea}
                onClick={() => {
                  onInput(idea)
                  inputRef.current?.focus()
                }}
              >
                {idea}
                <ArrowUp aria-hidden="true" size={14} />
              </button>
            ))}
          </div>
        )}
        <div className="messages" aria-live="polite" aria-relevant="additions">
          {project.messages.map((message) => (
            <div
              key={message.id}
              className={`message ${message.role} ${message.error ? 'has-error' : ''}`}
            >
              {message.role === 'assistant' && (
                <span className="message-avatar">
                  <Sparkles aria-hidden="true" size={14} />
                </span>
              )}
              <div className="message-content">
                <p>{message.content}</p>
                {message.proposal && (
                  <div className="proposal-card">
                    <span>
                      <Sparkles aria-hidden="true" size={14} />
                      创作方案
                    </span>
                    <strong>{message.proposal.name}</strong>
                    <small>
                      {message.proposal.count} 张 ·{' '}
                      {message.proposal.textMode === 'none' ? '无文字' : '带文案'} · 风格统一
                    </small>
                    <div className="proposal-labels">
                      {message.proposal.stickers.slice(0, 6).map((item) => (
                        <span key={item.id}>{item.label}</span>
                      ))}
                      {message.proposal.count > 6 && <span>+{message.proposal.count - 6}</span>}
                    </div>
                    <button
                      className="button small primary full"
                      disabled={
                        busy ||
                        Boolean(applying) ||
                        JSON.stringify(message.proposal) === JSON.stringify(project.plan)
                      }
                      onClick={() => void apply(message.id, message.proposal!)}
                    >
                      {applying === message.id ? (
                        <LoaderCircle aria-hidden="true" size={14} className="spin" />
                      ) : (
                        <Check aria-hidden="true" size={14} />
                      )}
                      {JSON.stringify(message.proposal) === JSON.stringify(project.plan)
                        ? '已应用到清单'
                        : '应用这个方案'}
                    </button>
                  </div>
                )}
                {message.warning && <span className="message-note">{message.warning}</span>}
              </div>
            </div>
          ))}
          {project.chatting && (
            <div className="message assistant">
              <span className="message-avatar">
                <Sparkles aria-hidden="true" size={14} />
              </span>
              <div className="thinking">
                <span />
                <span />
                <span />
                <small>正在生成方案…</small>
              </div>
            </div>
          )}
        </div>
        {applyError && (
          <p className="error-box" role="alert">
            {applyError}
          </p>
        )}
      </div>
      <button
        className="chat-scroll-bottom"
        aria-label="查看最新对话"
        onClick={() => {
          const pane = scroll.current
          if (pane)
            pane.scrollTo({
              top: pane.scrollHeight,
              behavior: matchMedia('(prefers-reduced-motion: reduce)').matches
                ? 'instant'
                : 'smooth',
            })
        }}
      >
        <ArrowDown aria-hidden="true" size={14} />
        最新对话
      </button>
      {settings.canPlan ? (
        <div className="chat-compose">
          <label className="sr-only" htmlFor="chat-message">
            给创作搭档发消息
          </label>
          <textarea
            id="chat-message"
            ref={inputRef}
            value={input}
            maxLength={3000}
            rows={3}
            onChange={(event) => onInput(event.target.value)}
            placeholder={'想做什么样的表情包？\n或者，告诉我哪里想改…'}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault()
                void send()
              }
            }}
          />
          <div className="compose-controls">
            <label className="icon-button upload-button" title="添加参考图">
              <ImagePlus aria-hidden="true" size={18} />
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                aria-label="在对话中添加参考图"
                disabled={busy || project.references.length >= 3}
                onChange={(event) => {
                  if (event.target.files) void onUpload(event.target.files)
                  event.target.value = ''
                }}
              />
            </label>
            <span>Enter 发送 · Shift+Enter 换行</span>
            <button
              className="send-button"
              aria-label="发送消息"
              disabled={busy || !input.trim()}
              onClick={() => void send()}
            >
              {project.chatting ? (
                <LoaderCircle aria-hidden="true" size={18} className="spin" />
              ) : (
                <ArrowUp aria-hidden="true" size={19} />
              )}
            </button>
          </div>
          {error && (
            <p className="field-note error-text" role="alert">
              {error}
            </p>
          )}
        </div>
      ) : (
        <div className="chat-compose">
          <p className="field-note">连接 LLM 可通过对话规划表情，也可以直接编辑需求清单。</p>
          <button className="button secondary" onClick={onConnect}>
            连接 LLM
          </button>
        </div>
      )}
      {settings.canPlan && <p className="chat-footer">模型用量保存在生成记录中。</p>}
    </aside>
  )
}
