import { Check, LoaderCircle, Pencil, Plus, Trash2 } from 'lucide-react'
import type { ProfileAction } from '../../shared/settings-edit.mjs'
import type { Settings } from '../types'
import './model-profiles.css'

export type ProfileEdit = ProfileAction | { type: 'rename'; name: string }

export default function ModelProfiles({
  settings,
  disabled,
  dirty,
  saving,
  edit,
  setEdit,
  onSave,
}: {
  settings: Settings
  disabled: boolean
  dirty: boolean
  saving: boolean
  edit: ProfileEdit | undefined
  setEdit: (edit?: ProfileEdit) => void
  onSave: (edit: ProfileEdit) => void
}) {
  const others = settings.profiles.filter((entry) => entry.profileId !== settings.profileId)
  const target = edit && 'id' in edit ? edit.id : settings.profileId
  const name = edit && 'name' in edit ? edit.name.trim() : ''
  const duplicate = settings.profiles.some(
    (entry) =>
      entry.profileName === name &&
      !(edit?.type === 'rename' && entry.profileId === settings.profileId),
  )
  const actions = { create: '新建并启用', rename: '重命名', switch: '切换配置', delete: '确认删除' }
  return (
    <section className="model-profiles" aria-label="模型配置管理">
      <div className="model-profiles-row">
        <label className="field">
          {edit?.type === 'switch' ? '切换到' : '当前配置'}
          <select
            value={edit?.type === 'switch' ? target : settings.profileId}
            disabled={disabled || (edit && edit.type !== 'switch')}
            onChange={({ target }) =>
              setEdit(
                target.value === settings.profileId
                  ? undefined
                  : { type: 'switch', id: target.value },
              )
            }
          >
            {settings.profiles.map(({ profileId, profileName }) => (
              <option key={profileId} value={profileId}>
                {profileName}
              </option>
            ))}
          </select>
        </label>
        <button
          className="button secondary"
          disabled={disabled || !!edit}
          onClick={() => setEdit({ type: 'create', name: '' })}
        >
          <Plus aria-hidden="true" size={16} />
          新建配置
        </button>
        <button
          className="button secondary"
          aria-label="重命名配置"
          title="重命名配置"
          disabled={disabled || !!edit}
          onClick={() => setEdit({ type: 'rename', name: settings.profileName })}
        >
          <Pencil aria-hidden="true" size={16} />
        </button>
        <button
          className="button secondary"
          aria-label="删除当前配置"
          title={others.length ? '删除当前配置' : '至少保留一套配置'}
          disabled={disabled || !!edit || !others.length}
          onClick={() => setEdit({ type: 'delete', id: others[0].profileId })}
        >
          <Trash2 aria-hidden="true" size={16} />
        </button>
      </div>
      {edit && (
        <div className="model-profile-edit">
          {'name' in edit && (
            <label className="field">
              {edit.type === 'create' ? '新配置名称' : '配置名称'}
              <input
                autoFocus
                value={edit.name}
                maxLength={40}
                disabled={disabled}
                aria-invalid={duplicate}
                onChange={(event) => setEdit({ ...edit, name: event.target.value })}
              />
              {duplicate && (
                <span className="error-text" role="alert">
                  已有同名配置，请换一个名称。
                </span>
              )}
            </label>
          )}
          {edit.type === 'delete' ? (
            <>
              <label className="field">
                删除后启用
                <select
                  disabled={disabled}
                  value={target}
                  onChange={(event) => setEdit({ type: 'delete', id: event.target.value })}
                >
                  {others.map(({ profileId, profileName }) => (
                    <option key={profileId} value={profileId}>
                      {profileName}
                    </option>
                  ))}
                </select>
              </label>
              <p className="field-note">
                将删除「{settings.profileName}」及其密钥{dirty && '，并放弃本页未保存的修改'}
                。此操作无法撤销。
              </p>
            </>
          ) : (
            <p className="field-note">
              {dirty && <>将同时保存「{settings.profileName}」的修改。</>}
              {edit.type === 'create' && '新配置的密钥和单价为空，代理和超时由所有配置共用。'}
              {edit.type === 'switch' && (
                <>当前使用「{settings.profileName}」。切换后将启用所选配置的模型和单价。</>
              )}
            </p>
          )}
          <div className="button-row">
            <button
              className="button secondary"
              disabled={disabled}
              onClick={() => setEdit(undefined)}
            >
              取消
            </button>
            <button
              className={edit.type === 'delete' ? 'button danger' : 'button primary'}
              disabled={
                disabled ||
                ('name' in edit && (!name || duplicate || name === settings.profileName))
              }
              onClick={() => onSave(edit)}
            >
              {saving ? (
                <LoaderCircle aria-hidden="true" size={16} className="spin" />
              ) : (
                <Check aria-hidden="true" size={16} />
              )}
              {dirty && edit.type !== 'delete' ? '保存并' : ''}
              {actions[edit.type]}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
