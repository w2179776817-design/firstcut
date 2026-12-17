import { request } from '../api'
import type { TrialIndexItem, TrialScope } from '../../../server/src/trialTypes'

export const trialHref = (scope: TrialScope, id: string) => '#/trial/' + scope + '/' + encodeURIComponent(id)
export function createTrial(scope: TrialScope, title?: string) {
  return request<{id:string;title:string;scope:TrialScope}>('POST', '/api/trial/owners/' + scope, {title})
}
export function trialIndex(scope: TrialScope) {
  return request<{items:TrialIndexItem[]}>('GET', '/api/trial/index/' + scope)
}
export function setProjectGroup(id: string, group: string) {
  return request<{id:string;group:string}>('POST', '/api/trial/project-group/' + encodeURIComponent(id), {group,confirmed:true})
}
