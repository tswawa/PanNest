<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import {
  AlertCircle,
  Copy,
  Download,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  LogOut,
  Pencil,
  RefreshCw,
  RotateCcw,
  Share2,
  Trash2,
  Upload,
  X,
} from 'lucide-vue-next'
import TopBar from './components/TopBar.vue'
import SideNav from './components/SideNav.vue'
import ConnectView from './components/ConnectView.vue'
import FilesView from './components/FilesView.vue'
import JobsView from './components/JobsView.vue'
import LibraryView from './components/LibraryView.vue'
import AccountsView from './components/AccountsView.vue'
import LoginDriveDialog from './components/LoginDriveDialog.vue'
import FolderPickerDialog from './components/FolderPickerDialog.vue'
import TransferDialog from './components/TransferDialog.vue'
import type { BatchSources } from './components/batchSources'
import ToastHost from './components/ToastHost.vue'
import WorkbenchDialog from './components/WorkbenchDialog.vue'
import FileTypeIcon from './components/FileTypeIcon.vue'
import ShareSettings from './components/ShareSettings.vue'
import {
  connectionNames,
  errorMessage,
  formatBytes,
  invalidFolderName,
  isActiveJob,
  isFailedJob,
  isInvalidShare,
  providerNames,
  quotaFull,
  rootDirectory,
  shareText,
  supports,
} from './components/workbench'
import type { Page, ToastMessage } from './components/workbench'
import type {
  Account,
  Card,
  ConflictPolicy,
  Directory,
  Job,
  LocalSelection,
  PanelAPI,
  PanelState,
  TransferBatchInput,
  TransferTarget,
  Provider,
  RemoteEntry,
  SearchEntry,
  Share,
  ShareCapabilities,
  ShareOptions,
  WebAccount,
  WebDrive,
} from './global'

type Modal =
  | 'upload'
  | 'share'
  | 'reshare'
  | 'create-folder'
  | 'rename-card'
  | 'rename-account'
  | 'rename-entry'
  | 'preview-links'
  | 'confirm'

type Result<T> = { ok: true; value: T } | { ok: false; error: string }

interface UploadTargetDraft {
  account: Account
  enabled: boolean
  target: Directory
  options: ShareOptions
}

interface UploadDraft {
  targets: UploadTargetDraft[]
  items: LocalSelection[]
  conflictPolicy: ConflictPolicy
  batchMode: boolean
  batchFolderName: string
}

interface ShareDraft {
  account: Account
  entries: RemoteEntry[]
  options: ShareOptions
}

interface ReshareDraft {
  account: Account
  share: Share
  options: ShareOptions
}

interface FolderDraft {
  account: Account
  parent: Directory
  name: string
}

interface RenameEntryDraft {
  account: Account
  entry: RemoteEntry
  name: string
}

interface Confirmation {
  kind: 'account' | 'card' | 'entries'
  id: string
  name: string
  webProvider?: WebDrive
  accountId?: string
  entries?: RemoteEntry[]
}

const panel = window.panel
const desktop = Boolean(panel)
const booting = ref(desktop)
const state = shallowRef<PanelState>({
  accounts: [],
  jobs: [],
  cards: [],
  selectedAccountId: null,
  loginWindow: { open: false, provider: null, accountId: null },
  web: { url: '', title: '', loading: false, error: null, visible: false },
  paths: { root: '', data: '', exports: '' },
})
const page = ref<Page>('files')
const loadError = ref('')
const pending = reactive(new Set<string>())
const directories = reactive<Record<string, Directory>>({})
const capabilities = reactive<Record<string, ShareCapabilities>>({})
const capabilityErrors = reactive<Record<string, string>>({})
const preferences = new Map<string, ShareOptions>()
const capabilityRequests = new Map<string, Promise<ShareCapabilities | undefined>>()
const refreshKey = ref(0)
const highlightedRemoteId = ref('')
const selectedShares = ref<string[]>([])
const copiedIds = reactive(new Set<string>())
const copyTimers = new Map<string, ReturnType<typeof setTimeout>>()
const toast = ref<ToastMessage | null>(null)
const modal = ref<Modal | null>(null)
const modalPreparing = ref(false)
const modalError = ref('')
const uploadDraft = ref<UploadDraft | null>(null)
const shareDraft = ref<ShareDraft | null>(null)
const reshareDraft = ref<ReshareDraft | null>(null)
const folderDraft = ref<FolderDraft | null>(null)
const renameEntryDraft = ref<RenameEntryDraft | null>(null)
const renameDraft = reactive({ id: '', name: '' })
const confirmation = ref<Confirmation | null>(null)
const previewIds = ref<string[]>([])

// Dedicated dialogs
const loginDriveOpen = ref(false)
const transferOpen = ref(false)
const transferDialog = ref<InstanceType<typeof TransferDialog>>()
let batchDraft: BatchSources = {}
let warehouseDraft: BatchSources = {}
let warehouseKey = ''
const transferError = ref('')
const transferSources = shallowRef<Share[]>([])
const transferFiles = shallowRef<LocalSelection[]>([])
const focusBatchId = ref('')
const folderPicker = ref<{
  mode: 'move' | 'upload-target'
  account: Account
  initialDir: Directory
  entries?: RemoteEntry[]
  uploadTargetIndex?: number
} | null>(null)
const folderPickerError = ref('')

let unsubscribe: (() => void) | undefined
let stateRevision = 0
let toastId = 0
let disposed = false
let loginAttempt: {
  provider: Provider
  accountId?: string
  accounts: Map<string, Account>
} | undefined

const activeAccountId = computed(() => state.value.activeAccountId || state.value.selectedAccountId)
const selectedAccount = computed(() => state.value.accounts.find(account => account.id === activeAccountId.value))
// Website sessions are display-only, never native file or transfer targets.
const webAccounts = computed(() => (state.value.webAccounts ?? []).map(account => {
  const { quota } = account
  if (quota && (!Number.isFinite(quota.used) || quota.used < 0 || !Number.isFinite(quota.total) || quota.total <= 0)) {
    return { ...account, quota: undefined }
  }
  return account
}))
const currentPage = computed<Page>(() =>
  page.value === 'files' && !selectedAccount.value && webAccounts.value.length ? 'accounts' : page.value,
)

const currentDir = computed<Directory>(() =>
  selectedAccount.value
    ? directories[selectedAccount.value.id] || rootDirectory(selectedAccount.value)
    : rootDirectory('baidu'),
)

const allShares = computed(() => state.value.cards.flatMap(card => card.shares))
const availableShareIds = computed(() => new Set(allShares.value.map(share => share.id)))
const selectedShareIds = computed(() => selectedShares.value.filter(id => availableShareIds.value.has(id)))
const previewShareIds = computed(() => previewIds.value.filter(id => availableShareIds.value.has(id)))

const previewPayload = computed(() => {
  const byId = new Map(allShares.value.map(share => [share.id, share]))
  return previewShareIds.value.map(id => shareText(byId.get(id)!)).join('\n\n')
})

const activeJobs = computed(() => state.value.jobs.filter(isActiveJob))
const failedJobs = computed(() => state.value.jobs.filter(isFailedJob))

const enabledUploadTargets = computed(() => (uploadDraft.value?.targets || []).filter(item => item.enabled))

const interfaceBusy = computed(
  () =>
    modalPreparing.value ||
    pending.has('select-account') ||
    pending.has('locate') ||
    pending.has('picker') ||
    pending.has('login') ||
    pending.has('open-web-drive'),
)
const modalBusy = computed(() =>
  [
    'upload-submit',
    'share-submit',
    'reshare-submit',
    'create-folder',
    'rename-account',
    'rename-card',
    'rename-entry',
    'remove-account',
    'remove-card',
    'delete-entries',
  ].some(key => pending.has(key)),
)
const modalAccount = computed(
  () =>
    shareDraft.value?.account ||
    reshareDraft.value?.account ||
    folderDraft.value?.account ||
    renameEntryDraft.value?.account,
)
const modalTitle = computed(
  () =>
    ({
      upload: enabledUploadTargets.value.length > 1 ? `同步上传 (${enabledUploadTargets.value.length} 个网盘)` : '上传与分享',
      share: '分享文件',
      reshare: '重新分享',
      'create-folder': '新建文件夹',
      'rename-card': '重命名卡片',
      'rename-account': '重命名账号',
      'rename-entry': '重命名',
      'preview-links': '纯链接',
      confirm:
        confirmation.value?.kind === 'account'
          ? '退出账号'
          : confirmation.value?.kind === 'entries'
            ? '删除网盘文件'
            : '删除记录',
    })[modal.value || 'confirm'],
)

const conflictPolicies: { value: ConflictPolicy; label: string }[] = [
  { value: 'stop', label: '遇同名停止' },
  { value: 'skip', label: '跳过已有' },
  { value: 'keep_both', label: '保留两份' },
]

function notify(text: string, kind: 'success' | 'error' = 'success') {
  if (!disposed) toast.value = { id: ++toastId, text, kind }
}

async function run<T>(
  key: string,
  action: (api: PanelAPI) => Promise<T>,
  destination: 'toast' | 'modal' | 'silent' = 'toast',
): Promise<Result<T>> {
  if (pending.has(key)) return { ok: false, error: '操作进行中' }
  pending.add(key)
  if (destination === 'modal') modalError.value = ''
  try {
    if (!panel) throw new Error('桌面连接未就绪')
    return { ok: true, value: await action(panel) }
  } catch (cause) {
    const error = errorMessage(cause)
    if (!disposed) {
      if (destination === 'modal') modalError.value = error
      else if (destination === 'toast') notify(error, 'error')
    }
    return { ok: false, error }
  } finally {
    pending.delete(key)
  }
}

function acceptState(next: PanelState) {
  if (disposed) return
  const previousLogin = state.value.loginWindow
  const previousWeb = webAccounts.value
  const previousAccounts = new Map(state.value.accounts.map(account => [account.id, account]))
  const previousJobs = new Map(state.value.jobs.map(job => [job.id, job.status]))

  if (!loginAttempt && next.loginWindow?.open && next.loginWindow.provider) {
    loginAttempt = {
      provider: next.loginWindow.provider,
      accountId: next.loginWindow.accountId || undefined,
      accounts: new Map(state.value.accounts.map(account => [account.id, { ...account }])),
    }
  }

  stateRevision++
  state.value = next
  loadError.value = ''

  if (stateRevision > 1) {
    const connected = webAccounts.value.find(account =>
      account.connection === 'connected' && !pending.has(`check-web:${account.provider}`) &&
      !previousWeb.some(prior => prior.provider === account.provider && prior.connection === 'connected'),
    )
    if (connected) {
      page.value = 'accounts'
      notify(`已连接：${connected.name}`)
    }
  }

  const ids = new Set(next.cards.flatMap(card => card.shares.map(share => share.id)))
  selectedShares.value = selectedShares.value.filter(id => ids.has(id))

  if (loginAttempt && !next.loginWindow?.open) {
    const attempt = loginAttempt
    const connected = next.accounts.find(account => {
      if (
        account.id !== (attempt.accountId || next.selectedAccountId) ||
        account.provider !== attempt.provider ||
        account.connection !== 'connected'
      ) return false
      const prior = attempt.accounts.get(account.id)
      return !prior || prior.connection !== 'connected' ||
        prior.remoteUserId !== account.remoteUserId || prior.updatedAt !== account.updatedAt
    })
    if (connected) {
      directories[connected.id] = rootDirectory(connected)
      highlightedRemoteId.value = ''
      page.value = 'files'
      refreshKey.value++
      notify(`已连接：${connected.name}`)
      loginAttempt = undefined
    } else if (previousLogin?.open) {
      loginAttempt = undefined
    }
  }

  const expiredAccounts = next.accounts.filter(account => {
    const prior = previousAccounts.get(account.id)
    return account.connection === 'login_required' && prior && prior.connection !== 'login_required'
  })
  if (expiredAccounts.length) {
    notify(
      expiredAccounts.length === 1
        ? `${expiredAccounts[0]!.name} 登录失效，请重新登录`
        : `${expiredAccounts.length} 个账号登录失效，请重新登录`,
      'error',
    )
  }

  if (
    page.value === 'files' &&
    next.jobs.some(
      job =>
        (job.kind === 'upload' || job.kind === 'transfer') &&
        job.status === 'completed' &&
        previousJobs.has(job.id) &&
        previousJobs.get(job.id) !== 'completed' &&
        job.accountId === selectedAccount.value?.id &&
        job.target.path === currentDir.value.path,
    )
  ) {
    refreshKey.value++
  }
}

async function pullState(api: PanelAPI) {
  const revision = stateRevision
  const next = await api.getState()
  if (revision === stateRevision) acceptState(next)
}

async function refreshState() {
  const result = await run('state', pullState)
  if (!result.ok) loadError.value = result.error
}

function openLoginPicker() {
  if (!interfaceBusy.value && !modal.value) loginDriveOpen.value = true
}

async function chooseLoginProvider(provider: Provider) {
  const result = await loginAccount(provider)
  if (result?.ok) loginDriveOpen.value = false
}

async function openWebDrive(provider: WebDrive) {
  if (interfaceBusy.value) return
  const result = await run('open-web-drive', async api => {
    if (!(await api.openWebDrive(provider)).opened) throw new Error('网页版窗口未能打开')
  })
  if (result.ok) loginDriveOpen.value = false
}

async function checkWebDrive(provider: WebDrive) {
  const result = await run(`check-web:${provider}`, async api => {
    const account = await api.checkWebDrive(provider)
    await pullState(api)
    return account
  })
  if (!result.ok) return
  if (result.value?.connection === 'connected') notify(`已连接：${result.value.name}`)
  else if (result.value?.connection === 'login_required') notify('登录失效，请重新登录', 'error')
  else notify('暂时无法确认登录状态，请打开网页版后重试', 'error')
}

async function loginAccount(provider: Provider, accountId?: string) {
  if (pending.has('login')) return
  const startedAttempt = !state.value.loginWindow?.open
  if (startedAttempt) {
    loginAttempt = {
      provider,
      accountId,
      accounts: new Map(state.value.accounts.map(account => [account.id, { ...account }])),
    }
  }
  const result = await run('login', async api => {
    const response = await api.loginAccount(provider, accountId)
    if (!response.opened) throw new Error('登录窗口未能打开')
    await pullState(api)
  })
  if (!result.ok && startedAttempt) loginAttempt = undefined
  return result
}

async function activateAccount(id: string) {
  if (interfaceBusy.value) return
  const account = state.value.accounts.find(item => item.id === id)
  if (!account) return
  if (id === selectedAccount.value?.id) {
    page.value = 'files'
    return
  }
  const result = await run('select-account', async api => {
    await api.selectAccount(id)
    await pullState(api)
  })
  if (result.ok) page.value = 'files'
}

async function openPlatform(account: Account | undefined = selectedAccount.value, directory?: Directory) {
  if (!account || interfaceBusy.value) return
  const latest = state.value.accounts.find(item => item.id === account.id)
  if (!latest) return
  if (latest.connection === 'login_required') {
    await loginAccount(latest.provider, latest.id)
    return
  }
  await run(`platform:${account.id}`, async api => {
    const result = await api.openPlatform(account.id, directory)
    if (!result.opened) throw new Error('官网窗口未能打开')
  })
}

async function checkAccount(account: Account) {
  const result = await run(`check:${account.id}`, async api => {
    const inspection = await api.checkAccount(account.id)
    await pullState(api)
    return inspection
  })
  if (!result.ok) return
  if (account.id === selectedAccount.value?.id) refreshKey.value++
  notify(connectionNames[result.value.connection], result.value.connection === 'connected' ? 'success' : 'error')
}

function navigate(directory: Directory) {
  if (!selectedAccount.value || interfaceBusy.value) return
  directories[selectedAccount.value.id] = { ...directory }
  highlightedRemoteId.value = ''
}

async function jumpSearchResult(entry: SearchEntry) {
  if (interfaceBusy.value) return
  if (entry.accountId !== selectedAccount.value?.id) {
    await activateAccount(entry.accountId)
  }
  const parentPath = entry.path.split('/').slice(0, -1).join('/') || '/'
  const parentName = parentPath === '/' ? '/' : parentPath.split('/').pop() || '/'
  if (entry.isDirectory) {
    directories[entry.accountId] = { id: entry.id, path: entry.path, name: entry.name }
  } else if (entry.provider !== 'baidu') {
    const account = state.value.accounts.find(account => account.id === entry.accountId)
    const root = rootDirectory(account || entry.provider)
    const pid = entry.parentId ?? root.id
    directories[entry.accountId] =
      pid === root.id
        ? root
        : { id: pid, path: parentPath === '/' ? '/所在目录' : parentPath, name: parentPath === '/' ? '所在目录' : parentName }
  } else {
    directories[entry.accountId] = { id: entry.parentId || parentPath, path: parentPath, name: parentName }
  }
  highlightedRemoteId.value = entry.isDirectory ? '' : entry.id
  page.value = 'files'
  refreshKey.value++
}

async function prepareDialog(kind: Modal, prepare: () => void | Promise<void> = () => {}) {
  if (modal.value || interfaceBusy.value) return
  modalPreparing.value = true
  modalError.value = ''
  try {
    await prepare()
    if (!disposed) modal.value = kind
  } catch (cause) {
    notify(errorMessage(cause), 'error')
  } finally {
    modalPreparing.value = false
  }
}

function closeModal() {
  if (modalBusy.value) return
  modal.value = null
  modalError.value = ''
  uploadDraft.value = null
  shareDraft.value = null
  reshareDraft.value = null
  folderDraft.value = null
  renameEntryDraft.value = null
  confirmation.value = null
}

function normalizedOptions(id: string, autoShare: boolean): ShareOptions {
  const caps = capabilities[id]
  const previous = preferences.get(id)
  const passwordMode =
    previous && caps?.passwordModes.includes(previous.passwordMode)
      ? previous.passwordMode
      : caps?.passwordModes.includes('random')
        ? 'random'
        : caps?.passwordModes[0] || 'none'
  return {
    passwordMode,
    password: passwordMode === 'custom' ? previous?.password || '' : undefined,
    expireDays:
      previous && caps?.expireDays.includes(previous.expireDays)
        ? previous.expireDays
        : caps?.expireDays.includes(7)
          ? 7
          : caps?.expireDays[0] ?? 0,
    autoShare,
    conflictPolicy: previous?.conflictPolicy ?? 'stop',
  }
}

async function loadCapabilities(id: string, force = false): Promise<ShareCapabilities | undefined> {
  if (capabilities[id] && !force) return capabilities[id]
  const existing = capabilityRequests.get(id)
  if (existing) return existing
  const request = (async () => {
    const result = await run(
      `capabilities:${id}`,
      async api => {
        const caps = await api.getCapabilities(id)
        if (!caps.passwordModes.length || !caps.expireDays.length) throw new Error('分享设置不可用')
        return caps
      },
      'silent',
    )
    if (!result.ok) {
      capabilityErrors[id] = result.error
      delete capabilities[id]
      return undefined
    }
    capabilities[id] = result.value
    capabilityErrors[id] = ''
    for (const draft of [shareDraft.value, reshareDraft.value]) {
      if (!draft || draft.account.id !== id) continue
      const fallback = normalizedOptions(id, draft.options.autoShare)
      if (!result.value.passwordModes.includes(draft.options.passwordMode)) draft.options.passwordMode = fallback.passwordMode
      if (!result.value.expireDays.includes(draft.options.expireDays)) draft.options.expireDays = fallback.expireDays
    }
    if (uploadDraft.value) {
      for (const target of uploadDraft.value.targets) {
        if (target.account.id !== id) continue
        const fallback = normalizedOptions(id, target.options.autoShare)
        if (!result.value.passwordModes.includes(target.options.passwordMode)) target.options.passwordMode = fallback.passwordMode
        if (!result.value.expireDays.includes(target.options.expireDays)) target.options.expireDays = fallback.expireDays
      }
    }
    return result.value
  })()
  capabilityRequests.set(id, request)
  try {
    return await request
  } finally {
    capabilityRequests.delete(id)
  }
}

function uploadSnapshot(target: Directory) {
  const account = selectedAccount.value
  if (!account || !supports(account, 'upload') || account.connection === 'login_required') {
    notify('请先登录账号', 'error')
    return
  }
  return { account: { ...account }, target: { ...target } }
}

async function setUploadDraft(snapshot: { account: Account; target: Directory }, items: LocalSelection[]) {
  const candidates = state.value.accounts.filter(
    account => supports(account, 'upload') && (account.id === snapshot.account.id || account.connection === 'connected'),
  )
  await Promise.all(candidates.filter(account => supports(account, 'share')).map(account => loadCapabilities(account.id)))
  if (disposed) return

  const targets: UploadTargetDraft[] = candidates.map(account => {
    const isPrimary = account.id === snapshot.account.id
    return {
      account: { ...account },
      enabled: isPrimary && !quotaFull(account),
      target: isPrimary ? { ...snapshot.target } : { ...(directories[account.id] || rootDirectory(account)) },
      options: normalizedOptions(
        account.id,
        supports(account, 'share') && (preferences.get(account.id)?.autoShare ?? Boolean(capabilities[account.id])),
      ),
    }
  })

  uploadDraft.value = {
    targets,
    items: items.map(item => ({ ...item, paths: [...item.paths] })),
    conflictPolicy: preferences.get(snapshot.account.id)?.conflictPolicy ?? 'stop',
    batchMode: false,
    batchFolderName: '',
  }
  modalError.value = ''
  modal.value = 'upload'
}

async function toggleUploadTarget(index: number, checked: boolean) {
  const draft = uploadDraft.value
  if (!draft) return
  const item = draft.targets[index]
  if (!item) return
  item.enabled = checked
  if (checked && supports(item.account, 'share') && !capabilities[item.account.id]) {
    await loadCapabilities(item.account.id)
  }
}

function pickUploadTargetFolder(index: number) {
  const draft = uploadDraft.value
  const item = draft?.targets[index]
  if (!item) return
  folderPickerError.value = ''
  folderPicker.value = {
    mode: 'upload-target',
    account: { ...item.account },
    initialDir: { ...item.target },
    uploadTargetIndex: index,
  }
}

async function chooseLocal(kind: 'files' | 'folder', target: Directory) {
  if (modal.value || interfaceBusy.value) return
  const snapshot = uploadSnapshot(target)
  if (!snapshot) return
  modalPreparing.value = true
  try {
    const result = await run('picker', api => api.selectLocalFiles(kind))
    if (result.ok && result.value.length) await setUploadDraft(snapshot, result.value)
  } catch (cause) {
    notify(errorMessage(cause), 'error')
  } finally {
    modalPreparing.value = false
  }
}

async function dropLocal(files: File[], target: Directory) {
  if (modal.value || interfaceBusy.value || !panel || !files.length) return
  const snapshot = uploadSnapshot(target)
  if (!snapshot) return
  modalPreparing.value = true
  try {
    const paths = panel.getDroppedPaths(files)
    if (paths.length !== files.length || paths.some(path => !path)) throw new Error('无法读取拖放文件的本地路径')
    await setUploadDraft(
      snapshot,
      files.map((file, index) => ({ paths: [paths[index]!], name: file.name, size: file.size })),
    )
  } catch (cause) {
    notify(errorMessage(cause), 'error')
  } finally {
    modalPreparing.value = false
  }
}

function removeUploadItem(index: number) {
  const draft = uploadDraft.value
  if (!draft || modalBusy.value) return
  draft.items.splice(index, 1)
  if (draft.items.length < 2) {
    draft.batchMode = false
    draft.batchFolderName = ''
  }
}

function setBatchMode(enabled: boolean) {
  const draft = uploadDraft.value
  if (!draft || modalBusy.value) return
  draft.batchMode = enabled
  if (enabled && !draft.batchFolderName.trim()) {
    const now = new Date()
    const pad = (value: number) => String(value).padStart(2, '0')
    draft.batchFolderName = `批次-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  }
}

function validateOptions(id: string, options: ShareOptions) {
  const account = state.value.accounts.find(account => account.id === id)
  if (!account) return '账号已退出'
  if (!options.autoShare) return ''
  if (!supports(account, 'share')) return '暂不支持分享'
  const caps = capabilities[id]
  if (!caps) return capabilityErrors[id] || '分享设置不可用'
  if (!caps.passwordModes.includes(options.passwordMode) || !caps.expireDays.includes(options.expireDays)) {
    return '当前网盘不支持所选分享设置'
  }
  if (options.passwordMode === 'custom' && !/^[a-z0-9]{4}$/.test(options.password?.trim() || '')) {
    return '提取码须为 4 位小写字母或数字'
  }
  return ''
}

function submittedOptions(options: ShareOptions, conflictPolicy?: ConflictPolicy): ShareOptions {
  return {
    passwordMode: options.passwordMode,
    password: options.passwordMode === 'custom' ? options.password?.trim() : undefined,
    expireDays: options.expireDays,
    autoShare: options.autoShare,
    conflictPolicy: conflictPolicy ?? options.conflictPolicy ?? 'stop',
  }
}

async function submitUpload() {
  const draft = uploadDraft.value
  if (!draft) return
  const paths = [...new Set(draft.items.flatMap(item => item.paths))]
  if (!paths.length) {
    modalError.value = '未选择文件'
    return
  }
  const activeTargets = draft.targets.filter(item => item.enabled)
  if (!activeTargets.length) {
    modalError.value = draft.targets.every(item => quotaFull(item.account)) ? '网盘空间已满，请清理空间或更换账号' : '请至少选择一个目标网盘账号'
    return
  }

  let batchName = ''
  if (draft.batchMode && draft.items.length >= 2) {
    batchName = draft.batchFolderName.trim()
    if (invalidFolderName(batchName)) {
      modalError.value = '文件夹名称无效'
      return
    }
  }

  for (const target of activeTargets) {
    if (!supports(state.value.accounts.find(account => account.id === target.account.id), 'upload')) {
      modalError.value = `${target.account.name}：暂不支持上传`
      return
    }
    const validation = validateOptions(target.account.id, target.options)
    if (validation) {
      modalError.value = `${target.account.name}：${validation}`
      return
    }
  }

  const payloadTargets = activeTargets.map(target => {
    const options = submittedOptions(target.options, draft.conflictPolicy)
    if (batchName) options.batchFolderName = batchName
    return { accountId: target.account.id, target: { ...target.target }, options }
  })

  const result = await run(
    'upload-submit',
    async api => {
      if (payloadTargets.length >= 2 && api.startMultiUpload) {
        const res = await api.startMultiUpload({ targets: payloadTargets, paths })
        if (!res.jobs.length) throw new Error('未创建上传任务')
        return res.jobs
      }
      const single = payloadTargets[0]!
      const jobs = await api.startUpload({
        accountId: single.accountId,
        paths,
        target: single.target,
        options: single.options,
      })
      if (!jobs.length) throw new Error('未创建上传任务')
      return jobs
    },
    'modal',
  )
  if (!result.ok) return
  for (const target of payloadTargets) {
    preferences.set(target.accountId, submittedOptions(target.options, draft.conflictPolicy))
    directories[target.accountId] = { ...target.target }
  }
  closeModal()
  notify(
    payloadTargets.length >= 2
      ? `已并行提交到 ${payloadTargets.length} 个网盘（${result.value.length} 个任务）`
      : `已加入 ${result.value.length} 个上传任务`,
  )
  await refreshState()
}

// Batch Transfer
function openTransferDialog(ids: string[] = [], files: LocalSelection[] = []) {
  if (!selectedAccount.value || !state.value.accounts.some(account => supports(account, files.length ? 'upload' : 'transfer'))) return
  const byId = new Map(allShares.value.map(share => [share.id, share]))
  const sources = ids.map(id => byId.get(id)).filter((share): share is Share => !!share && !isInvalidShare(share))
  if (sources.length !== ids.length) {
    notify('请选择未过期且未撤销的分享', 'error')
    return
  }
  transferSources.value = sources
  if (sources.length && warehouseKey !== JSON.stringify(ids)) {
    warehouseKey = JSON.stringify(ids)
    warehouseDraft = {}
  }
  transferFiles.value = files
  transferError.value = ''
  transferOpen.value = true
}

function closeTransfer(submitted?: 'files' | 'links') {
  const saved = transferDialog.value?.snapshot() ?? {}
  if (submitted === 'files') { delete saved.files; saved.local = !saved.links?.raw && !saved.links?.retained.links.length }
  if (submitted === 'links') { delete saved.links; saved.local = !!saved.files?.length }
  if (transferSources.value.length) warehouseDraft = saved
  else batchDraft = saved
  transferOpen.value = false
  transferSources.value = []
  transferFiles.value = []
}

function dropOnTasks(files: File[]) {
  if (!panel || !files.length || transferOpen.value || interfaceBusy.value || !state.value.accounts.some(account => supports(account, 'upload'))) return
  const paths = panel.getDroppedPaths(files)
  if (paths.length !== files.length) return notify('请从资源管理器拖入本机文件', 'error')
  openTransferDialog([], files.map((file,i) => ({name:file.name, paths:[paths[i]!], size:file.size})))
}

async function submitLocalBatch(payload: { paths: string[]; targets: TransferTarget[]; autoMerge?: boolean }) {
  transferError.value = ''
  if (payload.targets.some(target => !supports(state.value.accounts.find(account => account.id === target.accountId), 'upload') || (target.options.autoShare && !supports(state.value.accounts.find(account => account.id === target.accountId), 'share')))) {
    transferError.value = '目标账号不支持所选操作'
    return
  }
  const result = await run('transfer-submit', async api => {
    if (!api.startMultiUpload) throw new Error('当前版本不支持批量上传')
    return api.startMultiUpload({ ...payload, asBatch:true })
  }, 'silent')
  if (!result.ok) { transferError.value = result.error; return }
  closeTransfer('files')
  focusBatchId.value = result.value.batchId || ''
  page.value = 'jobs'
  notify(`已加入 ${result.value.jobs.length} 个上传任务`)
  await refreshState()
}

async function submitTransfer(payload: TransferBatchInput) {
  transferError.value = ''
  if (payload.targets.some(target => !supports(state.value.accounts.find(account => account.id === target.accountId), payload.mode === 'cross' ? 'upload' : 'transfer') || (target.options.autoShare && !supports(state.value.accounts.find(account => account.id === target.accountId), 'share')))) {
    transferError.value = '目标账号不支持所选操作'
    return
  }
  const result = await run('transfer-submit', api => api.startTransferBatch(payload), 'silent')
  if (!result.ok) {
    transferError.value = result.error
    return
  }
  closeTransfer('links')
  focusBatchId.value = result.value.batchId
  page.value = 'jobs'
  notify(`已加入 ${result.value.jobs.length} 个转存任务`)
  await refreshState()
}

async function retryTransferBatch(batchId: string) {
  const result = await run('retry-batch', api => api.retryTransferBatch(batchId))
  if (!result.ok) return
  const { queued, skipped } = result.value
  notify(`已重新排队 ${queued} 项${skipped ? `，${skipped} 项需单独核对` : ''}`)
  await refreshState()
}

// Share / Reshare / Check / CSV
async function shareDialog(entries: RemoteEntry[]) {
  const account = state.value.accounts.find(a => a.id === entries[0]?.accountId) || selectedAccount.value
  if (!account || !supports(account, 'share') || !entries.length) return
  if (entries.some(entry => entry.accountId !== account.id || entry.provider !== account.provider)) {
    notify('文件与当前账号不一致', 'error')
    return
  }
  const snapshot = { ...account }
  await prepareDialog('share', async () => {
    await loadCapabilities(snapshot.id)
    shareDraft.value = {
      account: snapshot,
      entries: entries.map(entry => ({ ...entry })),
      options: normalizedOptions(snapshot.id, true),
    }
  })
}

async function submitShare() {
  const draft = shareDraft.value
  if (!draft) return
  const validation = validateOptions(draft.account.id, draft.options)
  if (validation) {
    modalError.value = validation
    return
  }
  const options = submittedOptions(draft.options)
  const result = await run(
    'share-submit',
    async api => {
      const jobs = await api.shareEntries({
        accountId: draft.account.id,
        entries: draft.entries.map(entry => ({ ...entry })),
        options,
      })
      if (!jobs.length) throw new Error('未创建分享任务')
      return jobs
    },
    'modal',
  )
  if (!result.ok) return
  preferences.set(draft.account.id, options)
  closeModal()
  notify(`已创建 ${result.value.length} 个分享任务`)
  await refreshState()
}

async function reshareDialog(share: Share) {
  const account = state.value.accounts.find(item => item.id === share.accountId)
  if (!account) {
    notify('账号已退出', 'error')
    return
  }
  if (!supports(account, 'share')) return
  const snapshot = { ...account }
  await prepareDialog('reshare', async () => {
    await loadCapabilities(snapshot.id)
    reshareDraft.value = {
      account: snapshot,
      share: { ...share },
      options: normalizedOptions(snapshot.id, true),
    }
  })
}

async function submitReshare() {
  const draft = reshareDraft.value
  if (!draft) return
  const validation = validateOptions(draft.account.id, draft.options)
  if (validation) {
    modalError.value = validation
    return
  }
  const options = submittedOptions(draft.options)
  const result = await run('reshare-submit', api => api.reshare({ shareId: draft.share.id, options }), 'modal')
  if (!result.ok) return
  preferences.set(draft.account.id, options)
  closeModal()
  notify('已提交重新分享任务')
  await refreshState()
}

async function syncShareStats() {
  const result = await run('sync-stats', async api => {
    const summary = await api.syncShareStats()
    await pullState(api)
    return summary
  })
  if (!result.ok) return
  const { updated, failed, skipped } = result.value
  if (failed) notify(`已更新 ${updated} 条，${failed} 个账号暂时无法同步`, 'error')
  else if (updated) notify(`已更新 ${updated} 条分享统计`)
  else notify(skipped ? '账号忙碌、未登录或刚刚同步过' : '网盘暂未返回统计数据')
}

async function checkShares(ids?: string[]) {
  const result = await run('check-shares', async api => {
    if (!api.checkShares) throw new Error('当前版本暂不支持有效性检测')
    const summary = await api.checkShares(ids)
    await pullState(api)
    return summary
  })
  if (!result.ok) return
  const s = result.value
  const bad = s.expired + s.revoked
  const pending = s.unknown + s.errors.length
  notify(
    bad || pending
      ? `有效 ${s.active} 条，失效/过期 ${bad} 条${pending ? `，待确认 ${pending} 条` : ''}`
      : `检测 ${s.checked} 条：全部有效`,
    bad || pending ? 'error' : 'success',
  )
}

async function batchReshare(ids: string[]) {
  const eligible = new Set(allShares.value.filter(share => supports(state.value.accounts.find(account => account.id === share.accountId), 'share')).map(share => share.id))
  ids = ids.filter(id => eligible.has(id))
  if (!ids.length) return
  const result = await run('batch-reshare', async api => {
    if (!api.batchReshare) throw new Error('当前版本暂不支持批量补链')
    const optionsByProvider: Partial<Record<Provider, ShareOptions>> = {}
    const shares = allShares.value.filter(share => ids.includes(share.id))
    for (const share of shares) {
      if (!await loadCapabilities(share.accountId)) throw new Error(`${share.name}：分享设置不可用`)
      const options = optionsByProvider[share.provider] || normalizedOptions(share.accountId, true)
      const validation = validateOptions(share.accountId, options)
      if (validation) throw new Error(`${share.name}：${validation}`)
      optionsByProvider[share.provider] = submittedOptions(options)
    }
    const jobs = await api.batchReshare({ shareIds: ids, optionsByProvider })
    await pullState(api)
    return jobs
  })
  if (result.ok) notify(`已提交 ${result.value.length} 个补链任务`)
}

// Remote file CRUD
async function createFolderDialog() {
  const account = selectedAccount.value
  if (!account || !supports(account, 'createFolder')) return
  await prepareDialog('create-folder', () => {
    folderDraft.value = { account: { ...account }, parent: { ...currentDir.value }, name: '' }
  })
}

async function submitFolder() {
  const draft = folderDraft.value
  if (!draft) return
  const name = draft.name.trim()
  if (invalidFolderName(name)) {
    modalError.value = '文件夹名称无效'
    return
  }
  const result = await run('create-folder', api => api.createFolder(draft.account.id, { ...draft.parent }, name), 'modal')
  if (!result.ok) return
  closeModal()
  if (selectedAccount.value?.id === draft.account.id && currentDir.value.path === draft.parent.path) refreshKey.value++
  notify('文件夹已创建')
}

async function openRenameEntry(entry: RemoteEntry) {
  const account = selectedAccount.value
  if (!supports(account, 'rename') || !account) return
  await prepareDialog('rename-entry', () => {
    renameEntryDraft.value = { account: { ...account }, entry: { ...entry }, name: entry.name }
  })
}

async function submitRenameEntry() {
  const draft = renameEntryDraft.value
  if (!draft) return
  const newName = draft.name.trim()
  if (invalidFolderName(newName)) {
    modalError.value = '名称无效'
    return
  }
  const result = await run(
    'rename-entry',
    async api => {
      if (!api.renameEntry) throw new Error('暂不支持重命名')
      return api.renameEntry({ accountId: draft.account.id, entry: draft.entry, newName })
    },
    'modal',
  )
  if (!result.ok) return
  closeModal()
  refreshKey.value++
  notify('已重命名')
}

function openMoveEntries(entries: RemoteEntry[]) {
  const account = selectedAccount.value
  if (!account || !supports(account, 'move') || !entries.length) return
  folderPickerError.value = ''
  folderPicker.value = {
    mode: 'move',
    account: { ...account },
    initialDir: { ...currentDir.value },
    entries: entries.map(e => ({ ...e })),
  }
}

async function confirmFolderPicker(target: Directory) {
  const picker = folderPicker.value
  if (!picker) return
  if (picker.mode === 'upload-target' && uploadDraft.value && picker.uploadTargetIndex !== undefined) {
    const row = uploadDraft.value.targets[picker.uploadTargetIndex]
    if (row) row.target = { ...target }
    folderPicker.value = null
    return
  }
  if (picker.mode === 'move' && picker.entries?.length) {
    folderPickerError.value = ''
    const res = await run(
      'move-entries',
      async api => {
        if (!api.moveEntries) throw new Error('暂不支持移动')
        return api.moveEntries({ accountId: picker.account.id, entries: picker.entries!, target })
      },
      'silent',
    )
    if (!res.ok) {
      folderPickerError.value = res.error
      return
    }
    folderPicker.value = null
    refreshKey.value++
    notify(`已移动 ${res.value.moved} 项到 ${target.path}`)
  }
}

async function confirmDeleteEntries(entries: RemoteEntry[]) {
  const account = selectedAccount.value
  if (!account || !supports(account, 'remove') || !entries.length) return
  await prepareDialog('confirm', () => {
    confirmation.value = {
      kind: 'entries',
      id: entries[0]!.id,
      name: entries.length === 1 ? entries[0]!.name : `${entries[0]!.name} 等 ${entries.length} 项`,
      accountId: account.id,
      entries: entries.map(e => ({ ...e })),
    }
  })
}

async function renameAccountDialog(account: Account) {
  await prepareDialog('rename-account', () => {
    renameDraft.id = account.id
    renameDraft.name = account.name
  })
}

async function renameCardDialog(card: Card) {
  const original = state.value.cards.find(item => item.id === card.id) || card
  await prepareDialog('rename-card', () => {
    renameDraft.id = original.id
    renameDraft.name = original.title
  })
}

async function submitRename() {
  const name = renameDraft.name.trim()
  if (!name) {
    modalError.value = '名称不能为空'
    return
  }
  const kind = modal.value
  const result = await run(
    kind === 'rename-account' ? 'rename-account' : 'rename-card',
    async api => {
      if (kind === 'rename-account') await api.renameAccount(renameDraft.id, name)
      else await api.renameCard(renameDraft.id, name)
      await pullState(api)
    },
    'modal',
  )
  if (result.ok) {
    closeModal()
    notify('名称已更新')
  }
}

async function confirmAccountRemoval(account: Account) {
  await prepareDialog('confirm', () => {
    confirmation.value = { kind: 'account', id: account.id, name: account.name }
  })
}

async function confirmWebRemoval(account: WebAccount) {
  await prepareDialog('confirm', () => {
    confirmation.value = {
      kind: 'account', id: account.id, webProvider: account.provider,
      name: `${account.name} · ${providerNames[account.provider]}网页版`,
    }
  })
}

async function confirmCardRemoval(card: Card) {
  await prepareDialog('confirm', () => {
    confirmation.value = {
      kind: 'card',
      id: card.id,
      name: card.title || card.shares[0]?.name || '分享记录',
    }
  })
}

async function submitRemoval() {
  const item = confirmation.value
  if (!item) return
  if (item.kind === 'entries' && item.accountId && item.entries?.length) {
    const res = await run(
      'delete-entries',
      async api => {
        if (!api.deleteEntries) throw new Error('暂不支持删除远端文件')
        return api.deleteEntries({ accountId: item.accountId!, entries: item.entries! })
      },
      'modal',
    )
    if (!res.ok) return
    closeModal()
    refreshKey.value++
    notify(`已删除 ${res.value.removed} 项`)
    return
  }

  const result = await run(
    item.kind === 'account' ? 'remove-account' : 'remove-card',
    async api => {
      if (item.webProvider) await api.removeWebDrive(item.webProvider)
      else if (item.kind === 'account') await api.removeAccount(item.id)
      else await api.removeCard(item.id)
      await pullState(api)
    },
    'modal',
  )
  if (!result.ok) return
  if (item.kind === 'account' && !item.webProvider) {
    delete directories[item.id]
    delete capabilities[item.id]
    delete capabilityErrors[item.id]
    preferences.delete(item.id)
  }
  closeModal()
  notify(item.kind === 'account' ? '已退出账号' : '记录已删除')
}

async function stopJobs(ids: string[]) {
  const result = await run('stop-jobs', async api => {
    const response = await api.stopJobs([...ids])
    await pullState(api)
    return response
  })
  if (result.ok) notify(`已停止 ${result.value.stopped} 个任务`)
}

async function clearFinishedJobs(ids: string[]) {
  const result = await run('clear-jobs', async api => {
    const response = await api.clearFinishedJobs([...ids])
    await pullState(api)
    return response
  })
  if (result.ok) notify(`已清理 ${result.value.removed} 条任务`)
}

async function jobAction(job: Job, action: 'retry' | 'cancel') {
  const result = await run(`job:${job.id}`, async api => {
    if (action === 'retry') await api.retryJob(job.id)
    else await api.cancelJob(job.id)
    await pullState(api)
  })
  if (result.ok) notify(action === 'retry' ? '任务已重新提交' : '任务已取消')
}

async function copyShares(ids: string[]) {
  if (!ids.length) return
  const result = await run('copy', api => api.copyShares([...ids]), modal.value === 'preview-links' ? 'modal' : 'toast')
  if (!result.ok) return
  for (const id of ids) {
    clearTimeout(copyTimers.get(id))
    copiedIds.add(id)
    copyTimers.set(
      id,
      setTimeout(() => {
        copiedIds.delete(id)
        copyTimers.delete(id)
      }, 1800),
    )
  }
  notify(`已复制 ${ids.length} 条链接`)
}

async function exportShares(ids: string[]) {
  if (!ids.length) return
  const result = await run('export', api => api.exportShares([...ids]), modal.value === 'preview-links' ? 'modal' : 'toast')
  if (result.ok && result.value) notify('已导出 TXT')
}

async function exportSharesCsv(ids: string[]) {
  if (!ids.length) return
  const result = await run('export-csv', async api => {
    if (!api.exportSharesCsv) throw new Error('暂不支持 CSV 导出')
    return api.exportSharesCsv([...ids])
  })
  if (result.ok && result.value) notify('已导出 CSV 表格')
}

async function previewLinks(ids: string[]) {
  await prepareDialog('preview-links', () => {
    previewIds.value = [...ids]
  })
}

async function regroup(kind: 'merge' | 'split', operation: (api: PanelAPI) => Promise<unknown>) {
  const result = await run(kind, async api => {
    await operation(api)
    await pullState(api)
  })
  if (result.ok) {
    selectedShares.value = []
    notify(kind === 'merge' ? '已合并卡片' : '已拆分卡片')
  }
}

function mergeShares(ids: string[]) {
  return regroup('merge', api => api.mergeShares([...ids]))
}

function mergeCards(target: string, source: string) {
  return regroup('merge', api => api.mergeCards(target, source))
}

function splitCard(id: string, ids?: string[]) {
  return regroup('split', api => api.splitCard(id, ids && [...ids]))
}

async function locateShare(share: Share) {
  if (interfaceBusy.value) return
  if (!state.value.accounts.some(account => account.id === share.accountId)) {
    notify('账号已退出', 'error')
    return
  }
  const result = await run('locate', async api => {
    await api.selectAccount(share.accountId)
    const location = await api.locateShare(share.id)
    if (location && (location.accountId !== share.accountId || location.provider !== share.provider)) {
      throw new Error('定位结果与分享账号不一致')
    }
    const directory = location?.directory || (await api.getCurrentDirectory(share.accountId))
    await pullState(api)
    return { directory, remoteId: location?.remoteId || share.remoteId }
  })
  if (!result.ok) return
  directories[share.accountId] = { ...result.value.directory }
  highlightedRemoteId.value = result.value.remoteId
  page.value = 'files'
  refreshKey.value++
}

function submitActiveForm() {
  if (modal.value === 'upload') void submitUpload()
  else if (modal.value === 'share') void submitShare()
  else if (modal.value === 'reshare') void submitReshare()
  else if (modal.value === 'create-folder') void submitFolder()
  else if (modal.value === 'rename-entry') void submitRenameEntry()
  else void submitRename()
}

watch(
  () => selectedAccount.value?.id,
  id => {
    highlightedRemoteId.value = ''
    if (id && selectedAccount.value && !directories[id]) {
      directories[id] = rootDirectory(selectedAccount.value)
    }
  },
  { flush: 'sync' },
)

onMounted(async () => {
  if (!panel) return
  try {
    unsubscribe = panel.onState(acceptState)
    await panel.setWebBounds({ x: 0, y: 0, width: 0, height: 0, visible: false })
    await refreshState()
  } catch (cause) {
    loadError.value = errorMessage(cause)
  } finally {
    booting.value = false
  }
})

onBeforeUnmount(() => {
  disposed = true
  unsubscribe?.()
  for (const timer of copyTimers.values()) clearTimeout(timer)
})
</script>

<template>
  <div class="panel-app" @dragover.prevent @drop.prevent>
    <TopBar />

    <main v-if="booting" class="empty-state app-state" role="status">
      <LoaderCircle :size="26" class="spinning text-primary" />
      <h2>启动中…</h2>
    </main>

    <main v-else-if="loadError && !state.accounts.length && !webAccounts.length" class="empty-state app-state error-state">
      <span class="empty-badge danger">
        <AlertCircle :size="24" />
      </span>
      <h2>工作区读取失败</h2>
      <p class="error-message">{{ loadError }}</p>
      <button type="button" class="button secondary" :disabled="pending.has('state')" @click="refreshState">
        <RefreshCw :size="15" />
        <span>重试</span>
      </button>
    </main>

    <main v-else-if="!desktop" class="empty-state app-state">
      <span class="empty-badge">
        <FolderOpen :size="24" />
      </span>
      <h2>桌面连接未就绪</h2>
    </main>

    <div v-else class="workspace-body">
      <SideNav
        :page="currentPage"
        :accounts="state.accounts"
        :web-accounts="webAccounts"
        :selected-id="activeAccountId || undefined"
        :busy="interfaceBusy"
        :job-count="activeJobs.length"
        :failed-count="failedJobs.length"
        :share-count="allShares.length"
        @navigate="focusBatchId = ''; page = $event"
        @select="activateAccount"
        @web="openWebDrive"
        @login="loginAccount"
      />

      <main class="workspace-main">
        <ConnectView
          v-if="currentPage === 'files' && !state.accounts.length"
          :login-window="state.loginWindow"
          :opening="interfaceBusy"
          @login="loginAccount"
        />
        <FilesView
          v-else-if="currentPage === 'files' && selectedAccount"
          :panel="panel"
          :account="selectedAccount"
          :accounts="state.accounts"
          :directory="currentDir"
          :refresh-key="refreshKey"
          :highlighted-remote-id="highlightedRemoteId"
          :busy="interfaceBusy"
          @navigate="navigate"
          @jump-result="jumpSearchResult"
          @upload="chooseLocal"
          @drop="dropLocal"
          @transfer="openTransferDialog"
          @create-folder="createFolderDialog"
          @share="shareDialog"
          @rename-entry="openRenameEntry"
          @move-entries="openMoveEntries"
          @delete-entries="confirmDeleteEntries"
          @login="loginAccount(selectedAccount.provider, selectedAccount.id)"
          @error="notify($event, 'error')"
        />

        <JobsView
          v-else-if="currentPage === 'jobs'"
          :jobs="state.jobs"
          :focus-batch-id="focusBatchId"
          :can-transfer="!!selectedAccount && state.accounts.some(account => supports(account, 'transfer'))"
          :can-upload="!!selectedAccount && state.accounts.some(account => supports(account, 'upload'))"
          @drop-files="dropOnTasks"
          @transfer="openTransferDialog()"
          @retry-batch="retryTransferBatch"
          :accounts="state.accounts"
          :share-ids="availableShareIds"
          :pending="pending"
          @refresh="refreshState"
          @stop-all="stopJobs"
          @clear="clearFinishedJobs"
          @retry="jobAction($event, 'retry')"
          @cancel="jobAction($event, 'cancel')"
          @copy="copyShares"
        />

        <LibraryView
          v-else-if="currentPage === 'library'"
          :cards="state.cards"
          :accounts="state.accounts"
          :selected-ids="selectedShareIds"
          :copied-ids="copiedIds"
          :pending="pending"
          :busy="interfaceBusy"
          @update:selected-ids="selectedShares = $event"
          @preview="previewLinks"
          @merge="mergeShares"
          @merge-cards="mergeCards"
          @split="splitCard"
          @export="exportShares"
          @export-csv="exportSharesCsv"
          @check-shares="checkShares"
          @sync-stats="syncShareStats"
          @batch-reshare="batchReshare"
          @transfer="openTransferDialog"
          @copy="copyShares"
          @rename="renameCardDialog"
          @remove="confirmCardRemoval"
          @reshare="reshareDialog"
          @locate="locateShare"
        />

        <AccountsView
          v-else-if="currentPage === 'accounts'"
          :accounts="state.accounts"
          :web-accounts="webAccounts"
          :selected-id="activeAccountId || undefined"
          :pending="pending"
          :busy="interfaceBusy"
          @add="openLoginPicker"
          @web="openWebDrive"
          @check-web="checkWebDrive"
          @remove-web="confirmWebRemoval"
          @login="loginAccount"
          @select="activateAccount"
          @rename="renameAccountDialog"
          @check="checkAccount"
          @platform="openPlatform($event)"
          @remove="confirmAccountRemoval"
        />
      </main>
    </div>

    <LoginDriveDialog
      v-if="loginDriveOpen"
      :busy="interfaceBusy"
      :web-accounts="webAccounts"
      @close="loginDriveOpen = false"
      @choose="chooseLoginProvider"
      @web="openWebDrive"
    />

    <WorkbenchDialog
      v-if="modal"
      :title="modalTitle"
      :busy="modalBusy"
      :wide="['upload', 'share', 'reshare', 'preview-links'].includes(modal)"
      @close="closeModal"
    >
      <form
        v-if="modal !== 'preview-links' && modal !== 'confirm'"
        class="dialog-form"
        @submit.prevent="submitActiveForm"
      >
        <div class="dialog-body">
          <dl v-if="modalAccount" class="snapshot-details">
            <div>
              <dt>账号</dt>
              <dd>
                <span :class="['provider-pill', modalAccount.provider]">
                  {{ providerNames[modalAccount.provider] }}
                </span>
                <span>{{ modalAccount.name }}</span>
              </dd>
            </div>
            <div v-if="folderDraft">
              <dt>父目录</dt>
              <dd>
                <FolderOpen :size="14" />
                <span>{{ folderDraft.parent.path }}</span>
              </dd>
            </div>
            <template v-if="modal === 'reshare' && reshareDraft">
              <div>
                <dt>文件</dt>
                <dd>{{ reshareDraft.share.name }}</dd>
              </div>
              <div>
                <dt>路径</dt>
                <dd>{{ reshareDraft.share.path }}</dd>
              </div>
            </template>
          </dl>

          <template v-if="modal === 'upload' && uploadDraft">
            <div class="selected-files">
              <div
                v-for="(item, index) in uploadDraft.items"
                :key="`${item.paths.join('|')}-${index}`"
                class="selected-file"
              >
                <FileTypeIcon :name="item.name" :size="18" />
                <span :title="item.paths.join('\n')">{{ item.name }}</span>
                <span class="selected-file-size">{{ formatBytes(item.size) }}</span>
                <button
                  class="icon-button tiny"
                  type="button"
                  :title="`移除 ${item.name}`"
                  :aria-label="`移除 ${item.name}`"
                  :disabled="modalBusy"
                  @click="removeUploadItem(index)"
                >
                  <X :size="14" />
                </button>
              </div>
              <div v-if="!uploadDraft.items.length" class="small-empty">未选择文件</div>
            </div>

            <div class="field">
              <span class="field-label">目标网盘</span>
              <div class="upload-targets">
                <div
                  v-for="(item, index) in uploadDraft.targets"
                  :key="item.account.id"
                  :class="['upload-target-card', { enabled: item.enabled }]"
                >
                  <div class="upload-target-head">
                    <label class="check-label upload-target-check">
                      <input
                        type="checkbox"
                        :checked="item.enabled"
                        :disabled="modalBusy || quotaFull(item.account)"
                        @change="toggleUploadTarget(index, ($event.target as HTMLInputElement).checked)"
                      >
                      <span :class="['provider-pill', item.account.provider]">
                        {{ providerNames[item.account.provider] }}
                      </span>
                      <strong>{{ item.account.name }}</strong>
                      <span v-if="quotaFull(item.account)" class="danger-text">空间已满</span>
                    </label>

                    <button
                      v-if="item.enabled"
                      type="button"
                      class="target-dir-btn"
                      :disabled="modalBusy || !supports(item.account, 'list')"
                      @click="pickUploadTargetFolder(index)"
                    >
                      <FolderOpen :size="13" />
                      <span :title="item.target.path">{{ item.target.path }}</span>
                    </button>
                  </div>

                  <div v-if="item.enabled && supports(item.account, 'share')" class="upload-target-share">
                    <ShareSettings
                      v-model="item.options"
                      :capabilities="capabilities[item.account.id]"
                      :error="capabilityErrors[item.account.id]"
                      :busy="modalBusy || pending.has(`capabilities:${item.account.id}`)"
                      auto-share-toggle
                      @reload="loadCapabilities(item.account.id, true)"
                    />
                  </div>
                </div>
              </div>
            </div>

            <div class="field">
              <span class="field-label">同名处理</span>
              <div class="option-pills" role="group" aria-label="同名处理">
                <button
                  v-for="policy in conflictPolicies"
                  :key="policy.value"
                  type="button"
                  :class="['option-pill', { selected: uploadDraft.conflictPolicy === policy.value }]"
                  :aria-pressed="uploadDraft.conflictPolicy === policy.value"
                  :disabled="modalBusy"
                  @click="uploadDraft.conflictPolicy = policy.value"
                >
                  {{ policy.label }}
                </button>
              </div>
            </div>

            <div v-if="uploadDraft.items.length >= 2" class="field">
              <span class="field-label">批次分享</span>
              <div class="option-pills" role="group" aria-label="批次分享">
                <button
                  type="button"
                  :class="['option-pill', { selected: !uploadDraft.batchMode }]"
                  :aria-pressed="!uploadDraft.batchMode"
                  :disabled="modalBusy"
                  @click="setBatchMode(false)"
                >
                  逐个上传分享
                </button>
                <button
                  type="button"
                  :class="['option-pill', { selected: uploadDraft.batchMode }]"
                  :aria-pressed="uploadDraft.batchMode"
                  :disabled="modalBusy"
                  @click="setBatchMode(true)"
                >
                  新建批次文件夹整包分享
                </button>
              </div>
            </div>

            <label v-if="uploadDraft.batchMode" class="field">
              <span class="field-label">批次文件夹名</span>
              <input
                v-model="uploadDraft.batchFolderName"
                maxlength="120"
                autocomplete="off"
                placeholder="输入批次文件夹名称"
                :disabled="modalBusy"
                required
              >
            </label>
          </template>

          <template v-else-if="modal === 'share' && shareDraft">
            <div class="selected-files">
              <div v-for="entry in shareDraft.entries" :key="entry.id" class="selected-file">
                <FileTypeIcon :name="entry.name" :directory="entry.isDirectory" :size="18" />
                <span :title="entry.path">{{ entry.name }}</span>
                <span class="selected-file-size">
                  {{ entry.isDirectory ? '文件夹' : formatBytes(entry.size) }}
                </span>
              </div>
            </div>
            <ShareSettings
              v-model="shareDraft.options"
              :capabilities="capabilities[shareDraft.account.id]"
              :error="capabilityErrors[shareDraft.account.id]"
              :busy="modalBusy || pending.has(`capabilities:${shareDraft.account.id}`)"
              @reload="loadCapabilities(shareDraft.account.id, true)"
            />
          </template>

          <template v-else-if="modal === 'reshare' && reshareDraft">
            <ShareSettings
              v-model="reshareDraft.options"
              :capabilities="capabilities[reshareDraft.account.id]"
              :error="capabilityErrors[reshareDraft.account.id]"
              :busy="modalBusy || pending.has(`capabilities:${reshareDraft.account.id}`)"
              @reload="loadCapabilities(reshareDraft.account.id, true)"
            />
          </template>

          <label v-else-if="modal === 'create-folder' && folderDraft" class="field">
            <span class="field-label">文件夹名称</span>
            <input
              v-model="folderDraft.name"
              autofocus
              maxlength="120"
              autocomplete="off"
              placeholder="输入文件夹名称"
              :disabled="modalBusy"
              required
            >
          </label>

          <label v-else-if="modal === 'rename-entry' && renameEntryDraft" class="field">
            <span class="field-label">新名称</span>
            <input
              v-model="renameEntryDraft.name"
              autofocus
              maxlength="255"
              autocomplete="off"
              :disabled="modalBusy"
              required
            >
          </label>

          <label v-else-if="modal === 'rename-account' || modal === 'rename-card'" class="field">
            <span class="field-label">{{ modal === 'rename-account' ? '账号名称' : '卡片名称' }}</span>
            <input
              v-model="renameDraft.name"
              autofocus
              :maxlength="modal === 'rename-account' ? 50 : 120"
              autocomplete="off"
              :disabled="modalBusy"
              required
            >
          </label>

          <div v-if="modalError" class="inline-error" role="alert">
            <AlertCircle :size="15" />
            <span>{{ modalError }}</span>
          </div>
        </div>

        <footer class="dialog-footer">
          <button class="button secondary" type="button" :disabled="modalBusy" @click="closeModal">取消</button>
          <button
            class="button primary"
            type="submit"
            :disabled="
              modalBusy ||
              (modal === 'upload' &&
                (!uploadDraft?.items.length ||
                  !enabledUploadTargets.length ||
                  enabledUploadTargets.some(t => t.options.autoShare && !capabilities[t.account.id]))) ||
              (modal === 'share' && (!shareDraft || !capabilities[shareDraft.account.id])) ||
              (modal === 'reshare' && (!reshareDraft || !capabilities[reshareDraft.account.id]))
            "
          >
            <LoaderCircle v-if="modalBusy" :size="15" class="spinning" />
            <Upload v-else-if="modal === 'upload'" :size="15" />
            <Share2 v-else-if="modal === 'share'" :size="15" />
            <RotateCcw v-else-if="modal === 'reshare'" :size="15" />
            <FolderPlus v-else-if="modal === 'create-folder'" :size="15" />
            <Pencil v-else :size="15" />
            <span>
              {{
                modal === 'upload'
                  ? enabledUploadTargets.length > 1
                    ? `同步上传 (${enabledUploadTargets.length} 盘)`
                    : '开始上传'
                  : modal === 'share'
                    ? '创建分享'
                    : modal === 'reshare'
                      ? '重新分享'
                      : modal === 'create-folder'
                        ? '创建文件夹'
                        : '保存'
              }}
            </span>
          </button>
        </footer>
      </form>

      <div v-else-if="modal === 'preview-links'" class="dialog-form">
        <div class="dialog-body">
          <pre class="share-payload preview-payload">{{ previewPayload }}</pre>
          <div v-if="modalError" class="inline-error" role="alert">
            <AlertCircle :size="15" />
            <span>{{ modalError }}</span>
          </div>
        </div>
        <footer class="dialog-footer">
          <button
            type="button"
            class="button secondary"
            :disabled="!previewShareIds.length || pending.has('export')"
            @click="exportShares(previewShareIds)"
          >
            <Download :size="15" />
            <span>导出 TXT</span>
          </button>
          <button
            type="button"
            class="button primary"
            :disabled="!previewShareIds.length || pending.has('copy')"
            @click="copyShares(previewShareIds)"
          >
            <Copy :size="15" />
            <span>复制全部</span>
          </button>
        </footer>
      </div>

      <template v-else-if="confirmation">
        <div class="dialog-body">
          <div class="confirmation-row">
            <span class="confirmation-symbol">
              <LogOut v-if="confirmation.kind === 'account'" :size="20" />
              <Trash2 v-else :size="20" />
            </span>
            <p class="confirmation-name">
              确定{{ confirmation.kind === 'account' ? '退出' : '删除' }}「{{ confirmation.name }}」？
            </p>
          </div>
          <p v-if="confirmation.webProvider">只清除此网盘在本机的网页登录状态和缓存，不会删除云端文件或分享。</p>
          <p v-else-if="confirmation.kind === 'account'">将移除此账号的本地登录状态、任务和分享记录，网盘中的文件及分享不受影响。</p>
          <div v-if="modalError" class="inline-error" role="alert">
            <AlertCircle :size="15" />
            <span>{{ modalError }}</span>
          </div>
        </div>
        <footer class="dialog-footer">
          <button class="button secondary" type="button" :disabled="modalBusy" autofocus @click="closeModal">
            取消
          </button>
          <button class="button danger" type="button" :disabled="modalBusy" @click="submitRemoval">
            <LoaderCircle v-if="modalBusy" :size="15" class="spinning" />
            <LogOut v-else-if="confirmation.kind === 'account'" :size="15" />
            <Trash2 v-else :size="15" />
            <span>{{ confirmation.kind === 'account' ? '确认退出' : '确认删除' }}</span>
          </button>
        </footer>
      </template>
    </WorkbenchDialog>

    <TransferDialog
      v-if="transferOpen && selectedAccount"
      ref="transferDialog"
      :restored="transferSources.length ? warehouseDraft : batchDraft"
      :panel="panel"
      :accounts="state.accounts"
      @platform="openPlatform"
      :account="selectedAccount"
      :target="currentDir"
      :initial-shares="transferSources"
      :repository-shares="allShares"
      :initial-files="transferFiles"
      :local-mode="transferFiles.length > 0"
      :busy="pending.has('transfer-submit')"
      :login-busy="pending.has('login') || !!state.loginWindow?.open"
      :error="transferError"
      @close="closeTransfer"
      @created="refreshKey++"
      @login="loginAccount"
      @submit="submitTransfer"
      @upload="submitLocalBatch"
    />

    <FolderPickerDialog
      v-if="folderPicker"
      :panel="panel"
      :account="folderPicker.account"
      :initial-dir="folderPicker.initialDir"
      :title="folderPicker.mode === 'move' ? '移动到文件夹' : '选择上传目标目录'"
      :confirm-label="folderPicker.mode === 'move' ? '移动到此处' : '设为目标目录'"
      :exclude-ids="folderPicker.entries?.map(e => e.id)"
      :busy="pending.has('move-entries')"
      :error="folderPickerError"
      @close="folderPicker = null"
      @confirm="confirmFolderPicker"
      @created="refreshKey++"
    />

    <ToastHost :message="toast" @close="toast = null" />
  </div>
</template>
