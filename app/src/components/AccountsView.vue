<script setup lang="ts">
import { Check, ExternalLink, LogIn, LogOut, Plus, RefreshCw } from 'lucide-vue-next'
import { connectionNames, formatBytes, providerNames, providerShortNames, quotaFull, quotaPercent } from './workbench'
import WebDriveEntries from './WebDriveEntries.vue'
import type { Account, Provider, WebAccount, WebDrive } from '../global'

withDefaults(defineProps<{
  accounts: Account[]
  webAccounts?: WebAccount[]
  selectedId?: string
  pending: Set<string>
  busy: boolean
}>(), {webAccounts:()=>[]})

const emit = defineEmits<{
  add: []
  web: [provider: WebDrive]
  checkWeb: [provider: WebDrive]
  removeWeb: [account: WebAccount]
  login: [provider: Provider, id?: string]
  select: [id: string]
  rename: [account: Account]
  check: [account: Account]
  platform: [account: Account]
  remove: [account: Account]
}>()
</script>

<template>
  <section class="local-page accounts-page" aria-label="账号管理">
    <header class="view-header">
      <div class="view-heading">
        <h1>账号管理</h1>
        <span class="count-pill">{{ accounts.length + webAccounts.length }}</span>
      </div>
      <div class="view-header-actions">
        <button type="button" class="button primary" :disabled="busy" @click="emit('add')">
          <Plus :size="15" />
          <span>登录网盘</span>
        </button>
      </div>
    </header>

    <div class="page-scroll local-body">
      <div v-if="accounts.length || webAccounts.length" class="accounts-grid">
        <article v-for="account in accounts" :key="account.id" :class="['account-card', { current: account.id === selectedId }]" :data-account-id="account.id">
          <button
            type="button"
            class="account-card-open"
            :aria-label="`切换账号：${account.name}`"
            :aria-pressed="account.id === selectedId"
            title="切换账号"
            :disabled="busy"
            @click.stop="emit('select', account.id)"
          />

          <div class="account-card-heading">
            <span :class="['provider-avatar', account.provider]" aria-hidden="true">
              {{ providerShortNames[account.provider] }}
            </span>
            <div class="account-card-name">
              <h2 :title="account.name">{{ account.name }}</h2>
              <span class="account-provider-tag">{{ providerNames[account.provider] }}</span>
            </div>
          </div>

          <div class="account-card-status">
            <span v-if="account.connection !== 'connected'" :class="['account-status', { 'account-expired': account.connection === 'login_required' }]">
              <span :class="['status-dot', account.connection]" aria-hidden="true" />
              {{ account.connection === 'login_required' ? '登录失效' : connectionNames[account.connection] }}
            </span>
            <span v-else-if="quotaFull(account)" class="capacity-full">空间已满</span>
            <span v-if="account.id === selectedId" class="current-account"><Check :size="12" />当前账号</span>
          </div>
          <div class="account-quota">
            <div v-if="account.quota?.total" class="quota-bar" aria-hidden="true">
              <span
                :style="{ width: `${quotaPercent(account.quota)}%` }"
                :class="{ high: quotaPercent(account.quota) >= 85 }"
              />
            </div>
            <span v-if="account.quota?.total" class="quota-text">
              {{ formatBytes(account.quota.used) }} / {{ formatBytes(account.quota.total) }}
            </span>
            <span v-else class="quota-text">容量未知</span>
          </div>

          <div class="account-card-actions">
            <button
              type="button"
              class="button secondary compact"
              :disabled="busy || pending.has(`platform:${account.id}`)"
              @click.stop="emit('platform', account)"
            >
              <ExternalLink :size="12" />
              <span>网页版</span>
            </button>

            <button
              type="button"
              class="button secondary compact"
              :disabled="pending.has(`check:${account.id}`) || busy"
              @click.stop="emit('check', account)"
            >
              <RefreshCw :size="12" :class="{ spinning: pending.has(`check:${account.id}`) }" />
              <span>检查状态</span>
            </button>
            <button v-if="account.connection === 'login_required'" type="button" class="button secondary compact" :disabled="busy" @click.stop="emit('login', account.provider, account.id)">
              <LogIn :size="12" />
              <span>重新登录</span>
            </button>
            <button type="button" class="button ghost compact danger-text" :disabled="busy" @click.stop="emit('remove', account)">
              <LogOut :size="12" />
              <span>退出</span>
            </button>
          </div>
        </article>

        <article v-for="account in webAccounts" :key="`web:${account.provider}`"
          class="account-card web-account-card" :data-account-id="account.id" :data-drive="account.provider">
          <button type="button" class="account-card-open" :disabled="busy"
            :title="account.connection === 'login_required' ? '重新登录' : '打开网页版'"
            :aria-label="`${account.connection === 'login_required' ? '重新登录' : '打开'}${providerNames[account.provider]}网页版：${account.name}`"
            @click.stop="emit('web', account.provider)" />
          <div class="account-card-heading">
            <span :class="['provider-avatar', account.provider]" aria-hidden="true">{{ providerShortNames[account.provider] }}</span>
            <div class="account-card-name">
              <h2 :title="account.name">{{ account.name }}</h2>
              <span class="account-provider-tag">{{ providerNames[account.provider] }}</span>
              <span class="account-provider-tag">Web</span>
            </div>
          </div>
          <div class="account-card-status">
            <span v-if="account.connection !== 'connected'" :class="['account-status', { 'account-expired': account.connection === 'login_required' }]">
              <span :class="['status-dot', account.connection]" aria-hidden="true" />
              {{ account.connection === 'login_required' ? '登录失效，请重新登录' : connectionNames[account.connection] }}
            </span>
          </div>
          <div v-if="account.quota && account.connection !== 'login_required'" class="account-quota">
            <div class="quota-bar" aria-hidden="true">
              <span :style="{ width: `${quotaPercent(account.quota)}%` }" :class="{ high: quotaPercent(account.quota) >= 85 }" />
            </div>
            <span class="quota-text">{{ formatBytes(account.quota.used) }} / {{ formatBytes(account.quota.total) }}</span>
          </div>
          <div class="account-card-actions">
            <button type="button" class="button secondary compact" :disabled="busy" @click.stop="emit('web', account.provider)">
              <LogIn v-if="account.connection === 'login_required'" :size="12" />
              <ExternalLink v-else :size="12" />
              {{ account.connection === 'login_required' ? '重新登录' : '打开网页版' }}
            </button>
            <button type="button" class="button secondary compact" title="刷新登录状态和容量"
              :disabled="busy || pending.has(`check-web:${account.provider}`)" @click.stop="emit('checkWeb', account.provider)">
              <RefreshCw :size="12" :class="{ spinning: pending.has(`check-web:${account.provider}`) }" />刷新
            </button>
            <button type="button" class="button ghost compact danger-text"
              :disabled="busy || pending.has(`check-web:${account.provider}`)" @click.stop="emit('removeWeb', account)">
              <LogOut :size="12" />退出
            </button>
          </div>
        </article>
      </div>
      <WebDriveEntries inline :accounts="accounts" :web-accounts="webAccounts" :busy="busy" @open="emit('web', $event)" />
    </div>
  </section>
</template>

<style scoped>
.accounts-grid {
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 330px), 330px));
  justify-content: start;
  gap: 12px;
}

.account-card {
  position: relative;
  display: grid;
  grid-template-rows: 32px 16px 22px 32px;
  gap: 8px;
  width: 100%;
  max-width: 360px;
  height: 152px;
  padding: 12px;
  border-radius: 8px;
  box-shadow: none;
}

.account-card:hover {
  border-color: var(--primary-border);
}

.web-account-card .account-card-actions {
  grid-row: 4;
}

.account-card-open {
  position: absolute;
  inset: 0;
  z-index: 0;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  cursor: pointer;
}

.account-card-open:focus-visible {
  outline-offset: -2px;
}

.account-card > :not(.account-card-open) {
  position: relative;
  z-index: 1;
  pointer-events: none;
}

.account-card button:not(.account-card-open) {
  pointer-events: auto;
}

.account-card-heading {
  min-width: 0;
  gap: 8px;
}

.account-card .provider-avatar {
  width: 30px;
  height: 30px;
  flex-basis: 30px;
  border-radius: 6px;
  font-size: 13px;
}

.account-card-name {
  flex-wrap: nowrap;
  gap: 6px;
}

.account-card-name h2 {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  font-size: 14px;
}

.account-provider-tag {
  display: inline-flex;
  height: 20px;
  padding: 0 5px;
  font-size: 10px;
}

.account-card-status,
.account-status {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--muted);
  font-size: 11px;
}

.account-card .current-account {
  height: auto;
  margin-left: auto;
  padding: 0;
  font-size: 11px;
}

.account-quota {
  min-width: 0;
  margin: 0;
  gap: 8px;
}

.account-quota .quota-bar {
  min-width: 24px;
  height: 4px;
}

.quota-text {
  font-size: 11px;
}

.capacity-full { color: var(--warning-text); }

.account-card-actions {
  min-width: 0;
  flex-wrap: nowrap;
  gap: 3px;
  margin: 0;
  padding-top: 5px;
}

.account-card-actions .button.compact {
  flex-shrink: 0;
  height: 26px;
  padding: 0 5px;
  gap: 4px;
  border-radius: 4px;
  font-size: 12px;
}

.account-card-actions .button svg {
  flex-shrink: 0;
}

.account-card-actions .danger-text {
  color: var(--danger);
}

.account-expired {
  color: var(--danger);
}
</style>
