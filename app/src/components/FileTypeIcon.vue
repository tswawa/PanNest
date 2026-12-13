<script setup lang="ts">
import { computed } from 'vue'
import {
  File,
  FileArchive,
  FileCode2,
  FileImage,
  FileMusic,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
} from 'lucide-vue-next'

const props = withDefaults(
  defineProps<{ name: string; directory?: boolean; size?: number }>(),
  { directory: false, size: 22 },
)

const kind = computed(() => {
  if (props.directory) return 'folder'
  const extension = props.name.split('.').pop()?.toLowerCase() || ''
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(extension)) return 'archive'
  if (['mp4', 'mkv', 'mov', 'avi', 'wmv', 'webm', 'flv'].includes(extension)) return 'video'
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'svg'].includes(extension)) return 'image'
  if (['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'].includes(extension)) return 'audio'
  if (['xls', 'xlsx', 'csv'].includes(extension)) return 'sheet'
  if (['pdf', 'doc', 'docx', 'txt', 'md', 'ppt', 'pptx', 'epub'].includes(extension)) return 'document'
  if (['js', 'ts', 'vue', 'html', 'css', 'json', 'py', 'c', 'cpp'].includes(extension)) return 'code'
  return 'file'
})

const icons = {
  folder: Folder,
  archive: FileArchive,
  video: FileVideo,
  image: FileImage,
  audio: FileMusic,
  sheet: FileSpreadsheet,
  document: FileText,
  code: FileCode2,
  file: File,
}
</script>

<template>
  <component
    :is="icons[kind]"
    :size="size"
    :class="['file-icon', `file-icon-${kind}`]"
    :fill="directory ? 'currentColor' : 'none'"
    :fill-opacity="directory ? 0.22 : 1"
    :stroke-width="1.75"
    aria-hidden="true"
  />
</template>
