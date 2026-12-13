<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { AlertCircle, CheckCircle2 } from 'lucide-vue-next'
import type { ToastMessage } from './workbench'

const props = defineProps<{ message: ToastMessage | null }>()
const emit = defineEmits<{ close: [] }>()
const host = ref<HTMLElement | null>(null)
let timer: ReturnType<typeof setTimeout> | undefined

watch(
  () => props.message,
  async message => {
    clearTimeout(timer)
    if (!message) {
      try {
        host.value?.hidePopover?.()
      } catch {}
      return
    }
    await nextTick()
    try {
      host.value?.showPopover?.()
    } catch {}
    timer = setTimeout(() => emit('close'), message.kind === 'error' ? 4600 : 2400)
  },
  { flush: 'post' },
)

onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <Teleport to="body">
    <div
      ref="host"
      popover="manual"
      :class="['toast-host', { 'toast-error': message?.kind === 'error' }]"
      :role="message?.kind === 'error' ? 'alert' : 'status'"
      aria-live="polite"
      @click="emit('close')"
    >
      <template v-if="message">
        <AlertCircle v-if="message.kind === 'error'" :size="16" />
        <CheckCircle2 v-else :size="16" />
        <span>{{ message.text }}</span>
      </template>
    </div>
  </Teleport>
</template>
