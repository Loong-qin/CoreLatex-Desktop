import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const runtime = process.env.CORELATEX_RUNTIME_DIR || fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const tools = ['CoreLatex.Isolate.exe', 'tex/bin/windows/pdflatex.exe', 'poppler/Library/bin/pdftoppm.exe'];

test('a vision turn must see the rest of the current PDF before finishing a layout review', {
  skip: process.platform !== 'win32' || !tools.every(f => fs.existsSync(path.join(runtime, f))),
  timeout: 120_000,
}, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-layout-'));
  process.env.CORELATEX_DESKTOP = '1';
  process.env.CORELATEX_RUNTIME_DIR = runtime;
  process.env.CORELATEX_DATA_DIR = data;
  const { desktopSession } = await import('../src/desktop.js');
  const { getDb, resetDb } = await import('../src/db.js');
  const { projectDir } = await import('../src/config.js');
  const { runAgent } = await import('../src/services/agent/agentLoop.js');
  const { user } = desktopSession();
  const db = getDb();
  t.after(() => { resetDb(); fs.rmSync(data, { recursive: true, force: true, maxRetries: 3 }); });
  db.prepare("INSERT INTO projects (name,owner_id,public_id,tex_version,compile_engine,main_file) VALUES ('Test',?,'layout','system','pdflatex','main.tex')").run(user.id);
  const project = db.prepare("SELECT * FROM projects WHERE public_id='layout'").get();
  db.prepare('INSERT INTO chats (user_id,project_id) VALUES (?,?)').run(user.id, project.id);
  const chat = db.prepare('SELECT * FROM chats WHERE project_id=?').get(project.id);
  const dir = projectDir(project.id);
  fs.mkdirSync(dir, { recursive: true });
  const pages = Array.from({ length: 10 }, (_, i) => 'Paper ' + (i + 1) + (i === 7 ? '' : '\\par\\rule{3cm}{14cm}'));
  fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n' + pages.join('\n\\newpage\n') + '\n\\end{document}');

  const requests = [];
  const llm = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    requests.push(messages);
    const args = requests.length === 1 ? { pagesPerSheet: 2 } : requests.length === 3 ? { overviewFrom: 7, pagesPerSheet: 4 } : null;
    const delta = args ? { tool_calls: [{ index: 0, id: 'call_' + requests.length, type: 'function',
      function: { name: 'compile_and_preview', arguments: JSON.stringify(args) } }] } : { content: '检查结束。' };
    const sse = part => 'data: ' + JSON.stringify({ choices: [{ index: 0, ...part }] }) + '\n\n';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(sse({ delta }) + sse({ delta: {}, finish_reason: args ? 'tool_calls' : 'stop' }) + 'data: [DONE]\n\n');
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const events = [];
  const result = await runAgent({ user, project, chat, messages: [{ role: 'user', content: '请编译检查全文排版，不修改文件。' }],
    modelConfig: { provider: 'openai', model: 'test', apiKey: 'fixture', vision: true,
      baseUrl: 'http://127.0.0.1:' + llm.address().port + '/v1', maxTokens: 1024, contextLength: 100000 },
    emit: e => events.push(e) });
  const images = messages => messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === 'image_url');
  assert.equal(result.status, 'completed', JSON.stringify(events.filter(e => e.type === 'tool' || e.type === 'activity')).slice(-3500));
  assert.equal(requests.length, 4, JSON.stringify(events.filter(e => e.type === 'tool' || e.type === 'activity')).slice(-3000));
  assert.equal(images(requests[1]).length, 3);
  assert.match(JSON.stringify(requests[2].filter(m => m.role === 'user')), /第 7 页起/);
  assert.equal(images(requests[3]).length, 1, 'old batches should not be sent again');
  assert.match(images(requests[3])[0].image_url.url, /^data:image\/png;base64,/);
  assert.match(JSON.stringify(requests[3].filter(m => m.role === 'tool')), /疑似大块留白页：8/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_artifacts WHERE chat_id=?').get(chat.id).n, 4);
});
