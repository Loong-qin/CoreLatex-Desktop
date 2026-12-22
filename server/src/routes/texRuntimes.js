import { Router } from 'express';
import { requireAdmin } from '../auth.js';
import { asyncHandler } from '../util.js';
import { listTexRuntimes, configureTexRuntime } from '../services/texRuntimes.js';
import { DESKTOP } from '../config.js';
import { downloadState, startDownload, removeDesktopTex } from '../services/desktopTexInstall.js';
import { packageStatus, installPackages, removePackage } from '../services/desktopTexManage.js';
import { requireProjectAccess } from '../access.js';
import { listPythonPackages, installPythonPackages, removePythonPackage } from '../services/desktopPythonPackages.js';
const router = Router();
router.get('/tex/runtimes', asyncHandler(async (_req,res) => res.json(listTexRuntimes())));
if (DESKTOP) {
  const base = '/tex/runtimes/:version';
  router.get(base + '/download', asyncHandler(async (req,res) => res.json(downloadState(req.params.version))));
  router.post(base + '/download', asyncHandler(async (req,res) => res.status(202).json(startDownload(req.params.version))));
  router.delete(base, asyncHandler(async (req,res) => res.json(await removeDesktopTex(req.params.version))));
  router.get(base + '/packages', asyncHandler(async (req,res) => res.json(await packageStatus(req.params.version, req.query.q))));
  router.post(base + '/packages', asyncHandler(async (req,res) =>
    res.status(202).json(await installPackages(req.params.version, req.body?.names, {}, true))));
  router.delete(base + '/packages/:name', asyncHandler(async (req,res) =>
    res.json(await removePackage(req.params.version, req.params.name))));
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
