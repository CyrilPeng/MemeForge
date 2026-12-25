import { api, post, put } from './api'
import type { Asset, Plan, Project, Settings } from './types'

export type CharacterDetails = {
  name: string
  character: string
  style: string
  personality: string
  palette: string
  mustKeep: string
  avoid: string
  published: string
}

type Image = Pick<Asset, 'id' | 'createdAt' | 'model' | 'demo'>
export type Character = CharacterDetails & {
  id: string
  revision: number
  selectedPortraitId: string
  portraits: Image[]
  references: Image[]
  views: Image | null
  history: { name: string; labels: string[] }[]
}

export function characterImage(character: Character, imageId = character.selectedPortraitId) {
  return '/api/characters/' + character.id + '/images/' + imageId
}

type CharacterEdit = CharacterDetails & {
  views?: string | null
  references: string[]
  selectedPortraitId: string
  newPortrait?: string
}
export type SeriesInput = {
  name: string
  theme: string
  count: Plan['count']
  referenceIds: string[]
}

export const characters = {
  list: (signal: AbortSignal) => api<Character[]>('/characters', { signal }),
  save: (project: Project, details: CharacterDetails, views?: string | null) =>
    post<Character>('/characters', {
      ...details,
      views,
      projectId: project.id,
      revision: project.revision,
    }),
  edit: (character: Character, data: CharacterEdit) =>
    put<Character>('/characters/' + character.id, { ...data, revision: character.revision }),
  remove: (character: Character) =>
    api('/characters/' + character.id, {
      method: 'DELETE',
      body: JSON.stringify({ revision: character.revision }),
    }),
  createProject: (character: Character, input: SeriesInput) =>
    post<Project>('/characters/' + character.id + '/projects', {
      ...input,
      revision: character.revision,
    }),
  draft: (project: Project, theme: string, settingsVersion: Settings['version']) =>
    post<Project>('/projects/' + project.id + '/chat', {
      message:
        '请以「' + theme + '」为主题起草 ' + project.plan.count + ' 张表情的完整清单，保留定妆。',
      revision: project.revision,
      seriesDraft: true,
      settingsVersion,
    }),
}
