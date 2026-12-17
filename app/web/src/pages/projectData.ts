import { request, type Brief } from '../api'
import { uploadOwnerFiles } from '../uploads'

export interface ProjectMedia {
  id: string
  name: string
  kind: 'image' | 'video'
  mime?: string
  url: string
  /** A small still made by the server; the original file stays at `url`. */
  thumbUrl?: string
  size?: number
}

export interface ProjectDraft {
  id: string
  title: string
  text: string
}

export interface ProductionRun {
  id: string
  status: string
  detail?: string
  prompt: string
  assetIds: string[]
  productionProjectId?: string
  createdAt: string
}

export interface ProjectSummary {
  trialGroup?: string
  id: string
  title: string
  updatedAt: string
  legacyProjectId?: string
  legacyStage?: string
  runCount?: number
  draftCount?: number
  latestRunStage?: string
}

export interface StudioProject extends ProjectSummary {
  version: number
  assets: ProjectMedia[]
  drafts: ProjectDraft[]
  runs: ProductionRun[]
  messages: {id:string;role:string;text:string;assetIds?:string[]}[]
}

export interface ProductionBrief {
  prompt: string
  assetIds: string[]
  draftId?: string
  ratio: Brief['ratio']
  duration: number
  templateId?: string
  captions?: boolean
  brand?: string
  endLine?: string
  bgmId?: string
}

export interface ProductionPreview extends ProductionBrief {
  token: string
  expiresAt: string
}

const root = '/api/workflow'
const project = (id: string) => root + '/projects/' + encodeURIComponent(id)

export function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export const projectData = {
  list: () => request<ProjectSummary[]>('GET', root + '/projects'),
  create: (title: string) => request<StudioProject>('POST', root + '/projects', {title}),
  get: (id: string) => request<StudioProject>('GET', project(id)),
  library: () => request<ProjectMedia[]>('GET', root + '/library'),
  uploadUrl: (id: string) => project(id) + '/assets',
  upload: (id: string, files: File[]) => uploadOwnerFiles(files, form =>
    request<{assets:ProjectMedia[]}>('POST', project(id) + '/assets', form)),
  deleteAsset: (id: string, assetId: string) =>
    request<StudioProject>('DELETE', project(id) + '/assets/' + encodeURIComponent(assetId)),
  deleteOwner: (id: string) =>
    request<{deleted:boolean}>('DELETE', '/api/trial/owners/projects/' + encodeURIComponent(id), {confirmed:true}),
  importLibrary: (id: string, assetIds: string[], key: string) =>
    request<unknown>('POST', project(id) + '/import-library', {assetIds, confirmed:true, requestId:key}),
  message: (id: string, text: string, assetIds: string[], key: string) =>
    request<StudioProject>('POST', project(id) + '/messages', {text, assetIds, requestId:key}),
  addDraft: (id: string, title: string, text: string, key: string) =>
    request<StudioProject>('POST', project(id) + '/drafts', {title, text, requestId:key}),
  editDraft: (id: string, draftId: string, title: string, text: string, version: number) =>
    request<StudioProject>('PATCH', project(id) + '/drafts/' + encodeURIComponent(draftId), {title, text, version}),
  preview: (id: string, brief: ProductionBrief) =>
    request<ProductionPreview>('POST', project(id) + '/preview', brief),
  start: (id: string, token: string) =>
    request<StudioProject>('POST', project(id) + '/start', {token, confirmed:true}),
}

export const projectHref = (id:string) => '#/p/' + encodeURIComponent(id)
