<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import {
  AlertCircle,
  ArrowDownToLine,
  CheckCircle2,
  ChevronDown,
  CircleStop,
  Clock3,
  Copy,
  FolderOpen,
  ListTodo,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Share2,
  Trash2,
  Upload,
  X,
} from 'lucide-vue-next'
import WorkbenchDialog from './WorkbenchDialog.vue'
import {
  formatBytes,
  formatDate,
  isActiveJob,
  isFailedJob,
  jobStatusNames,
  progress,
  providerNames,
  providers,
  timestamp,
  supports,
} from './workbench'
import type { Account, Job } from '../global'

const props = withDefaults(defineProps<{
  jobs: Job[]
  accounts: Account[]
  shareIds: Set<string>
  pending: Set<string>
  focusBatchId?: string
  canTransfer?: boolean
  canUpload?: boolean
}>(), { canTransfer: false, canUpload: false })

const emit = defineEmits<{
  refresh: []
  stopAll: [ids: string[]]
  clear: [ids: string[]]
  retry: [job: Job]
  retryBatch: [batchId: string]
  transfer: []
  dropFiles: [files: File[]]
  cancel: [job: Job]
  copy: [ids: string[]]
}>()

const category = ref<Job['kind'] | 'all'>('all')
const filter = ref<'all' | 'active' | 'failed' | 'completed'>('all')
const provider = ref<Job['provider'] | 'all'>('all')
const batchId = ref('')
const fileDrag = ref(false)
function over(event: DragEvent) {
  if (!props.canUpload || !event.dataTransfer?.types.includes('Files')) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'copy'
  fileDrag.value = true
}
function dropFiles(event: DragEvent) {
  fileDrag.value = false
  const files = Array.from(event.dataTransfer?.files || [])
  if (props.canUpload && files.length) emit('dropFiles', files)
}
function canRetry(job: Job) {
  const account = props.accounts.find(account => account.id === job.accountId)
  return supports(account, job.sourceProvider ? 'upload' : job.kind) && (!job.options.autoShare || supports(account, 'share'))
}

const categoryNames = { all: '全部', upload: '上传', transfer: '转存', share: '分享' }

watch(() => props.focusBatchId, id => {
  batchId.value = id ?? ''
  if (id) {
    category.value = 'all'
    filter.value = 'all'
    provider.value = 'all'
  }
}, { immediate: true })

function matchesProvider(job: Job) {
  return provider.value === 'all' || job.provider === provider.value
}

const batches = computed(() => {
  const groups = new Map<string, { id: string; createdAt: string; jobs: Job[] }>()
  for (const job of props.jobs) {
    if (!job.batchId) continue
    const batch = groups.get(job.batchId)
    if (!batch) {
      groups.set(job.batchId, { id: job.batchId, createdAt: job.createdAt, jobs: [job] })
    } else {
      batch.jobs.push(job)
      if (timestamp(job.createdAt) < timestamp(batch.createdAt)) batch.createdAt = job.createdAt
    }
  }
  // Keep the selected batch even when the provider has no jobs in it.
  return [...groups.values()]
    .sort((a, b) => timestamp(b.createdAt) - timestamp(a.createdAt))
    .map(batch => ({ ...batch, matching: batch.jobs.filter(matchesProvider) }))
})

const selectedBatch = computed(() => {
  const batch = batches.value.find(item => item.id === batchId.value)
  if (!batch) return
  const jobs = batch.matching
  return {
    id: batch.id,
    jobs,
    completed: jobs.filter(job => job.status === 'completed').length,
    failed: jobs.filter(isFailedJob).length,
    accounts: new Set(jobs.map(job => job.accountId)).size,
    hiddenFailures: batch.jobs.some(job => !matchesProvider(job) && isFailedJob(job)),
  }
})

watch(() => selectedBatch.value?.id, (id, previous) => {
  if (!id && previous === batchId.value) batchId.value = ''
})

const batchJobs = computed(() => selectedBatch.value?.jobs ?? props.jobs.filter(matchesProvider))

const categories = computed(() => (['all', 'upload', 'transfer', 'share'] as const).map(value => ({
  value,
  label: categoryNames[value],
  count: value === 'all' ? batchJobs.value.length : batchJobs.value.filter(job => job.kind === value).length,
})))

const categoryJobs = computed(() => batchJobs.value.filter(job => category.value === 'all' || job.kind === category.value))

function hasException(job: Job) {
  return isFailedJob(job) || job.status === 'cancelled'
}

const tabs = computed(() => [
  { value: 'all' as const, label: '全部', count: categoryJobs.value.length },
  { value: 'active' as const, label: '进行中', count: categoryJobs.value.filter(isActiveJob).length },
  { value: 'completed' as const, label: '已完成', count: categoryJobs.value.filter(job => job.status === 'completed').length },
  { value: 'failed' as const, label: '异常', count: categoryJobs.value.filter(hasException).length },
])

const filteredJobs = computed(() =>
  categoryJobs.value
    .filter(
      job =>
        filter.value === 'all' ||
        (filter.value === 'active' && isActiveJob(job)) ||
        (filter.value === 'failed' && hasException(job)) ||
        (filter.value === 'completed' && job.status === 'completed'),
    )
    .sort((a, b) => timestamp(b.createdAt) - timestamp(a.createdAt)),
)

const activeJobs = computed(() => filteredJobs.value.filter(isActiveJob))
const clearableJobs = computed(() => filteredJobs.value.filter(job => job.status === 'completed' || hasException(job)))
const clearSnapshot = shallowRef<string[]>([])

function confirmClear() {
  if (!clearSnapshot.value.length || props.pending.has('clear-jobs')) return
  emit('clear', clearSnapshot.value)
  clearSnapshot.value = []
}

function accountName(id: string) {
  return props.accounts.find(account => account.id === id)?.name || '已退出账号'
}

// Share jobs can start with progress=100 for an already uploaded file. That is
// not share-generation progress. Zero during an active upload can also mean
// the provider has not reported progress yet, so leave that indeterminate.
function knownProgress(job: Job): number | null {
  if ((job.kind !== 'upload' && !job.sourceProvider) || !Number.isFinite(job.progress)) return null
  if (job.sourceProvider && (!job.size || job.status === 'sharing')) return null
  if (!job.progress && !job.transferred && !['queued', 'completed'].includes(job.status)) return null
  return progress(job)
}

function showProgress(job: Job) {
  return knownProgress(job) !== null || (isActiveJob(job) && job.status !== 'queued')
}

function stageText(job: Job) {
  if (job.error || !job.stageMessage || job.stageMessage === jobStatusNames[job.status]) return ''
  if (job.status === 'completed' && !job.stageMessage.includes('跳过')) return ''
  if (job.stageMessage === 'Interrupted by application restart.') return '上次应用关闭时任务已中断'
  return job.stageMessage
}

function errorText(job: Job) {
  if (!job.error) return ''
  if (job.error === 'The previous run ended before this job completed.') return '应用重启前任务尚未完成，可点击重试继续核对'
  return job.error
}
</script>

<template>
  <section class="local-page jobs-page" aria-label="传输任务" @dragover="over" @dragleave.self="fileDrag = false" @drop.stop.prevent="dropFiles">
    <div v-if="fileDrag" class="jobs-drop" @dragleave="fileDrag = false"><Upload :size="20" />添加到本机批次</div>
    <header class="view-header">
      <div class="view-heading">
        <h1>传输任务</h1>
        <span class="count-pill" :title="`当前显示 ${filteredJobs.length} 项，共 ${jobs.length} 项`">
          {{ filteredJobs.length === jobs.length ? jobs.length : `${filteredJobs.length}/${jobs.length}` }}
        </span>
      </div>
      <div class="view-header-actions">
        <button v-if="canTransfer" type="button" class="button primary compact" @click="emit('transfer')">
          <ArrowDownToLine :size="14" />
          <span>批量转存</span>
        </button>
        <button
          type="button"
          class="button secondary compact"
          :title="`停止当前筛选中的 ${activeJobs.length} 个进行中任务（含排队）`"
          :disabled="!activeJobs.length || pending.has('stop-jobs')"
          @click="emit('stopAll', activeJobs.map(job => job.id))"
        >
          <CircleStop :size="14" />
          <span>全部停止</span>
        </button>
        <button
          type="button"
          class="button secondary compact"
          :title="`清除当前筛选中的 ${clearableJobs.length} 条已结束记录`"
          :disabled="!clearableJobs.length || pending.has('clear-jobs')"
          @click="clearSnapshot = clearableJobs.map(job => job.id)"
        >
          <Trash2 :size="14" />
          <span>清除记录</span>
        </button>
        <button
          type="button"
          class="icon-button"
          title="刷新任务"
          aria-label="刷新任务"
          :disabled="pending.has('state')"
          @click="emit('refresh')"
        >
          <RefreshCw :size="16" :class="{ spinning: pending.has('state') }" />
        </button>
      </div>
    </header>

    <div class="jobs-filter-bar">
      <div class="job-category-tabs" role="group" aria-label="任务类别">
        <button
          v-for="item in categories"
          :key="item.value"
          type="button"
          :class="{ active: category === item.value }"
          :aria-label="item.label"
          :aria-pressed="category === item.value"
          @click="category = item.value"
        >
          <Upload v-if="item.value === 'upload'" :size="14" />
          <ArrowDownToLine v-else-if="item.value === 'transfer'" :size="14" />
          <Share2 v-else-if="item.value === 'share'" :size="14" />
          <span>{{ item.label }}</span>
          <span class="category-count">{{ item.count }}</span>
        </button>
      </div>
      <div class="segmented-tabs job-status-filters" role="group" aria-label="任务筛选">
        <button
          v-for="tab in tabs"
          :key="tab.value"
          type="button"
          :aria-label="tab.label"
          :aria-pressed="filter === tab.value"
          :class="{ active: filter === tab.value }"
          @click="filter = tab.value"
        >
          <span>{{ tab.label }}</span>
          <span v-if="tab.count && tab.value !== 'all'" class="tab-count">{{ tab.count }}</span>
        </button>
      </div>
      <div class="batch-filter">
        <select v-model="provider" aria-label="网盘筛选" :class="{ active: provider !== 'all' }">
          <option value="all">全部网盘</option>
          <option v-for="key in providers" :key="key" :value="key">{{ providerNames[key] }}</option>
        </select>
        <select v-if="batches.length" :value="selectedBatch?.id ?? ''" aria-label="批次筛选" @change="batchId = ($event.target as HTMLSelectElement).value">
          <option value="">全部批次</option>
          <option v-for="batch in batches" :key="batch.id" :value="batch.id">
            {{ formatDate(batch.createdAt) }} · {{ batch.matching.length }} 项
          </option>
        </select>
        <template v-if="selectedBatch">
          <button type="button" class="icon-button tiny" title="清除批次筛选" aria-label="清除批次筛选" @click="batchId = ''">
            <X :size="14" />
          </button>
          <span v-if="selectedBatch.jobs.length" class="batch-summary">
            已完成 {{ selectedBatch.completed }}/{{ selectedBatch.jobs.length }} · 失败 {{ selectedBatch.failed }} · {{ selectedBatch.accounts }} 个账号
          </span>
          <button
            v-if="selectedBatch.failed"
            type="button"
            class="button accent compact"
            :title="selectedBatch.hiddenFailures ? '请先选择「全部网盘」再重试整批失败项' : '重试当前批次的全部失败项'"
            :disabled="pending.has('retry-batch') || selectedBatch.hiddenFailures || !selectedBatch.jobs.some(job => isFailedJob(job) && canRetry(job))"
            @click="emit('retryBatch', selectedBatch.id)"
          >
            <RotateCcw :size="14" :class="{ spinning: pending.has('retry-batch') }" />
            <span>重试失败项</span>
          </button>
        </template>
      </div>
    </div>

    <div class="page-scroll local-body">
      <div v-if="!filteredJobs.length" class="surface-card empty-card">
        <div class="empty-state">
          <span class="empty-badge">
            <ListTodo :size="24" />
          </span>
          <h2>{{ jobs.length ? '没有符合条件的任务' : '暂无传输任务' }}</h2>
        </div>
      </div>

      <div v-else class="surface-card jobs-list" aria-label="任务列表">
        <article v-for="job in filteredJobs" :key="job.id" :class="['job-row', job.status]" :data-job-id="job.id">
          <div class="job-main">
            <span :class="['job-kind', job.kind]" :title="`${categoryNames[job.kind]}任务`" :aria-label="`${categoryNames[job.kind]}任务`" role="img">
              <Share2 v-if="job.kind === 'share'" :size="16" />
              <ArrowDownToLine v-else-if="job.kind === 'transfer'" :size="16" />
              <Upload v-else :size="16" />
            </span>
            <div class="job-file-info">
              <div class="job-title-line">
                <strong :title="job.name">{{ job.name }}</strong>
              </div>
              <div class="job-metadata">
                <template v-if="job.sourceProvider">
                  <span class="relay-from" :title="job.sourceAccountId ? accountName(job.sourceAccountId) : ''">{{ providerNames[job.sourceProvider] }}</span>
                  <span class="relay-from" aria-label="转存到">→</span>
                </template>
                <span :class="['provider-pill', job.provider]">{{ providerNames[job.provider] }}</span>
                <span class="job-account" :title="accountName(job.accountId)">{{ accountName(job.accountId) }}</span>
                <span class="job-target" :title="job.target.path">
                  <FolderOpen :size="12" />
                  <span>{{ job.target.path }}</span>
                </span>
              </div>
            </div>
          </div>

          <div class="job-size">
            <span>{{ job.size > 0 || job.kind === 'upload' ? formatBytes(job.size) : '—' }}</span>
            <span v-if="job.kind === 'upload' && job.transferred > 0" class="transfer-size">已传 {{ formatBytes(job.transferred) }}</span>
          </div>

          <div class="job-state">
            <div class="job-state-heading">
              <span :class="['job-status-pill', job.status]">
                <LoaderCircle v-if="isActiveJob(job) && job.status !== 'queued'" :size="12" class="spinning" />
                <CheckCircle2 v-else-if="job.status === 'completed'" :size="12" />
                <AlertCircle v-else-if="isFailedJob(job)" :size="12" />
                <Clock3 v-else :size="12" />
                <span>{{ jobStatusNames[job.status] }}</span>
              </span>
              <span v-if="knownProgress(job) !== null" class="progress-percent">{{ knownProgress(job)?.toFixed(0) }}%</span>
            </div>
            <div v-if="showProgress(job)" class="progress-row">
              <div
                :class="['progress-track', { indeterminate: knownProgress(job) === null }]"
                role="progressbar"
                :aria-label="`${job.name}${categoryNames[job.kind]}进度`"
                :aria-valuenow="knownProgress(job) ?? undefined"
                :aria-valuemin="0"
                :aria-valuemax="100"
              >
                <span :style="{ width: knownProgress(job) === null ? '30%' : `${knownProgress(job)}%` }" />
              </div>
            </div>
            <div v-if="stageText(job)" class="job-stage" :title="stageText(job)">{{ stageText(job) }}</div>
          </div>

          <time class="job-time" :datetime="job.createdAt" :title="formatDate(job.createdAt)">
            <span>{{ formatDate(job.createdAt).split(' ')[0] }}</span>
            <span>{{ formatDate(job.createdAt).split(' ')[1] }}</span>
          </time>

          <div class="job-actions">
            <button
              v-if="isActiveJob(job)"
              type="button"
              class="button ghost compact"
              :disabled="pending.has(`job:${job.id}`)"
              @click="emit('cancel', job)"
            >
              <X :size="13" />
              <span>取消</span>
            </button>
            <button
              v-else-if="['failed', 'cancelled', 'interrupted'].includes(job.status) && canRetry(job)"
              type="button"
              class="button secondary compact"
              :disabled="pending.has(`job:${job.id}`)"
              @click="emit('retry', job)"
            >
              <RotateCcw :size="13" :class="{ spinning: pending.has(`job:${job.id}`) }" />
              <span>重试</span>
            </button>
            <button
              v-if="job.shareId && shareIds.has(job.shareId)"
              type="button"
              class="button accent compact"
              aria-label="复制链接"
              :disabled="pending.has('copy')"
              @click="emit('copy', [job.shareId])"
            >
              <Copy :size="13" />
              <span>复制</span>
            </button>
            <span v-if="!isActiveJob(job) && job.status === 'completed' && !(job.shareId && shareIds.has(job.shareId))" class="no-actions">—</span>
          </div>

          <details v-if="job.error" class="job-error">
            <summary :aria-label="`查看 ${job.name} 的错误详情`" :title="errorText(job)">
              <AlertCircle :size="13" />
              <span class="error-summary">{{ errorText(job) }}</span>
              <span class="error-detail-label">详情</span>
              <ChevronDown :size="13" class="error-chevron" />
            </summary>
            <div class="job-error-detail">{{ errorText(job) }}</div>
          </details>
        </article>
      </div>
    </div>

    <WorkbenchDialog v-if="clearSnapshot.length" title="清除记录" @close="clearSnapshot = []">
      <div class="dialog-body">
        <div class="confirmation-row">
          <span class="confirmation-symbol"><Trash2 :size="20" /></span>
          <p class="confirmation-name">确定清除 {{ clearSnapshot.length }} 条已结束任务记录？</p>
        </div>
        <p>仅清除当前筛选范围内的记录，不会删除文件或分享。</p>
      </div>
      <footer class="dialog-footer">
        <button type="button" class="button secondary" autofocus @click="clearSnapshot = []">取消</button>
        <button type="button" class="button danger" :disabled="pending.has('clear-jobs')" @click="confirmClear">
          <Trash2 :size="15" />
          <span>确认清除</span>
        </button>
      </footer>
    </WorkbenchDialog>
  </section>
</template>

<style scoped>
.jobs-page { position: relative; }
.jobs-drop {
  position: absolute; inset: 8px; z-index: 10; display: flex; align-items: center; justify-content: center; gap: 8px;
  background: rgb(238 246 255 / 94%); color: var(--primary-hover); border: 2px dashed var(--primary-border); border-radius: 8px;
}
.jobs-drop > svg { pointer-events: none; }
.jobs-page .view-header {
  min-height: 60px;
}

.jobs-filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 22px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}

.job-category-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.job-category-tabs > button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 11px;
  border-radius: var(--radius-sm);
  color: var(--ink-secondary);
  font-size: 12px;
}

.job-category-tabs > button:hover,
.job-category-tabs > button.active {
  color: var(--primary);
  background: var(--primary-soft);
}

.job-category-tabs > button.active {
  font-weight: 600;
}

.category-count {
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.job-category-tabs > button.active .category-count {
  color: var(--primary);
}

.batch-filter {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  color: var(--ink-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.batch-filter select {
  max-width: 100%;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink);
  cursor: pointer;
}

.batch-filter select:hover,
.batch-filter select.active {
  border-color: var(--primary-border);
  color: var(--primary);
}

.batch-filter select:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}

.jobs-page .local-body {
  container-type: inline-size;
}

.jobs-list {
  box-shadow: none;
}

.job-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 68px minmax(128px, 0.5fr) 76px 120px;
  align-items: center;
  gap: 8px 12px;
  padding: 12px 14px;
  min-height: 76px;
}

.job-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.job-kind {
  width: 30px;
  height: 34px;
  flex: 0 0 30px;
  border-radius: 7px;
}

.job-file-info,
.job-state {
  min-width: 0;
}

.job-title-line {
  display: block;
}

.job-title-line > strong {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
}

.job-metadata {
  flex-wrap: nowrap;
  gap: 6px;
  margin-top: 5px;
  font-size: 11px;
}

.job-metadata .provider-pill {
  flex-shrink: 0;
  font-size: 10px;
}

.relay-from { flex-shrink: 0; white-space: nowrap; color: var(--ink-secondary); }
.job-account {
  flex: 0 1 auto;
  max-width: 92px;
}

.job-target {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
}

.job-target > svg {
  flex-shrink: 0;
}

.job-target > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.job-size,
.job-time {
  display: grid;
  gap: 4px;
  min-width: 0;
  color: var(--ink-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.job-size > span,
.job-time > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.transfer-size,
.job-time > span + span {
  color: var(--muted);
  font-size: 10px;
}

.job-state-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
}

.job-status-pill {
  height: 20px;
  padding: 0 6px;
  font-size: 11px;
}

.job-status-pill.transferring {
  color: var(--primary);
  background: var(--primary-soft);
}

.job-stage {
  display: block;
  overflow: hidden;
  margin-top: 5px;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
}

.progress-row {
  margin-top: 6px;
}

.progress-track {
  height: 4px;
}

.progress-percent {
  width: auto;
  flex: 0 0 auto;
  font-size: 10px;
}

.job-actions {
  justify-content: flex-end;
  flex-wrap: nowrap;
  gap: 4px;
  margin: 0;
}

.job-actions .button {
  gap: 4px;
  height: 28px;
  padding: 0 7px;
  font-size: 12px;
}

.no-actions {
  color: var(--muted);
  font-size: 12px;
}

.job-error {
  display: block;
  grid-column: 1 / -1;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.job-error > summary {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 20px;
  list-style: none;
  cursor: pointer;
}

.job-error > summary::-webkit-details-marker {
  display: none;
}

.job-error > summary > svg {
  flex-shrink: 0;
}

.error-summary {
  min-width: 0;
  overflow: hidden;
  color: var(--ink-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
}

.error-detail-label {
  margin-left: auto;
  color: var(--primary);
  white-space: nowrap;
  font-size: 11px;
}

.error-chevron {
  color: var(--muted);
}

.job-error[open] .error-chevron {
  transform: rotate(180deg);
}

.job-error-detail {
  margin-top: 7px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  color: var(--ink-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
  font-size: 12px;
  line-height: 1.6;
}

@media (max-width: 1120px) {
  .jobs-filter-bar {
    padding-inline: 16px;
  }

  .job-category-tabs > button,
  .job-status-filters > button {
    padding-inline: 7px;
  }
}

@container (max-width: 680px) {
  .job-row {
    grid-template-columns: minmax(0, 1fr) 60px minmax(110px, 0.7fr) 116px;
    column-gap: 10px;
  }

  .job-time {
    grid-column: 1;
    grid-row: 2;
    display: flex;
    gap: 6px;
  }

  .job-actions {
    grid-column: 4;
    grid-row: 1;
  }

  .job-kind {
    display: none;
  }
}

@container (max-width: 480px) {
  .job-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }

  .job-size {
    grid-column: 2;
    grid-row: 1;
    text-align: right;
  }

  .job-state {
    grid-column: 1;
    grid-row: 2;
  }

  .job-actions {
    grid-column: 2;
    grid-row: 2;
  }

  .job-time {
    grid-row: 3;
  }
}
</style>
