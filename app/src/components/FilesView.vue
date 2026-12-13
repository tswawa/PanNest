<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import {
  AlertCircle,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  Check,
  ChevronRight,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Globe,
  LoaderCircle,
  LogIn,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  Upload,
  X,
} from 'lucide-vue-next'
import FileTypeIcon from './FileTypeIcon.vue'
import { errorMessage, formatBytes, formatDate, isAuthError, providerNames, quotaFull, rootDirectory, supports, timestamp } from './workbench'
import type { Account, Directory, PanelAPI, RemoteEntry, SearchEntry } from '../global'

const props = defineProps<{
  panel?: PanelAPI
  account: Account
  accounts?: Account[]
  directory: Directory
  refreshKey: number
  highlightedRemoteId: string
  busy: boolean
}>()

const emit = defineEmits<{
  navigate: [directory: Directory]
  jumpResult: [entry: SearchEntry]
  upload: [kind: 'files' | 'folder', target: Directory]
  drop: [files: File[], target: Directory]
  transfer: []
  createFolder: []
  share: [entries: RemoteEntry[]]
  renameEntry: [entry: RemoteEntry]
  moveEntries: [entries: RemoteEntry[]]
  deleteEntries: [entries: RemoteEntry[]]
  login: []
  error: [message: string]
}>()

const entries = ref<RemoteEntry[]>([])
const loading = ref(false)
const loaded = ref(false)
const error = ref('')
const authExpired = ref(false)
const listingComplete = ref(true)
const query = ref('')
const searchScope = ref<'folder' | 'global'>('folder')
const globalLoading = ref(false)
const globalResults = ref<SearchEntry[]>([])
const globalError = ref('')
const globalSearched = ref(false)
const selectedIds = ref<string[]>([])
const sortBy = ref<'name' | 'size' | 'modifiedAt'>('name')
const ascending = ref(true)
const dragging = ref(false)
const dropFolder = ref<RemoteEntry | null>(null)
const breadcrumbBusy = ref(false)
const tableArea = ref<HTMLElement | null>(null)
const pulsingId = ref('')
const openMenuId = ref('')
const knownDirectories = new Map<string, Directory>()
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

let sequence = 0
let breadcrumbSequence = 0
let searchSequence = 0
let dragDepth = 0
let anchorId = ''
let pulseTimer: ReturnType<typeof setTimeout> | undefined
let disposed = false

const isGlobalMode = computed(() => searchScope.value === 'global')

const canWrite = computed(
  () =>
    !authExpired.value &&
    props.account.connection !== 'login_required' &&
    (props.account.connection === 'connected' || loaded.value) &&
    !props.busy &&
    !loading.value &&
    !error.value,
)

const canUpload = computed(() => canWrite.value && supports(props.account, 'upload'))
const canSearch = computed(() => !!props.panel?.searchFiles && (props.accounts || [props.account]).some(account => supports(account, 'search')))
function canShareResult(entry: SearchEntry) {
  return supports((props.accounts || [props.account]).find(account => account.id === entry.accountId), 'share')
}

const visibleEntries = computed(() => {
  const search = searchScope.value === 'folder' ? query.value.trim().toLocaleLowerCase() : ''
  return entries.value
    .filter(entry => !search || entry.name.toLocaleLowerCase().includes(search))
    .sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      const comparison =
        sortBy.value === 'name'
          ? collator.compare(a.name, b.name)
          : sortBy.value === 'size'
            ? a.size - b.size
            : timestamp(a.modifiedAt) - timestamp(b.modifiedAt)
      return (ascending.value ? comparison : -comparison) || collator.compare(a.name, b.name) || a.id.localeCompare(b.id)
    })
})

const selectedEntries = computed(() => entries.value.filter(entry => selectedIds.value.includes(entry.id)))
const allSelected = computed(
  () => visibleEntries.value.length > 0 && visibleEntries.value.every(entry => selectedIds.value.includes(entry.id)),
)
const someSelected = computed(() => visibleEntries.value.some(entry => selectedIds.value.includes(entry.id)))

const breadcrumbs = computed(() => {
  const result = [{ name: '全部文件', path: '/' }]
  let path = ''
  for (const name of props.directory.path.split('/').filter(Boolean)) {
    path += `/${name}`
    result.push({ name, path })
  }
  return result
})

const dropTarget = computed<Directory>(() =>
  dropFolder.value
    ? { id: dropFolder.value.id, path: dropFolder.value.path, name: dropFolder.value.name }
    : props.directory,
)

function remember(accountId: string, directory: Directory) {
  knownDirectories.set(`${accountId}:${directory.path}`, { ...directory })
}

function resetDrag() {
  dragging.value = false
  dropFolder.value = null
  dragDepth = 0
}

async function highlightLocatedEntry() {
  clearTimeout(pulseTimer)
  pulsingId.value = ''
  const id = props.highlightedRemoteId
  if (!id || !entries.value.some(entry => entry.id === id)) return
  if (query.value) query.value = ''
  await nextTick()
  if (disposed || id !== props.highlightedRemoteId) return
  const row = Array.from(tableArea.value?.querySelectorAll<HTMLElement>('[data-entry-id]') || []).find(
    element => element.dataset.entryId === id,
  )
  row?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  pulsingId.value = id
  pulseTimer = setTimeout(() => {
    pulsingId.value = ''
  }, 4200)
}

async function loadFiles() {
  const request = ++sequence
  const account = { ...props.account }
  const directory = { ...props.directory }
  error.value = ''
  loaded.value = false
  listingComplete.value = false
  openMenuId.value = ''
  authExpired.value = account.connection === 'login_required'
  resetDrag()

  if (authExpired.value || !props.panel || !supports(account, 'list')) {
    loading.value = false
    entries.value = []
    return
  }

  loading.value = true
  remember(account.id, rootDirectory(account))
  remember(account.id, directory)

  try {
    const result = await props.panel.listFiles(account.id, directory)
    if (disposed || request !== sequence) return
    entries.value = result.entries
    listingComplete.value = result.complete
    loaded.value = true
    for (const entry of result.entries) {
      if (entry.isDirectory) remember(account.id, { id: entry.id, path: entry.path, name: entry.name })
    }
    const ids = new Set(result.entries.map(entry => entry.id))
    selectedIds.value = selectedIds.value.filter(id => ids.has(id))
    loading.value = false
    await highlightLocatedEntry()
  } catch (cause) {
    if (disposed || request !== sequence) return
    entries.value = []
    selectedIds.value = []
    authExpired.value = isAuthError(cause)
    if (!authExpired.value) error.value = errorMessage(cause)
  } finally {
    if (request === sequence) loading.value = false
  }
}

async function runGlobalSearch() {
  const keyword = query.value.trim()
  if (!canSearch.value || !keyword || !props.panel?.searchFiles) return
  const request = ++searchSequence
  globalLoading.value = true
  globalError.value = ''
  globalSearched.value = true
  try {
    const res = await props.panel.searchFiles({ query: keyword })
    if (disposed || request !== searchSequence) return
    globalResults.value = res.results
    if (res.errors.length && !res.results.length) {
      globalError.value = res.errors.map(e => `${e.accountName}: ${e.message}`).join('；')
    }
  } catch (cause) {
    if (disposed || request !== searchSequence) return
    globalResults.value = []
    globalError.value = errorMessage(cause)
  } finally {
    if (request === searchSequence) globalLoading.value = false
  }
}

function exitGlobalSearch() {
  searchSequence++
  globalLoading.value = false
  searchScope.value = 'folder'
  query.value = ''
  globalResults.value = []
  globalError.value = ''
  globalSearched.value = false
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && searchScope.value === 'global') {
    event.preventDefault()
    void runGlobalSearch()
  }
}

function enterFolder(entry: RemoteEntry) {
  if (!entry.isDirectory || props.busy || loading.value) return
  emit('navigate', { id: entry.id, path: entry.path, name: entry.name })
}

async function navigateBreadcrumb(path: string) {
  if (path === props.directory.path || props.busy || !props.panel) return
  const account = { ...props.account }
  const cached = knownDirectories.get(`${account.id}:${path}`)
  if (cached) {
    emit('navigate', { ...cached })
    return
  }
  const request = ++breadcrumbSequence
  const originPath = props.directory.path
  breadcrumbBusy.value = true
  try {
    let directory = rootDirectory(account)
    for (const part of path.split('/').filter(Boolean)) {
      const nextPath = directory.path === '/' ? `/${part}` : `${directory.path}/${part}`
      const known = knownDirectories.get(`${account.id}:${nextPath}`)
      if (known) {
        directory = known
        continue
      }
      const listing = await props.panel.listFiles(account.id, directory)
      if (
        disposed ||
        request !== breadcrumbSequence ||
        account.id !== props.account.id ||
        originPath !== props.directory.path
      ) {
        return
      }
      if (!listing.complete) throw new Error('目录列表不完整')
      const folder = listing.entries.find(entry => entry.isDirectory && entry.path === nextPath)
      if (!folder) throw new Error('目录不存在')
      directory = { id: folder.id, path: folder.path, name: folder.name }
      remember(account.id, directory)
    }
    if (account.id === props.account.id && request === breadcrumbSequence && originPath === props.directory.path) {
      emit('navigate', { ...directory })
    }
  } catch (cause) {
    if (!disposed && request === breadcrumbSequence) emit('error', errorMessage(cause))
  } finally {
    if (request === breadcrumbSequence) breadcrumbBusy.value = false
  }
}

function sort(column: typeof sortBy.value) {
  if (sortBy.value === column) ascending.value = !ascending.value
  else {
    sortBy.value = column
    ascending.value = column === 'name'
  }
}

function toggleEntry(id: string) {
  const ids = new Set(selectedIds.value)
  if (ids.has(id)) ids.delete(id)
  else ids.add(id)
  selectedIds.value = [...ids]
  anchorId = id
}

function toggleAll() {
  const ids = new Set(selectedIds.value)
  for (const entry of visibleEntries.value) {
    if (allSelected.value) ids.delete(entry.id)
    else ids.add(entry.id)
  }
  selectedIds.value = [...ids]
}

function selectFile(event: MouseEvent, entry: RemoteEntry) {
  if (event.shiftKey && anchorId) {
    const start = visibleEntries.value.findIndex(item => item.id === anchorId)
    const end = visibleEntries.value.findIndex(item => item.id === entry.id)
    if (start >= 0 && end >= 0) {
      const range = visibleEntries.value.slice(Math.min(start, end), Math.max(start, end) + 1).map(item => item.id)
      selectedIds.value = [...new Set(event.ctrlKey || event.metaKey ? [...selectedIds.value, ...range] : range)]
      return
    }
  }
  if (event.ctrlKey || event.metaKey) toggleEntry(entry.id)
  else {
    selectedIds.value = [entry.id]
    anchorId = entry.id
  }
}

function rowClick(event: MouseEvent, entry: RemoteEntry) {
  openMenuId.value = ''
  if ((event.target as HTMLElement).closest('button, input, .row-menu')) return
  if (entry.isDirectory && !event.ctrlKey && !event.metaKey && !event.shiftKey) enterFolder(entry)
  else selectFile(event, entry)
}

function nameClick(event: MouseEvent, entry: RemoteEntry) {
  openMenuId.value = ''
  if (entry.isDirectory && !event.ctrlKey && !event.metaKey && !event.shiftKey) enterFolder(entry)
  else selectFile(event, entry)
}

function toggleRowMenu(id: string) {
  openMenuId.value = openMenuId.value === id ? '' : id
}

function isLocalDrag(event: DragEvent) {
  return !isGlobalMode.value && Array.from(event.dataTransfer?.types || []).includes('Files')
}

function dragEnter(event: DragEvent) {
  if (!isLocalDrag(event)) return
  event.preventDefault()
  dragDepth++
  if (canUpload.value) dragging.value = true
}

function dragOver(event: DragEvent) {
  if (!isLocalDrag(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = canUpload.value ? 'copy' : 'none'
  if (!canUpload.value) return
  const row = (event.target as HTMLElement).closest<HTMLElement>('[data-folder-id]')
  dropFolder.value = row ? entries.value.find(entry => entry.id === row.dataset.folderId && entry.isDirectory) || null : null
  dragging.value = true
}

function dragLeave() {
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) resetDrag()
}

function drop(event: DragEvent) {
  event.preventDefault()
  const target = { ...dropTarget.value }
  const files = Array.from(event.dataTransfer?.files || [])
  const allowed = canUpload.value
  resetDrag()
  if (allowed && files.length) emit('drop', files, target)
}

function closeMenus() {
  openMenuId.value = ''
}

watch(
  () => `${props.account.id}:${props.directory.id}:${props.directory.path}`,
  () => {
    selectedIds.value = []
    if (searchScope.value === 'global') exitGlobalSearch()
    else query.value = ''
    entries.value = []
    anchorId = ''
    openMenuId.value = ''
    breadcrumbSequence++
    breadcrumbBusy.value = false
  },
)

watch(
  [
    () => props.account.id,
    () => props.account.connection,
    () => props.directory.id,
    () => props.directory.path,
    () => supports(props.account, 'list'),
    () => props.refreshKey,
  ],
  () => {
    void loadFiles()
  },
  { immediate: true },
)

watch(
  () => props.highlightedRemoteId,
  () => {
    if (!loading.value) void highlightLocatedEntry()
  },
)

onBeforeUnmount(() => {
  disposed = true
  sequence++
  breadcrumbSequence++
  searchSequence++
  clearTimeout(pulseTimer)
})
</script>

<template>
  <section class="files-page" aria-label="全部文件" @click="closeMenus">
    <div class="files-surface">
      <header class="files-toolbar">
        <div class="toolbar-actions">
          <button v-if="supports(account, 'upload')" type="button" class="button primary" :disabled="!canWrite" @click="emit('upload', 'files', { ...directory })">
            <Upload :size="15" />
            <span>上传文件</span>
          </button>
          <button v-if="supports(account, 'upload')" type="button" class="button secondary" :disabled="!canWrite" @click="emit('upload', 'folder', { ...directory })">
            <FolderUp :size="15" />
            <span>上传文件夹</span>
          </button>
          <button v-if="supports(account, 'createFolder')" type="button" class="button secondary" :disabled="!canWrite" @click="emit('createFolder')">
            <FolderPlus :size="15" />
            <span>新建文件夹</span>
          </button>
          <button v-if="supports(account, 'transfer')" type="button" class="button secondary" :disabled="!canWrite" @click="emit('transfer')">
            <ArrowDownToLine :size="15" />
            <span>转存链接</span>
          </button>

          <template v-if="selectedEntries.length && !isGlobalMode">
            <span class="toolbar-sep" aria-hidden="true" />
            <button v-if="supports(account, 'share')" type="button" class="button accent" :disabled="!canWrite" @click="emit('share', selectedEntries)">
              <Share2 :size="14" />
              <span>分享 ({{ selectedEntries.length }})</span>
            </button>
            <button v-if="supports(account, 'move')" type="button" class="button secondary" :disabled="!canWrite" @click="emit('moveEntries', selectedEntries)">
              <FolderInput :size="14" />
              <span>移动</span>
            </button>
            <button v-if="supports(account, 'remove')" type="button" class="button ghost danger-text" :disabled="!canWrite" @click="emit('deleteEntries', selectedEntries)">
              <Trash2 :size="14" />
              <span>删除</span>
            </button>
            <button type="button" class="button ghost" @click="selectedIds = []">
              <X :size="14" />
              <span>取消</span>
            </button>
          </template>
        </div>

        <div class="toolbar-actions toolbar-end">
          <div class="search-combo">
            <label class="search-box file-search">
              <Search :size="14" />
              <input
                v-model="query"
                type="search"
                :placeholder="isGlobalMode ? '跨盘搜全部账号 (回车)' : '搜索当前目录'"
                aria-label="搜索文件"
                @keydown="onSearchKeydown"
              >
              <button v-if="query" type="button" class="icon-button tiny" title="清空搜索" aria-label="清空搜索" @click="query = ''">
                <X :size="13" />
              </button>
            </label>
            <button
              v-if="canSearch"
              type="button"
              :class="['scope-toggle', { active: isGlobalMode }]"
              :title="isGlobalMode ? '切回当前目录过滤' : '跨账号全盘搜索'"
              :aria-pressed="isGlobalMode"
              @click="isGlobalMode ? exitGlobalSearch() : (searchScope = 'global', query.trim() && runGlobalSearch())"
            >
              <Globe :size="14" />
              <span>全盘</span>
            </button>
            <button
              v-if="isGlobalMode"
              type="button"
              class="button primary compact"
              :disabled="!query.trim() || globalLoading"
              @click="runGlobalSearch"
            >
              <LoaderCircle v-if="globalLoading" :size="13" class="spinning" />
              <span>搜索</span>
            </button>
          </div>

          <button type="button" class="icon-button" title="刷新" aria-label="刷新文件" :disabled="loading || busy" @click="isGlobalMode ? runGlobalSearch() : loadFiles()">
            <RefreshCw :size="16" :class="{ spinning: loading || globalLoading }" />
          </button>
        </div>
      </header>

      <div class="breadcrumb-bar">
        <div v-if="isGlobalMode" class="global-search-bar">
          <Globe :size="14" class="text-primary" />
          <strong>跨盘搜索结果</strong>
          <button type="button" class="inline-action" @click="exitGlobalSearch">
            <X :size="13" />
            <span>返回目录</span>
          </button>
        </div>
        <nav v-else class="breadcrumbs" aria-label="目录路径">
          <template v-for="(crumb, index) in breadcrumbs" :key="crumb.path">
            <ChevronRight v-if="index" :size="13" class="crumb-sep" />
            <button
              type="button"
              :aria-current="index === breadcrumbs.length - 1 ? 'location' : undefined"
              :title="crumb.path"
              :disabled="breadcrumbBusy || busy || crumb.path === directory.path"
              @click="navigateBreadcrumb(crumb.path)"
            >
              {{ crumb.name }}
            </button>
          </template>
          <LoaderCircle v-if="breadcrumbBusy" :size="13" class="spinning text-primary" />
        </nav>

        <div v-if="isGlobalMode" class="listing-summary">
          <span>{{ globalResults.length }} 项</span>
        </div>
        <span v-if="quotaFull(account) && !isGlobalMode" class="danger-text" title="请清理空间或更换目标账号">空间已满</span>
        <div v-if="!isGlobalMode && !loading && !authExpired && !error" class="listing-summary">
          <span v-if="selectedEntries.length" class="selected-pill">已选 {{ selectedEntries.length }} 项</span>
          <span>{{ visibleEntries.length }} 项</span>
          <span v-if="!listingComplete" class="warning-badge">
            <AlertCircle :size="12" />
            列表不完整
          </span>
        </div>
      </div>

      <!-- Global Cross-Account Search Results -->
      <div v-if="isGlobalMode" class="file-table-area">
        <div v-if="globalLoading" class="empty-state" role="status">
          <LoaderCircle :size="24" class="spinning text-primary" />
          <h2>正在搜索已连接账号…</h2>
        </div>
        <div v-else-if="globalError" class="empty-state error-state">
          <span class="empty-badge danger"><AlertCircle :size="24" /></span>
          <h2>搜索失败</h2>
          <p class="error-message">{{ globalError }}</p>
          <button type="button" class="button primary" @click="runGlobalSearch">重试</button>
        </div>
        <div v-else-if="!globalSearched" class="empty-state">
          <span class="empty-badge"><Globe :size="24" /></span>
          <h2>输入关键词后按回车跨盘搜索</h2>
        </div>
        <div v-else class="file-table-scroll">
          <table class="file-table">
            <colgroup>
              <col>
              <col class="account-column">
              <col class="size-column">
              <col class="actions-wide-column">
            </colgroup>
            <thead>
              <tr>
                <th>名称与路径</th>
                <th>所属账号</th>
                <th>大小</th>
                <th class="actions-header">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in globalResults" :key="`${entry.accountId}:${entry.id}`">
                <td>
                  <button type="button" class="file-name search-name" :title="entry.path" @click="emit('jumpResult', entry)">
                    <FileTypeIcon :name="entry.name" :directory="entry.isDirectory" :size="20" />
                    <span class="search-name-stack">
                      <span class="file-name-text">{{ entry.name }}</span>
                      <span class="search-path-sub">{{ entry.path }}</span>
                    </span>
                  </button>
                </td>
                <td>
                  <span class="search-account-cell">
                    <span :class="['provider-pill', entry.provider]">{{ providerNames[entry.provider] }}</span>
                    <span class="search-account-name" :title="entry.accountName">{{ entry.accountName }}</span>
                  </span>
                </td>
                <td class="file-size">{{ entry.isDirectory ? '—' : formatBytes(entry.size) }}</td>
                <td class="actions-cell">
                  <div class="row-actions-group">
                    <button v-if="canShareResult(entry)" type="button" class="row-share-button" @click="emit('share', [entry])">
                      <Share2 :size="13" />
                      <span>分享</span>
                    </button>
                    <button type="button" class="inline-action" @click="emit('jumpResult', entry)">
                      <FolderOpen :size="13" />
                      <span>定位</span>
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="!globalResults.length" class="empty-state table-empty">
            <span class="empty-badge"><Search :size="24" /></span>
            <h2>未找到匹配文件</h2>
          </div>
        </div>
      </div>

      <!-- Native Directory Table -->
      <div
        v-else
        ref="tableArea"
        :class="['file-table-area', { dragging }]"
        :aria-busy="loading"
        @dragenter="dragEnter"
        @dragover="dragOver"
        @dragleave="dragLeave"
        @drop.stop="drop"
      >
        <div v-if="authExpired" class="empty-state">
          <span class="empty-badge">
            <LogIn :size="24" />
          </span>
          <h2>需要登录账号</h2>
          <div class="empty-actions">
            <button type="button" class="button primary" :disabled="busy" @click="emit('login')">
              <LogIn :size="15" />
              <span>扫码登录</span>
            </button>
          </div>
        </div>

        <div v-else-if="!supports(account, 'list')" class="empty-state">
          <span class="empty-badge"><FolderOpen :size="24" /></span>
          <h2>暂不支持读取文件</h2>
        </div>

        <div v-else-if="loading" class="empty-state" role="status">
          <LoaderCircle :size="24" class="spinning text-primary" />
          <h2>加载中…</h2>
        </div>

        <div v-else-if="error" class="empty-state error-state">
          <span class="empty-badge danger">
            <AlertCircle :size="24" />
          </span>
          <h2>读取失败</h2>
          <p class="error-message">{{ error }}</p>
          <div class="empty-actions">
            <button type="button" class="button primary" @click="loadFiles">
              <RefreshCw :size="14" />
              <span>重试</span>
            </button>
            <button type="button" class="button secondary" :disabled="busy" @click="emit('login')">
              <LogIn :size="14" />
              <span>重新登录</span>
            </button>
          </div>
        </div>

        <div v-else class="file-table-scroll">
          <table class="file-table">
            <colgroup>
              <col class="checkbox-column">
              <col>
              <col class="size-column">
              <col class="modified-column">
              <col class="actions-wide-column">
            </colgroup>
            <thead>
              <tr>
                <th class="checkbox-cell">
                  <input
                    type="checkbox"
                    :checked="allSelected"
                    :indeterminate="someSelected && !allSelected"
                    :disabled="!visibleEntries.length"
                    aria-label="全选文件"
                    @change="toggleAll"
                  >
                </th>
                <th :aria-sort="sortBy === 'name' ? (ascending ? 'ascending' : 'descending') : 'none'">
                  <button type="button" class="sort-button" @click="sort('name')">
                    <span>名称</span>
                    <component :is="ascending ? ArrowUp : ArrowDown" v-if="sortBy === 'name'" :size="13" />
                  </button>
                </th>
                <th :aria-sort="sortBy === 'size' ? (ascending ? 'ascending' : 'descending') : 'none'">
                  <button type="button" class="sort-button" @click="sort('size')">
                    <span>大小</span>
                    <component :is="ascending ? ArrowUp : ArrowDown" v-if="sortBy === 'size'" :size="13" />
                  </button>
                </th>
                <th :aria-sort="sortBy === 'modifiedAt' ? (ascending ? 'ascending' : 'descending') : 'none'">
                  <button type="button" class="sort-button" @click="sort('modifiedAt')">
                    <span>修改时间</span>
                    <component :is="ascending ? ArrowUp : ArrowDown" v-if="sortBy === 'modifiedAt'" :size="13" />
                  </button>
                </th>
                <th class="actions-header">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="entry in visibleEntries"
                :key="entry.id"
                :data-entry-id="entry.id"
                :data-folder-id="entry.isDirectory ? entry.id : undefined"
                :class="{
                  selected: selectedIds.includes(entry.id),
                  'drop-target': dropFolder?.id === entry.id,
                  'located-entry': pulsingId === entry.id,
                  'folder-row': entry.isDirectory,
                }"
                :aria-selected="selectedIds.includes(entry.id)"
                @click="rowClick($event, entry)"
              >
                <td class="checkbox-cell">
                  <input
                    type="checkbox"
                    :checked="selectedIds.includes(entry.id)"
                    :aria-label="`选择 ${entry.name}`"
                    @change="toggleEntry(entry.id)"
                  >
                </td>
                <td>
                  <button type="button" class="file-name" :title="entry.name" @click="nameClick($event, entry)">
                    <FileTypeIcon :name="entry.name" :directory="entry.isDirectory" :size="20" />
                    <span class="file-name-text">{{ entry.name }}</span>
                    <Check v-if="pulsingId === entry.id" :size="14" class="text-primary" />
                  </button>
                </td>
                <td class="file-size">{{ entry.isDirectory ? '—' : formatBytes(entry.size) }}</td>
                <td class="file-modified">{{ formatDate(entry.modifiedAt) }}</td>
                <td class="actions-cell">
                  <div class="row-actions-group">
                    <button
                      v-if="supports(account, 'share')"
                      type="button"
                      class="row-share-button"
                      :disabled="!canWrite"
                      @click.stop="emit('share', [entry])"
                    >
                      <Share2 :size="13" />
                      <span>分享</span>
                    </button>

                    <div v-if="supports(account, 'rename') || supports(account, 'move') || supports(account, 'remove')" class="row-menu-wrap" @click.stop>
                      <button
                        type="button"
                        class="icon-button small"
                        title="更多操作"
                        aria-label="更多操作"
                        :disabled="!canWrite"
                        @click="toggleRowMenu(entry.id)"
                      >
                        <MoreHorizontal :size="15" />
                      </button>

                      <div v-if="openMenuId === entry.id" class="row-menu" role="menu">
                        <button v-if="supports(account, 'rename')" type="button" class="row-menu-item" role="menuitem" @click="openMenuId = ''; emit('renameEntry', entry)">
                          <Pencil :size="13" />
                          <span>重命名</span>
                        </button>
                        <button v-if="supports(account, 'move')" type="button" class="row-menu-item" role="menuitem" @click="openMenuId = ''; emit('moveEntries', [entry])">
                          <FolderInput :size="13" />
                          <span>移动到…</span>
                        </button>
                        <button v-if="supports(account, 'remove')" type="button" class="row-menu-item danger-text" role="menuitem" @click="openMenuId = ''; emit('deleteEntries', [entry])">
                          <Trash2 :size="13" />
                          <span>删除</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>

          <div v-if="!visibleEntries.length" class="empty-state table-empty">
            <span class="empty-badge">
              <FolderOpen :size="24" />
            </span>
            <h2>{{ query ? '没有匹配的文件' : '空文件夹' }}</h2>
            <button v-if="query" type="button" class="button secondary" @click="query = ''">
              <X :size="14" />
              <span>清空搜索</span>
            </button>
            <button v-else-if="supports(account, 'upload')" type="button" class="button primary" :disabled="!canWrite" @click="emit('upload', 'files', { ...directory })">
              <Upload :size="14" />
              <span>上传文件</span>
            </button>
          </div>
        </div>

        <div v-if="dragging" :class="['drop-overlay', { 'folder-drop': dropFolder }]" aria-hidden="true">
          <div class="drop-label">
            <Upload :size="22" />
            <strong>松开上传到 {{ dropTarget.path }}</strong>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
