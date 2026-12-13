<script setup lang="ts">
import { computed } from 'vue'
import { AlertCircle, RefreshCw } from 'lucide-vue-next'
import type { PasswordMode, ShareCapabilities, ShareOptions } from '../global'

const props = withDefaults(
  defineProps<{
    modelValue: ShareOptions
    capabilities?: ShareCapabilities
    busy?: boolean
    error?: string
    autoShareToggle?: boolean
    autoShareLabel?: string
  }>(),
  { busy: false, error: '', autoShareToggle: false, autoShareLabel: '上传后自动分享' },
)

const emit = defineEmits<{
  'update:modelValue': [value: ShareOptions]
  reload: []
}>()

const enabled = computed(() => !props.autoShareToggle || props.modelValue.autoShare)
const disabled = computed(() => props.busy || !props.capabilities || !enabled.value)

const passwordLabels: Record<PasswordMode, string> = {
  random: '随机提取码',
  custom: '指定提取码',
  none: '无需提取码',
}

function update(patch: Partial<ShareOptions>) {
  emit('update:modelValue', { ...props.modelValue, ...patch })
}

function formatExpire(days: number) {
  return days === 0 ? '永久有效' : `${days} 天`
}
</script>

<template>
  <section class="share-settings" aria-label="分享设置">
    <label v-if="autoShareToggle" class="check-label auto-share">
      <input
        type="checkbox"
        :checked="modelValue.autoShare"
        :disabled="busy"
        @change="update({ autoShare: ($event.target as HTMLInputElement).checked })"
      >
      <span>{{ autoShareLabel }}</span>
    </label>

    <div class="settings-stack" :class="{ 'is-muted': !enabled }">
      <div class="field">
        <span class="field-label">提取码</span>
        <div v-if="capabilities?.passwordModes.length" class="option-pills" role="group" aria-label="提取码模式">
          <button
            v-for="mode in capabilities.passwordModes"
            :key="mode"
            type="button"
            class="option-pill"
            :class="{ selected: modelValue.passwordMode === mode }"
            :aria-pressed="modelValue.passwordMode === mode"
            :disabled="disabled"
            @click="update({ passwordMode: mode, password: mode === 'custom' ? modelValue.password || '' : undefined })"
          >
            {{ passwordLabels[mode] }}
          </button>
        </div>
        <div v-else class="option-unavailable">暂不可用</div>
      </div>

      <label v-if="modelValue.passwordMode === 'custom'" class="field">
        <span class="field-label">指定提取码</span>
        <input
          type="text"
          :value="modelValue.password || ''"
          :disabled="disabled"
          maxlength="4"
          autocomplete="off"
          spellcheck="false"
          placeholder="4 位小写字母或数字"
          @input="update({ password: ($event.target as HTMLInputElement).value })"
        >
      </label>

      <div class="field">
        <span class="field-label">有效期</span>
        <div v-if="capabilities?.expireDays.length" class="option-pills" role="group" aria-label="分享有效期">
          <button
            v-for="days in capabilities.expireDays"
            :key="days"
            type="button"
            class="option-pill"
            :class="{ selected: modelValue.expireDays === days }"
            :aria-pressed="modelValue.expireDays === days"
            :disabled="disabled"
            @click="update({ expireDays: days })"
          >
            {{ formatExpire(days) }}
          </button>
        </div>
        <div v-else class="option-unavailable">暂不可用</div>
      </div>
    </div>

    <div v-if="error" class="inline-error capability-error" role="alert">
      <AlertCircle :size="15" />
      <span>{{ error }}</span>
      <button
        class="icon-button small"
        type="button"
        title="重新获取分享设置"
        aria-label="重新获取分享设置"
        :disabled="busy"
        @click="emit('reload')"
      >
        <RefreshCw :size="14" :class="{ spinning: busy }" />
      </button>
    </div>
  </section>
</template>
