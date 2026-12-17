import type { TrialVersion } from '../server/src/trialTypes.js'

/** The words a version was first made from, followed back through its edits. */
export function rootPrompt(versions: TrialVersion[], version: TrialVersion) {
  let v: TrialVersion | undefined = version
  for (let i = 0; v && v.operation !== 'create' && i < versions.length; i++) v = versions.find(x => x.id === v!.parentId)
  return (v ?? version).prompt
}
