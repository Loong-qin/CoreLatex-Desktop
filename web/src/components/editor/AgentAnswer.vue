<script setup>
import { onBeforeUnmount, ref } from 'vue';

const props = defineProps({
  text: { type: String, default: '' },
  html: { type: String, default: '' },
  live: Boolean,
  compact: Boolean,
});
const content = ref(null);
const copied = ref(false);
const failed = ref(false);
let timer;
onBeforeUnmount(() => clearTimeout(timer));

async function copyAnswer() {
  const value = (props.text || content.value?.innerText || content.value?.textContent || '').trim();
  if (!value) return;
  clearTimeout(timer);
  failed.value = copied.value = false;
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
    else {
      const field = document.createElement('textarea');
      field.value = value;
      field.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(field);
      try {
        field.select();
        if (!document.execCommand('copy')) throw new Error();
      } finally { field.remove(); }
    }
    if (!content.value) return;
    copied.value = true;
    timer = setTimeout(() => { copied.value = false; }, 1800);
  } catch { failed.value = true; }
}
</script>

<template>
  <div class="tl-answer-wrap">
    <div ref="content" class="tl-answer">
      <!-- Only built-in messages supply rendered Markdown. External summaries
           stay plain text, including any remote links or image markup. -->
      <div v-if="html || live" class="md-chat" :class="{ 'is-streaming': live }" v-html="html"></div>
      <div v-else class="plain">{{ text }}</div>
    </div>
    <div v-if="!live && !compact" class="tl-answer-actions">
      <span v-if="failed" role="alert">复制失败，请手动选择文本。</span>
      <button type="button" class="tl-copy-btn" :class="{ copied }"
        :title="copied ? '已复制到剪贴板' : '复制本条回答'" :aria-label="copied ? '已复制' : '复制回答'"
        @click="copyAnswer">{{ copied ? '已复制' : '复制' }}</button>
    </div>
  </div>
</template>

<style scoped>
.tl-answer-wrap { min-width: 0; }
.tl-answer { font-size: 13px; line-height: 1.55; min-width: 0; }
.plain { white-space: pre-wrap; overflow-wrap: anywhere; }
.tl-answer-actions { display: flex; justify-content: flex-end; align-items: center; gap: 6px; margin-top: 4px; opacity: 0; transition: opacity var(--motion-hover) var(--ease-standard); }
.tl-answer-wrap:hover .tl-answer-actions, .tl-answer-wrap:focus-within .tl-answer-actions,
.tl-answer-actions:has(.copied, [role=alert]) { opacity: 1; }
@media (hover: none) { .tl-answer-actions { opacity: 1; } }
[role=alert] { font-size: 11px; color: var(--danger); }
.tl-copy-btn { padding: 2px 7px; border: 1px solid var(--border); border-radius: 5px; background: var(--bg2); color: var(--fg-dim); font-size: 10.5px; cursor: pointer; }
.tl-copy-btn:hover { background: var(--bg-hover); color: var(--fg); }
.tl-copy-btn.copied { border-color: var(--success); color: var(--success); background: color-mix(in srgb, var(--success) 8%, transparent); }
</style>
