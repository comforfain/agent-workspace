/** 只提供预先定义的入口与建议。项目中的脚本、配置和依赖列表不发送到浏览器。 */
export type ProjectPart = {
  dir: string
  title: string
  run?: string
  test?: string
  build?: string
  note?: string
}

export type EnvironmentStatus = 'found' | 'attention' | 'unknown'
export type SetupResult = {outcome: 'ready' | 'no-image' | 'timeout' | 'unknown'}
export type ProjectEnvironment = {
  summary: string
  status: EnvironmentStatus
  items: {label: string; detail: string; status: EnvironmentStatus}[]
  setup?: {kind: 'start-docker'; token: string}
}

export type ProjectProfile = {
  status: 'identified' | 'empty' | 'unknown' | 'incomplete'
  parts: ProjectPart[]
  summary: string
  advice: string[]
  environment?: ProjectEnvironment
}
