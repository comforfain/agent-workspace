import type { TestInventory } from './test-inventory.ts'
import type { ProjectProfile } from './project-profile.ts'

export type ProjectPreparation = {
  kind: 'ready' | 'empty' | 'initial' | 'changes' | 'blocked'
  message: string
  branch?: string
  baseCommit?: string
  token?: string
  files: string[]
  excluded: string[]
  deleted?: string[]
  testInventory?: TestInventory
  profile?: ProjectProfile
}
