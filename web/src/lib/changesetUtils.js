import { DESKTOP } from './platform.js';

export const fileReviewKind = file => file?.deletion ? 'delete' : file?.fileReview;
export const fileReviewLabel = kind => ({ add: '新增', replace: '替换', delete: '删除' })[kind] || '文件变更';
export const requiresManualReview = cs => !!(cs?.manualOnly || cs?.externalAgent);
export const isMcpProposal = cs => cs?.externalAgent === 'CoreLatex MCP' && !!cs.manualOnly;
export const canReviewMcp = g => DESKTOP && !!g?.mcpId && g.changesetIds.length === 1 && !g.binary && !g.fileReviews.length;

// A live preview follows all decisions, including a complete rejection.
// Without a preview, keep the existing automatic build when an MCP proposal
// finishes with at least one retained edit, even after a restart.
export function needsReviewCompile(compile, before, after, action) {
  if (compile.reviewPreview || compile.pdfReviewPreview || compile.status === 'running') return true;
  return before.some(cs => isMcpProposal(cs) && !after.some(next => next.id === cs.id) &&
    (action === 'accept' || cs.files.some(file => file.status === 'accepted' || file.partiallyAccepted)));
}

export function pendingMcpFile(cs, filePath) {
  return isMcpProposal(cs) && cs.status === 'pending' && cs.files?.some(f =>
    f.filePath === filePath && f.status === 'pending' && !f.binary && !fileReviewKind(f) && !changesetFileApplied(cs, f));
}

export function matchesProposal(item, diff) {
  return fileReviewKind(diff) === item.kind && (diff.proposalRevision ?? 0) === item.proposalRevision
    && (diff.applied == null || !!diff.applied === item.applied)
    && (diff.filePath == null || diff.filePath === item.filePath);
}

// 只比较实际待审项。确认窗口打开或读取快照期间不把新收到的提案并入本次决定。
export function reviewBatchKey(changesets) {
  return JSON.stringify(changesets.flatMap(cs => (cs.files || [])
    .filter(f => f.status === 'pending')
    .map(f => [cs.id, cs.proposalRevision ?? 0, f.filePath, fileReviewKind(f), f.applied ?? cs.applied])));
}

// 已安装的附件也按整文件快照验证，不能当成可编辑的正文差异。
export function changesetFileApplied(changeset, file) {
  if (fileReviewKind(file)) return false;
  return file?.applied == null ? changeset.applied !== false : !!file.applied;
}

function reviewEntry(cs, file) {
  const kind = fileReviewKind(file);
  return { id: cs.id, filePath: file.filePath, kind, proposalRevision: cs.proposalRevision ?? 0,
    ...(cs.externalAgent && { externalAgent: cs.externalAgent }),
    ...(isMcpProposal(cs) && { mcpId: cs.id }),
    applied: kind !== 'delete' && !!(file.applied ?? cs.applied), binary: !!file.binary,
    beforeBytes: file.beforeBytes, afterBytes: file.afterBytes };
}

export function pendingFileReview(changesets, id, filePath) {
  const cs = changesets.find(cs => String(cs.id) === String(id));
  const file = cs?.files?.find(file => fileReviewKind(file) && file.status === 'pending' && (!filePath || file.filePath === filePath));
  return file && reviewEntry(cs, file);
}

// 审阅列表和项目角标共用文件口径，同一文件多轮修改只算一个待审阅条目。
export function groupPendingChangesetFiles(changesets) {
  const map = new Map();
  for (const cs of changesets || []) {
    for (const f of cs.files || []) {
      if (f.status !== 'pending') continue;
      const g = map.get(f.filePath) || {
        filePath: f.filePath,
        adds: 0,
        dels: 0,
        changesetIds: [],
        appliedIds: [],
        proposalIds: [],
        fileReviews: [],
        applied: false,
        binary: false,
      };
      if (cs.externalAgent) {
        g.externalAgents ||= [];
        if (!g.externalAgents.includes(cs.externalAgent)) g.externalAgents.push(cs.externalAgent);
      }
      if (fileReviewKind(f)) {
        const entry = reviewEntry(cs, f);
        if (entry.mcpId) g.mcpId = entry.mcpId;
        g.fileReviews.push(entry);
        map.set(f.filePath, g);
        continue;
      }
      if (!g.changesetIds.length) g.beforeBytes = f.beforeBytes;
      g.binary = g.binary || !!f.binary;
      if (f.afterBytes != null) g.afterBytes = f.afterBytes;
      g.adds += f.adds ?? 0;
      g.dels += f.dels ?? 0;
      g.changesetIds.push(cs.id);
      const applied = changesetFileApplied(cs, f);
      if (!applied && requiresManualReview(cs)) g.manualOnly = true;
      if (!applied && !f.binary && isMcpProposal(cs)) {
        g.mcpId = cs.id;
        g.partiallyAccepted = !!f.partiallyAccepted;
      }
      g.applied = applied && !g.proposalIds.length;
      (applied ? g.appliedIds : g.proposalIds).push(cs.id);
      map.set(f.filePath, g);
    }
  }
  return [...map.values()];
}
