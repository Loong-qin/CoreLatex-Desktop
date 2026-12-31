import { fileReviewKind } from './fileReview.js';

// Both the coordinator and desktop clients must distinguish proposed project
// edits from effective workspace operations when reporting progress.
export function createFileEvidence() {
  return { readPaths: new Set(), workspacePaths: new Set(), workspaceDeletionPaths: new Set(),
    workspaceCompiledPaths: new Map(), workspaceBuildLog: null };
}

export function recordWorkspaceChange(state, result) {
  if (result?.scope !== 'workspace' || result.changed !== true || result.applied !== true) return;
  const { path } = result;
  state.workspaceCompiledPaths.clear();
  if (result.operation === 'delete') {
    state.workspacePaths.delete(path);
    state.workspaceDeletionPaths.add(path);
    state.readPaths.delete(path);
    state.workspaceBuildLog = null;
  } else {
    state.workspacePaths.add(path);
    state.workspaceDeletionPaths.delete(path);
  }
}

export function currentReadPaths(state, ctx) {
  return ctx.workspaceReadVersions?.size
    ? new Set([...state.readPaths, ...ctx.workspaceReadVersions.keys()])
    : state.readPaths;
}

export function fileEvidence(state, ctx) {
  const pendingDeletionPaths = [], pendingAssetPaths = [];
  for (const file of ctx.changesetBuffer) {
    if (file.before === file.after) continue;
    const review = fileReviewKind(file);
    if (review === 'delete') pendingDeletionPaths.push(file.path);
    else if (review) pendingAssetPaths.push(file.path);
  }
  return { pendingDeletionPaths, pendingAssetPaths, readPaths: currentReadPaths(state, ctx),
    workspacePaths: state.workspacePaths, workspaceDeletionPaths: state.workspaceDeletionPaths,
    workspaceCompiledPaths: state.workspaceCompiledPaths, workspaceBuildLog: state.workspaceBuildLog };
}
