<script setup lang="ts">
import { ChevronRight, LoaderCircle } from 'lucide-vue-next'
import WorkbenchDialog from './WorkbenchDialog.vue'
import WebDriveEntries from './WebDriveEntries.vue'
import { providerNames, providerShortNames, providers } from './workbench'
import type { Provider, WebAccount, WebDrive } from '../global'

defineProps<{ busy: boolean; webAccounts: WebAccount[] }>()
const emit = defineEmits<{
  close: []
  choose: [provider: Provider]
  web: [provider: WebDrive]
}>()
</script>

<template>
  <WorkbenchDialog title="登录网盘" :busy="busy" @close="emit('close')">
    <div class="dialog-body login-drive-options">
      <div v-for="provider in providers" :key="provider" class="login-row">
        <button type="button" class="provider-login" :disabled="busy" @click="emit('choose', provider)">
          <span :class="['provider-avatar', provider]" aria-hidden="true">{{ providerShortNames[provider] }}</span>
          <span class="provider-login-label">{{ providerNames[provider] }}</span>
          <LoaderCircle v-if="busy" :size="16" class="spinning provider-login-arrow" />
          <ChevronRight v-else :size="16" class="provider-login-arrow" />
        </button>
        <WebDriveEntries :provider="provider" :web-accounts="webAccounts" :busy="busy" @open="emit('web', $event)" />
      </div>
    </div>
  </WorkbenchDialog>
</template>

<style scoped>
.login-drive-options {
  gap: 10px;
  padding: 18px 20px;
}

.login-row {
  display: flex;
  gap: 6px;
}

.provider-login {
  flex: 1;
  min-width: 0;
  min-height: 56px;
  border-radius: var(--radius-md);
}
</style>
