<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { X } from 'lucide-vue-next'

const props = withDefaults(
  defineProps<{ title: string; busy?: boolean; wide?: boolean }>(),
  { busy: false, wide: false },
)

const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement | null>(null)
let pressedOutside = false
let previousFocus: HTMLElement | null = null

function outside(event: PointerEvent) {
  const bounds = dialog.value?.getBoundingClientRect()
  return (
    bounds &&
    (event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom)
  )
}

function close() {
  if (!props.busy) emit('close')
}

function pointerUp(event: PointerEvent) {
  if (pressedOutside && outside(event)) close()
  pressedOutside = false
}

onMounted(async () => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  await nextTick()
  dialog.value?.showModal()
})

onBeforeUnmount(() => {
  dialog.value?.close()
  previousFocus?.focus()
})
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      :class="['dialog', { 'dialog-wide': wide }]"
      aria-labelledby="dialog-title"
      :aria-busy="busy"
      @cancel.prevent="close"
      @pointerdown="pressedOutside = Boolean(outside($event))"
      @pointerup="pointerUp"
    >
      <div class="dialog-shell">
        <header class="dialog-header">
          <h2 id="dialog-title">{{ title }}</h2>
          <button
            class="icon-button"
            type="button"
            title="关闭"
            aria-label="关闭"
            :disabled="busy"
            @click="close"
          >
            <X :size="17" />
          </button>
        </header>
        <slot />
      </div>
    </dialog>
  </Teleport>
</template>
