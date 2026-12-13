export type Provider = 'baidu' | 'quark' | 'uc' | 'xunlei' | 'mobile'
export type WebDrive = 'uc' | 'xunlei' | 'mobile'
export type Connection = 'unknown' | 'connected' | 'login_required' | 'error'
export type PasswordMode = 'none' | 'random' | 'custom'
export type ConflictPolicy = 'stop' | 'skip' | 'keep_both'
export type JobStatus = 'queued' | 'uploading' | 'transferring' | 'confirming' | 'sharing' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type JobKind = 'upload' | 'share' | 'transfer'
export type ShareStatus = 'active' | 'expired' | 'revoked' | 'unknown'

export interface AccountQuota {
  used: number
  total: number
  updatedAt: string
}

export interface WebAccount {
  id: string
  provider: WebDrive
  name: string
  connection: Connection
  quota?: AccountQuota
  updatedAt: string
}

export interface AccountFeatures {
  list: boolean
  search: boolean
  createFolder: boolean
  rename: boolean
  move: boolean
  remove: boolean
  upload: boolean
  share: boolean
  transfer: boolean
  shareStats: boolean
}

export interface Account {
  id: string
  provider: Provider
  features?: Partial<AccountFeatures>
  rootDirectory?: Directory
  name: string
  remoteUserId?: string
  connection: Connection
  quota?: AccountQuota
  createdAt: string
  updatedAt: string
}

export interface Directory {
  id: string
  path: string
  name: string
}

export interface RemoteEntry {
  id: string
  provider: Provider
  accountId: string
  parentId: string
  name: string
  path: string
  isDirectory: boolean
  size: number
  modifiedAt?: string
}

export interface SearchEntry extends RemoteEntry {
  accountName: string
}

export interface SearchFilesResult {
  results: SearchEntry[]
  errors: Array<{ accountId: string; accountName: string; message: string }>
}

export interface ShareOptions {
  passwordMode: PasswordMode
  password?: string
  expireDays: number
  autoShare: boolean
  conflictPolicy?: ConflictPolicy
  batchFolderName?: string
}

export interface ShareCapabilities {
  passwordModes: PasswordMode[]
  expireDays: number[]
  source: string
}

export interface Share {
  stats?: { downloads?: number; saves?: number; views?: number; syncedAt: string }
  id: string
  accountId: string
  provider: Provider
  remoteId: string
  remoteShareId: string
  taskId?: string
  name: string
  path: string
  url: string
  code: string
  createdAt: string
  expiresAt?: string
  checkedAt?: string
  status: ShareStatus
  cardId: string
}

export interface ShareCheckSummary {
  checked: number
  active: number
  expired: number
  revoked: number
  unknown: number
  errors: Array<{ shareId: string; message: string }>
}

export interface ParsedShareLink {
  provider: Provider
  url: string
  code: string
  name?: string
  sourceShareId?: string
}

export interface TransferImport {
  links: ParsedShareLink[]
  duplicates: number
  invalid: number
  unsupported: number
  overflow: number
  conflicts: string[]
}

export interface TransferTarget {
  accountId: string
  target: Directory
  options: ShareOptions
}

export interface TransferBatchInput {
  mode?: 'same' | 'cross'
  sourceAccounts?: Partial<Record<Provider, string>>
  links: ParsedShareLink[]
  targets: TransferTarget[]
  skipSaved: boolean
  autoMerge?: boolean
}

export interface TransferPreview {
  total: number
  skipped: number
  unmatched: number
  own: number
  duplicates: number
  byAccount: Array<{ accountId: string; count: number }>
}

export interface Job {
  id: string
  sourceProvider?: Provider
  sourceAccountId?: string
  batchId?: string
  accountId: string
  provider: Provider
  name: string
  localPaths: string[]
  target: Directory
  options: ShareOptions
  kind: JobKind
  status: JobStatus
  progress: number
  size: number
  transferred: number
  stageMessage: string
  error?: string
  remoteEntry?: RemoteEntry
  shareId?: string
  cardId?: string
  createdAt: string
  updatedAt: string
}

export interface Card {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  shares: Share[]
}

export interface PanelState {
  accounts: Account[]
  webAccounts?: WebAccount[]
  jobs: Job[]
  cards: Card[]
  selectedAccountId: string | null
  activeAccountId?: string | null
  loginWindow?: { open: boolean; provider: Provider | null; accountId: string | null }
  web: {
    url: string
    title: string
    loading: boolean
    error: string | null
    visible: boolean
  }
  paths: { root: string; data: string; exports: string }
}

export interface LocalSelection {
  paths: string[]
  name: string
  size: number
}

export interface WebBounds {
  x: number
  y: number
  width: number
  height: number
  visible: boolean
}

export interface PanelAPI {
  getState(): Promise<PanelState>
  onState(listener: (state: PanelState) => void): () => void
  addAccount(provider: Provider, name: string): Promise<Account>
  loginAccount(provider: Provider, accountId?: string): Promise<{ opened: boolean }>
  openWebDrive(provider: WebDrive): Promise<{ opened: boolean }>
  checkWebDrive(provider: WebDrive): Promise<WebAccount | null>
  removeWebDrive(provider: WebDrive): Promise<void>
  openPlatform(accountId: string, directory?: Directory): Promise<{ opened: boolean }>
  checkAccount(accountId: string): Promise<{
    connection: Connection
    remoteUserId?: string
    name?: string
    directory: Directory
  }>
  getQuota?(accountId: string): Promise<AccountQuota>
  renameAccount(id: string, name: string): Promise<void>
  removeAccount(id: string): Promise<void>
  selectAccount(id: string): Promise<void>
  selectWebAccount(provider: WebDrive): Promise<void>
  setWebBounds(bounds: WebBounds): Promise<void>
  webAction(action: 'reload' | 'back' | 'forward' | 'login' | 'devtools'): Promise<void>
  inspectAccount(id: string): Promise<{
    connection: Connection
    remoteUserId?: string
    name?: string
    directory: Directory
  }>
  getCurrentDirectory(id: string): Promise<Directory>
  listFiles(id: string, directory: Directory): Promise<{ entries: RemoteEntry[]; complete: boolean }>
  searchFiles?(input: { query: string; accountId?: string }): Promise<SearchFilesResult>
  createFolder(id: string, directory: Directory, name: string): Promise<RemoteEntry>
  renameEntry?(input: { accountId: string; entry: RemoteEntry; newName: string }): Promise<RemoteEntry>
  moveEntries?(input: { accountId: string; entries: RemoteEntry[]; target: Directory }): Promise<{ moved: number }>
  deleteEntries?(input: { accountId: string; entries: RemoteEntry[] }): Promise<{ removed: number }>
  getSelection(id: string): Promise<RemoteEntry[]>
  getCapabilities(id: string): Promise<ShareCapabilities>
  selectLocalFiles(kind: 'files' | 'folder'): Promise<LocalSelection[]>
  getDroppedPaths(files: File[]): string[]
  startUpload(input: { accountId: string; paths: string[]; target: Directory; options: ShareOptions }): Promise<Job[]>
  startMultiUpload?(input: {
    targets: Array<{ accountId: string; target: Directory; options: ShareOptions }>
    paths: string[]
    asBatch?: boolean
    autoMerge?: boolean
  }): Promise<{ cardId: string | null; jobs: Job[]; batchId?: string }>
  parseShareLinks?(text: string): Promise<ParsedShareLink[]>
  parseTransferImport(input: {text: string; format: 'text' | 'csv'}): Promise<TransferImport>
  previewTransferBatch(input: TransferBatchInput): Promise<TransferPreview>
  startTransferBatch(input: TransferBatchInput): Promise<{batchId: string; jobs: Job[]; skipped: number}>
  retryTransferBatch(batchId: string): Promise<{queued: number; skipped: number}>
  startTransfer?(input: {
    accountId: string
    target: Directory
    links: Array<{ url: string; code?: string }>
    options: ShareOptions
  }): Promise<Job[]>
  shareEntries(input: { accountId: string; entries: RemoteEntry[]; options: ShareOptions }): Promise<Job[]>
  reshare(input: { shareId: string; options: ShareOptions }): Promise<Job>
  batchReshare?(input: {
    shareIds: string[]
    optionsByProvider?: Partial<Record<Provider, ShareOptions>>
    options?: ShareOptions
  }): Promise<Job[]>
  checkShares?(ids?: string[]): Promise<ShareCheckSummary>
  syncShareStats(): Promise<{updated:number; failed:number; skipped:number}>
  clearFinishedJobs(ids: string[]): Promise<{ removed: number }>
  stopJobs(ids: string[]): Promise<{ stopped: number }>
  retryJob(id: string): Promise<void>
  cancelJob(id: string): Promise<void>
  copyShares(ids: string[]): Promise<string>
  exportShares(ids: string[]): Promise<string>
  exportSharesCsv?(ids: string[]): Promise<string>
  locateShare(id: string): Promise<{
    accountId: string
    provider: Provider
    directory: Directory
    remoteId: string
    name: string
    path: string
  } | void>
  mergeShares(ids: string[]): Promise<void>
  mergeCards(targetId: string, sourceId: string): Promise<Card>
  splitCard(cardId: string, shareIds?: string[]): Promise<Card[]>
  renameCard(id: string, title: string): Promise<Card>
  removeCard(id: string): Promise<void>
}

declare global {
  interface Window {
    panel?: PanelAPI
  }
}
