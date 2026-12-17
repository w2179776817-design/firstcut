import type { ProjectMedia } from '../pages/projectData'
import type { TrialShot, TrialVersion } from '../../../server/src/trialTypes'

/** Files chosen for one request, and what each is for. */
export type Choice={ids:string[];roles:Record<string,string>}
export const emptyChoice=():Choice=>({ids:[],roles:{}})
export const imageRoles=[['reference','画面参考'],['style','风格参考'],['first_frame','首帧'],['character','角色参考'],['scene','场景参考'],['product','商品参考']]
export const videoRoles=[['reference','仅作参考 · 不上传画面'],['local','本地原片 · 保留原声']]
export function localConflict(ids:string[],choice:Choice) {
  const selected=ids.filter(id=>choice.ids.includes(id))
  return selected.length>1&&selected.some(id=>choice.roles[id]==='local')
}
const imageRoleIds=new Set(imageRoles.map(([id])=>id))
const videoRoleIds=new Set(videoRoles.map(([id])=>id))
/** A shot's own references, limited to files still in this space and to roles a regenerated shot accepts. */
export function referencesOf(shot:TrialShot,assets:ProjectMedia[]):Choice {
  const roles:Record<string,string>={}
  const ids=shot.assetIds.filter(id=>{
    const asset=assets.find(a=>a.id===id)
    if(!asset)return false
    const role=shot.roles?.[id]
    if(asset.kind==='image'){roles[id]=role&&imageRoleIds.has(role)?role:imageRoles[0][0];return true}
    // A local cut is footage, not a generation reference; it is not carried into a regenerated shot.
    if(role==='local')return false
    roles[id]=videoRoles[0][0];return true
  })
  return {ids,roles}
}
/** Collects all unique assets and roles used across a version's shots, filtered to files still present. */
export function choiceFromVersion(version:Pick<TrialVersion,'shots'>,assets:ProjectMedia[]):Choice {
  const ids:string[]=[]
  const roles:Record<string,string>={}
  const seen=new Set<string>()
  for(const shot of version.shots){
    for(const id of shot.assetIds){
      if(seen.has(id)||ids.length>=64)continue
      const asset=assets.find(a=>a.id===id)
      if(!asset)continue
      seen.add(id)
      const role=shot.roles?.[id]
      roles[id]=asset.kind==='image'
        ?(role&&imageRoleIds.has(role)?role:imageRoles[0][0])
        :(role&&videoRoleIds.has(role)?role:videoRoles[0][0])
      ids.push(id)
    }
  }
  return {ids,roles}
}
export function roleLabel(value:string|undefined) {
  return [...imageRoles,...videoRoles].find(([id])=>id===value)?.[1]??value??'参考'
}
