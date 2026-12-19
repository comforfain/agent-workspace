import type {TaskStatus} from '../server/task-store.ts'

export type CopyEntry = {
  key:string
  slot:'A'|'B'|'C'|'web'
  path:string
  branch:string
  iteration:number|null
  hasSession:boolean
}

export type CopyGroup = {
  id:string
  title:string
  createdAt:string
  status:TaskStatus
  copies:CopyEntry[]
}

export type CopyInventory = {path:string; groups:CopyGroup[]}
export type FileSize = {bytes:number; files:number; partial:boolean}
export type CopyResult =
  | {state:'clean'|'modified'|'unknown'; size:FileSize}
  | {state:'missing'|'invalid'|'unknown'|'busy'}

export type ArchiveInfo = {hash:string;createdAt:string;files:number;bytes:number}
export type CopyVersion = {source:'archive'|'history';label:string;hash:string;files:number;bytes:number;createdAt?:string}
export type CopyVersions = {
  baseCommit:string; versions:CopyVersion[]; missing:boolean; blocked?:string; warning?:string
  draft?: {hash:string; bytes:number; files:{path:string;status:'added'|'modified'|'deleted'}[]}
}
