import type { TransferImport } from '../global'

// Only the current renderer holds source links and granted local file paths.
export interface BatchSources {
  local?: boolean
  files?: Array<{ path:string; name:string; size?:number; directory:boolean }>
  links?: { raw:string; retained:TransferImport; excluded:string[]; edits:[string,string][] }
}
