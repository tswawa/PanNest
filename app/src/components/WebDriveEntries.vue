<script setup lang="ts">
import { computed } from 'vue'
import { ExternalLink } from 'lucide-vue-next'
import { providerNames } from './workbench'
import type { Account, Provider, WebAccount, WebDrive } from '../global'

const props = defineProps<{
  busy?: boolean
  inline?: boolean
  provider?: Provider
  accounts?: Account[]
  webAccounts?: WebAccount[]
}>()
defineEmits<{ open: [provider: WebDrive] }>()

const drives: WebDrive[] = ['uc', 'xunlei', 'mobile']
const entries = computed(() => !props.webAccounts?.length ? [] : drives.filter(provider => props.inline
  ? !props.accounts?.some(a => a.provider === provider) && !props.webAccounts?.some(a => a.provider === provider)
  : provider === props.provider,
))

function sessionTitle(provider: WebDrive) {
  const existing = props.webAccounts?.find(account => account.provider === provider)
  const label = `${providerNames[provider]}网页版`
  return existing ? `打开${label}：${existing.name}` : `${label}在本机只保留一个登录账号`
}
</script>

<template>
  <div v-if="entries.length" :class="['web-drives', { inline }]">
    <span v-if="inline">网页版</span>
    <button v-for="drive in entries" :key="drive" type="button" class="button ghost compact web-drive"
      :data-drive="drive" :disabled="busy" :title="sessionTitle(drive)"
      :aria-label="inline ? providerNames[drive] : `打开${providerNames[drive]}网页版`" @click="$emit('open', drive)">
      <ExternalLink :size="13" aria-hidden="true" />{{ inline ? providerNames[drive] : '网页版' }}
    </button>
  </div>
</template>

<style scoped>
.web-drives {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.web-drives.inline {
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 16px;
  font-size: 12px;
  color: var(--muted);
}
</style>
