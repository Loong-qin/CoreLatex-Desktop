<script>
// Shared stroke grid for controls, file types and typesetting tools.
const page = 'M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8l-5-5Zm0 0v5h5';
const paths = {
  file: page,
  tex: page + ' M8.5 13v-1.5h7V13M12 11.5V18m-1.5 0h3',
  text: page + ' M8.5 12h7m-7 3h7m-7 3h4',
  folder: 'M3 7V5.5A1.5 1.5 0 0 1 4.5 4H10l2 2h7.5A1.5 1.5 0 0 1 21 7.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5V7Zm0 2h18',
  files: 'M8 4.5A1.5 1.5 0 0 1 9.5 3h9A1.5 1.5 0 0 1 20 4.5v11a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 8 15.5z M4 7v12.5A1.5 1.5 0 0 0 5.5 21H16M11.5 8h5m-5 3h3',
  image: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 17l5-5 4 4 4.5-5 4.5 5M14 18l-2-2M10.5 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  code: 'M7.5 7 2.5 12l5 5m9-10 5 5-5 5M14 4l-4 16',
  bold: 'M6.5 4.5H13a3.75 3.75 0 1 1 0 7.5H6.5z M6.5 12h8a3.75 3.75 0 1 1 0 7.5h-8z',
  italic: 'M10 4h9M5 20h9M15 4 9 20',
  underline: 'M6.5 4v7a5.5 5.5 0 0 0 11 0V4M5 20h14',
  heading: 'M4 5v14M14 5v14M4 12h10m3.5 1 2.5-2v8',
  subheading: 'M3 5v14M12 5v14M3 12h9m4 .5a2.5 2.5 0 0 1 5 0c0 2.5-5 4-5 6.5h5',
  formula: 'M3 12h8M4 20c1 1 3 .5 3.5-2l2-12c.5-2.5 2-3.5 4-2.5M13 10l6 8m1-8-8 8',
  equation: 'M6 4H3v16h3M18 4h3v16h-3M8 10h8M8 14h8',
  check: 'm4 12 5 5L20 6',
  close: 'M5.5 5.5l13 13m0-13-13 13',
  left: 'm15 5-7 7 7 7',
  right: 'm9 5 7 7-7 7',
  down: 'm5 9 7 7 7-7',
  plus: 'M5 12h14M12 5v14',
  minus: 'M5 12h14',
  external: 'M6 18 18 6m-10 0h10v10',
  forward: 'M3 12h18m-6-6 6 6-6 6',
  more: 'M6 12a.85.85 0 1 1-1.7 0 .85.85 0 1 1 1.7 0m6.85 0a.85.85 0 1 1-1.7 0 .85.85 0 1 1 1.7 0m6.85 0a.85.85 0 1 1-1.7 0 .85.85 0 1 1 1.7 0',
  refresh: 'M20 10a8.2 8.2 0 1 0-.6 6M20 4v6h-6',
  play: 'M6.5 4.5 19 12 6.5 19.5Z',
  loading: 'M12 3a9 9 0 0 1 9 9',
  success: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-13 0 3 3 5-6',
  failure: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9l6 6m0-6-6 6',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  pin: 'm14 3 7 7-2.5.5-4.5 4.5-.5 4-8.5-8.5 4-.5 4.5-4.5L14 3Zm-5 12-6 6',
  edit: 'm15 5 1.5-1.5a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L19 9m-4-4 4 4L8 20l-5 1 1-5Z',
  trash: 'M3 6h18m-5 0V4a1 1 0 0 0-1-1H9a1 1 0 0 0-1 1v2m-2.5 0 .8 13a2 2 0 0 0 2 2h7.4a2 2 0 0 0 2-2l.8-13M10 10v7m4-7v7',
  paperclip: 'm20 11-8.5 8.5a5.3 5.3 0 1 1-7.5-7.5l9-9a3.6 3.6 0 0 1 5 5l-9 9a1.8 1.8 0 0 1-2.5-2.5l8-8',
  bookmark: 'M6 5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16l-6-4-6 4V5Z',
  branch: 'M6 5v9a2 2 0 0 0 2 2h10',
};
</script>

<script setup>
defineProps({ name: { type: String, required: true } });
</script>

<template>
  <svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="name === 'bold' ? 3 : 1.8"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <circle v-if="name === 'loading'" cx="12" cy="12" r="9" stroke-width="3" opacity=".28" />
    <path :d="paths[name]" :class="{ 'ui-spinner': name === 'loading' }" :fill="name === 'play' ? 'currentColor' : 'none'" />
  </svg>
</template>

<style scoped>
.ui-icon { display: inline-block; width: 1.12em; height: 1.12em; flex: none; vertical-align: -.18em; pointer-events: none; }
.ui-spinner { stroke-width: 3; transform-origin: 12px 12px; transform-box: view-box; }
@media (prefers-reduced-motion: no-preference) {
  .ui-spinner { animation: ui-spin .8s linear infinite; }
}
@keyframes ui-spin { to { transform: rotate(1turn); } }
</style>
