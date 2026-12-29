import { build } from '../web/node_modules/esbuild/lib/main.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const folder = path.resolve(process.argv[2] || '.build/server');
const src = path.join(folder, 'src');
const sdk = path.join(folder, 'node_modules/@mariozechner/pi-coding-agent/dist');

// Import only the compaction helpers. The SDK root also imports its interactive
// terminal application. A single desktop entry avoids thousands of cold reads.
await build({
  entryPoints: [path.join(src, 'index.js')], outdir: src, splitting: true,
  entryNames: 'desktop', chunkNames: 'sdk-[hash]', outExtension: { '.js': '.mjs' },
  platform: 'node', format: 'esm', target: 'node24', bundle: true,
  external: ['better-sqlite3', '@modelcontextprotocol/sdk/*', '@mistralai/mistralai', '@google/genai', '@aws-sdk/*', '@azure/*'],
  banner: { js: "import {createRequire as nodeRequire} from 'node:module'; const require = nodeRequire(import.meta.url);" },
  legalComments: 'inline', logLevel: 'warning',
  plugins: [{
    name: 'desktop-files',
    setup(builder) {
      // Keep the stdio executable separate from the desktop entry. Its
      // import.meta.main check must run in the plugin's own module.
      builder.onResolve({ filter: /\/mcp\/corelatex-mcp\.mjs$/ }, () => ({
        path: '../mcp/corelatex-mcp.mjs', external: true,
      }));
      builder.onResolve({ filter: /^@mariozechner\/pi-coding-agent$/ }, () => ({ path: 'compaction', namespace: 'pi' }));
      builder.onLoad({ filter: /.*/, namespace: 'pi' }, () => ({
        resolveDir: sdk, contents: [
          "export { DEFAULT_COMPACTION_SETTINGS, findCutPoint, shouldCompact } from './core/compaction/compaction.js';",
          "export { serializeConversation } from './core/compaction/utils.js';",
          "export { convertToLlm } from './core/messages.js';",
        ].join('\n'),
      }));
      builder.onLoad({ filter: /[\\/]src[\\/].*\.js$/ }, ({path: filename}) => {
        const relative = path.relative(src, filename).split(path.sep).join('/');
        if (relative.startsWith('../') || relative === 'index.js') return;
        const text = readFileSync(filename, 'utf8');
        if (text.includes('import.meta.url')) return {
          contents: text.replaceAll('import.meta.url', 'new URL(' + JSON.stringify(relative) + ', import.meta.url).href'),
        };
      });
    },
  }],
});
