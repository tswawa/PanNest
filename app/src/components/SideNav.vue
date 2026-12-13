<script setup lang="ts">
import { computed } from 'vue'
import { Check, FolderOpen, Library, ListTodo, Users } from 'lucide-vue-next'
import { connectionNames, formatBytes, providerNames, providerShortNames, quotaFull, quotaPercent } from './workbench'
import type { Page } from './workbench'
import type { Account, Provider, WebAccount, WebDrive } from '../global'

const props = defineProps<{
  page: Page
  accounts: Account[]
  webAccounts?: WebAccount[]
  selectedId?: string
  busy?: boolean
  jobCount: number
  failedCount: number
  shareCount: number
}>()

const emit = defineEmits<{
  navigate: [page: Page]
  select: [id: string]
  web: [provider: WebDrive]
  login: [provider: Provider, accountId: string]
}>()

const primaryItems = [
  { page: 'files' as const, label: '全部文件', icon: FolderOpen },
  { page: 'jobs' as const, label: '传输任务', icon: ListTodo },
  { page: 'library' as const, label: '分享仓库', icon: Library },
]

const currentAccount = computed(() => {
  const account = props.accounts.find(account => account.id === props.selectedId) || props.accounts[0]
  if (account) return {
    account,
    label: providerNames[account.provider], mark: providerShortNames[account.provider],
  }
  return undefined
})

function chooseCurrent() {
  if (props.busy) return
  const current = currentAccount.value
  if (current) emit('select', current.account.id)
}
</script>

<template>
  <nav class="side-nav" aria-label="主导航">
    <div class="nav-scroll">
      <button
        v-for="item in primaryItems"
        :key="item.page"
        type="button"
        :class="['nav-item', { active: page === item.page }]"
        :aria-current="page === item.page ? 'page' : undefined"
        :title="item.label"
        @click="emit('navigate', item.page)"
      >
        <component :is="item.icon" :size="17" :stroke-width="1.85" />
        <span class="nav-label">{{ item.label }}</span>
        <span
          v-if="item.page === 'jobs' && (jobCount || failedCount)"
          :class="['nav-badge', { danger: !jobCount && failedCount > 0, active: jobCount > 0 }]"
        >
          {{ jobCount || failedCount }}
        </span>
        <span v-else-if="item.page === 'library' && shareCount" class="nav-badge">
          {{ shareCount }}
        </span>
      </button>
    </div>

    <div class="sidebar-footer">
      <div class="sidebar-accounts" aria-label="网盘账号">
        <button
          v-if="currentAccount"
          type="button"
          :class="['sidebar-account', 'selected', { expired: currentAccount.account.connection === 'login_required' }]"
          :data-account-id="currentAccount.account.id"
          :disabled="busy"
          aria-pressed="true"
          :aria-label="`切换账号：${currentAccount.account.name}`"
          :title="`${currentAccount.account.name} · ${currentAccount.label}`"
          @click="chooseCurrent"
        >
          <span :class="['provider-avatar', 'sidebar-account-avatar', currentAccount.account.provider]" aria-hidden="true">
            {{ currentAccount.mark }}
          </span>
          <span class="sidebar-account-copy">
            <span class="sidebar-account-heading">
              <span class="sidebar-account-name">{{ currentAccount.account.name }}</span>
              <span class="sidebar-provider-tag">{{ currentAccount.label }}</span>
            </span>
            <span v-if="currentAccount.account.connection === 'login_required'" class="sidebar-account-expired">登录失效</span>
            <template v-if="currentAccount.account.quota?.total">
              <span class="sidebar-account-quota" :class="{full:quotaFull(currentAccount.account)}">{{ formatBytes(currentAccount.account.quota.used) }} / {{ formatBytes(currentAccount.account.quota.total) }}<template v-if="quotaFull(currentAccount.account)"> · 已满</template></span>
              <span class="quota-bar tiny" aria-hidden="true">
                <span :style="{ width: `${quotaPercent(currentAccount.account.quota)}%` }" :class="{ high: quotaPercent(currentAccount.account.quota) >= 85 }" />
              </span>
            </template>
            <span v-else class="sidebar-account-quota">容量未知</span>
          </span>
          <Check :size="12" class="sidebar-account-check" aria-hidden="true" />
        </button>
        <button v-for="account in webAccounts" :key="account.provider" type="button"
          :class="['sidebar-account', 'sidebar-web-account', { expired: account.connection === 'login_required' }]"
          :data-account-id="account.id" :disabled="busy"
          :aria-label="`${account.connection === 'login_required' ? '重新登录' : '打开'}${providerNames[account.provider]}网页版：${account.name}`"
          :title="`${account.name} · ${providerNames[account.provider]}网页版`" @click="emit('web', account.provider)">
          <span :class="['provider-avatar', 'sidebar-account-avatar', account.provider]" aria-hidden="true">
            {{ providerShortNames[account.provider] }}
          </span>
          <span class="sidebar-account-copy">
            <span class="sidebar-account-heading">
              <span class="sidebar-account-name">{{ account.name }}</span>
              <span class="sidebar-provider-tag">{{ providerNames[account.provider] }} · Web</span>
            </span>
            <span v-if="account.connection === 'login_required'" class="sidebar-account-expired">登录失效，重新登录</span>
            <template v-else>
              <span v-if="account.connection !== 'connected'" class="sidebar-web-status">{{ connectionNames[account.connection] }}</span>
              <template v-if="account.quota">
                <span class="sidebar-account-quota">{{ formatBytes(account.quota.used) }} / {{ formatBytes(account.quota.total) }}</span>
                <span class="quota-bar tiny" aria-hidden="true">
                  <span :style="{ width: `${quotaPercent(account.quota)}%` }" :class="{ high: quotaPercent(account.quota) >= 85 }" />
                </span>
              </template>
            </template>
          </span>
        </button>
      </div>

      <button
        type="button"
        :class="['nav-item sidebar-management', { active: page === 'accounts' }]"
        :aria-current="page === 'accounts' ? 'page' : undefined"
        title="账号管理"
        @click="emit('navigate', 'accounts')"
      >
        <Users :size="17" :stroke-width="1.85" />
        <span class="nav-label">账号管理</span>
      </button>
    </div>
  </nav>
</template>

<style scoped>
.sidebar-footer {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  min-height: 0;
  max-height: 60%;
  margin-top: auto;
  padding: 8px 12px 12px;
  border-top: 1px solid var(--border);
}

.sidebar-accounts {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.sidebar-account {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 64px;
  margin-bottom: 4px;
  padding: 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  text-align: left;
}

.sidebar-account:hover:not(:disabled) {
  background: var(--surface-hover);
}

.sidebar-account.selected {
  border-color: var(--primary-border);
  background: var(--primary-soft);
}

.sidebar-account-avatar {
  display: none;
}

.sidebar-account-avatar.uc { background: #e26821; }
.sidebar-account-avatar.xunlei { background: #1d6fd2; }
.sidebar-account-avatar.mobile { background: #138778; }

.sidebar-account-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  gap: 4px;
}

.sidebar-account-heading {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.sidebar-account-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar-provider-tag {
  flex-shrink: 0;
  padding: 2px 4px;
  border-radius: 3px;
  background: var(--surface-hover);
  color: var(--ink-secondary);
  font-size: 10px;
  line-height: 14px;
}

.sidebar-account-quota,
.sidebar-web-status,
.sidebar-account-expired {
  font-size: 11px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.sidebar-account-expired {
  color: var(--danger);
}

.sidebar-account-quota.full { color: var(--warning-text); }

.sidebar-account-copy .quota-bar.tiny {
  height: 3px;
  margin-top: 0;
}

.sidebar-account-check {
  position: absolute;
  right: 8px;
  bottom: 6px;
  color: var(--primary);
}

.sidebar-management {
  flex-shrink: 0;
  margin: 8px 0 0;
}

@media (max-width: 720px) {
  .sidebar-footer {
    padding: 8px 8px 12px;
  }

  .sidebar-account {
    justify-content: center;
    min-height: 44px;
    padding: 6px 0;
  }

  .sidebar-account-avatar {
    display: inline-flex;
  }

  .sidebar-account-copy {
    display: none;
  }

  .sidebar-account.expired .sidebar-account-avatar {
    box-shadow: 0 0 0 2px var(--danger);
  }

  .sidebar-account-check {
    right: 0;
    bottom: 0;
  }
}
</style>
