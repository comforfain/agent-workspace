import { useEffect, useMemo, useState } from 'react'
import type { PreviewItem, PreviewSource } from '../shared/preview.ts'
import { api } from './api.ts'
import { originals } from './iteration-state.ts'
import { taskReader, type TaskResource } from './task-resource.ts'

type Comparison = {
  path: string
  verify: (response: {item?: PreviewSource; items?: PreviewSource[]}) => PreviewSource[]
}

export function repairComparison(taskId: string, candidateId: string, slot: string, executionId: string): Comparison {
  return {
    path: '/tasks/' + encodeURIComponent(taskId) + '/preview/original/' + encodeURIComponent(candidateId),
    verify(response) {
      const item = response?.item
      if (!item || item.candidateId !== candidateId || item.slot !== slot || item.executionId !== executionId) {
        throw new Error('无法核对这次修复前的页面。')
      }
      return [item]
    },
  }
}

export function iterationComparison(path: string, id: string, baseId: string, number: number, originalPages: PreviewItem[]): Comparison {
  const base = originalPages.find(page => page.slot === baseId)
  return {
    path: path + '/compare/' + encodeURIComponent(id),
    verify(response) {
      const items = response?.items
      const [before, after] = Array.isArray(items) ? items : []
      // 原始方案以 A/B/C 标识，继续优化时基准是之前的优化记录。
      const matchesBase = originals.includes(baseId)
        ? base?.snapshotHash && before?.slot === baseId && before.candidateId === base.candidateId &&
          before.executionId === base.executionId && before.snapshotHash === base.snapshotHash
        : before?.candidateId === baseId && before.executionId === baseId
      if (!matchesBase || !items || items.length !== 2 || !before?.componentId || !after?.componentId ||
        before.componentId === after.componentId || before.slot === after.slot ||
        after.candidateId !== id || after.executionId !== id || after.slot !== '优化 ' + number) {
        throw new Error('优化前后的页面无法核对。')
      }
      return items
    },
  }
}

export function useComparison(request: Comparison) {
  const [last, setLast] = useState<{request: Comparison; result: TaskResource<PreviewSource[]>}>()
  const [refreshing, setRefreshing] = useState(false)
  const reader = useMemo(() => taskReader<PreviewSource[]>(request.path, result => {
    setLast({request, result})
    setRefreshing(false)
  }, async (path, _, signal) => request.verify(await api(path, undefined, signal))), [request])
  useEffect(() => {
    void reader.start()
    return reader.stop
  }, [reader])
  // 重读失败仍可看上次核对过的页面。切换到另一版时，首帧就隐藏旧内容。
  const current = last?.request === request ? last.result : undefined
  function refresh() {
    if (refreshing) return
    setRefreshing(true)
    void reader.refresh()
  }
  return {items: current?.data, error: refreshing ? '' : current?.error, refreshing, refresh}
}
