<script setup>
import { computed, ref } from 'vue';
import { useEditorStore } from '../../stores/editor.js';
import { requiresManualReview } from '../../lib/changesetUtils.js';
import { mcpResultLabels } from '../../lib/desktopMcpProject.js';
import { submitAgentInput } from '../../lib/agentRunInputs.js';
import AgentAnswer from './AgentAnswer.vue';
import AgentQuestionCard from './AgentQuestionCard.vue';
import AgentTimeline from './AgentTimeline.vue';

const props = defineProps({
  activities: { type: Array, required: true },
  recentTasks: { type: Array, required: true },
  disabled: Boolean,
});
const answers = defineModel('answers', { type: Object, required: true });
const emit = defineEmits(['action', 'review', 'navigate']);
const store = useEditorStore();
const stopping = ref('');
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const taskKind = task => [task.scope === 'follow' ? '自动跟随' : '仅此项目',
  task.intent === 'read' ? '只读' : task.intent === 'repair' ? '修复' : ''].filter(Boolean).join(' · ');
const files = computed(() => {
  const paths = new Set();
  function walk(nodes) {
    for (const node of nodes || []) {
      if (node.type === 'dir') walk(node.children);
      else if (node.path && !node.path.startsWith('_workspace/')) paths.add(node.path);
    }
  }
  walk(store.tree);
  return paths;
});
// Only real project files are navigation targets. A newly staged file
// has no editable disk path and must be opened through its review.
function navigate({ path }) {
  if (files.value.has(path)) emit('navigate', path);
}
function taskRows({ summary, tool, prompt }) {
  const rows = [];
  if (summary) rows.push({ kind: 'activity', source: 'model', text: summary });
  if (tool && !(prompt && tool.name === 'ask_user')) {
    const { name, title, path, status } = tool;
    const fields = path ? [{ label: files.value.has(path) ? '文件' : '路径', value: path }] : [];
    rows.push({
      kind: 'tool', name, key: name + '/' + (path || ''), label: title, summary: tool.summary,
      state: { running: 'running', failed: 'error', succeeded: 'ok' }[status],
      display: { version: 1, title, summary: tool.summary, fields }, hasBody: true,
    });
  }
  return rows;
}
const tasks = computed(() => [...props.activities]
  .sort((a, b) => Number(!!b.prompt) - Number(!!a.prompt))
  .map(task => ({ task, rows: taskRows(task) })));
function pendingTaskFiles(task) {
  if (task.state !== 'review_ready') return [];
  const files = id => store.pendingChangesets.find(cs => cs.id === id && cs.status === 'pending' && requiresManualReview(cs))
    ?.files?.filter(file => file.status === 'pending') || [];
  // A round can revise files from several previous proposals and add new ones.
  if (!Array.isArray(task.proposalFiles)) return files(task.proposalId);
  return task.proposalFiles.flatMap(({ id, path }) => files(id).filter(file => file.filePath === path));
}
const results = computed(() => props.recentTasks.map(task => ({
  ...task, time: Number.isFinite(task.endedAt) ? dateFormat.format(task.endedAt) : '',
  pending: pendingTaskFiles(task),
})));

function answer(task, value = answers.value[task.prompt.questionId]) {
  if (!props.disabled && value?.trim()) emit('action', task, 'answer', value);
}
function cancel(task) {
  stopping.value = '';
  emit('action', task, 'cancel');
}
</script>

<template>
  <p v-if="!tasks.length && !results.length" role="status">当前项目没有进行中的 MCP 任务。</p>
  <p v-if="store.readOnly && tasks.length">当前项目只读，无法回答或停止任务。</p>
  <section v-for="{ task, rows } in tasks" :key="task.taskId" class="mcp-task" aria-label="MCP 任务">
    <div class="task-meta">
      <strong :class="{ waiting: task.prompt }">{{ task.prompt ? '等待回答' : '执行中' }}</strong>
      <span>{{ taskKind(task) }}</span>
      <span v-if="task.pendingFiles">已暂存 {{ task.pendingFiles }} 个文件</span>
      <el-button v-if="task.canCancel === true && stopping !== task.taskId" text size="small" :disabled="disabled"
        @click="stopping = task.taskId">停止任务</el-button>
    </div>
    <p v-if="task.goal" class="goal">{{ task.goal }}</p>
    <div v-if="task.canCancel === true && stopping === task.taskId" class="stop" role="alert">
      <p>停止后将丢弃这项任务未提交的草稿。已生效的工作区改动、项目记忆和已安装的依赖会保留。</p>
      <el-button size="small" @click="stopping = ''">继续任务</el-button>
      <el-button size="small" type="danger" :disabled="disabled" @click="cancel(task)">确认停止</el-button>
    </div>
    <AgentTimeline v-if="rows.length" :rows="rows" compact @navigate="navigate" />
    <form v-if="task.prompt" :key="task.prompt.questionId" @submit.prevent="answer(task)">
      <AgentQuestionCard :question="task.prompt" :disabled="disabled" @answer="answer(task, $event)" />
      <div class="reply">
        <textarea v-model="answers[task.prompt.questionId]" rows="2" aria-label="回答 MCP 提问"
          placeholder="输入你的回答…" maxlength="8000" :disabled="disabled" autocomplete="off"
          @keydown="submitAgentInput($event, () => answer(task))" />
        <el-button native-type="submit" type="primary" :disabled="disabled || !answers[task.prompt.questionId]?.trim()">回答</el-button>
      </div>
    </form>
  </section>
  <section v-if="results.length" aria-label="最近的 MCP 任务">
    <strong>最近任务</strong>
    <details v-for="(task, i) in results" :key="task.taskId" class="mcp-result" :open="!tasks.length && i === 0">
      <summary>
        <strong>{{ mcpResultLabels[task.state] || '已结束' }}</strong>
        <span :title="task.goal">{{ task.goal || taskKind(task) }}</span>
        <time>{{ task.time }}</time>
      </summary>
      <p v-if="task.goal">{{ taskKind(task) }} · {{ task.goal }}</p>
      <AgentAnswer v-if="task.summary" :text="task.summary" />
      <button v-for="file in task.pending" :key="file.filePath" type="button" class="review-link"
        :disabled="disabled || store.editingLocked || !!store.reviewBusy" @click="emit('review', file.filePath)">
        审阅 {{ file.filePath }}
      </button>
    </details>
  </section>
</template>

<style scoped>
.mcp-task, .mcp-result { min-width: 0; overflow-wrap: anywhere; }
.mcp-task { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.mcp-task + .mcp-task { border-top: 1px solid var(--border); padding-top: 12px; }
.task-meta, .reply { display: flex; align-items: center; gap: 8px; }
.task-meta { flex-wrap: wrap; color: var(--fg-dim); font-size: 12px; }
.task-meta strong { color: var(--accent); }
.task-meta strong.waiting { color: var(--warn); }
.task-meta .el-button { margin-left: auto; }
p { color: var(--fg-dim); margin: 0; }
.goal, .mcp-result p { max-height: 7em; overflow: auto; white-space: pre-wrap; }
.goal { color: var(--fg); font-weight: 550; }
.stop { padding: 10px; border: 1px solid var(--warn); border-radius: 8px; }
.stop p { margin-bottom: 8px; color: var(--fg); }
.mcp-task .question-card { margin-inline: 0; }
.reply textarea { flex: 1; min-width: 0; padding: 7px 9px; font: inherit; color: var(--fg); background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; resize: vertical; }
.reply textarea:focus-visible { outline: 1px solid var(--accent); }
.mcp-result { padding: 9px 0; border-bottom: 1px solid var(--border); }
.mcp-result p { margin-block: 6px; font-size: 12px; }
summary { display: flex; gap: 8px; align-items: center; cursor: pointer; list-style: none; font-size: 12px; }
summary strong { color: var(--accent); }
summary::before { content: ''; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1px 1px 0; transform: rotate(-45deg); flex: none; }
details[open] summary::before { transform: rotate(45deg); }
summary span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
time { color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.review-link { display: block; max-width: 100%; text-align: left; padding: 4px 0; background: none; border: 0; color: var(--accent); font: inherit; overflow-wrap: anywhere; }
.review-link:hover { text-decoration: underline; }
</style>
