<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { AlertCircle, FilePlus2, FolderPlus, LoaderCircle, UploadCloud, X } from 'lucide-vue-next'
import FileTypeIcon from './FileTypeIcon.vue'
import { errorMessage, formatBytes, invalidFolderName } from './workbench'
import type { LocalSelection, PanelAPI } from '../global'
import type { BatchSources } from './batchSources'

const props = defineProps<{ panel?: PanelAPI; initialFiles?: LocalSelection[]; restored?:BatchSources['files']; busy: boolean }>()

interface Item {
  path: string
  name: string
  size?: number
  directory: boolean
}

const queue = reactive(new Map<string, Item>())
const picking = ref<'files' | 'folder'>()
const locked = computed(() => props.busy || !!picking.value)
const error = ref('')
const grouped = ref(localStorage.getItem('pannest.local.grouped') === 'true')
const folderName = ref(localStorage.getItem('pannest.local.folder') || '')
watch(grouped, value => localStorage.setItem('pannest.local.grouped', String(value)))
watch(folderName, value => localStorage.setItem('pannest.local.folder', value))
const batchFolderName = computed(() => grouped.value ? folderName.value.trim() : '')
const paths = computed(() => Array.from(queue.values(), item => item.path))
const size = computed(() => {
  let bytes = 0
  for (const item of queue.values()) {
    if (item.size === undefined) return ''
    bytes += item.size
  }
  return formatBytes(bytes)
})

function add(selections: LocalSelection[], directory = false) {
  for (const selection of selections) {
    for (const path of selection.paths) {
      if (!path.trim()) continue
      // Compare Windows paths case-insensitively, but keep the exact granted path for IPC.
      const normalized = path.replaceAll('\\', '/')
      const key = /^[a-z]:/i.test(path) || normalized.startsWith('//') ? normalized.toLowerCase() : path
      if (queue.has(key)) continue
      const single = selection.paths.length === 1
      queue.set(key, {
        path, directory, name: single ? selection.name : normalized.split('/').pop() || path,
        size: single ? selection.size : undefined,
      })
    }
  }
}
for (const file of props.restored || []) add([{paths:[file.path],name:file.name,size:file.size ?? 0}],file.directory)
add(props.initialFiles ?? [])

async function pick(kind: 'files' | 'folder') {
  if (locked.value || !props.panel) return
  picking.value = kind
  error.value = ''
  try {
    add(await props.panel.selectLocalFiles(kind), kind === 'folder')
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    picking.value = undefined
  }
}

function addDropped(files: File[]) {
  if (locked.value || !files.length) return
  error.value = ''
  try {
    const granted = props.panel?.getDroppedPaths(files)
    if (!granted || granted.length !== files.length || granted.some(path => !path.trim())) {
      throw new Error('无法读取全部本地路径，请重新拖入或选择文件。')
    }
    add(files.map((file, i) => ({ paths: [granted[i]!], name: file.name, size: file.size })))
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

const issue = computed(() => {
  if (picking.value) return '正在选择本机文件…'
  if (error.value) return '请检查文件选择错误'
  if (!queue.size) return '请选择文件或文件夹'
  if (queue.size > 300) return '每批最多上传 300 项'
  if (grouped.value) {
    const name = batchFolderName.value
    if (!name) return '请输入批次文件夹名称'
    if (invalidFolderName(name) || /[:*?"<>|]/.test(name) || name.length > 120) return '批次文件夹名称无效'
    if (new Set(Array.from(queue.values(), item => item.name)).size !== queue.size) return '批次文件夹内不能有同名项目'
  }
  return ''
})

defineExpose({ addDropped, paths, batchFolderName, issue, snapshot:()=>Array.from(queue.values(),item=>({...item})) })
</script>

<template>
  <section class="local-sources" aria-label="本机文件队列">
    <div class="local-drop" :class="{ empty: !queue.size }">
      <UploadCloud v-if="!queue.size" :size="28" />
      <strong>拖入文件或文件夹</strong>
      <div class="local-actions">
        <button type="button" class="button compact accent" :disabled="locked || !panel" @click="pick('files')">
          <LoaderCircle v-if="picking === 'files'" class="spinning" :size="15" /><FilePlus2 v-else :size="15" />选择文件
        </button>
        <button type="button" class="button compact secondary" :disabled="locked || !panel" @click="pick('folder')">
          <LoaderCircle v-if="picking === 'folder'" class="spinning" :size="15" /><FolderPlus v-else :size="15" />选择文件夹
        </button>
      </div>
    </div>
    <div v-if="error" class="inline-error" role="alert">
      <AlertCircle :size="15" /><span>{{ error }}</span>
      <button type="button" class="icon-button tiny" aria-label="关闭文件错误" title="关闭文件错误" :disabled="locked" @click="error = ''"><X :size="14" /></button>
    </div>
    <template v-if="queue.size">
      <div class="local-summary" role="status">
        <strong>已选 {{ queue.size }} 项</strong><span v-if="size">{{ size }}</span>
        <button type="button" class="inline-action danger-hover" :disabled="locked" @click="queue.clear()">清空</button>
      </div>
      <div class="local-list">
        <div v-for="[key, item] in queue" :key="key" class="local-row">
          <FileTypeIcon :name="item.name" :directory="item.directory" :size="18" />
          <span class="local-name" :title="item.path">{{ item.name }}</span>
          <span>{{ item.size === undefined ? '1 项' : formatBytes(item.size) }}</span>
          <button type="button" class="icon-button tiny danger-hover" title="移除" :aria-label="`移除 ${item.name}`"
            :disabled="locked" @click="queue.delete(key)"><X :size="14" /></button>
        </div>
      </div>
    </template>
    <div class="local-options">
      <label class="check-label">
        <input v-model="grouped" type="checkbox" :disabled="locked">合并到一个批次文件夹
      </label>
      <label v-if="grouped" class="field">
        <input v-model="folderName" type="text" aria-label="批次文件夹名称" placeholder="输入批次文件夹名称"
          maxlength="120" autocomplete="off" :disabled="locked" @keydown.enter.prevent>
      </label>
    </div>
  </section>
</template>

<style scoped>
.local-sources { display: flex; flex-direction: column; gap: 10px; min-height: 0; flex: 1; padding: 12px 18px 16px; }
.local-drop, .local-actions, .local-summary, .local-row, .local-options { display: flex; align-items: center; gap: 8px; }
.local-drop {
  flex-wrap: wrap;
  justify-content: center;
  padding: 12px;
  color: var(--ink-secondary);
  background: var(--surface-subtle);
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-md);
}
.local-drop.empty { flex: 1; flex-direction: column; gap: 14px; font-size: 14px; }
.local-drop > svg { color: var(--primary); }
.local-actions { flex-wrap: wrap; justify-content: center; }
.local-summary { background: var(--surface-subtle); padding: 2px 6px 2px 10px; border-radius: var(--radius-sm); }
.local-summary, .local-row { color: var(--ink-secondary); }
.local-summary button, .inline-error button { margin-left: auto; }
.local-list { flex: 1; overflow-y: auto; overscroll-behavior: contain; margin-top: -8px; }
.local-row { padding: 7px 6px; min-height: 40px; white-space: nowrap; }
.local-row + .local-row, .local-options { border-top: 1px solid var(--border); }
.local-row:hover { background: var(--surface-subtle); }
.local-name { flex: 1; overflow: hidden; text-overflow: ellipsis; color: var(--ink); font-size: 13px; }
.local-options { padding-top: 12px; flex-wrap: wrap; justify-content: space-between; }
.local-options .field { flex-basis: 100%; }
.local-options input[type='text'] { height: 32px; }
@media (max-width: 760px), (max-height: 560px) {
  .local-list { flex: auto; max-height: 230px; overscroll-behavior: auto; }
  .local-drop.empty { flex: auto; padding-block: 24px; }
}
@media (max-width: 480px) {
  .local-sources { padding: 12px; }
}
</style>
