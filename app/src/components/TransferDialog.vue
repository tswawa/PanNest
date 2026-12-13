<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch, watchEffect } from 'vue'
import { AlertCircle, ArrowDownToLine, ArrowRightLeft, ChevronRight, FolderOpen, HardDrive, Link2, LoaderCircle, RefreshCw, Upload } from 'lucide-vue-next'
import FolderPickerDialog from './FolderPickerDialog.vue'
import LocalBatchSources from './LocalBatchSources.vue'
import ShareSettings from './ShareSettings.vue'
import TransferSources from './TransferSources.vue'
import WorkbenchDialog from './WorkbenchDialog.vue'
import type { BatchSources } from './batchSources'
import { linkKey } from './transferImport'
import { readTargetPreferences, saveTargetPreferences, type AccountChoices, type TargetChoice } from './batchTargetPreferences'
import { connectionNames, errorMessage, formatBytes, providerNames, providers, rootDirectory, supports } from './workbench'
import type {
  Account, Directory, LocalSelection, PanelAPI, ParsedShareLink, Provider, Share, ShareCapabilities, ShareOptions,
  TransferBatchInput, TransferPreview, TransferTarget,
} from '../global'

const props = defineProps<{
  panel?: PanelAPI
  accounts: Account[]
  account: Account
  target: Directory
  initialShares: Share[]
  repositoryShares?: Share[]
  initialFiles?: LocalSelection[]
  restored?: BatchSources
  localMode?: boolean
  busy: boolean
  loginBusy?: boolean
  error?: string
}>()

const emit = defineEmits<{
  close: []
  submit: [payload: TransferBatchInput]
  upload: [payload: { paths: string[]; targets: TransferTarget[]; autoMerge?: boolean }]
  created: []
  login: [provider: Provider, accountId?: string]
  platform: [account: Account]
}>()

interface Draft extends TransferTarget {
  checked: boolean
  saved?: ShareOptions
  loading: boolean
  capabilities?: ShareCapabilities
  error: string
}

const form = ref<HTMLFormElement>()
const linkEditor = ref<InstanceType<typeof TransferSources>>()
const localEditor = ref<InstanceType<typeof LocalBatchSources>>()
const sources = shallowRef({ links: [] as ParsedShareLink[], issue: '', count: 0, hasDraft: false })
const localSelected = ref(!!props.localMode || !!props.initialFiles?.length || (!props.initialShares.length && !!props.restored?.local))
const drag = ref<'files' | 'text'>()
const local = computed(() => localSelected.value || drag.value === 'files')
const linkMode = ref<'same' | 'cross'>('same')
const cross = computed(() => !local.value && linkMode.value === 'cross')
const sourceChoices = reactive<Partial<Record<Provider, string>>>({})
const localCount = computed(() => localEditor.value?.paths.length ?? 0)
const tasksPerTarget = computed(() => localEditor.value?.batchFolderName && localCount.value ? 1 : localCount.value)
const owners = computed(() => new Set((props.repositoryShares || props.initialShares)
  .filter(share => URL.canParse(share.url)).map(share => `${share.accountId}:${linkKey(share.url)}`)))
const drafts = reactive(new Map<string, AccountChoices & { links: Draft; cross: Draft; local: Draft }>())
const pickerId = ref('')
const preferences = readTargetPreferences()
const skipSaved = ref(preferences.skipSaved)
const autoMerge = ref(preferences.autoMerge)
const targetLimit = 10
const privateOptions: ShareOptions = { autoShare: false, passwordMode: 'none', expireDays: 0 }

function full(account: Account) {
  const quota = account.quota
  return !!quota && quota.total > 0 && quota.used >= quota.total
}

// A fresh dialog may select the current account, never every new or reconnected account.
watch(() => props.accounts.map(account => ({
  account, connected: account.connection === 'connected' && !full(account),
  upload: supports(account, 'upload'), transfer: supports(account, 'transfer'), share: supports(account, 'share'),
})), (accounts, previous) => {
  for (const [id, pair] of drafts) {
    if (!accounts.some(({ account }) => account.id === id && account.provider === pair.provider)) drafts.delete(id)
  }
  for (const { account, connected, upload, transfer, share } of accounts) {
    const { id, provider } = account
    if (!drafts.has(id)) {
      const current = id === props.account.id
      const saved = previous ? undefined : preferences.accounts.find(entry => entry.id === id && entry.provider === provider)
      const initial = !previous && !preferences.accounts.length && current
      // A new non-root starting folder is intentional. A root on startup or the
      // same starting folder should not undo a destination chosen in the picker.
      const incoming = current && props.target.path !== '/' ? props.target : undefined
      const draft = (choice?: TargetChoice, checked = false): Draft => ({
        accountId: id, checked: choice?.checked ?? checked,
        target: incoming && incoming.id !== saved?.currentDirId ? { ...incoming }
          : choice?.target ?? (current ? { ...props.target } : rootDirectory(account)),
        saved: choice?.options, options: { ...privateOptions }, loading: false, error: '',
      })
      drafts.set(id, {
        id, provider, currentDirId: incoming?.id ?? saved?.currentDirId,
        links: draft(saved?.links, initial), cross: draft(saved?.cross), local: draft(saved?.local, initial),
      })
    }
    const { links, cross, local } = drafts.get(id)!
    if (!connected || !transfer) links.checked = false
    if (!connected || !upload) cross.checked = local.checked = false
    if (!share) {
      for (const draft of [links, cross, local]) {
        draft.saved = undefined
        draft.options.autoShare = false
        draft.capabilities = undefined
      }
    }
  }
}, { immediate: true })

function choice(draft: Draft): TargetChoice {
  return { checked: draft.checked, target: draft.target, options: draft.capabilities ? draft.options : draft.saved }
}

watchEffect(() => saveTargetPreferences({
  skipSaved: skipSaved.value, autoMerge: autoMerge.value,
  accounts: Array.from(drafts.values(), ({ id, provider, currentDirId, links, cross, local }) => ({
    id, provider, currentDirId, links: choice(links), cross: choice(cross), local: choice(local),
  })),
}))

const driveName = (provider: Provider) => providerNames[provider].replace(/(网盘|云盘)$/, '')

function unavailable(account: Account, matching: number, own: number) {
  const { connection, provider, quota } = account
  if (quota && full(account)) return {
    reason: '空间已满', hint: `已用 ${formatBytes(quota.used)} / ${formatBytes(quota.total)}，请清理空间或更换账号`,
  }
  if (connection !== 'connected') return {
    reason: connectionNames[connection] || '待检查', hint: connection === 'login_required' ? '请在账号管理重新登录' : '请在账号管理检查连接',
  }
  const upload = local.value || cross.value
  if (!supports(account, upload ? 'upload' : 'transfer')) return {
    reason: upload ? '暂不支持上传' : '暂不支持转存', hint: '请选择支持此操作的账号',
  }
  if (!local.value && !matching && sources.value.links.length) return cross.value ? {
    reason: '仅限其他网盘链接', hint: `跨盘转存到${providerNames[provider]}时，请选择其他网盘的分享链接`,
  } : {
    reason: `仅限${driveName(provider)}链接`, hint: `链接平台不同，请选择${providerNames[provider]}的分享链接`,
  }
  if (own && own === matching) return {
    reason: '本人分享，请换账号', hint: `本账号的分享只能转存到另一个 ${driveName(provider)} 账号`,
  }
  return { reason: '', hint: '' }
}

const groups = computed(() => providers.map(provider => {
  const links = local.value ? [] : sources.value.links.filter(link => link.provider === provider)
  const matching = cross.value ? sources.value.links.length - links.length : links.length
  const rows = props.accounts.filter(account => account.provider === provider).map(account => {
    const draft = drafts.get(account.id)![local.value ? 'local' : cross.value ? 'cross' : 'links']
    const own = cross.value ? 0 : links.filter(link => owners.value.has(`${account.id}:${linkKey(link.url)}`)).length
    const { reason, hint } = unavailable(account, matching, own)
    return { account, draft, reason, hint, own, active: !reason && draft.checked }
  })
  return { provider, links, rows }
}))

const cards = computed(() => groups.value.filter(group => group.rows.length))
const eligible = computed(() => cards.value.flatMap(group => group.rows.filter(row => !row.reason)))
const active = computed(() => eligible.value.filter(row => row.active))
const atLimit = computed(() => active.value.length >= targetLimit)
const allSelected = computed(() => atLimit.value || (!!eligible.value.length && eligible.value.length === active.value.length))

// Sources are read-only: a full account can still supply files. Let the planner
// bind repository owners and sole connected accounts without a profile override.
const crossSources = computed(() => {
  if (!cross.value) return []
  return groups.value.filter(({ provider, links }) => links.length &&
    (!active.value.length || active.value.some(row => row.account.provider !== provider))
  ).map(({ provider, links, rows }) => {
    const accounts = rows.map(row => row.account).filter(account => account.connection === 'connected')
    const needsChoice = accounts.length > 1 && links.some(link => {
      const key = linkKey(link.url)
      return !accounts.some(account => owners.value.has(`${account.id}:${key}`))
    })
    const selected = accounts.find(account => account.id === sourceChoices[provider])
    return { provider, accounts, needsChoice, selected }
  })
})
const sourcePickers = computed(() => crossSources.value.filter(source => source.needsChoice))
const sourceAccounts = computed<TransferBatchInput['sourceAccounts']>(previous => {
  if (!sourcePickers.value.length) return
  const next: Partial<Record<Provider, string>> = {}
  for (const { provider, selected } of sourcePickers.value) {
    if (selected) next[provider] = selected.id
  }
  return previous && providers.every(provider => previous[provider] === next[provider]) ? previous : next
})

function toggleAll() {
  const clear = allSelected.value
  let remaining = targetLimit - active.value.length
  for (const { draft, active: checked } of eligible.value) {
    if (clear) draft.checked = false
    else if (!checked && remaining > 0) {
      draft.checked = true
      remaining--
    }
  }
}

// Never leave a hidden selection behind a disabled checkbox, including on restore.
watch(cards, cards => {
  let selected = 0
  for (const { rows } of cards) {
    for (const { draft, reason } of rows) {
      if (draft.checked && (reason || ++selected > targetLimit)) draft.checked = false
    }
  }
}, { immediate: true })

// Quota and progress refreshes replace the accounts array, but not the selection.
const selectedDrafts = computed<Draft[]>(previous => {
  const next = active.value.map(row => row.draft)
  return previous && previous.length === next.length && next.every((draft, i) => draft === previous[i]) ? previous : next
})
const picker = computed(() => eligible.value.find(row => row.account.id === pickerId.value))
watch(picker, row => { if (!row) pickerId.value = '' })

function moveTab() {
  const other = form.value?.querySelector<HTMLButtonElement>('.source-tabs [aria-selected="false"]')
  other?.click()
  other?.focus()
}

function queueDrop(files: File[]) {
  localSelected.value = true
  localEditor.value?.addDropped(files)
}

const linkList = (file: File) => /\.(txt|csv)$/i.test(file.name)
const blocked = computed(() => !!(props.busy || props.loginBusy || picker.value))

function dragOver(event: DragEvent) {
  const data = event.dataTransfer
  if (!data?.types.includes('Files')) return
  event.preventDefault()
  data.dropEffect = blocked.value ? 'none' : 'copy'
  if (blocked.value) return
  // Chromium may expose only MIME types until drop. Hover never commits a tab or grants paths.
  const items = Array.from(data.items).filter(item => item.kind === 'file')
  const textOnly = data.files.length ? Array.from(data.files).every(linkList)
    : items.length && items.every(item => ['text/plain', 'text/csv'].includes(item.type))
  drag.value = textOnly ? 'text' : 'files'
}

function drop(event: DragEvent) {
  event.preventDefault()
  drag.value = undefined
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (blocked.value || !files.length || !files.every(file => file instanceof File)) return
  if (!localSelected.value && files.every(linkList)) linkEditor.value?.offerDrop(files)
  else queueDrop(files)
}

// The shared dialog teleports its header outside the form. Scope drops to this dialog only.
const listeners = new AbortController()
onMounted(() => {
  const dialog = form.value?.closest('dialog')
  if (!dialog) return
  const { signal } = listeners
  dialog.addEventListener('dragenter', dragOver, { signal })
  dialog.addEventListener('dragover', dragOver, { signal })
  dialog.addEventListener('dragleave', event => {
    if (!(event.relatedTarget instanceof Node && dialog.contains(event.relatedTarget))) drag.value = undefined
  }, { signal })
  dialog.addEventListener('drop', drop, { signal })
})
onBeforeUnmount(() => listeners.abort())

function chooseFolder(directory: Directory) {
  if (!picker.value || props.busy) return
  picker.value.draft.target = { ...directory }
  pickerId.value = ''
}

async function loadCapabilities(draft: Draft) {
  const account = props.accounts.find(account => account.id === draft.accountId)
  if (!supports(account, 'share') || draft.loading || draft.capabilities) return
  if (!draft.options.autoShare && !draft.saved?.autoShare) return
  draft.loading = true
  draft.error = ''
  try {
    if (!props.panel) throw new Error('桌面连接未就绪')
    const caps = await props.panel.getCapabilities(draft.accountId)
    if (!caps.passwordModes.length || !caps.expireDays.length) throw new Error('分享设置不可用')
    const saved = draft.saved
    draft.capabilities = caps
    draft.saved = undefined
    if (saved && caps.passwordModes.includes(saved.passwordMode) && caps.expireDays.includes(saved.expireDays)) {
      draft.options = { ...saved, autoShare: saved.autoShare || draft.options.autoShare }
    } else {
      // Never silently substitute a public or longer-lived link for a saved choice.
      draft.options.passwordMode = caps.passwordModes.includes('random') ? 'random' : caps.passwordModes[0]!
      draft.options.expireDays = caps.expireDays.includes(7) ? 7 : caps.expireDays[0]!
      if (saved?.autoShare) draft.error = '原分享设置已失效，请重新勾选自动分享'
    }
  } catch (cause) {
    draft.error = errorMessage(cause)
  } finally {
    draft.loading = false
  }
}

watch(selectedDrafts, selected => {
  for (const draft of selected) {
    if (draft.saved?.autoShare && !draft.error) void loadCapabilities(draft)
  }
}, { immediate: true })

function toggleShare(draft: Draft, checked: boolean) {
  draft.error = ''
  draft.options.autoShare = checked
  if (!checked && draft.saved) draft.saved.autoShare = false
  if (checked) void loadCapabilities(draft)
}

function shareIssue(draft: Draft) {
  if (!draft.options.autoShare && !draft.saved?.autoShare) return ''
  if (draft.loading) return '正在获取分享设置…'
  if (!draft.capabilities) return '分享设置不可用'
  if (draft.options.passwordMode === 'custom' && !/^[a-z0-9]{4}$/.test(draft.options.password || '')) {
    return '提取码须为 4 位小写字母或数字'
  }
  return ''
}

const unmatchedHint = computed(() => {
  if (cross.value) {
    if (!active.value.length) return eligible.value.length ? '请选择其他网盘的目标账号' : '请连接其他网盘中有可用空间的上传账号'
    const unmatched = sources.value.links.find(link => !active.value.some(row => row.account.provider !== link.provider))
    return unmatched ? `请为${driveName(unmatched.provider)}链接选择其他网盘的目标账号` : ''
  }
  const group = groups.value.find(group => group.links.length && !group.rows.some(row => row.active))
  if (!group) return ''
  const name = driveName(group.provider)
  const available = group.rows.some(row => !row.reason)
  if (group.rows.some(row => row.own === group.links.length)) {
    return `这是本账号的 ${name} 分享，请${available ? '选择' : '在账号管理登录'}另一个 ${name} 账号`
  }
  if (available) return `请选择 ${name} 账号，分享链接只能转存到同一平台`
  if (group.rows.some(row => full(row.account))) return `${name} 空间已满，请清理空间或更换账号`
  return `链接只能在同一平台转存，请在账号管理登录可转存的 ${name} 账号`
})

const issue = computed(() => {
  if (local.value) {
    if (localEditor.value?.issue) return localEditor.value.issue
    if (!localCount.value) return '请选择文件或文件夹'
    if (!active.value.length) return '请至少选择一个上传账号'
  } else {
    if (sources.value.issue) return sources.value.issue
    if (!props.panel?.previewTransferBatch) return '转存预览服务不可用'
    if (!sources.value.links.length) return '暂无选中的链接'
    const missing = crossSources.value.find(source => !source.accounts.length)
    if (missing) return `请在账号管理登录${providerNames[missing.provider]}的来源账号`
    const unbound = sourcePickers.value.find(source => !source.selected)
    if (unbound) return `请选择${providerNames[unbound.provider]}的来源账号`
    if (!active.value.length) return unmatchedHint.value || '请选择同一平台的目标账号'
  }
  if (active.value.length > targetLimit) return `每批最多选择 ${targetLimit} 个账号`
  for (const { account, draft } of active.value) {
    if (!supports(account, 'share') && draft.options.autoShare) return `${account.name}：暂不支持分享`
    const message = shareIssue(draft)
    if (message) return `${account.name}：${message}`
  }
  return ''
})

// Build a plain IPC snapshot: no Vue proxies, inactive settings or UI fields.
function snapshotTargets(): TransferTarget[] {
  return selectedDrafts.value.map(draft => {
    const options = { ...(draft.options.autoShare ? draft.options : privateOptions) }
    if (local.value) {
      options.conflictPolicy = 'stop'
      if (localEditor.value?.batchFolderName) options.batchFolderName = localEditor.value.batchFolderName
    }
    return { accountId: draft.accountId, target: { ...draft.target }, options }
  })
}

const input = computed<TransferBatchInput | undefined>(() => {
  if (local.value || issue.value) return
  return {
    ...(cross.value && { mode: 'cross' as const }),
    ...(sourceAccounts.value && { sourceAccounts: sourceAccounts.value }),
    links: sources.value.links,
    targets: snapshotTargets(),
    skipSaved: skipSaved.value,
    autoMerge: autoMerge.value,
  }
})

const retry = ref(0)
const previewError = ref('')
const checked = shallowRef<{ input: TransferBatchInput; result: TransferPreview }>()
const preview = computed(() => checked.value?.input === input.value ? checked.value?.result : undefined)
const counts = computed(() => new Map(preview.value?.byAccount.map(item => [item.accountId, item.count])))
const total = computed(() => local.value ? tasksPerTarget.value * active.value.length : preview.value?.total ?? 0)
const canSubmit = computed(() => !blocked.value && !drag.value && !issue.value && total.value > 0)

watch([input, retry, () => props.panel], ([batch, , panel], _, onCleanup) => {
  checked.value = undefined
  previewError.value = ''
  if (!batch || !panel) return
  let current = true
  const timer = setTimeout(async () => {
    try {
      const result = await panel.previewTransferBatch(batch)
      if (current) checked.value = { input: batch, result }
    } catch (cause) {
      if (current) previewError.value = errorMessage(cause)
    }
  }, 100)
  onCleanup(() => { current = false; clearTimeout(timer) })
}, { immediate: true })

function snapshot(): BatchSources {
  return { local:localSelected.value, links:linkEditor.value?.snapshot(), files:localEditor.value?.snapshot() }
}
defineExpose({ snapshot })

function submit() {
  if (!canSubmit.value) return
  if (local.value && localEditor.value) {
    emit('upload', { paths: [...localEditor.value.paths], targets: snapshotTargets(), autoMerge: autoMerge.value })
  } else if (checked.value) emit('submit', checked.value.input)
}
</script>

<template>
  <WorkbenchDialog :title="local ? '批量上传文件' : '批量转存链接'" :busy="busy" wide @close="emit('close')">
    <form ref="form" class="dialog-form transfer-form" @submit.prevent="submit">
      <div class="transfer-workspace">
        <div class="source-pane" :class="{ dragging: drag }">
          <div class="segmented-tabs source-tabs" role="tablist" aria-label="批量来源"
            @keydown.left.prevent="moveTab" @keydown.right.prevent="moveTab">
            <button type="button" role="tab" aria-controls="transfer-links" :class="{ active: !local }"
              :tabindex="local ? -1 : 0" :aria-selected="!local" :disabled="busy" @click="localSelected = false">
              <Link2 :size="15" />分享链接<span v-if="sources.hasDraft" class="tab-count">{{ sources.count || '…' }}</span>
            </button>
            <button type="button" role="tab" aria-controls="transfer-files" :class="{ active: local }"
              :tabindex="local ? 0 : -1" :aria-selected="local" :disabled="busy" @click="localSelected = true">
              <HardDrive :size="15" />本机文件<span v-if="localCount" class="tab-count">{{ localCount }}</span>
            </button>
          </div>
          <div v-show="!local" id="transfer-links" class="link-pane" role="tabpanel" aria-label="分享链接">
            <div v-if="!local" class="link-toolbar">
              <div class="segmented-tabs link-modes" role="radiogroup" aria-label="转存模式">
                <label><input v-model="linkMode" type="radio" name="transfer-mode" value="same" :disabled="blocked">单网盘账号转存</label>
                <label><input v-model="linkMode" type="radio" name="transfer-mode" value="cross" :disabled="blocked">跨网盘账号转存</label>
              </div>
              <span v-if="cross" class="relay-hint" title="先下载到项目临时目录再上传，会消耗本机下载和上传流量。中转结束后删除临时文件。">
                <ArrowRightLeft :size="14" />本地中转
              </span>
              <label v-for="{ provider, accounts, selected } in sourcePickers" :key="provider" class="source-profile">
                {{ driveName(provider) }}来源
                <select :aria-label="`${providerNames[provider]}来源账号`" :title="selected?.name" :disabled="blocked"
                  :value="selected?.id || ''" @change="sourceChoices[provider] = ($event.target as HTMLSelectElement).value">
                  <option value="" disabled>请选择账号</option>
                  <option v-for="item in accounts" :key="item.id" :value="item.id">{{ item.name }}</option>
                </select>
              </label>
            </div>
            <TransferSources ref="linkEditor" :panel="panel" :initial-shares="initialShares" :restored="restored?.links"
              :busy="busy" @change="sources = $event" @upload-files="queueDrop" />
          </div>
          <LocalBatchSources v-show="local" id="transfer-files" ref="localEditor" role="tabpanel" :panel="panel"
            :initial-files="initialFiles" :restored="restored?.files" :busy="busy" />
        </div>
        <section class="transfer-targets" :aria-label="local ? '上传目标' : '转存目标'">
          <div class="target-heading">
            <h3>{{ local ? '上传目标' : '转存目标' }}</h3>
            <label class="check-label" title="全选可用目标，每批最多 10 个账号">
              <input type="checkbox" :disabled="blocked || !eligible.length" :checked="allSelected"
                :indeterminate="!!active.length && !allSelected" @change="toggleAll">全选
            </label>
            <label class="check-label" title="将本批次自动分享成功的链接合并为一张卡片">
              <input v-model="autoMerge" type="checkbox" :disabled="blocked">自动合并
            </label>
            <label v-if="!local" class="check-label" title="跳过在目标账号和目录已转存的链接">
              <input v-model="skipSaved" type="checkbox" :disabled="blocked">跳过已转存
            </label>
          </div>
          <div class="target-list">
            <section v-for="group in cards" :key="group.provider" class="target-group" :data-provider="group.provider"
              :class="{ chosen: group.rows.some(row => row.active) }" :aria-label="providerNames[group.provider]">
              <div v-for="{ account: item, draft, active: enabled, reason, hint, own } in group.rows" :key="item.id"
                class="transfer-target" :class="{ enabled }" :data-account-id="item.id">
                <label class="target-account" :title="hint || item.name">
                  <input type="checkbox" :checked="enabled" :disabled="blocked || !!reason || (atLimit && !enabled)"
                    :aria-label="`${local ? '上传' : '转存'}到 ${item.name}（${providerNames[item.provider]}）`"
                    :aria-description="hint || undefined" @change="draft.checked = ($event.target as HTMLInputElement).checked">
                  <span :class="['provider-pill', item.provider]">{{ providerNames[item.provider] }}</span>
                  <span class="account-name" :title="item.name">{{ item.name }}</span>
                  <span v-if="reason" class="target-reason" :class="{ full: full(item) }" :title="hint">{{ reason }}</span>
                  <span v-else-if="atLimit && !enabled" class="target-reason">最多 10 个账号</span>
                  <span v-else-if="own" class="muted">跳过本人 {{ own }} 项</span>
                  <span v-if="enabled && local && tasksPerTarget" class="target-count">{{ tasksPerTarget }} 个任务</span>
                  <span v-else-if="enabled && preview" class="target-count">{{ counts.get(item.id) || 0 }} 项</span>
                </label>
                <div class="target-actions">
                  <button type="button" class="transfer-folder" :disabled="blocked || !!reason || !panel || !supports(item, 'list')" :title="draft.target.path"
                    :aria-label="`选择 ${item.name} 的目标目录`" @click="pickerId = item.id">
                    <FolderOpen :size="15" /><span>{{ draft.target.path === '/' ? '根目录 /' : draft.target.path }}</span>
                    <ChevronRight :size="13" />
                  </button>
                  <label v-if="supports(item, 'share')" class="check-label auto-share" :title="`${local ? '上传' : '转存'}成功后自动分享`">
                    <input type="checkbox" :checked="enabled && draft.options.autoShare" :indeterminate="enabled && !!draft.saved?.autoShare"
                      :disabled="blocked || !enabled || !!draft.saved?.autoShare"
                      @change="toggleShare(draft, ($event.target as HTMLInputElement).checked)">自动分享
                  </label>
                </div>
                <div v-if="enabled && (draft.options.autoShare || draft.saved?.autoShare || draft.error)" class="target-settings">
                  <div v-if="draft.loading" class="muted" role="status"><LoaderCircle class="spinning" :size="14" />正在获取分享设置…</div>
                  <div v-else-if="!draft.options.autoShare" class="inline-error" role="alert">
                    <span>{{ draft.error }}</span>
                    <template v-if="draft.saved?.autoShare">
                      <button type="button" class="inline-action" title="重新获取分享设置" :disabled="blocked" @click="loadCapabilities(draft)">
                        <RefreshCw :size="13" />重试
                      </button>
                      <button type="button" class="inline-action" title="取消自动分享" :disabled="blocked" @click="toggleShare(draft, false)">取消自动分享</button>
                    </template>
                  </div>
                  <ShareSettings v-else v-model="draft.options" :capabilities="draft.capabilities"
                    :error="draft.error" :busy="blocked" @reload="loadCapabilities(draft)" />
                </div>
              </div>
            </section>

          </div>
        </section>
      </div>
      <div v-if="error" class="inline-error submit-error" role="alert">
        <AlertCircle :size="15" /><span>{{ error }}</span>
      </div>
      <footer class="dialog-footer">
        <div class="transfer-summary" aria-live="polite">
          <span v-if="issue">{{ issue }}</span>
          <strong v-else-if="local">{{ localCount }} 项 · {{ active.length }} 个账号 · {{ total }} 个上传任务</strong>
          <template v-else-if="previewError">
            <span class="preview-error" role="alert">{{ previewError }}</span>
            <button type="button" class="button compact ghost" :disabled="busy" @click="retry++">
              <RefreshCw :size="13" />重试
            </button>
          </template>
          <template v-else-if="preview">
            <strong>{{ sources.links.length }} 条链接 · {{ active.length }} 个账号</strong>
            <span v-if="preview.unmatched" class="parsed-warn">未匹配 {{ preview.unmatched }} 条，{{ unmatchedHint }}</span>
            <span v-if="preview.own">本人 {{ preview.own }} 项</span>
            <span v-if="preview.duplicates">已转存或处理中 {{ preview.duplicates }} 项</span>
          </template>
          <template v-else><LoaderCircle :size="14" class="spinning" />正在预览…</template>
        </div>
        <button type="button" class="button secondary" :disabled="busy" @click="emit('close')">取消</button>
        <button type="submit" class="button primary transfer-submit" :class="{ 'link-submit': !local }" :disabled="!canSubmit">
          <LoaderCircle v-if="busy" :size="15" class="spinning" /><Upload v-else-if="local" :size="15" /><ArrowDownToLine v-else :size="15" />
          {{ busy ? '正在提交' : local ? '开始上传' : cross ? '开始跨盘转存' : '开始转存' }} ({{ total }})
        </button>
      </footer>
    </form>
  </WorkbenchDialog>

  <FolderPickerDialog v-if="picker" :key="picker.account.id" :panel="panel" :account="picker.account"
    :initial-dir="picker.draft.target" :busy="busy" :title="local ? '选择上传目录' : '选择转存目录'" confirm-label="选择此目录"
    @close="pickerId = ''" @confirm="chooseFolder" @created="emit('created')" />
</template>

<style scoped>
/* WorkbenchDialog teleports its shell. Match this form only, never the nested picker. */
:global(.dialog-wide .dialog-shell:has(> .transfer-form)) {
  width: min(900px, calc(100vw - 40px));
  height: min(560px, calc(100dvh - 40px));
}
.transfer-form { flex: 1; font-size: 12px; font-variant-numeric: tabular-nums; }
.transfer-workspace {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  min-height: 0;
}
.source-pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow-y: auto; }
.source-tabs { flex-shrink: 0; margin: 12px 18px 0; }
.source-tabs > button { flex: 1; height: 30px; font-size: 13px; }
.link-pane { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.link-toolbar, .relay-hint, .source-profile { display: flex; align-items: center; gap: 5px; white-space: nowrap; }
.link-toolbar { flex-wrap: wrap; gap: 6px 10px; margin: 10px 18px 0; color: var(--ink-secondary); }
.link-modes label {
  position: relative;
  padding: 0 10px;
  line-height: 26px;
  border-radius: var(--radius-sm);
  font-weight: 500;
  cursor: pointer;
}
.link-modes input { position: absolute; inset: 0; margin: 0; width: 100%; height: 100%; opacity: 0; cursor: inherit; }
.link-modes label:has(:checked) { background: var(--surface); color: var(--primary); box-shadow: 0 1px 3px rgb(15 23 42 / 8%); }
.link-modes label:has(:focus-visible) { outline: 2px solid var(--primary); }
.link-modes label:has(:disabled) { cursor: not-allowed; opacity: .55; }
.relay-hint { color: var(--warning-text); cursor: help; }
.source-profile { flex: 1 1 172px; min-width: 0; }
.source-profile select {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 5px;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  text-overflow: ellipsis;
}
.source-pane.dragging { background: var(--primary-soft); box-shadow: inset 0 0 0 2px var(--primary-border); }
.transfer-targets {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-left: 1px solid var(--border);
}
.target-heading, .target-account, .target-actions, .transfer-folder, .target-settings .muted, .transfer-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--ink-secondary);
}
.target-heading { flex-shrink: 0; flex-wrap: wrap; gap: 4px 12px; padding: 9px 16px 7px; }
.target-heading h3 { margin-right: auto; color: var(--ink); font-size: 14px; font-weight: 600; line-height: 30px; }
.target-heading .check-label { gap: 5px; white-space: nowrap; }
.target-list { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 0 14px 10px; overscroll-behavior: contain; }
.target-group { padding: 6px 10px 7px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: var(--radius-md); min-width: 0; }
.target-group + .target-group { margin-top: 6px; }
.target-group.chosen { border-color: #9dc5fc; background: #f6faff; }
.transfer-target + .transfer-target { margin-top: 7px; padding-top: 6px; border-top: 1px solid var(--border); }
.target-account { min-width: 0; min-height: 22px; cursor: pointer; }
.target-account > .muted, .target-reason, .target-count { flex-shrink: 0; white-space: nowrap; }
.account-name { flex: 1; min-width: 0; color: var(--ink); font-size: 13px; font-weight: 500; }
.target-account:has(input:disabled), .check-label:has(input:disabled) { cursor: not-allowed; }
.target-account:has(input:disabled) .account-name, .muted { color: var(--muted); }
.target-reason.full { color: var(--warning-text); font-weight: 500; }
.target-count, .transfer-folder svg:first-child { color: var(--primary-hover); }
.target-actions { gap: 10px; padding: 4px 0 0 23px; }
.transfer-target:not(.enabled) .transfer-folder { background:var(--surface-subtle); border-color:var(--border); }
.auto-share:has(input:disabled) { color:var(--muted); }
.auto-share { flex-shrink: 0; font-weight: 400; font-size: 12px; }
.transfer-folder {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 7px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
}
.transfer-folder:hover:not(:disabled) { border-color: var(--primary-border); color: var(--primary-hover); }
.transfer-folder svg { flex-shrink: 0; }
.transfer-folder span { flex: 1; min-width: 0; text-align: left; }
.transfer-folder span, .account-name { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.target-settings { margin: 10px 0 0 23px; }
.target-settings .inline-error { flex-wrap: wrap; overflow-wrap: anywhere; }
.target-settings :deep(.settings-stack), .target-settings :deep(.option-pills) { gap: 6px; }
.target-settings :deep(.field) { gap: 4px; }
.target-settings :deep(.option-pill) { height: 27px; padding: 0 8px; font-size: 12px; }
.target-settings :deep(.field-label) { font-size: 12px; }
.submit-error { margin: 0 18px 8px; max-height: 70px; overflow: auto; flex-shrink: 0; }
.transfer-summary { flex: 1; flex-wrap: wrap; gap: 4px 10px; max-height: 64px; overflow: auto; overflow-wrap: anywhere; }
.transfer-summary strong { font-weight: 500; color: var(--ink); }
.preview-error { color: var(--danger); }
.transfer-submit { min-width: 136px; }
.link-submit { min-width: 174px; }

@media (min-width: 960px) and (min-height: 780px) {
  :global(.dialog-wide .dialog-shell:has(> .transfer-form)) { height: min(680px, calc(100dvh - 80px)); }
}

@media (max-width: 760px), (max-height: 560px) {
  .transfer-workspace { display: block; overflow-y: auto; }
  .source-pane { overflow: visible; }
  .link-pane { flex: auto; }
  .transfer-targets { border-left: none; border-top: 1px solid var(--border); }
  .target-list { flex: auto; max-height: 340px; }
}
@media (max-width: 600px) {
  .source-tabs, .link-toolbar { margin-inline: 12px; }
  .source-tabs > button { padding-inline: 4px; }
  .transfer-summary { flex-basis: 100%; }
  .dialog-footer, .target-heading { padding: 10px 12px; }
  .target-heading { column-gap: 8px; }
  .target-list { padding: 0 12px 12px; }
}
@media (max-width: 400px) {
  .target-group { padding-inline: 7px; }
  .target-account { gap: 5px; }
  .target-actions { padding-left: 20px; }
  .target-settings { margin-left: 0; }
}
</style>
