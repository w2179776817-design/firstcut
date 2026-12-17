import { req, reqProgress } from '../api'
import { uploadOwnerFiles } from '../uploads'
import type { ProjectMedia } from '../pages/projectData'
import type { TrialColorGrade, TrialDirectorBible, TrialEndCard, TrialMusic, TrialOperation, TrialQuote, TrialRange, TrialReferenceMode, TrialScope, TrialSelfReview, TrialShootingMode, TrialState } from '../../../server/src/trialTypes'
export type { TrialColorGrade, TrialDirectorBible, TrialEndCard, TrialMusic, TrialOperation, TrialQuote, TrialReferenceMode, TrialScope, TrialSelfReview, TrialShootingMode, TrialShot, TrialState, TrialVersion } from '../../../server/src/trialTypes'

export interface QuoteInput {
  /** Without seconds, the length stated in the prompt is used, or six seconds. */
  operation:TrialOperation;prompt:string;assetIds:string[];roles:Record<string,string>;seconds?:number;ratio:string
  versionId?:string;shotId?:string;at?:number;range?:TrialRange;locks?:string[];order?:string[]
  shots?:{prompt:string;seconds:number;assetIds?:string[];caption?:string;chainFromPrevious?:boolean}[]
  caption?:string;templateId?:string;bgmId?:string|null;endCard?:TrialEndCard|null;maxCredits?:number;keepOriginalAudio?:boolean
  directorMessage?:string
  selfReview?:TrialSelfReview
  bible?:TrialDirectorBible
  referenceMode?:TrialReferenceMode
  colorGrade?:TrialColorGrade|null
  shootingMode?:TrialShootingMode
  chainFromPrevious?:boolean
}
export interface ConfirmOptions {
  approvedReferenceQuoteId?: string
  skipReferenceReview?: boolean
  overrideReferenceWarnings?: boolean
  referenceMode?: TrialReferenceMode
}
export function needsReferenceReview(q:TrialQuote) {
  return ['create','reroll','insert'].includes(q.operation) &&
    q.shots.some(s=>q.affectedShotIds.includes(s.id) && !s.localVideoId)
}
export function hasAllReferenceImages(q:TrialQuote) {
  const review = q.directorReview
  if (!review) return false
  return q.shots.every(s => {
    if (!q.affectedShotIds.includes(s.id) || s.localVideoId) return true
    return review.images.some(image => image.shotId === s.id && image.url) &&
      review.checks?.some(c => c.shotId === s.id)
  })
}
export function directorApproved(q:TrialQuote,offline:boolean) {
  const review=q.directorReview
  return review?.status==='ready' && q.shots.every(s=>{
    if (!q.affectedShotIds.includes(s.id) || s.localVideoId) return true
    const check=review.checks?.find(c=>c.shotId===s.id)
    return (check?.verdict==='pass' || (offline && check?.verdict==='offline')) &&
      review.images.some(image=>image.shotId===s.id && image.url)
  })
}
export function trialApi(scope:TrialScope,id:string) {
  const url='/api/trial/'+scope+'/'+encodeURIComponent(id)
  const box='/api/workflow/'+scope+'/'+encodeURIComponent(id)
  return {
    read:()=>req<TrialState>('GET',url),
    box:()=>req<{assets:ProjectMedia[];title:string}>('GET',box),
    uploadUrl:box+'/assets',
    upload:(files:File[])=>uploadOwnerFiles(files,form=>req<{assets:ProjectMedia[]}>('POST',box+'/assets',form)),
    pickLibrary:(input:{prompt?:string;templateId?:string;ratio?:string;max?:number})=>
      req<{ids:string[];reason:string}>('POST',box+'/pick-library',input),
    quote:async (draft:QuoteInput)=>{
      const directed=['create','reroll','insert'].includes(draft.operation)
      const q=await req<TrialQuote>('POST',url+'/quote',directed ? {...draft,directorReview:true} : draft)
      if (directed && !q.directorReview && needsReferenceReview(q))
        throw new Error('这份方案缺少参考图审阅，请刷新工作室后重新发送。')
      return q
    },
    /**
     * A shot list drafted from her words: online the director drafts, a reviewer critiques and the director
     * rewrites before anything is shown, reporting each step; offline a local split answers at once.
     */
    plan:(input:{prompt:string;seconds?:number;ratio:string;assetIds:string[];roles:Record<string,string>;templateId?:string;shootingMode?:TrialShootingMode;hasBgm?:boolean},
      onProgress:(label:string)=>void=()=>{})=>
      reqProgress<{mode:'model'|'local';seconds:number;templateId?:string;directorMessage?:string;bible?:TrialDirectorBible;selfReview?:TrialSelfReview;shots:{prompt:string;seconds:number;assetIds:string[];chainFromPrevious?:boolean}[]}>(url+'/plan',{...input,directorReview:true},onProgress),
    references:(quoteId:string)=>req<TrialQuote>('POST',url+'/references',{quoteId}),
    stopReferences:(quoteId:string)=>req<TrialQuote>('POST',url+'/references/stop',{quoteId}),
    confirm:(quoteId:string,maxCredits:number,opts?:ConfirmOptions)=>req<TrialState>('POST',url+'/confirm',{
      quoteId,maxCredits,confirmed:true,
      ...(opts?.approvedReferenceQuoteId ? {approvedReferenceQuoteId:opts.approvedReferenceQuoteId} : {}),
      ...(opts?.skipReferenceReview ? {skipReferenceReview:true} : {}),
      ...(opts?.overrideReferenceWarnings ? {overrideReferenceWarnings:true} : {}),
      ...(opts?.referenceMode ? {referenceMode:opts.referenceMode} : {}),
    }),
    adopt:(versionId:string)=>req<TrialState>('POST',url+'/adopt',{versionId,confirmed:true}),
    reject:(versionId:string)=>req<TrialState>('POST',url+'/reject',{versionId,confirmed:true}),
    archive:(group:string)=>req<TrialState>('POST',url+'/archive',{group,confirmed:true}),
    refresh:(versionId:string)=>req<TrialState>('POST',url+'/refresh',{versionId}),
  }
}
