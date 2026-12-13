<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue'
import { BookOpen } from 'lucide-vue-next'

const GuideDialog = defineAsyncComponent(() => import('./GuideDialog.vue'))
const guideOpen = ref(false)
</script>

<template>
  <header class="top-bar">
    <div class="brand">
      <img class="brand-mark" src="/pannest.png" alt="" width="30" height="30" draggable="false">
      <strong class="brand-name">PanNest</strong>
    </div>
    <button type="button" class="icon-button guide-trigger" title="使用说明" aria-label="使用说明"
      aria-haspopup="dialog" :aria-expanded="guideOpen" @click="guideOpen = true">
      <BookOpen :size="21" :stroke-width="1.8" />
    </button>
  </header>
  <GuideDialog v-if="guideOpen" @close="guideOpen = false" />
</template>

<style scoped>
.guide-trigger:hover:not(:disabled), .guide-trigger[aria-expanded="true"] {
  color: var(--primary);
  background: var(--primary-soft);
}
</style>
