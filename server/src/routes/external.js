import express from 'express';
import { fileURLToPath } from 'node:url';
import { asyncHandler, HttpError, sendCancellableJson } from '../util.js';
import { projectDir } from '../config.js';
import { buildProjectTreeWithoutWorkspace } from '../services/fileListings.js';
import { compileSavedProject } from '../services/compile.js';
import { findBuild } from '../services/buildArtifacts.js';
import { proposalStatus, readExternalFile, submitProposal } from '../services/externalProposals.js';
import { authenticateAgent } from './agentTokens.js';

const router = express.Router();
const compiling = new Set();
const json = express.json({ limit: '4mb' });
const authorize = scope => (req, _res, next) => {
  req.agent = authenticateAgent(req.headers.authorization, scope);
  next();
};

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});

// Same standalone file for every installation. Never embed a URL or token.
router.get('/cli', (_req, res) => {
  res.download(fileURLToPath(new URL('../../../scripts/corelatex.mjs', import.meta.url)), 'corelatex.mjs');
});

router.get('/project', authorize('read'), (req, res) => {
  const { project, info } = req.agent;
  res.json({
    project: {
      publicId: project.public_id, name: project.name, mainFile: project.main_file,
      compileEngine: project.compile_engine, texVersion: project.tex_version || 'system',
      editorPath: '/project/' + project.public_id,
    },
    scopes: info.scopes, expiresAt: info.expiresAt,
  });
});

router.get('/tree', authorize('read'), asyncHandler(async (req, res) => {
  const report = {};
  await sendCancellableJson(res, async signal => ({
    tree: await buildProjectTreeWithoutWorkspace(projectDir(req.agent.project.id), { signal, report }), ...report,
  }));
}));

router.get('/file', authorize('read'), (req, res) => {
  try { decodeURIComponent(req.originalUrl); }
  catch { throw new HttpError(400, '非法文件路径'); }
  res.json(readExternalFile(req.agent.project, req.query.path));
});

router.post('/proposals', json, authorize('propose'), (req, res) => {
  const result = submitProposal(req.agent, req.body?.files);
  res.status(result.duplicate ? 200 : 201).json(result);
});

router.get('/proposals/:id', authorize('propose'), (req, res) => {
  res.json({ proposal: proposalStatus(req.agent, req.params.id) });
});

// Never pass agent-provided TeX, staging paths, compiler flags or runtime
// settings to the compiler. Only the saved project can be built.
router.post('/compile', json, authorize('compile'), asyncHandler(async (req, res) => {
  if (Object.keys(req.body || {}).length) throw new HttpError(400, '仅可按项目设置编译已保存的文件');
  const { project, user } = req.agent;
  if (compiling.has(project.id)) throw new HttpError(409, '此项目已有外部编译请求，请稍后再试');
  compiling.add(project.id);
  try {
    const result = await compileSavedProject({ project, user, beforeCompile: () => {
      // A web compile may have held the queue past a revocation or expiry.
      const current = authenticateAgent(req.headers.authorization, 'compile');
      Object.assign(project, current.project);
    } });
    const { jobId, status, durationMs, errors, warnings, pdfJobId, texVersion } = result;
    res.json({ jobId, status, durationMs, errors, warnings, pdfJobId, texVersion });
  } finally {
    compiling.delete(project.id);
  }
}));

router.get('/pdf', authorize('read'), (req, res) => {
  const { pdf } = findBuild(req.agent.project, req.query.jobId);
  res.type('application/pdf').attachment('document.pdf').sendFile(pdf);
});

router.use((_req, _res, next) => next(new HttpError(404, '外部智能体接口不存在')));

export default router;
