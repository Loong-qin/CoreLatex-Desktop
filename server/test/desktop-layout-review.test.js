import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const runtime = process.env.CORELATEX_RUNTIME_DIR || fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const tools = ['CoreLatex.Isolate.exe', 'tex/bin/windows/pdflatex.exe', 'poppler/Library/bin/pdftoppm.exe'];

const options = {
  skip: process.platform !== 'win32' || !tools.every(f => fs.existsSync(path.join(runtime, f))),
  timeout: 120_000,
};
const images = messages => messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === 'image_url');

let data;
before(() => {
  if (options.skip) return;
  data = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-layout-'));
  process.env.CORELATEX_DESKTOP = '1';
  process.env.CORELATEX_RUNTIME_DIR = runtime;
  process.env.CORELATEX_DATA_DIR = data;
});
after(async () => {
  if (!data) return;
  const { resetDb } = await import('../src/db.js');
  resetDb();
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 3 });
});

async function runTurn(t, { task, pages, replies }) {
  const { desktopSession } = await import('../src/desktop.js');
  const { getDb } = await import('../src/db.js');
  const { projectDir } = await import('../src/config.js');
  const { runAgent } = await import('../src/services/agent/agentLoop.js');
  const { user } = desktopSession();
  const db = getDb();
  const { lastInsertRowid } = db.prepare("INSERT INTO projects (name,owner_id,public_id,tex_version,compile_engine,main_file) VALUES ('Test',?,?,'system','pdflatex','main.tex')").run(user.id, randomUUID());
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(lastInsertRowid);
  db.prepare('INSERT INTO chats (user_id,project_id) VALUES (?,?)').run(user.id, project.id);
  const chat = db.prepare('SELECT * FROM chats WHERE project_id=?').get(project.id);
  const dir = projectDir(project.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n' + pages.join('\n\\newpage\n') + '\n\\end{document}');

  const requests = [];
  const llm = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    requests.push(messages);
    const reply = replies[requests.length - 1] ?? '检查结束。';
    const tool = Array.isArray(reply);
    const delta = tool ? { tool_calls: [{ index: 0, id: 'call_' + requests.length, type: 'function',
      function: { name: reply[0], arguments: JSON.stringify(reply[1]) } }] } : { content: reply };
    const sse = part => 'data: ' + JSON.stringify({ choices: [{ index: 0, ...part }] }) + '\n\n';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(sse({ delta }) + sse({ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }) + 'data: [DONE]\n\n');
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const events = [];
  const result = await runAgent({ user, project, chat, messages: [{ role: 'user', content: task }],
    modelConfig: { provider: 'openai', model: 'test', apiKey: 'fixture', vision: true,
      baseUrl: 'http://127.0.0.1:' + llm.address().port + '/v1', maxTokens: 1024, contextLength: 100000 },
    emit: e => events.push(e) });
  const trace = JSON.stringify(events.filter(e => e.type === 'tool' || e.type === 'activity')).slice(-3500);
  assert.equal(result.status, 'completed', trace);
  assert.equal(requests.length, replies.length, trace);
  const artifacts = db.prepare('SELECT COUNT(*) AS n FROM agent_artifacts WHERE chat_id=?').get(chat.id).n;
  return { requests, artifacts, dir };
}

test('a vision turn must see the rest of the current PDF before finishing a layout review', options, async t => {
  const { requests, artifacts } = await runTurn(t, {
    task: '请编译检查全文排版，不修改文件。',
    // Fill the control pages to the body bottom. A 14 cm rule leaves
    // nearly a quarter of the page empty in the default article layout.
    pages: Array.from({ length: 10 }, (_, i) => 'Paper ' + (i + 1) + (i === 7 ? '' : '\\par\\rule{3cm}{0.94\\textheight}')),
    replies: [
      ['compile_and_preview', { pagesPerSheet: 2 }], '检查结束。',
      ['compile_and_preview', { overviewFrom: 7, pagesPerSheet: 4 }], '检查结束。',
    ],
  });
  assert.equal(images(requests[1]).length, 3);
  const instructions = JSON.stringify(requests[0].filter(m => m.role === 'system'));
  assert.match(instructions, /两幅图和两段图题.*整页浮动图/);
  assert.match(instructions, /本任务已载入的暂存修改/);
  assert.match(instructions, /作者指定的整页图版/);
  assert.match(JSON.stringify(requests[1].filter(m => m.role === 'tool')), /图题不算.*相邻页/);
  assert.match(JSON.stringify(requests[2].filter(m => m.role === 'user')), /第 7 页起/);
  assert.equal(images(requests[3]).length, 1, 'old batches should not be sent again');
  assert.match(images(requests[3])[0].image_url.url, /^data:image\/png;base64,/);
  assert.match(JSON.stringify(requests[3].filter(m => m.role === 'tool')), /疑似大块留白页：8。/);
  assert.equal(artifacts, 4);
});

test('editing a table and previewing page 11 still requires the model to receive sheets for all 21 pages', options, async t => {
  const { requests, artifacts, dir } = await runTurn(t, {
    task: '请把第 11 页表格中 Sample B 的数值从 417 改为 983。',
    pages: Array.from({ length: 21 }, (_, i) => i === 10
      ? '\\begin{tabular}{lr}Sample A & 219 \\\\ Sample B & 417\\end{tabular}' : 'Paper ' + (i + 1)),
    replies: [
      ['read_file', { path: 'main.tex' }],
      ['edit_file', { path: 'main.tex', search: 'Sample B & 417', replace: 'Sample B & 983' }],
      ['compile_and_preview', { pages: '11' }],
      '已将 Sample B 的数值改为 983。',
      ['compile_and_preview', { overviewFrom: 1 }],
      '已将 Sample B 的数值改为 983，并检查了全部 21 页的拼图。',
    ],
  });
  assert.match(fs.readFileSync(path.join(dir, 'main.tex'), 'utf8'), /Sample B & 983/);
  assert.equal(images(requests[3]).length, 1);
  assert.match(images(requests[3])[0].image_url.url, /^data:image\/jpeg;base64,/);
  assert.match(JSON.stringify(requests[3].filter(m => m.role === 'tool')), /共 21 页.*第 11 页/s);
  assert.match(JSON.stringify(requests[3].filter(m => m.role === 'tool')), /实质解读段/);
  assert.match(JSON.stringify(requests[4].filter(m => m.role === 'user')), /overviewFrom:1\}/);
  const sheets = images(requests[5]).map(p => p.image_url.url).filter(url => url.startsWith('data:image/png;base64,'));
  assert.equal(new Set(sheets).size, 2);
  assert.match(JSON.stringify(requests[5].filter(m => m.role === 'tool')), /复用本轮相同输入版本.*第 1–16 页.*第 17–21 页/s);
  assert.equal(artifacts, 3);
});
