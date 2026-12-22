<script setup>
import { computed, onMounted } from 'vue';
import { CircleCheck, Warning, Refresh, Document, Reading, Aim, Monitor, Picture, Lock } from '@element-plus/icons-vue';
import { useDesktopTexStore } from '../stores/desktopTex.js';
import DesktopTexVersions from './DesktopTexVersions.vue';
import DesktopPackages from './DesktopPackages.vue';

const tex = useDesktopTexStore();
const services = computed(() => {
  const env = tex.desktop;
  if (!env) return [];
  const isolation = env.isolation === true;
  return [
    { name: 'Windows AppContainer 启动组件', icon: Lock, ready: isolation,
      detail: isolation ? '脚本和 TeX 编译都需要隔离环境。无法建立隔离时，任务将停止。'
        : '缺少隔离启动组件，无法运行脚本或编译。请修复安装后重新检测。' },
    ...(!tex.versions.length ? [{ name: 'TeX Live', icon: Document, ready: !!env.engines.length,
      detail: env.engines.join(' · ') || '未找到编译引擎，请修复安装后重新检测。' }] : []),
    { name: 'BibTeX', icon: Reading, ready: env.bibtex, detail: '处理文献引用与参考文献列表' },
    { name: 'SyncTeX', icon: Aim, ready: env.synctex, detail: '在源码和 PDF 之间双向定位' },
    { name: 'Poppler', icon: Picture, ready: env.poppler, detail: '生成 PDF 插图与页面预览' },
    { name: 'Python', icon: Monitor, ready: env.python, detail: '在项目设置中管理 Python 依赖，在智能体设置中允许脚本运行。' },
  ];
});

onMounted(tex.load);
</script>

<template>
  <section class="desktop-runtime" aria-labelledby="runtime-heading" :aria-busy="tex.loading">
    <header>
      <div>
        <h2 id="runtime-heading">本地运行环境</h2>
        <p>在编辑器顶栏或项目设置中切换编译器和 TeX Live 版本。安装新版本后，原有项目的选择保持不变。</p>
      </div>
      <el-button :icon="Refresh" :loading="tex.loading" :disabled="!!tex.removing" @click="tex.load">重新检测</el-button>
    </header>
    <p v-if="tex.error" role="alert">{{ tex.error }}</p>
    <p v-else-if="tex.loading && !tex.desktop" role="status">正在检测本地组件…</p>
    <section v-if="tex.versions.length" aria-label="TeX Live 版本">
      <h3>TeX Live 版本</h3>
      <p v-if="tex.desktop?.installRoot" class="check-note">下载版本安装目录 <code>{{ tex.desktop.installRoot }}</code></p>
      <DesktopTexVersions manage />
    </section>
    <DesktopPackages v-if="tex.desktop" :versions="tex.versions" />
    <h3 v-if="tex.desktop">本地组件</h3>
    <p v-if="tex.desktop" class="check-note">这里只检查组件文件。编译结果请查看项目日志。</p>
    <div v-for="item in services" :key="item.name" class="runtime-row">
      <el-icon class="component-icon"><component :is="item.icon" /></el-icon>
      <div><strong>{{ item.name }}</strong><p>{{ item.detail }}</p></div>
      <span :class="{ missing: !item.ready }">
        <el-icon><CircleCheck v-if="item.ready" /><Warning v-else /></el-icon>
        {{ item.ready ? '已检测到' : '未检测到' }}
      </span>
    </div>
  </section>
</template>

<style scoped>
header, .runtime-row { display: flex; align-items: center; gap: 16px; padding: 18px 0; }
header { padding-top: 0; justify-content: space-between; }
h2 { font-size: 17px; margin: 0; font-weight: 600; }
h3 { font-size: 14px; margin: 18px 0 0; }
.check-note { margin-bottom: 12px; }
code { user-select: text; margin-left: 5px; color: var(--fg); }
p { color: var(--fg-dim); font-size: 12px; line-height: 1.7; margin: 5px 0 0; overflow-wrap: anywhere; }
.runtime-row { border-top: 1px solid var(--border); font-size: 13px; }
.component-icon { flex: none; padding: 10px; width: 38px; height: 38px; border-radius: 10px; font-size: 18px; color: var(--accent); background: var(--accent-soft); }
.runtime-row > span { margin-left: auto; color: var(--accent); display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; font-size: 12px; }
.runtime-row > .missing, [role="alert"] { color: var(--danger); }
@media (max-width: 800px) {
  header, .runtime-row { gap: 10px; flex-wrap: wrap; }
  .runtime-row > div { flex: 1 1 160px; min-width: 0; }
}
</style>
