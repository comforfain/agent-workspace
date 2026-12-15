import {randomBytes} from 'node:crypto'
import {lstat, realpath} from 'node:fs/promises'
import {relative} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import type {ProjectPreparation} from '../shared/project-preparation.ts'
import type {SetupResult} from '../shared/project-profile.ts'
import type {EnvironmentProbes} from './project-environment.ts'
import type {TrialImageStatus} from './project-trial-docker.ts'
import {prepareProject} from './project-preparation.ts'
import {httpError} from './http-input.ts'

type Project = {id: string; path: string}
type Offer = {token:string; expires:number; identity:string}
type Options = {now?: () => number; pollMs?:number; waitMs?:number}
const outdated = () => httpError(409,'项目或运行条件有变化，请重新检查后再确认。')
const busy = () => httpError(409,'这台电脑正在准备 Docker，请稍后重新检查。')

// 绑定工作台里的项目、当前文件夹和准备清单。凭证不含路径，不和 Git 保存凭证通用。
async function identify(path:string, plan:ProjectPreparation) {
  try {
    const info = await lstat(path,{bigint:true})
    if (!info.isDirectory() || !info.ino || relative(path,await realpath(path))) return
    return JSON.stringify([path,String(info.dev),String(info.ino),plan.kind,plan.branch,plan.token,plan.profile?.parts])
  } catch { return }
}

export function environmentSetup(probes:EnvironmentProbes = {}, options:Options = {}) {
  const {trialImage,desktop} = probes
  const now = options.now ?? Date.now
  const offers = new Map<string,Offer>()
  let active = false
  let nextStart = 0

  async function inspect(project:Project, saveToken?:string) {
    let image:TrialImageStatus | undefined
    const plan = await prepareProject(project.path,saveToken,{...probes,onTrial:result => {image=result}})
    return {plan,image}
  }

  async function prepare(project:Project, saveToken?:string) {
    const {plan,image} = await inspect(project,saveToken)
    offers.delete(project.id)
    const env = plan.profile?.environment
    if (!trialImage || !desktop || !env || plan.profile?.status !== 'identified' || image !== 'unavailable') return plan
    if (active || now() < nextStart) {
      env.summary = '刚刚请求过启动 Docker。可以继续写需求，稍后点「重新检查」。'
      return plan
    }
    const identity = await identify(project.path,plan)
    if (!identity || !await desktop.available().catch(() => false) || active || now() < nextStart) return plan
    const token = randomBytes(32).toString('hex')
    for (const [id,item] of offers) if (item.expires <= now()) offers.delete(id)
    if (offers.size >= 128) offers.delete(offers.keys().next().value!)
    offers.set(project.id,{token,identity,expires:now()+300_000})
    env.setup = {kind:'start-docker',token}
    env.summary = '暂时连不上 Docker。可以先写需求，也可以让工作台帮你启动它。'
    return plan
  }

  async function start(project:Project, body:unknown, signal:AbortSignal):Promise<SetupResult> {
    const input = body as Record<string,unknown> | null
    if (!input || input.confirmStartDocker !== true || typeof input.token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(input.token) || Object.keys(input).length !== 2) {
      throw httpError(400,'请先查看影响并确认启动 Docker Desktop。')
    }
    const offer = offers.get(project.id)
    if (!offer || offer.token !== input.token || !trialImage || !desktop) throw outdated()
    // 在第一个异步操作前消费一次性确认。同一台电脑上的不同项目也不能重复拉起应用。
    offers.delete(project.id)
    if (active || now() < nextStart) throw busy()
    if (offer.expires <= now() || signal.aborted) throw outdated()
    active = true
    try {
      const {plan,image} = await inspect(project)
      if (plan.profile?.status !== 'identified' || !plan.profile.environment ||
        offer.identity !== await identify(project.path,plan) || offer.expires <= now() || signal.aborted) throw outdated()
      if (image === 'found') return {outcome:'ready'}
      if (image === 'no-image') return {outcome:'no-image'}
      if (image !== 'unavailable' || !await desktop.available().catch(() => false) || signal.aborted) throw outdated()
      try {
        await desktop.start(signal)
      } catch {
        throw httpError(409,'没能确认 Docker Desktop 是否启动。请查看电脑上的提示，再点「重新检查」。')
      }
      // 停止等待只结束查询，不关闭软件，也不会在超时后自动重试启动。
      nextStart = now()+60_000
      offers.clear()
      const timeout = AbortSignal.timeout(options.waitMs ?? 60_000)
      const waiting = AbortSignal.any([signal,timeout])
      while (!waiting.aborted) {
        const state = await trialImage(waiting).catch(() => 'unknown')
        if (waiting.aborted) break
        if (state === 'found') return {outcome:'ready'}
        if (state === 'no-image') return {outcome:'no-image'}
        if (state === 'unsupported') return {outcome:'unknown'}
        await delay(options.pollMs ?? 2000,undefined,{signal:waiting}).catch(() => {})
      }
      return {outcome:timeout.aborted ? 'timeout' : 'unknown'}
    } finally { active=false }
  }
  return {prepare,start}
}
