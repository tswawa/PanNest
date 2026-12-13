<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { Check, FileUp, Link2, LoaderCircle, Plus, RefreshCw, Upload, X } from 'lucide-vue-next'
import { errorMessage, providerNames } from './workbench'
import { createImportMerger, emptyImport, linkKey, mergeImports, readTransferFile, withCode } from './transferImport'
import type { PanelAPI, ParsedShareLink, Share, TransferImport } from '../global'
import type { BatchSources } from './batchSources'

const props = defineProps<{ panel?: PanelAPI; initialShares: Share[]; restored?:BatchSources['links']; busy: boolean }>()
const emit = defineEmits<{
  change: [value: { links: ParsedShareLink[]; issue: string; count: number; hasDraft: boolean }]
  uploadFiles: [files: File[]]
}>()

const warehouse = emptyImport()
for (const { provider, url, code, name, id } of props.initialShares) {
  if (!URL.canParse(url)) warehouse.invalid++
  else warehouse.links.push({ provider, url, code, name, sourceShareId: id })
}

// Files and warehouse items are retained; the current textarea is a replaceable import.
const retained = shallowRef(props.restored?.retained ?? mergeImports(warehouse))
const pasted = shallowRef<TransferImport>()
const report = computed(() => pasted.value ? mergeImports(retained.value, pasted.value) : retained.value)
const excluded = reactive(new Set<string>(props.restored?.excluded))
const edits = reactive(new Map<string, string>(props.restored?.edits))
const raw = ref(props.restored?.raw ?? '')
const retry = ref(0)
const parsing = ref(false)
const reading = ref(false)
const offered = shallowRef<File[]>([])
const parseError = ref('')
const fileErrors = ref<string[]>([])
const fileInput = ref<HTMLInputElement>()
const textarea = ref<HTMLTextAreaElement>()
const locked = computed(() => props.busy || reading.value || parsing.value)
let disposed = false
onBeforeUnmount(() => { disposed = true })

async function parse(text: string, format: 'csv' | 'text') {
  if (!props.panel?.parseTransferImport) throw new Error('链接解析服务不可用')
  return props.panel.parseTransferImport({ text, format })
}

watch([raw, retry], ([text], _, onCleanup) => {
  parseError.value = ''
  parsing.value = Boolean(text.trim())
  pasted.value = undefined
  if (!parsing.value) return
  let current = true
  const timer = setTimeout(async () => {
    try {
      const result = await parse(text, 'text')
      if (!current) return
      pasted.value = result
      if (!result.links.length) parseError.value = '未识别到可转存的链接'
    } catch (cause) {
      if (current) parseError.value = errorMessage(cause)
    } finally {
      if (current) parsing.value = false
    }
  }, 150)
  onCleanup(() => { current = false; clearTimeout(timer) })
}, { flush: 'sync', immediate: !!raw.value })

function keepPaste() {
  retained.value = report.value
  raw.value = ''
  textarea.value?.focus()
}

// Merge once per batch, but keep completed files available to draft snapshots.
let pending: ReturnType<typeof createImportMerger> | undefined
async function importFiles(files: FileList | File[] | null) {
  if (!files?.length || props.busy || reading.value) return
  const batch = Array.from(files)
  if (fileInput.value) fileInput.value.value = ''
  if (parsing.value || parseError.value) {
    fileErrors.value.push('文件未导入，请先完成粘贴链接的解析')
    return
  }
  reading.value = true
  try {
    for (const file of batch) {
      try {
        const text = await readTransferFile(file)
        if (disposed) return
        const result = await parse(text, /\.csv$/i.test(file.name) ? 'csv' : 'text')
        if (disposed) return
        if (!pending) {
          if (raw.value) keepPaste()
          pending = createImportMerger()
          pending.add(retained.value)
        }
        pending.add(result)
        if (!result.links.length) throw new Error('未识别到可转存的链接')
      } catch (cause) {
        fileErrors.value.push(`${file.name}：${errorMessage(cause)}`)
      }
    }
  } finally {
    if (pending && !disposed) retained.value = pending.result()
    pending = undefined
    reading.value = false
  }
}

const rows = computed(() => {
  const conflicts = new Set(report.value.conflicts)
  return report.value.links.map(original => {
    const key = linkKey(original.url)
    const edit = edits.get(key)
    const link = edit === undefined ? original : withCode(original, edit)
    const conflict = edit === undefined && conflicts.has(original.url)
    const invalid = (link.provider === 'xunlei' || !!link.code) && !/^[a-z0-9]{4}$/i.test(link.code)
    return { key, link, conflict, invalid, selected: !excluded.has(key) }
  })
})
const selected = computed(() => rows.value.filter(row => row.selected))
const conflictCount = computed(() => rows.value.filter(row => row.conflict).length)
const issue = computed(() => {
  if (offered.value.length) return '请选择拖入文件的处理方式'
  if (reading.value) return '正在导入文件…'
  if (parsing.value) return '正在识别链接…'
  if (parseError.value || fileErrors.value.length) return '请检查导入错误'
  if (selected.value.some(row => row.link.provider==='xunlei' && row.invalid)) return '请填写迅雷链接的 4 位提取码'
  if (selected.value.some(row => row.invalid)) return '提取码须为 4 位字母或数字，也可留空'
  if (selected.value.some(row => row.conflict)) return '请确认冲突的提取码或取消勾选'
  return ''
})

const hasDraft = computed(() => !!(rows.value.length || raw.value.trim() || offered.value.length || reading.value))
watch([selected, issue, hasDraft], ([items, issue, hasDraft]) => {
  emit('change', { links: items.map(({ link }) => ({ ...link })), issue, count: rows.value.length, hasDraft })
}, { immediate: true })

function toggleAll() {
  if (selected.value.length === rows.value.length) {
    for (const row of rows.value) excluded.add(row.key)
  } else excluded.clear()
}

function remove(key: string) {
  if (raw.value && !parseError.value) keepPaste()
  const remaining = (url: string) => linkKey(url) !== key
  retained.value = {
    ...retained.value, links: retained.value.links.filter(link => remaining(link.url)),
    conflicts: retained.value.conflicts.filter(remaining),
  }
  excluded.delete(key)
  edits.delete(key)
}

function offerDrop(files: File[]) {
  offered.value = [...offered.value, ...files]
}

function resolveDrop(upload: boolean) {
  const files = offered.value
  offered.value = []
  if (upload) emit('uploadFiles', files)
  else void importFiles(files)
}

function snapshot() {
  return { raw:raw.value, retained:pending?.result() ?? retained.value, excluded:[...excluded], edits:[...edits] }
}

defineExpose({ offerDrop, snapshot })
</script>

<template>
  <section class="transfer-sources" aria-label="链接来源">
    <div class="source-heading">
      <h3>链接来源</h3>
      <span>{{ rows.length }} 条</span>
      <div class="dialog-spacer" />
      <input ref="fileInput" type="file" accept=".txt,.csv" hidden multiple :disabled="locked || !!parseError"
        @change="importFiles(($event.target as HTMLInputElement).files)">
      <button v-if="pasted?.links.length" type="button" class="button compact ghost" :disabled="locked"
        title="保留本次识别结果，清空输入框" @click="keepPaste"><Plus :size="14" />继续粘贴</button>
      <button type="button" class="button secondary compact" :disabled="locked || !!parseError" @click="fileInput?.click()">
        <LoaderCircle v-if="reading" :size="14" class="spinning" /><FileUp v-else :size="14" />导入文件
      </button>
    </div>
    <div v-if="offered.length" class="drop-choice" role="group" aria-label="拖入文件的处理方式">
      <span :title="offered[0]?.name">{{ offered.length === 1 ? offered[0]?.name : `${offered.length} 个 TXT / CSV 文件` }}</span>
      <button type="button" class="button compact accent" :disabled="busy" @click="resolveDrop(true)">
        <Upload :size="14" />按文件上传
      </button>
      <button type="button" class="button compact secondary" :disabled="locked || !!parseError" @click="resolveDrop(false)">
        <Link2 :size="14" />导入链接清单
      </button>
      <button type="button" class="icon-button tiny" aria-label="取消拖入" title="取消拖入" :disabled="busy" @click="offered = []"><X :size="14" /></button>
    </div>
    <label class="field">
      <textarea ref="textarea" v-model="raw" autofocus rows="3" spellcheck="false" :disabled="busy || reading"
        aria-label="粘贴分享链接" placeholder="粘贴分享链接和提取码，或拖入 TXT / CSV 文件" />
    </label>
    <div v-if="parseError || fileErrors.length" class="import-errors" role="alert">
      <div v-if="parseError">
        <span>{{ parseError }}</span>
        <button type="button" class="icon-button tiny" title="重新解析" aria-label="重新解析" :disabled="locked" @click="retry++"><RefreshCw :size="13" /></button>
        <button type="button" class="icon-button tiny" title="清空输入" aria-label="清空输入" :disabled="locked" @click="raw = ''"><X :size="14" /></button>
      </div>
      <div v-if="fileErrors.length">
        <span>{{ fileErrors.join('\n') }}</span>
        <button type="button" class="button compact ghost" :disabled="locked" @click="fileErrors = []">忽略</button>
      </div>
    </div>
    <div v-if="report.duplicates || report.invalid || report.unsupported || conflictCount"
      class="import-counts" role="status">
      <span v-if="report.duplicates">重复 {{ report.duplicates }}</span>
      <span v-if="report.invalid">无效 {{ report.invalid }}</span>
      <span v-if="report.unsupported">不支持 {{ report.unsupported }}</span>
      <span v-if="conflictCount">提取码冲突 {{ conflictCount }}</span>
    </div>
    <div v-if="rows.length" class="parsed-summary">
      <label class="check-label">
        <input type="checkbox" aria-label="全选链接" :checked="selected.length === rows.length"
          :indeterminate="!!selected.length && selected.length < rows.length" :disabled="locked" @change="toggleAll">
        已选 {{ selected.length }} 条
      </label>
      <span>提取码</span>
    </div>
    <div v-if="rows.length" class="parsed-list">
      <div v-for="row in rows" :key="row.key" class="parsed-row" :class="{ excluded: !row.selected }"
        :data-provider="row.link.provider" :data-share-id="row.link.sourceShareId">
        <input type="checkbox" :checked="row.selected" :disabled="locked" :aria-label="`选择 ${row.link.name || row.link.url}`"
          @change="row.selected ? excluded.add(row.key) : excluded.delete(row.key)">
        <span :class="['provider-pill', row.link.provider]">{{ providerNames[row.link.provider] }}</span>
        <div class="link-info" :title="row.link.url">
          <span v-if="row.link.name">{{ row.link.name }}</span>
          <span class="parsed-url">{{ row.link.url }}</span>
        </div>
        <button v-if="row.conflict" type="button" class="confirm-code" :disabled="locked" title="确认使用当前提取码"
          aria-label="确认使用当前提取码" @click="edits.set(row.key, row.link.code)"><Check :size="13" />冲突</button>
        <input class="link-code" type="text" autocomplete="off" spellcheck="false" :placeholder="row.link.provider === 'xunlei' ? '必填' : '可选'"
          :value="row.link.code" :aria-label="`提取码 ${row.link.name || row.link.url}`" :aria-invalid="row.invalid || row.conflict"
          :disabled="locked" @keydown.enter.prevent @input="edits.set(row.key, ($event.target as HTMLInputElement).value)">
        <button type="button" class="icon-button tiny danger-hover" title="移除链接" :aria-label="`移除 ${row.link.name || row.link.url}`"
          :disabled="locked" @click="remove(row.key)"><X :size="14" /></button>
      </div>
    </div>
    <div v-else class="source-empty">
      <LoaderCircle v-if="reading || parsing" class="spinning" :size="20" /><Link2 v-else :size="22" />
      {{ reading || parsing ? issue : '暂无可转存的链接' }}
    </div>
  </section>
</template>

<style scoped>
.transfer-sources {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  gap: 10px;
  padding: 12px 18px 15px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.source-heading, .drop-choice, .import-errors > div, .import-counts, .confirm-code {
  display: flex;
  align-items: center;
  gap: 8px;
}

.source-heading { color: var(--ink-secondary); flex-wrap: wrap; }
.source-heading h3 { color: var(--ink); font-size: 14px; font-weight: 600; }
.drop-choice { flex-wrap: wrap; padding: 8px; border: 1px solid var(--primary-border); border-radius: var(--radius-md); }
.drop-choice span { flex: 1 1 64px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.field > textarea { resize: none; height: 80px; }
.field > textarea::placeholder { color: var(--muted); }
.import-errors { max-height: 75px; overflow-y: auto; color: var(--danger); }
.import-errors span { flex: 1; overflow-wrap: anywhere; white-space: pre-line; }
.import-counts { flex-wrap: wrap; gap: 4px 12px; color: var(--warning-text); }
.parsed-summary { background: var(--surface-subtle); border-radius: var(--radius-sm); padding: 7px 45px 7px 6px; }
.parsed-list { flex: 1; min-height: 0; max-height: none; gap: 0; margin-top: -8px; overscroll-behavior: contain; }
.parsed-row { min-height: 40px; flex: none; padding: 6px 0 6px 6px; gap: 7px; }
.parsed-row + .parsed-row { border-top: 1px solid var(--border); }
.parsed-row:hover { background: var(--surface-subtle); }
.link-info { flex: 1; min-width: 0; }
.link-info span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link-info span + span, .excluded .link-info span { color: var(--muted); }
.link-code {
  width: 60px;
  height: 27px;
  font-family: 'Cascadia Mono', Consolas, monospace;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  text-align: center;
}
.link-code[aria-invalid='true'] { border-color: var(--warning); }
.link-code:focus-visible { border-color: var(--primary); }
.confirm-code { gap: 2px; padding: 4px; color: var(--warning-text); background: var(--warning-soft); border-radius: 4px; }
.source-empty { display: grid; flex: 1; place-content: center; justify-items: center; gap: 8px; color: var(--muted); }

@media (max-width: 760px), (max-height: 560px) {
  .transfer-sources { flex: auto; }
  .parsed-list { flex: auto; max-height: 230px; overscroll-behavior: auto; }
  .source-empty { padding: 15px; }
}
@media (max-width: 480px) {
  .transfer-sources { padding: 12px; }
  .drop-choice span { flex-basis: 100%; }
  .parsed-row { gap: 4px; }
  .parsed-row .provider-pill { padding: 0 3px; }
}
</style>
