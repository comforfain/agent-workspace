import { interactionFailed, type AutomaticCheck, type InteractionTrial } from '../shared/automatic.ts'
import { ComponentSession } from './component-session.ts'
import type { ComponentSource } from './component-source.ts'
import { compareFrames, inspectFrame, planTrials } from './interaction-frame.ts'

type Report = Omit<AutomaticCheck, 'slot'>
const failed = (detail: string): Report => ({ ok: false, detail, trials: [] })

// 每次操作使用独立 React 树。首个动作可复用刚读取的初始帧，不会修改用户正在看的页面。
export async function isolated<T>(source: ComponentSource, signal: AbortSignal, work: (session: ComponentSession) => Promise<T>) {
  signal.throwIfAborted()
  const session = new ComponentSession(source)
  let closing: Promise<void> | undefined
  const close = () => closing ??= session.close()
  signal.addEventListener('abort', close, {once: true})
  try {
    return await work(session)
  } finally {
    signal.removeEventListener('abort', close)
    await close()
    signal.throwIfAborted()
  }
}

type Frame = ReturnType<typeof inspectFrame>
type Target = Frame['targets'][number]
async function attempt(session: ComponentSession, before: Frame, target: Target, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const after = await session.render(1, target.action)
    return compareFrames(before, inspectFrame(after.html), target)
  } catch {
    signal.throwIfAborted()
    return 'error' as const
  }
}

export async function checkComponent(component: ComponentSource | undefined, signal: AbortSignal,
  previous?: AutomaticCheck): Promise<Report> {
  signal.throwIfAborted()
  if (!component?.entry || !Object.hasOwn(component.modules, component.entry) || !component.modules[component.entry].trim()) {
    return failed('未找到可预览的组件入口。')
  }
  const trials: InteractionTrial[] = []
  const failedTrials = previous?.trials.filter(interactionFailed) ?? []
  let targets: Target[] = []
  let initial: Frame
  try {
    initial = await isolated(component, signal, async session => {
      const frame = inspectFrame((await session.render(0, null)).html)
      // 修复后优先重试原来出错的控件，即使网页新增了其他控件也不挤掉复验名额。
      const priority = failedTrials.map(old => frame.targets.find(t => t.kind === old.kind && t.ordinal === old.ordinal))
        .filter((item): item is Target => !!item)
      targets = [...new Set([...priority, ...planTrials(frame.targets)])].slice(0, 3)
      const first = targets[0]
      if (frame.content && first) trials.push({ kind: first.kind, ordinal: first.ordinal,
        outcome: await attempt(session, frame, first, signal) })
      return frame
    })
  } catch {
    signal.throwIfAborted()
    return failed('组件首次渲染失败，请检查入口、依赖和组件代码。')
  }
  if (!initial.content) return failed('组件首次渲染未发现正文或可显示的控件。')
  for (const {kind, ordinal} of targets.slice(1)) {
    let outcome: InteractionTrial['outcome']
    try {
      outcome = await isolated(component, signal, async session => {
        const frame = inspectFrame((await session.render(0, null)).html)
        // 内容可能随时间或随机值变化，不跨实例复用事件编号或猜测新目标。
        const target = frame.targets.find(item => item.kind === kind && item.ordinal === ordinal)
        if (!target || initial.structure !== frame.structure || !sameFields(initial, frame)) return 'skipped' as const
        return attempt(session, frame, target, signal)
      })
    } catch {
      signal.throwIfAborted()
      outcome = 'skipped'
    }
    trials.push({kind, ordinal, outcome})
  }
  // 删除处理器或改成空函数也会消除报错；缺少可核对的反馈时不能据此推荐。
  const unconfirmed = failedTrials.some(old => !trials.some(t => t.kind === old.kind && t.ordinal === old.ordinal &&
    (t.outcome === 'changed' || t.outcome === 'input-only' || interactionFailed(t))))
  return {ok: true, detail: '组件首次渲染有内容。', trials, ...(unconfirmed && {unconfirmed})}
}

function sameFields(a: Frame, b: Frame) {
  return a.fields.length === b.fields.length && a.fields.every((value, i) => b.fields[i] === value)
}
