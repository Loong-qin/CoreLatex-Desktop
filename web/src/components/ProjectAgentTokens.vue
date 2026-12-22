<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '../api.js';
import { useUiStore } from '../stores/ui.js';

const props = defineProps({ project: { type: Object, required: true } });
const ui = useUiStore();
const url = `/api/projects/${encodeURIComponent(props.project.publicId)}/agent-tokens`;
const origin = window.location.origin;
const controller = new AbortController();
const { signal } = controller;
const tokens = ref(null);
const busy = ref(false);
const error = ref('');
const name = ref('');
const days = ref(7);
const propose = ref(false);
const compile = ref(false);
const issued = ref(null);
const secretField = ref(null);
const nameField = ref(null);
const locked = computed(() => props.project.archived || props.project.deleted);
const valid = computed(() => name.value.trim().length > 0 && name.value.trim().length <= 60
  && Number.isInteger(days.value) && days.value >= 1 && days.value <= 90);
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const scopeLabels = { read: '读取', propose: '提交待审提案', compile: '编译' };

onMounted(load);
onBeforeUnmount(() => {
  controller.abort();
  clearSecret();
});

function clearSecret() {
  if (secretField.value) secretField.value.value = '';
  issued.value = null;
}

async function load() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const data = await api.get(url, { signal, cache: 'no-store' });
    if (!Array.isArray(data?.tokens)) throw new Error('令牌列表格式无效');
    if (!signal.aborted) tokens.value = data.tokens;
  } catch (e) {
    if (!signal.aborted) error.value = e.message || '加载令牌失败';
  } finally {
    busy.value = false;
  }
}

async function createToken() {
  if (busy.value || locked.value || issued.value || !valid.value) return;
  const scopes = ['read'];
  if (propose.value) scopes.push('propose');
  if (compile.value) scopes.push('compile');
  busy.value = true;
  error.value = '';
  try {
    const { info, token } = await api.post(url, {
      name: name.value.trim(), scopes, expiresInDays: days.value,
    }, { signal, cache: 'no-store' });
    if (signal.aborted) return;
    if (!info?.id || !token) throw new Error('未收到完整令牌，请重新打开列表检查。');
    tokens.value = [info, ...tokens.value];
    issued.value = { id: info.id, token };
    name.value = '';
    days.value = 7;
    propose.value = compile.value = false;
    await nextTick();
    secretField.value?.focus();
  } catch (e) {
    if (!signal.aborted) error.value = e.message || '创建令牌失败';
  } finally {
    busy.value = false;
  }
}

async function copyToken() {
  const field = secretField.value;
  error.value = '';
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(field.value);
    else {
      field.select();
      if (!document.execCommand?.('copy')) throw new Error();
    }
    if (field === secretField.value) ui.toast('已复制令牌');
  } catch {
    if (field !== secretField.value) return;
    field.focus();
    field.select();
    error.value = '无法自动复制，已选中令牌，请手动复制。';
  }
}

async function hideToken() {
  clearSecret();
  error.value = '';
  await nextTick();
  nameField.value?.focus();
}

async function revokeToken(entry) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const ok = await ui.confirm(`撤销「${entry.name}」后，智能体将无法再用此令牌访问项目。`,
      '撤销令牌', { confirmText: '撤销', type: 'warning' });
    if (!ok || signal.aborted) return;
    await api.del(`${url}/${entry.id}`);
    if (signal.aborted) return;
    if (issued.value?.id === entry.id) clearSecret();
    tokens.value = tokens.value.filter(item => item.id !== entry.id);
    ui.toast('已撤销令牌');
  } catch (e) {
    if (!signal.aborted) error.value = e.message || '撤销令牌失败';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="agent-tokens" aria-label="项目访问令牌" :aria-busy="busy">
    <p>令牌仅能访问「<strong>{{ project.name }}</strong>」。</p>
    <p v-if="!locked" class="muted">
      <a href="/api/external/v1/cli" download="corelatex.mjs">下载 CLI</a>
      后，使用 Node.js 20 或更高版本运行 <code>node corelatex.mjs help</code>。
    </p>
    <p v-if="locked" class="muted">项目{{ project.deleted ? '已移入回收站' : '已归档' }}，只能查看和撤销已有令牌。</p>
    <template v-if="!tokens">
      <p v-if="busy" role="status" class="muted">正在加载令牌…</p>
      <button v-else type="button" @click="load">重新加载</button>
    </template>
    <div v-else-if="issued" class="issued">
      <strong role="status">令牌已创建，仅显示这一次。请立即复制并妥善保存。</strong>
      <p>在 CLI 环境中将 <code>CORELATEX_URL</code> 设为 <code>{{ origin }}</code>，将 <code>CORELATEX_TOKEN</code> 设为下方令牌。</p>
      <textarea ref="secretField" :value="issued.token" aria-label="新令牌" rows="2" readonly
        autocomplete="off" spellcheck="false" @focus="$event.target.select()" />
      <div class="actions">
        <button type="button" class="ghost" @click="hideToken">我已保存</button>
        <button type="button" class="primary" @click="copyToken">复制令牌</button>
      </div>
    </div>
    <form v-else-if="!locked" autocomplete="off" @submit.prevent="createToken">
      <div class="fields">
        <label>令牌名称
          <input ref="nameField" v-model="name" type="text" placeholder="论文校对助手" maxlength="60" required :disabled="busy" />
        </label>
        <label>有效期（天）
          <input v-model.number="days" type="number" min="1" max="90" step="1" required :disabled="busy" />
        </label>
      </div>
      <p class="muted">有效期为 1 至 90 天。令牌默认只读，可按需添加权限。</p>
      <div class="scopes">
        <label><input v-model="propose" type="checkbox" :disabled="busy" />提交待审提案</label>
        <label><input v-model="compile" type="checkbox" :disabled="busy" />编译已保存的项目</label>
      </div>
      <div class="actions"><button type="submit" class="primary" :disabled="busy || !valid">创建令牌</button></div>
    </form>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <div v-if="tokens?.length" class="existing">
      <h3>已有令牌（{{ tokens.length }}）</h3>
      <ul>
        <li v-for="entry in tokens" :key="entry.id">
          <div>
            <strong>{{ entry.name }}</strong>
            <p>{{ entry.scopes.length === 1 ? '只读' : entry.scopes.map(s => scopeLabels[s] || s).join(' · ') }}</p>
            <p class="muted dates">
              <time :datetime="entry.createdAt">{{ dateFormat.format(new Date(entry.createdAt)) }} 创建</time>
              <time :datetime="entry.expiresAt">{{ dateFormat.format(new Date(entry.expiresAt)) }} 到期</time>
            </p>
          </div>
          <button type="button" class="ghost danger" :aria-label="`撤销令牌 ${entry.name}`" :disabled="busy" @click="revokeToken(entry)">撤销</button>
        </li>
      </ul>
    </div>
    <p v-else-if="tokens" class="existing muted">暂无令牌</p>
  </section>
</template>

<style scoped>
.agent-tokens, form, .issued { display: grid; gap: 12px; min-width: 0; }
.agent-tokens { padding-bottom: 18px; font-size: 13px; color: var(--fg); line-height: 1.6; }
p, h3, ul { margin: 0; }
.muted, li p { font-size: 12px; }
a { color: var(--accent); }
.fields { display: grid; grid-template-columns: minmax(0, 1fr) 120px; gap: 12px; }
.fields label { display: grid; gap: 6px; min-width: 0; font-weight: 550; }
.fields input, .issued textarea { width: 100%; min-width: 0; }
.scopes, .scopes label, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 18px; }
.scopes label { gap: 6px; cursor: pointer; }
.scopes input { margin: 0; width: 15px; height: 15px; accent-color: var(--accent); }
.actions { justify-content: flex-end; gap: 8px; }
.issued { padding: 14px; border-radius: var(--radius-md); background: var(--accent-soft); }
.issued code, .issued textarea[readonly] { font-family: var(--mono); font-size: 12px; }
.issued textarea { resize: vertical; }
.error { color: var(--danger); }
.existing { padding-top: 14px; border-top: 1px solid var(--border); min-width: 0; }
h3 { font-size: 13px; margin-bottom: 6px; }
ul { max-height: min(32dvh, 260px); overflow-y: auto; list-style: none; padding: 0; }
li { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 4px; }
li + li { border-top: 1px solid var(--border); }
li button { flex: none; }
.dates { display: flex; flex-wrap: wrap; column-gap: 12px; }
@media (max-width: 460px) {
  .fields { grid-template-columns: 1fr; }
  .scopes { align-items: flex-start; flex-direction: column; }
  .issued textarea { min-height: 5em; }
}
</style>
