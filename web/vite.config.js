import { defineConfig, loadEnv } from 'vite';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';

const apiTarget = process.env.API_TARGET || 'http://127.0.0.1:3333';

export default defineConfig(({ mode }) => {
  const desktop = loadEnv(mode, process.cwd(), 'VITE_').VITE_CORELATEX_DESKTOP === '1';
  const backend = desktop ? 'desktopFiles' : 'realtimeFiles';
  return {
    // Expose the build target to the blocking appearance script before Vue loads.
    define: { 'import.meta.env.CORELATEX_ROOT_CLASS': JSON.stringify(desktop ? 'desktop' : '') },
    // Never bundle Yjs or connect to its websocket in the local application.
    resolve: { alias: { '#editor-files': fileURLToPath(new URL(`./src/lib/${backend}.js`, import.meta.url)) } },
    plugins: [vue()],
    server: {
      port: 5173,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
        ...(!desktop && { '/collab': { target: apiTarget.replace(/^http/, 'ws'), ws: true } }),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks: {
            vue: ['vue', 'vue-router', 'pinia'],
            'element-plus': ['element-plus', '@element-plus/icons-vue'],
            codemirror: [
              'codemirror',
              '@codemirror/autocomplete',
              '@codemirror/commands',
              '@codemirror/language',
              '@codemirror/search',
              '@codemirror/state',
              '@codemirror/view',
            ],
            echarts: ['echarts'],
            pdfjs: ['pdfjs-dist'],
            ...(!desktop && { yjs: ['yjs', 'y-websocket', 'y-codemirror.next'] }),
          },
        },
      },
    },
  };
});
