import { Router } from 'express';
import { requireAdmin } from '../auth.js';
import { asyncHandler } from '../util.js';
import { listTexRuntimes, configureTexRuntime } from '../services/texRuntimes.js';
import { DESKTOP } from '../config.js';
import { systemYear } from '../services/desktopTexCatalog.js';
import { downloadState, startDownload, removeDesktopTex } from '../services/desktopTexInstall.js';
import { packageStatus, installPackages, removePackage } from '../services/desktopTexManage.js';
import { requireProjectAccess } from '../access.js';
import { listPythonPackages, installPythonPackages, removePythonPackage } from '../services/desktopPythonPackages.js';
const router = Router();
router.get('/tex/runtimes', asyncHandler(async (_req,res) => res.json(listTexRuntimes())));
if (DESKTOP) {
  // 2025 keeps the historic project key and its existing package tree.
  const version = req => req.params.version === systemYear ? 'system' : req.params.version;
  const base = '/tex/runtimes/:version';
  router.get(base + '/download', asyncHandler(async (req,res) => res.json(downloadState(version(req)))));
  router.post(base + '/download', asyncHandler(async (req,res) => res.status(202).json(startDownload(version(req)))));
  router.delete(base, asyncHandler(async (req,res) => res.json(await removeDesktopTex(version(req)))));
  router.get(base + '/packages', asyncHandler(async (req,res) => res.json(await packageStatus(version(req), req.query.q))));
  router.post(base + '/packages', asyncHandler(async (req,res) =>
    res.status(202).json(await installPackages(version(req), req.body?.names, {}, true))));
  router.delete(base + '/packages/:name', asyncHandler(async (req,res) =>
    res.json(await removePackage(version(req), req.params.name))));
  const python = '/projects/:id/python/packages';
  const projectId = (req, write) => requireProjectAccess(req.user, req.params.id, { write }).project.id;
  router.get(python, asyncHandler(async (req,res) => res.json(await listPythonPackages(projectId(req, false)))));
  router.post(python, asyncHandler(async (req,res) => res.json(await installPythonPackages(projectId(req, true),
    req.body?.names, { beforeInstall: () => projectId(req, true) }))));
  router.delete(python + '/:name', asyncHandler(async (req,res) => res.json(await removePythonPackage(projectId(req, true),
    req.params.name, { beforeInstall: () => projectId(req, true) }))));
}
router.get('/admin/tex/runtimes', requireAdmin, asyncHandler(async (_req,res) => res.json(listTexRuntimes({admin:true}))));
router.patch('/admin/tex/runtimes/:version', requireAdmin, asyncHandler(async (req,res) => res.json(configureTexRuntime(req.params.version,req.body))));
export default router;
