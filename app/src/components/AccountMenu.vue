<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { Check, LogOut, Plus } from 'lucide-vue-next'
import { connectionNames, formatBytes, providerNames, providerShortNames, quotaPercent, providers } from './workbench'
import type { Account, Provider } from '../global'

const props = defineProps<{
  accounts: Account[]
  selectedId?: string
  busy: boolean
}>()

const emit = defineEmits<{
  choose: [id: string]
  login: [provider: Provider]
  logout: []
  close: []
}>()

const menu = ref<HTMLElement | null>(null)

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab'].includes(event.key)) return
  if (event.key === 'Tab') {
    emit('close')
    return
  }
  const buttons = Array.from(menu.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])
  if (!buttons.length) return
  event.preventDefault()
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
  buttons[next]?.focus()
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  await nextTick()
  menu.value?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled), button:not(:disabled)')?.focus()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <Teleport to="body">
    <button type="button" class="menu-mask" aria-label="关闭账号菜单" tabindex="-1" @click="emit('close')" />
    <div id="account-menu" ref="menu" class="account-menu" role="menu" aria-label="网盘账号">
      <div class="menu-accounts">
        <button
          v-for="account in accounts"
          :key="account.id"
          type="button"
          class="menu-item menu-account"
          role="menuitemradio"
          :aria-checked="account.id === selectedId"
          :disabled="busy"
          @click="emit('choose', account.id)"
        >
          <span :class="['provider-avatar', account.provider]">
            {{ providerShortNames[account.provider] }}
          </span>
          <span class="menu-copy">
            <strong :title="account.name">{{ account.name }}</strong>
            <span class="menu-sub">
              <span>{{ providerNames[account.provider] }}</span>
              <span v-if="account.quota?.total" class="menu-quota">
                {{ formatBytes(account.quota.used) }} / {{ formatBytes(account.quota.total) }}
              </span>
            </span>
            <span v-if="account.quota?.total" class="quota-bar tiny" aria-hidden="true">
              <span :style="{ width: `${quotaPercent(account.quota)}%` }" :class="{ high: quotaPercent(account.quota) >= 85 }" />
            </span>
          </span>
          <span v-if="account.connection !== 'connected'" :class="['menu-status', account.connection]">
            {{ connectionNames[account.connection] }}
          </span>
          <Check v-if="account.id === selectedId" :size="15" class="text-primary" aria-label="当前账号" />
          <span v-else class="menu-check-space" />
        </button>
      </div>

      <div class="menu-actions">
        <button v-for="provider in providers" :key="provider" type="button" class="menu-item" role="menuitem" :disabled="busy" @click="emit('login', provider)">
          <Plus :size="15" />
          <span>登录{{ providerNames[provider] }}</span>
        </button>
      </div>

      <div class="menu-actions">
        <button
          type="button"
          class="menu-item danger-text"
          role="menuitem"
          :disabled="busy || !props.selectedId"
          @click="emit('logout')"
        >
          <LogOut :size="15" />
          <span>退出当前账号</span>
        </button>
      </div>
    </div>
  </Teleport>
</template>
