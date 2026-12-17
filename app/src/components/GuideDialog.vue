<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { marked, Renderer } from 'marked'
import WorkbenchDialog from './WorkbenchDialog.vue'
declare const __PANNEST_MANUAL__: string

defineEmits<{ close: [] }>()

const images = import.meta.glob<string>('../../../docs/screenshots/{files,accounts,transfer,tasks,library}.png', {
  query: '?url', import: 'default', eager: true,
})
const renderer = new Renderer()
const link = renderer.link
renderer.link = function (token) {
  return link.call(this, token).replace('<a ', '<a target="_blank" rel="noopener noreferrer" ')
}
renderer.image = ({ href, text }) => {
  const src = images[`../../../${href}`]
  return `<button type="button" class="guide-image" title="放大图片"><img src="${src}" alt="${text}"></button>`
}
// The desktop guide uses its own local title and navigation instead of GitHub badges.
const body = __PANNEST_MANUAL__.replace(/^<div align="center">[\s\S]*?<\/div>/, '')
const html = marked.parse(body, { renderer, async: false })
const article = ref<HTMLElement>()
const sections = ref<HTMLElement[]>([])
const current = ref(0)
const zoom = ref<HTMLDialogElement>()
const preview = ref<HTMLImageElement>()

onMounted(() => {
  sections.value = Array.from(article.value!.querySelectorAll('h1, h2, h3'))
})

function selectSection() {
  const el = article.value!
  if (el.scrollHeight - el.clientHeight - el.scrollTop < 2) current.value = sections.value.length - 1
  else current.value = sections.value.reduce((active, h, i) => h.offsetTop <= el.scrollTop + 35 ? i : active, 0)
}

function enlarge(event: MouseEvent) {
  const image = (event.target as Element).closest('.guide-image')?.querySelector('img')
  if (!image || !preview.value) return
  preview.value.src = image.src
  preview.value.alt = image.alt
  zoom.value?.showModal()
}
</script>

<template>
  <WorkbenchDialog title="使用说明" wide @close="$emit('close')">
    <div class="user-guide">
      <nav aria-label="说明书目录">
        <button v-for="(section, index) in sections" :key="index" type="button"
          :aria-current="index === current ? 'location' : undefined"
          @click="article?.scrollTo({ top: section.offsetTop - 22 })">{{ section.textContent }}</button>
      </nav>
      <article ref="article" tabindex="0" @scroll="selectSection" @click="enlarge">
        <h1><img src="/pannest.png" alt="" width="36" height="36">PanNest</h1>
        <div v-html="html" />
      </article>
      <dialog ref="zoom" aria-label="查看大图" @click="zoom?.close()">
        <img ref="preview" alt="" title="关闭大图">
      </dialog>
    </div>
  </WorkbenchDialog>
</template>

<style scoped>
:global(.dialog-wide .dialog-shell:has(> .user-guide)) {
  width: min(1000px, calc(100vw - 48px));
  height: min(790px, calc(100dvh - 64px));
}
.user-guide { display: flex; flex: 1; min-height: 0; }
nav {
  flex: 0 0 160px;
  padding: 14px 10px;
  background: var(--surface-subtle);
  border-right: 1px solid var(--border);
  overflow-y: auto;
}
nav button { display: block; width: 100%; text-align: left; padding: 9px 12px; border-radius: 6px; color: var(--ink-secondary); }
nav button:hover { background: var(--surface-hover); }
nav button[aria-current] { background: var(--primary-soft); color: var(--primary); font-weight: 600; }
article {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 22px 30px 28px;
  user-select: text;
  line-height: 1.8;
  overflow-wrap: anywhere;
}
article h1 { display: flex; align-items: center; gap: 10px; font-size: 23px; line-height: 1.3; }
article :deep(h2) { font-size: 18px; margin-top: 26px; padding-top: 16px; border-top: 1px solid var(--border); }
article :deep(h3) { font-size: 16px; margin-top: 20px; }
article :deep(p), article :deep(ul), article :deep(ol), article :deep(pre) { margin: 12px 0; }
article :deep(ul), article :deep(ol) { padding-left: 22px; }
article :deep(ul) { list-style: disc; }
article :deep(ol) { list-style: decimal; }
article :deep(table) { width: 100%; margin: 12px 0; border-collapse: collapse; font-size: 13px; }
article :deep(table:has(.guide-image)) { table-layout: fixed; }
article :deep(table:not(:has(.guide-image)) td:first-child) { width: 27%; }
article :deep(table:has(.guide-image) td) { padding: 2px; }
article :deep(th), article :deep(td) { padding: 6px 10px; border: 1px solid var(--border); }
article :deep(th) { background: var(--surface-subtle); font-weight: 600; }
article :deep(li + li) { margin-top: 6px; }
article :deep(a) { color: var(--primary-hover); text-underline-offset: 3px; }
article :deep(pre) { padding: 12px; overflow-x: auto; }
article :deep(pre), article :deep(code) { background: var(--surface-hover); border-radius: 5px; font-size: 13px; user-select: text; }
article :deep(code) { padding: 2px 4px; }
article :deep(pre code) { padding: 0; }
article :deep(.guide-image) { display: block; max-width: 100%; border: 1px solid var(--border-strong); border-radius: 8px; overflow: hidden; cursor: zoom-in; }
article :deep(img) { display: block; max-width: 100%; }
dialog { background: transparent; border: 0; padding: 0; cursor: zoom-out; margin: auto; }
dialog::backdrop { background: rgb(15 23 42 / 68%); }
dialog img { display: block; max-width: calc(100vw - 48px); max-height: calc(100dvh - 48px); }
@media (max-width: 700px) {
  nav { display: none; }
  article { padding: 18px; }
}
</style>
