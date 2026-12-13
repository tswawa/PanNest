<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { AlertCircle, ChevronRight, Folder, FolderInput, FolderPlus, LoaderCircle, RefreshCw } from 'lucide-vue-next'
import WorkbenchDialog from './WorkbenchDialog.vue'
import { errorMessage, invalidFolderName, providerNames, rootDirectory, supports } from './workbench'
import type { Account, Directory, PanelAPI, RemoteEntry } from '../global'

const props = defineProps<{
  panel?: PanelAPI
  account: Account
  initialDir: Directory
  title: string
  confirmLabel: string
  excludeIds?: string[]
  busy?: boolean
  error?: string
}>()

const emit = defineEmits<{
  close: []
  confirm: [target: Directory]
  created: []
}>()

const current = ref<Directory>({ ...props.initialDir })
const folders = ref<RemoteEntry[]>([])
const loading = ref(false)
const loaded = ref(false)
const loadError = ref('')
const folderName = ref('')
const creating = ref(false)
const createError = ref('')
const known = new Map<string, Directory>()
let sequence = 0
let createSequence = 0
let disposed = false

const breadcrumbs = computed(() => {
  const result = [{ name: '全部文件', path: '/' }]
  let path = ''
  for (const name of current.value.path.split('/').filter(Boolean)) {
    path += `/${name}`
    result.push({ name, path })
  }
  return result
})

const excluded = computed(() => new Set(props.excludeIds || []))
const canConfirm = computed(() =>
  Boolean(props.panel) && loaded.value && !loading.value && !loadError.value &&
  !creating.value && !props.busy && !excluded.value.has(current.value.id),
)

function isCurrent(request: number, accountId: string) {
  return !disposed && request === sequence && accountId === props.account.id
}

async function load(dir: Directory) {
  const request = ++sequence
  const account = { ...props.account }
  const directory = dir.path === '/' ? rootDirectory(account) : { ...dir }
  current.value = directory
  loading.value = true
  loaded.value = false
  loadError.value = ''
  folders.value = []
  known.set('/', rootDirectory(account))
  known.set(directory.path, directory)
  try {
    if (!props.panel) throw new Error('桌面连接未就绪')
    if (!supports(account, 'list')) throw new Error('暂不支持读取文件')
    const res = await props.panel.listFiles(account.id, directory)
    if (!isCurrent(request, account.id)) return
    if (!res.complete) throw new Error('目录列表不完整，请刷新后重试')
    folders.value = res.entries
      .filter(item => item.isDirectory && !excluded.value.has(item.id))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    for (const item of folders.value) known.set(item.path, { id: item.id, path: item.path, name: item.name })
    loaded.value = true
  } catch (cause) {
    if (!isCurrent(request, account.id)) return
    loadError.value = errorMessage(cause)
  } finally {
    if (isCurrent(request, account.id)) loading.value = false
  }
}

async function goCrumb(path: string) {
  if (props.busy || creating.value || path === current.value.path || !props.panel) return
  createError.value = ''
  const cached = known.get(path)
  if (cached) {
    await load(cached)
    return
  }

  const request = ++sequence
  const account = { ...props.account }
  loading.value = true
  loaded.value = false
  loadError.value = ''
  folders.value = []
  try {
    let directory = rootDirectory(account)
    for (const part of path.split('/').filter(Boolean)) {
      const nextPath = directory.path === '/' ? `/${part}` : `${directory.path}/${part}`
      const cachedParent = known.get(nextPath)
      if (cachedParent) {
        directory = cachedParent
        continue
      }
      const listing = await props.panel.listFiles(account.id, directory)
      if (!isCurrent(request, account.id)) return
      if (!listing.complete) throw new Error('目录列表不完整，请刷新后重试')
      const folder = listing.entries.find(item => item.isDirectory && item.path === nextPath && !excluded.value.has(item.id))
      if (!folder) throw new Error('目录不存在')
      directory = { id: folder.id, path: folder.path, name: folder.name }
      known.set(directory.path, directory)
    }
    if (isCurrent(request, account.id)) await load(directory)
  } catch (cause) {
    if (isCurrent(request, account.id)) loadError.value = errorMessage(cause)
  } finally {
    if (isCurrent(request, account.id)) loading.value = false
  }
}

function enter(item: RemoteEntry) {
  if (loading.value || props.busy || creating.value || excluded.value.has(item.id)) return
  createError.value = ''
  void load({ id: item.id, path: item.path, name: item.name })
}

async function createFolder() {
  if (!supports(props.account, 'createFolder') || !canConfirm.value || !props.panel) return
  const name = folderName.value.trim()
  if (invalidFolderName(name)) {
    createError.value = '文件夹名称无效'
    return
  }
  const request = ++createSequence
  const viewRequest = sequence
  const accountId = props.account.id
  const parent = { ...current.value }
  creating.value = true
  createError.value = ''
  try {
    const created = await props.panel.createFolder(accountId, parent, name)
    if (disposed || request !== createSequence || !isCurrent(viewRequest, accountId)) return
    folderName.value = ''
    emit('created')
    await load(parent)
    // UC can acknowledge creation before the next listing contains the new ID.
    if (created?.isDirectory && created.accountId === accountId && created.parentId === parent.id &&
        !disposed && request === createSequence && current.value.id === parent.id && loaded.value &&
        !folders.value.some(item => item.id === created.id)) {
      folders.value.unshift(created)
      known.set(created.path, {id:created.id, name:created.name, path:created.path})
    }
  } catch (cause) {
    if (!disposed && request === createSequence && isCurrent(viewRequest, accountId)) {
      createError.value = errorMessage(cause)
    }
  } finally {
    if (request === createSequence) creating.value = false
  }
}

function confirm() {
  if (canConfirm.value) emit('confirm', { ...current.value })
}

watch(
  [() => props.account.id, () => props.account.provider, () => props.initialDir.id, () => props.initialDir.path],
  () => {
    createSequence++
    creating.value = false
    folderName.value = ''
    createError.value = ''
    known.clear()
    void load(props.initialDir)
  },
  { immediate: true, flush: 'sync' },
)

onBeforeUnmount(() => {
  disposed = true
  sequence++
  createSequence++
})
</script>

<template>
  <WorkbenchDialog :title="title" :busy="busy || creating" wide @close="emit('close')">
    <div class="dialog-form">
      <div class="dialog-body">
        <dl class="snapshot-details">
          <div>
            <dt>账号</dt>
            <dd>
              <span :class="['provider-pill', account.provider]">{{ providerNames[account.provider] }}</span>
              <span>{{ account.name }}</span>
            </dd>
          </div>
          <div>
            <dt>已选目录</dt>
            <dd>
              <Folder :size="14" />
              <span>{{ current.path }}</span>
            </dd>
          </div>
        </dl>

        <nav class="picker-breadcrumbs" aria-label="目录路径">
          <template v-for="(crumb, index) in breadcrumbs" :key="crumb.path">
            <ChevronRight v-if="index" :size="12" class="crumb-sep" />
            <button
              type="button"
              :aria-current="crumb.path === current.path ? 'location' : undefined"
              :title="crumb.path"
              :disabled="busy || creating || crumb.path === current.path"
              @click="goCrumb(crumb.path)"
            >
              {{ crumb.name }}
            </button>
          </template>
        </nav>

        <div class="folder-picker-list" :aria-busy="loading">
          <div v-if="loading" class="picker-state" role="status">
            <LoaderCircle :size="18" class="spinning text-primary" />
            <span>读取目录中…</span>
          </div>
          <div v-else-if="loadError" class="picker-state error" role="alert">
            <AlertCircle :size="16" />
            <span>{{ loadError }}</span>
            <button type="button" class="button secondary compact" :disabled="busy || creating" @click="load(current)">
              <RefreshCw :size="14" />
              <span>重试</span>
            </button>
          </div>
          <div v-else-if="!folders.length" class="picker-state">
            <span>当前目录下没有子文件夹</span>
          </div>
          <button
            v-for="item in folders"
            v-else
            :key="item.id"
            type="button"
            class="picker-folder-row"
            :disabled="busy || creating"
            @click="enter(item)"
          >
            <Folder :size="17" class="file-icon-folder" fill="currentColor" :fill-opacity="0.22" />
            <span>{{ item.name }}</span>
            <ChevronRight :size="14" class="picker-arrow" />
          </button>
        </div>

        <form v-if="supports(account, 'createFolder')" class="picker-create-form" @submit.prevent="createFolder">
          <label class="field">
            <span class="field-label">新建文件夹</span>
            <input
              v-model="folderName"
              maxlength="120"
              autocomplete="off"
              placeholder="输入当前目录下的文件夹名称"
              :disabled="!canConfirm"
            >
          </label>
          <button type="submit" class="button secondary" :disabled="!canConfirm || !folderName.trim()">
            <LoaderCircle v-if="creating" :size="14" class="spinning" />
            <FolderPlus v-else :size="14" />
            <span>创建文件夹</span>
          </button>
        </form>
        <div v-if="createError" class="inline-error" role="alert">
          <AlertCircle :size="15" />
          <span>{{ createError }}</span>
        </div>
        <div v-if="error" class="inline-error" role="alert">
          <AlertCircle :size="15" />
          <span>{{ error }}</span>
        </div>
      </div>

      <footer class="dialog-footer">
        <button type="button" class="button secondary" :disabled="busy || creating" @click="emit('close')">取消</button>
        <button type="button" class="button primary" :disabled="!canConfirm" @click="confirm">
          <LoaderCircle v-if="busy" :size="14" class="spinning" />
          <FolderInput v-else :size="14" />
          <span>{{ confirmLabel }}</span>
        </button>
      </footer>
    </div>
  </WorkbenchDialog>
</template>

<style scoped>
.picker-create-form {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 10px;
}

.picker-create-form .field {
  flex: 1;
  min-width: 180px;
}
</style>
