<script setup lang="ts">
import { ChevronRight, LoaderCircle } from 'lucide-vue-next'
import { providerNames, providerShortNames, providers } from './workbench'
import type { PanelState, Provider } from '../global'

defineProps<{
  loginWindow?: PanelState['loginWindow']
  opening?: boolean
}>()

const emit = defineEmits<{ login: [provider: Provider] }>()
</script>

<template>
  <main class="connect-view">
    <section class="connect-card" aria-labelledby="connect-title">
      <div class="connect-brand">
        <img class="connect-logo" src="/pannest.png" alt="" width="52" height="52" draggable="false">
        <h1 id="connect-title">登录网盘账号</h1>
      </div>
      <div class="connect-actions">
        <div v-for="provider in providers" :key="provider" class="login-row">
          <button type="button" :class="['provider-login', provider]" :disabled="opening" @click="emit('login', provider)">
            <span :class="['provider-avatar', 'large', provider]" aria-hidden="true">{{ providerShortNames[provider] }}</span>
            <span class="provider-login-label">登录{{ providerNames[provider] }}</span>
            <ChevronRight :size="18" class="provider-login-arrow" />
          </button>
        </div>
      </div>
      <div v-if="loginWindow?.open" class="login-waiting" role="status">
        <LoaderCircle :size="15" class="spinning" /><span>等待完成登录…</span>
      </div>
    </section>
  </main>
</template>

<style scoped>
.login-row {
  display: flex;
  gap: 6px;
}
</style>
