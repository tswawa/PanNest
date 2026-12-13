<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ArrowDownToLine,
  Check,
  Copy,
  Download,
  FileSpreadsheet,
  Library,
  Link2,
  LoaderCircle,
  MapPin,
  Merge,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Split,
  SquareArrowOutUpRight,
  Trash2,
  X,
} from 'lucide-vue-next'
import { formatDate, isInvalidShare, providerNames, shareState, shareStatus, timestamp, supports } from './workbench'
import type { Account, Card, Share } from '../global'

const props = defineProps<{
  cards: Card[]
  accounts: Account[]
  selectedIds: string[]
  copiedIds: Set<string>
  pending: Set<string>
  busy: boolean
}>()

const emit = defineEmits<{
  'update:selectedIds': [ids: string[]]
  preview: [ids: string[]]
  merge: [ids: string[]]
  mergeCards: [targetId: string, sourceId: string]
  split: [cardId: string, shareIds?: string[]]
  export: [ids: string[]]
  exportCsv: [ids: string[]]
  checkShares: [ids?: string[]]
  syncStats: []
  batchReshare: [ids: string[]]
  copy: [ids: string[]]
  transfer: [ids: string[]]
  rename: [card: Card]
  remove: [card: Card]
  reshare: [share: Share]
  locate: [share: Share]
}>()

const query = ref('')
const accountId = ref<string>()
const onlyInvalid = ref(false)
const sortBy = ref<'latest' | 'downloads' | 'saves'>('latest')

const accountOptions = computed(() => [
  ...props.accounts.map(account => ({ id: account.id, name: account.name, platform: providerNames[account.provider] })),
])
const allShares = computed(() => props.cards.flatMap(card => card.shares))
const invalidShares = computed(() => allShares.value.filter(isInvalidShare))

const matchingCards = computed(() => {
  const search = query.value.trim().toLocaleLowerCase()
  return props.cards
    .map(card => ({
      card,
      createdAt: timestamp(card.createdAt),
      shares: card.shares.filter(
        share =>
          (accountId.value === undefined || share.accountId === accountId.value) &&
          (!onlyInvalid.value || isInvalidShare(share)) &&
          (!search ||
            [card.title, share.name, share.path, accountName(share.accountId)].some(value =>
              value.toLocaleLowerCase().includes(search),
            )),
      ),
    }))
    .filter(card => card.shares.length)
})

function visibleTotal(shares: Share[], metric: 'downloads' | 'saves') {
  let total: number | undefined
  for (const share of shares) {
    const count = share.stats?.[metric]
    if (count != null) total = (total ?? 0) + count
  }
  return total ?? -1 // A group with no reported counts sorts below a known zero.
}

const filteredCards = computed(() => {
  const sort = sortBy.value
  return matchingCards.value
    .map(group => ({ ...group, total: sort === 'latest' ? 0 : visibleTotal(group.shares, sort) }))
    .sort((a, b) => b.total - a.total || b.createdAt - a.createdAt)
})

const visibleShares = computed(() => filteredCards.value.flatMap(card => card.shares))
const selectedCopyIds = computed(() => {
  const visible = new Set(visibleShares.value.map(share => share.id))
  return props.selectedIds.filter(id => visible.has(id))
})
const allSelected = computed(() => groupSelected(visibleShares.value))
const groupingBusy = computed(() => props.busy || props.pending.has('merge') || props.pending.has('split'))
const canDragCards = computed(() => !groupingBusy.value && filteredCards.value.length > 1)
const dragHint = computed(() => {
  if (!canDragCards.value) return
  return filteredCards.value.some(({ card, shares }) => shares.length < card.shares.length)
    ? '拖动空白处到另一张卡片，合并两张卡片的全部分享（含筛选隐藏的分享）'
    : '拖动空白处到另一张卡片，合并为新卡片'
})

const mergeButton = ref<HTMLButtonElement | null>(null)
const cardDragType = 'application/x-library-card'
const dragSourceId = ref<string>()
const dropTargetId = ref<string>()
let pressedCardId: string | undefined

function resetDrag() {
  pressedCardId = undefined
  dragSourceId.value = undefined
  dropTargetId.value = undefined
}

// Progress updates replace the state snapshot, even during a drag.
watch([query, accountId, onlyInvalid, sortBy, groupingBusy], resetDrag)
watch(filteredCards, cards => {
  if (!dragSourceId.value) return
  if (!cards.some(({card}) => card.id === dragSourceId.value)) resetDrag()
})

function onCardSurface(target: EventTarget | null) {
  return target instanceof Element && !target.closest('button, input, label, details')
}

function prepareDrag(event: PointerEvent, cardId: string) {
  // Chromium dispatches dragstart on the draggable ancestor, even for presses on its controls.
  const target = event.target
  const scrollbar = target instanceof HTMLElement && target.matches('.card-shares.scrollable') && event.offsetX >= target.clientWidth
  pressedCardId = event.button === 0 && !scrollbar && onCardSurface(target) ? cardId : undefined
}

function startDrag(event: DragEvent, cardId: string) {
  const transfer = event.dataTransfer
  if (!canDragCards.value || pressedCardId !== cardId || event.target !== event.currentTarget || !transfer) {
    event.preventDefault()
    return
  }
  dragSourceId.value = cardId
  // Keep IDs and share metadata in this view, out of both the payload and the drag image.
  transfer.clearData()
  transfer.setData(cardDragType, '1')
  transfer.effectAllowed = 'move'
  if (mergeButton.value) transfer.setDragImage(mergeButton.value, 8, 8)
}

function canDrop(event: DragEvent, cardId: string) {
  const types = event.dataTransfer?.types
  return canDragCards.value && dragSourceId.value && dragSourceId.value !== cardId &&
    types?.includes(cardDragType) && !types.includes('Files') && onCardSurface(event.target)
}

function dragOver(event: DragEvent, cardId: string) {
  const allowed = canDrop(event, cardId)
  dropTargetId.value = allowed ? cardId : undefined
  if (event.dataTransfer) event.dataTransfer.dropEffect = allowed ? 'move' : 'none'
}

function dragLeave(event: DragEvent, cardId: string) {
  if (event.currentTarget instanceof Element && event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
  if (dropTargetId.value === cardId) dropTargetId.value = undefined
}

function dropCard(event: DragEvent, cardId: string) {
  const sourceId = dragSourceId.value
  const allowed = canDrop(event, cardId)
  resetDrag()
  if (allowed && sourceId) emit('mergeCards', cardId, sourceId)
}

function transferIds(shares: Share[]) {
  return shares.filter(share => !isInvalidShare(share) && canTransfer(share)).map(share => share.id)
}

const selectedTransferIds = computed(() => {
  const selected = new Set(props.selectedIds)
  return transferIds(visibleShares.value.filter(share => selected.has(share.id)))
})

const reshareTargetIds = computed(() => {
  const selectedInvalid = allShares.value
    .filter(share => props.selectedIds.includes(share.id) && canReshare(share))
    .map(share => share.id)
  if (selectedInvalid.length) return selectedInvalid
  return invalidShares.value.filter(canReshare).map(share => share.id)
})

function closeMenu(event: Event) {
  if (event.type === 'keydown' && event.target instanceof HTMLElement) {
    event.target.closest('details')?.querySelector('summary')?.focus()
  }
  if (event.target instanceof Element) event.target.closest('details')?.removeAttribute('open')
}

function onCardWheel(event: WheelEvent) {
  if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
  // Only forward the header and padding. The list and its scrollbar scroll natively.
  if ((event.target as Element).closest('.card-shares')) return
  const list = (event.currentTarget as HTMLElement).querySelector<HTMLElement>('.card-shares.scrollable')
  if (!list) return
  if (event.deltaY < 0 ? list.scrollTop <= 0 : list.scrollTop + list.clientHeight >= list.scrollHeight - 1) return
  event.preventDefault()
  list.scrollBy({ top: Math.sign(event.deltaY) * list.clientHeight / 2 })
}

function groupCopied(shares: Share[]) {
  return shares.length > 0 && shares.every(share => props.copiedIds.has(share.id))
}

function accountName(id: string) {
  return accountOptions.value.find(account => account.id === id)?.name || '已退出账号'
}

function canReshare(share: Share) {
  return supports(props.accounts.find(account => account.id === share.accountId), 'share')
}

function canLocate(share: Share) {
  return supports(props.accounts.find(account => account.id === share.accountId), 'list')
}

function canTransfer(share: Share) {
  return props.accounts.some(account => account.provider === share.provider && supports(account, 'transfer'))
}

function groupSelected(shares: Share[]) {
  return shares.length > 0 && shares.every(share => props.selectedIds.includes(share.id))
}

function groupIndeterminate(shares: Share[]) {
  return shares.some(share => props.selectedIds.includes(share.id)) && !groupSelected(shares)
}

function toggle(shares: Share[], checked: boolean) {
  const ids = new Set(props.selectedIds)
  for (const share of shares) {
    if (checked) ids.add(share.id)
    else ids.delete(share.id)
  }
  emit('update:selectedIds', [...ids])
}
</script>

<template>
  <section class="local-page library-page" aria-label="分享仓库">
    <header class="view-header">
      <div class="view-heading">
        <h1>分享仓库</h1>
        <span class="count-pill">{{ allShares.length }}</span>
      </div>
      <div class="view-header-actions">
        <button
          type="button"
          class="button secondary compact"
          :disabled="!allShares.length || pending.has('check-shares')"
          @click="emit('checkShares', selectedIds.length ? [...selectedIds] : undefined)"
        >
          <LoaderCircle v-if="pending.has('check-shares')" :size="14" class="spinning" />
          <ShieldCheck v-else :size="14" />
          <span>检测有效性</span>
        </button>
        <button
          v-if="invalidShares.length"
          type="button"
          class="button accent compact"
          :disabled="!reshareTargetIds.length || pending.has('batch-reshare')"
          @click="emit('batchReshare', reshareTargetIds)"
        >
          <RotateCcw :size="14" />
          <span>批量补链 ({{ reshareTargetIds.length }})</span>
        </button>
        <button
          type="button"
          class="button secondary compact"
          :disabled="!selectedIds.length || busy"
          @click="emit('preview', [...selectedIds])"
        >
          <Link2 :size="14" />
          <span>纯链接</span>
        </button>
        <button
          ref="mergeButton"
          type="button"
          class="button secondary compact"
          :disabled="selectedIds.length < 2 || groupingBusy"
          @click="emit('merge', [...selectedIds])"
        >
          <Merge :size="14" />
          <span>合并卡片</span>
        </button>
        <button
          type="button"
          class="button secondary compact"
          :disabled="!selectedIds.length || pending.has('export-csv')"
          @click="emit('exportCsv', [...selectedIds])"
        >
          <FileSpreadsheet :size="14" />
          <span>导出 CSV</span>
        </button>
        <button
          type="button"
          class="button secondary compact"
          :disabled="!selectedIds.length || pending.has('export')"
          @click="emit('export', [...selectedIds])"
        >
          <Download :size="14" />
          <span>导出 TXT</span>
        </button>
        <button
          v-if="selectedIds.length"
          type="button"
          class="button primary compact"
          :disabled="busy || !selectedTransferIds.length"
          :title="`转存 ${selectedTransferIds.length} 项分享`"
          @click="emit('transfer', selectedTransferIds)"
        >
          <ArrowDownToLine :size="14" />
          <span>批量转存</span>
        </button>
        <button
          type="button"
          class="button primary compact"
          :disabled="!selectedCopyIds.length || pending.has('copy')"
          @click="emit('copy', selectedCopyIds)"
        >
          <Copy :size="14" />
          <span>复制链接 ({{ selectedCopyIds.length }})</span>
        </button>
      </div>
    </header>

    <div class="library-filters">
      <label class="search-box">
        <Search :size="14" />
        <input v-model="query" type="search" placeholder="搜索分享" aria-label="搜索分享">
        <button v-if="query" type="button" class="icon-button tiny" title="清空搜索" aria-label="清空搜索" @click="query = ''">
          <X :size="13" />
        </button>
      </label>

      <div class="segmented-tabs account-filters" role="group" aria-label="账号筛选">
        <button type="button" :class="{ active: accountId === undefined }" :aria-pressed="accountId === undefined" @click="accountId = undefined">
          全部
        </button>
        <button
          v-for="account in accountOptions"
          :key="account.id"
          type="button"
          :data-account-id="account.id"
          :class="{ active: accountId === account.id }"
          :aria-pressed="accountId === account.id"
          @click="accountId = account.id"
        >
          <span class="account-filter-name">{{ account.name }}</span>
          <small class="account-platform">{{ account.platform }}</small>
        </button>
      </div>

      <button
        type="button"
        :class="['filter-pill', { active: onlyInvalid, warn: invalidShares.length > 0 }]"
        :aria-pressed="onlyInvalid"
        @click="onlyInvalid = !onlyInvalid"
      >
        <span>仅看失效</span>
        <span v-if="invalidShares.length" class="filter-count">{{ invalidShares.length }}</span>
      </button>

      <div class="library-sort">
        <select v-model="sortBy" class="filter-pill" aria-label="分享排序">
          <option value="latest">最新</option>
          <option value="downloads">下载量</option>
          <option value="saves">转存量</option>
        </select>
        <button
          v-if="accounts.some(account => supports(account, 'shareStats'))"
          type="button"
          class="icon-button small"
          title="手动同步统计"
          aria-label="手动同步统计"
          :disabled="!allShares.length || pending.has('sync-stats')"
          @click="emit('syncStats')"
        >
          <RefreshCw :size="15" :class="{ spinning: pending.has('sync-stats') }" />
        </button>
      </div>

      <div class="selection-cluster">
        <label class="check-label">
          <input
            type="checkbox"
            :checked="allSelected"
            :indeterminate="groupIndeterminate(visibleShares)"
            :disabled="!visibleShares.length"
            @change="toggle(visibleShares, ($event.target as HTMLInputElement).checked)"
          >
          <span>全选</span>
        </label>
        <span class="selection-count">已选 {{ selectedIds.length }} 条</span>
        <button
          v-if="selectedIds.length"
          type="button"
          class="icon-button tiny"
          title="取消选择"
          aria-label="取消选择"
          @click="emit('update:selectedIds', [])"
        >
          <X :size="14" />
        </button>
      </div>
    </div>

    <div class="page-scroll local-body">
      <div v-if="!filteredCards.length" class="surface-card empty-card">
        <div class="empty-state">
          <span class="empty-badge">
            <Library :size="24" />
          </span>
          <h2>{{ allShares.length ? '没有符合条件的分享' : '暂无分享记录' }}</h2>
        </div>
      </div>

      <div v-else class="cards-grid">
        <article
          v-for="{ card, shares } in filteredCards"
          :key="card.id"
          :class="['share-card', {
            merged: card.shares.length > 1,
            dragging: dragSourceId === card.id,
            'drop-target': dropTargetId === card.id,
          }]"
          :data-card-id="card.id"
          :draggable="canDragCards"
          :title="dragHint"
          @wheel="shares.length > 2 && onCardWheel($event)"
          @pointerdown.capture="prepareDrag($event, card.id)"
          @pointerup="resetDrag"
          @dragstart="startDrag($event, card.id)"
          @dragover.stop.prevent="dragOver($event, card.id)"
          @dragleave="dragLeave($event, card.id)"
          @drop.stop.prevent="dropCard($event, card.id)"
          @dragend="resetDrag"
        >
          <header class="card-header">
            <div class="card-heading">
              <label class="card-title">
                <input
                  type="checkbox"
                  :checked="groupSelected(shares)"
                  :indeterminate="groupIndeterminate(shares)"
                  :aria-label="`选择卡片 ${card.title}`"
                  @change="toggle(shares, ($event.target as HTMLInputElement).checked)"
                >
                <strong :title="card.title || card.shares[0]?.name">{{ card.title || card.shares[0]?.name }}</strong>
              </label>
              <div class="card-summary">
                <span v-if="card.shares.length > 1" class="card-count">
                  {{ shares.length === card.shares.length ? card.shares.length : `${shares.length}/${card.shares.length}` }} 项分享
                </span>
                <time class="card-date" :datetime="card.createdAt" :title="formatDate(card.createdAt)">{{ formatDate(card.createdAt).slice(5) }}</time>
              </div>
            </div>
            <button
              v-if="card.shares.length > 1"
              type="button"
              :class="['button compact copy-all', groupCopied(card.shares) ? 'copied' : 'primary']"
              :disabled="pending.has('copy')"
              @click="emit('copy', card.shares.map(share => share.id))"
            >
              <Check v-if="groupCopied(card.shares)" :size="14" />
              <Copy v-else :size="14" />
              <span>{{ groupCopied(card.shares) ? '全部已复制' : '复制全部' }}</span>
            </button>
            <details class="card-menu action-menu" name="library-actions" @keydown.esc.prevent="closeMenu">
              <summary class="icon-button small" title="卡片操作" :aria-label="`卡片操作 ${card.title}`">
                <MoreHorizontal :size="17" />
              </summary>
              <div class="secondary-actions" @click="closeMenu">
                <button v-if="shares.some(canTransfer)" type="button" :disabled="busy || !transferIds(shares).length" @click="emit('transfer', transferIds(shares))">
                  <ArrowDownToLine :size="14" />
                  <span>转存到其他账号</span>
                </button>
                <button type="button" :disabled="busy" @click="emit('rename', card)">
                  <Pencil :size="14" />
                  <span>重命名卡片</span>
                </button>
                <button
                  v-if="card.shares.length > 1"
                  type="button"
                  :disabled="groupingBusy"
                  :title="`将全部 ${card.shares.length} 项分享分别拆成独立卡片`"
                  @click="emit('split', card.id)"
                >
                  <Split :size="14" />
                  <span>全部拆分</span>
                </button>
                <button type="button" class="danger-hover" :disabled="busy" @click="emit('remove', card)">
                  <Trash2 :size="14" />
                  <span>删除记录</span>
                </button>
              </div>
            </details>
          </header>

          <div
            :key="shares.length > 2 ? 'scroll' : 'list'"
            :class="['card-shares', { scrollable: shares.length > 2 }]"
            :tabindex="shares.length > 2 ? 0 : undefined"
            :role="shares.length > 2 ? 'group' : undefined"
            :aria-label="shares.length > 2 ? `${card.title} 的分享列表` : undefined"
          >
            <div v-for="share in shares" :key="share.id" class="share-record" :data-share-id="share.id">
              <div class="share-record-info">
                <div v-if="card.shares.length > 1" class="share-record-heading">
                  <label class="share-name">
                    <input
                      v-if="card.shares.length > 1"
                      type="checkbox"
                      :checked="selectedIds.includes(share.id)"
                      :aria-label="`选择分享 ${share.name}`"
                      @change="toggle([share], ($event.target as HTMLInputElement).checked)"
                    >
                    <strong class="share-filename" :title="`${share.name}\n${share.path}`">{{ share.name }}</strong>
                  </label>
                </div>
                <div class="share-record-meta">
                  <span :class="['provider-pill', share.provider]">{{ providerNames[share.provider] }}</span>
                  <span class="share-account" :title="`${accountName(share.accountId)} · ${share.path}`">{{ accountName(share.accountId) }}</span>
                  <span
                    :class="['share-status', shareState(share)]"
                    :title="share.expiresAt ? `${shareStatus(share)} · ${formatDate(share.expiresAt)} 到期` : shareStatus(share)"
                  >{{ shareStatus(share) }}</span>
                  <span v-if="share.expiresAt" class="share-expiry" :title="`${formatDate(share.expiresAt)} 到期`">
                    {{ formatDate(share.expiresAt).slice(5, 10) }} 到期
                  </span>
                </div>
                <div class="share-stats" :title="share.stats?.syncedAt ? `上次同步 ${formatDate(share.stats.syncedAt)}` : undefined">
                  <span>下载 <b>{{ share.stats?.downloads ?? '—' }}</b></span>
                  <span>转存 <b>{{ share.stats?.saves ?? '—' }}</b></span>
                  <span v-if="share.stats?.views != null">浏览 <b>{{ share.stats.views }}</b></span>
                </div>
              </div>
              <div class="share-record-actions">
                <button
                  type="button"
                  :class="['inline-action copy-action', copiedIds.has(share.id) ? 'copied' : 'primary']"
                  :disabled="pending.has('copy')"
                  @click="emit('copy', [share.id])"
                >
                  <Check v-if="copiedIds.has(share.id)" :size="13" />
                  <Copy v-else :size="13" />
                  <span>{{ copiedIds.has(share.id) ? '已复制' : '复制' }}</span>
                </button>
                <details class="share-menu action-menu" name="library-actions" @keydown.esc.prevent="closeMenu">
                  <summary class="icon-button small" title="分享操作" :aria-label="`分享操作 ${share.name}`">
                    <MoreHorizontal :size="16" />
                  </summary>
                  <div class="secondary-actions" @click="closeMenu">
                    <button type="button" :disabled="busy" @click="emit('preview', [share.id])">
                      <Link2 :size="14" />
                      <span>纯链接</span>
                    </button>
                    <button v-if="canTransfer(share)" type="button" :disabled="busy || isInvalidShare(share)" @click="emit('transfer', [share.id])">
                      <ArrowDownToLine :size="14" />
                      <span>转存到其他账号</span>
                    </button>
                    <button v-if="card.shares.length > 1" type="button" :disabled="groupingBusy" @click="emit('split', card.id, [share.id])">
                      <SquareArrowOutUpRight :size="14" />
                      <span>移出为独立卡片</span>
                    </button>
                    <button type="button" :disabled="pending.has('export')" @click="emit('export', [share.id])">
                      <Download :size="14" />
                      <span>导出 TXT</span>
                    </button>
                    <button v-if="canReshare(share)" type="button" :disabled="busy" @click="emit('reshare', share)">
                      <RotateCcw :size="14" />
                      <span>重新分享</span>
                    </button>
                    <button v-if="canLocate(share)" type="button" :disabled="busy" @click="emit('locate', share)">
                      <MapPin :size="14" />
                      <span>定位</span>
                    </button>
                  </div>
                </details>
              </div>
            </div>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.library-page .view-header {
  gap: 10px 20px;
  min-height: 52px;
  padding-block: 9px;
}

.library-page .view-header-actions {
  gap: 6px;
}

.library-page .local-body {
  container-type: inline-size;
}

.library-filters {
  gap: 8px 10px;
  padding-block: 8px;
}

.library-filters .search-box {
  flex: 1 1 120px;
  max-width: 260px;
}

.account-filters {
  flex: 1 1 100%;
  order: 1;
  flex-wrap: wrap;
  min-width: 0;
  gap: 4px;
}

.account-filters > button {
  max-width: 100%;
  height: auto;
  min-height: 26px;
  padding: 4px 8px;
}

.account-filter-name {
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: left;
}

.account-platform {
  flex-shrink: 0;
  padding: 1px 4px;
  border-radius: 4px;
  background: rgb(51 79 117 / 6%);
  color: var(--muted);
  font-size: 10px;
  font-weight: 400;
}

.library-sort {
  display: flex;
  align-items: center;
  gap: 4px;
}

.library-sort select {
  padding-inline: 8px;
  cursor: pointer;
}

.selection-cluster {
  gap: 8px;
}

.cards-grid {
  grid-template-columns: repeat(auto-fill, min(100%, 340px));
  justify-content: start;
  gap: 12px;
}

.share-card {
  position: relative;
  width: 100%;
  padding: 8px;
  overflow: visible;
  border: 1px solid #e5edf7;
  border-radius: 20px;
  background: #f0f5fc;
  box-shadow: 0 6px 20px rgb(51 79 117 / 5%);
}

.share-card:hover {
  border-color: #d8e5f5;
}

.share-card[draggable='true'] {
  cursor: grab;
}

.share-card[draggable='true']:hover {
  border-color: var(--primary-border);
}

.share-card[draggable='true']:active,
.share-card.dragging {
  cursor: grabbing;
}

.share-card.dragging {
  opacity: 0.7;
}

.share-card.drop-target {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgb(22 119 255 / 16%);
}

.card-header {
  flex-wrap: nowrap;
  align-items: flex-start;
  gap: 8px;
  padding: 4px 4px 8px;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.card-heading,
.share-record-info {
  flex: 1;
  min-width: 0;
}

.card-title {
  min-width: 0;
}

.card-title > strong {
  font-size: 13px;
}

.card-summary {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 4px 10px;
  padding-left: 23px;
  margin-top: 2px;
  color: var(--muted);
  font-size: 12px;
}

.card-count {
  flex-shrink: 0;
  color: var(--ink-secondary);
}

.card-date {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
}

.copy-all {
  flex-shrink: 0;
  min-height: 30px;
  padding-inline: 11px;
  border-radius: 999px;
  font-size: 12px;
}

.copy-all.copied {
  color: var(--success-text);
  border-color: #ccebd9;
  background: var(--success-soft);
}

.card-shares {
  display: grid;
  gap: 6px;
  padding: 0;
}

.card-shares.scrollable {
  --row-height: 96px;
  grid-auto-rows: var(--row-height);
  height: calc(2 * var(--row-height) + 6px);
  padding-right: 5px;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  scroll-snap-type: y mandatory;
  scroll-behavior: smooth;
}

.scrollable > .share-record {
  scroll-snap-align: start;
  row-gap: 3px;
}

/* Keep the native gutter in place so revealing the thumb never reflows a row. */
.card-shares.scrollable::-webkit-scrollbar {
  width: 7px;
}

.card-shares.scrollable::-webkit-scrollbar-button {
  display: none;
}

.card-shares.scrollable::-webkit-scrollbar-thumb {
  min-height: 24px;
  background: transparent;
}

.share-card:is(:hover, :focus-within) .scrollable::-webkit-scrollbar-track {
  border-radius: 999px;
  background: rgb(51 79 117 / 16%);
}

.share-card:is(:hover, :focus-within) .scrollable::-webkit-scrollbar-thumb {
  background: var(--surface);
  box-shadow: inset 0 0 0 1px rgb(51 79 117 / 26%), 0 1px 3px rgb(51 79 117 / 18%);
}

.share-record {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 3px 8px;
  min-height: 58px;
  padding: 7px 8px;
  border: 1px solid #e7edf6;
  border-radius: 14px;
  background: rgb(255 255 255 / 95%);
  box-shadow: 0 2px 6px rgb(51 79 117 / 2%);
}

.share-record + .share-record {
  border-top-color: #e7edf6;
}

.share-record-heading {
  grid-column: 1 / -1;
  margin: 0;
}

.share-record-info { display: contents; }

.share-name {
  align-items: flex-start;
  gap: 8px;
}

.share-name input {
  margin-top: 2px;
}

.share-filename {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  line-height: 1.5;
  font-size: 13px;
}

.share-record-meta {
  grid-column: 1 / -1;
  flex-wrap: nowrap;
  gap: 3px 7px;
  margin: 0;
  font-size: 12px;
}

.share-record-meta .provider-pill {
  flex-shrink: 0;
  font-size: 11px;
}

.share-record-meta .share-account {
  flex: 0 1 auto;
}

.share-expiry,
.share-record-meta .share-status {
  flex: 0 0 auto;
  font-size: 12px;
}

.share-stats {
  grid-column: 1;
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  margin-top: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}

.share-stats b {
  color: var(--ink-secondary);
  font-weight: 500;
}

.share-record-actions {
  grid-column: 2;
  flex-wrap: nowrap;
  gap: 2px;
  margin: 0;
}

.copy-action {
  min-width: 56px;
  padding: 0 7px;
  border-radius: 999px;
}

.action-menu {
  position: relative;
  flex-shrink: 0;
}

.action-menu[open] {
  anchor-name: --library-actions;
  z-index: 5;
}

.action-menu > summary {
  list-style: none;
  cursor: pointer;
}

.action-menu > summary::-webkit-details-marker {
  display: none;
}

.action-menu[open] > summary {
  color: var(--primary);
  background: var(--primary-soft);
}

.secondary-actions {
  /* Only one named details can be open. Anchor its menu outside both scroll clips. */
  position: fixed;
  position-anchor: --library-actions;
  top: calc(anchor(bottom) + 4px);
  right: anchor(right);
  position-try-fallbacks: flip-block;
  display: grid;
  gap: 2px;
  min-width: 138px;
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
  box-shadow: var(--shadow-popover);
}

.secondary-actions > button {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 31px;
  padding: 0 9px;
  border-radius: var(--radius-sm);
  color: var(--ink-secondary);
  text-align: left;
  white-space: nowrap;
  font-size: 12px;
}

.secondary-actions > button:hover:not(:disabled) {
  color: var(--primary);
  background: var(--primary-soft);
}

@media (max-width: 1120px) {
  .library-page .view-header-actions .button {
    gap: 4px;
    padding-inline: 6px;
  }
}

@container (max-width: 400px) {
  .card-header {
    gap: 6px;
  }

  .share-record {
    gap: 6px;
  }

  .share-expiry {
    display: none;
  }
}
</style>
