import { useRef, useState } from 'react'
import { EditConflictError, type ProjectView } from '../api'

const labels: Record<string, string> = {
  description:'画面说明', prompt:'视频模型提示词', duration:'时长', caption:'字幕',
  enabled:'片尾落版', slogan:'口号', brand:'品牌或店名', subline:'补充信息',
}

/** Keep each edited value with the server value the user actually saw before editing it. */
export function useStoryboardDraft<T extends Record<string, string | boolean>>(
  saved: T, read: (project: ProjectView) => T,
  write: (changes: Partial<T>, expected: Partial<T>) => Promise<ProjectView>,
) {
  const [draft, setDraft] = useState<{changes:Partial<T>; expected:Partial<T>; conflicts:Partial<T>}>({
    changes:{}, expected:{}, conflicts:{},
  })
  const pending = useRef<Partial<T>>({})
  const keys = Object.keys(draft.changes) as (keyof T)[]

  function edit<K extends keyof T>(key: K, value: T[K]) {
    const saving = Object.hasOwn(pending.current, key)
    setDraft(previous => {
      const changes = {...previous.changes, [key]:value}
      const expected = {...previous.expected, [key]:previous.expected[key] ?? saved[key]}
      const conflicts = {...previous.conflicts}
      // Reverting to the old value while its replacement is in flight is also a new edit.
      if (!saving && value === saved[key]) { delete changes[key]; delete expected[key]; delete conflicts[key] }
      return {changes, expected, conflicts}
    })
  }

  async function save() {
    pending.current = draft.changes
    try {
      let project: ProjectView
      let rejected = false
      try {
        project = await write(draft.changes, draft.expected)
      } catch (error) {
        if (!(error instanceof EditConflictError)) throw error
        project = error.project
        rejected = true
      }
      const latest = read(project)
      setDraft(previous => {
        const changes = {...previous.changes}, expected = {...previous.expected}
        const conflicts = {...previous.conflicts}
        for (const key of keys) {
          if (!Object.hasOwn(changes, key)) continue
          delete conflicts[key]
          if ((!rejected && changes[key] === draft.changes[key]) || changes[key] === latest[key]) {
            delete changes[key]
            delete expected[key]
          } else {
            // Keep newer input, comparing its next save against the acknowledged field value.
            expected[key] = latest[key]
            if (rejected && latest[key] !== draft.expected[key]) conflicts[key] = latest[key]
          }
        }
        return {changes, expected, conflicts}
      })
      return project
    } finally { pending.current = {} }
  }

  const differences = Object.entries(draft.conflicts).map(([key,value]) =>
    labels[key] + '：' + (typeof value === 'boolean' ? (value ? '开启' : '关闭') : value || '（空）'))
  const conflict = differences.length ? '其他窗口已保存「'+differences.join('；')+'」。请核对后再次保存。' : ''
  return {values:{...saved, ...draft.changes} as T, edit, save, changed:keys.length > 0, conflict}
}
