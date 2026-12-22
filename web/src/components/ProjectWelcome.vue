<template>
  <div class="project-welcome">
    <svg viewBox="0 0 152 108" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <defs>
        <linearGradient id="project-pocket" x1="0" y1="0" x2=".15" y2="1">
          <stop stop-color="var(--surface-raised)" stop-opacity=".94" />
          <stop offset="1" stop-color="var(--accent)" stop-opacity=".13" />
        </linearGradient>
        <linearGradient id="project-cover" x1="0" y1="0" x2=".85" y2="1">
          <stop stop-color="var(--accent)" stop-opacity=".13" />
          <stop offset="1" stop-color="var(--accent)" stop-opacity=".34" />
        </linearGradient>
        <radialGradient id="project-ground">
          <stop stop-color="var(--accent)" stop-opacity=".23" />
          <stop offset="1" stop-color="var(--accent)" stop-opacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="73" cy="94" rx="68" ry="8" fill="url(#project-ground)" />
      <g stroke="currentColor" stroke-width="1.5">
        <path fill="url(#project-cover)" d="M20 85V34a6 6 0 0 1 6-6h23c5 0 8 8 13 8h53a6 6 0 0 1 6 6v42a7 7 0 0 1-7 7H26a6 6 0 0 1-6-6Z" />
        <g transform="rotate(-9 61 49)">
          <rect x="35" y="21" width="54" height="57" rx="4" fill="var(--bg2)" />
          <path d="M43 30h18m-18 7h29m-29 6h17" opacity=".42" />
        </g>
        <g transform="rotate(6 85 46)">
          <path d="M56 73V16a4 4 0 0 1 4-4h37l14 14v47Z" fill="var(--surface-raised)" />
          <path d="M97 12v10a4 4 0 0 0 4 4h10" fill="var(--accent-soft)" />
          <path d="M65 25h20" stroke-width="2.5" />
          <path d="M65 34h36m-36 6h30m-30 6h14" opacity=".48" />
        </g>
        <path d="m20 86 9-28a7 7 0 0 1 7-5h83a5 5 0 0 1 5 7l-9 26a8 8 0 0 1-7 5H26a6 6 0 0 1-6-5Z" fill="var(--bg2)" />
        <path d="m20 86 9-28a7 7 0 0 1 7-5h83a5 5 0 0 1 5 7l-9 26a8 8 0 0 1-7 5H26a6 6 0 0 1-6-5Z" fill="url(#project-pocket)" />
        <path d="M33 59c.5-1.3 1.5-2 3-2h82" stroke="var(--desk-rim)" />
        <path d="M39 65h15" stroke-width="2.3" opacity=".6" />
      </g>
      <g transform="rotate(36 122 67)" stroke="var(--accent-warm)" stroke-width="1.5">
        <rect x="118" y="37" width="9" height="52" rx="4.5" fill="var(--bg2)" />
        <path d="M118 45h9v37h-9Z" fill="var(--accent-warm)" fill-opacity=".35" />
        <path d="M118 82h9l-4.5 13Z" fill="var(--surface-raised)" />
        <path d="M122.5 89v6m-4.5-17h9" />
      </g>
    </svg>
    <strong>还没有项目</strong>
    <span>点击「新建项目」创建空白文稿，或导入已有的 ZIP 项目。</span>
  </div>
</template>

<style scoped>
.project-welcome { display: grid; justify-items: center; gap: 5px; color: var(--fg-dim); }
.project-welcome svg { width: 128px; max-width: 100%; margin-bottom: 10px; color: var(--accent); }
.project-welcome strong { color: var(--fg); font-size: 16px; font-weight: 600; }
.project-welcome span { font-size: 12px; }
</style>
