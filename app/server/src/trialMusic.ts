import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { snapshotMusicIn } from './projectAssets.js'
import { folder, readTrialState } from './trialStore.js'
import type { TrialScope } from './trialTypes.js'
import { scopeDir } from './workflowStore.js'

export function snapshotTrialMusic(scope: TrialScope, ownerId: string, track: string) {
  return snapshotMusicIn(folder(scope, ownerId), track)
}

/** Versions confirmed before snapshots existed must keep their track when the library copy goes away. */
export function preserveTrialMusic(track: string) {
  for (const scope of ['work', 'projects'] as const) {
    for (const entry of readdirSync(scopeDir(scope), {withFileTypes: true})) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9_-]{1,96}$/.test(entry.name)) continue
      if (scope==='work' && !entry.name.startsWith('filmwork_')) continue
      if (!existsSync(join(folder(scope,entry.name), 'state.json'))) continue
      const state = readTrialState(scope, entry.name)
      if (state.versions.some(version => version.bgmId===track)) snapshotTrialMusic(scope, entry.name, track)
    }
  }
}
