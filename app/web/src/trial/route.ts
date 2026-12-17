import type { TrialScope } from '../../../server/src/trialTypes'

export function readTrialRoute(path: string): {scope:TrialScope;id:string}|undefined {
  const route=/^\/trial\/(projects|work)\/([A-Za-z0-9_-]{1,96})$/.exec(path)
  if(route)return {scope:route[1] as TrialScope,id:route[2]}
  const handoff=/^\/p\/abstudio1_([AB])_([A-Za-z0-9_-]{1,96})$/.exec(path)
  if(handoff)return {scope:handoff[1]==='A'?'projects':'work',id:handoff[2]}
}

export function androidHandoff(scope:TrialScope,id:string,userAgent:string):string|undefined {
  if(!/Android/i.test(userAgent) || !/;\s*wv\)/i.test(userAgent) || !/^[A-Za-z0-9_-]{1,96}$/.test(id))return
  return '#/p/abstudio1_'+(scope==='projects'?'A':'B')+'_'+id
}
