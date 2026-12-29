import { createHash, randomBytes } from 'node:crypto';
import { MAX_DELETION_BYTES, projectAssetTarget, readDeletionTarget } from './agent/deletePolicy.js';
import { manuscriptScopeError } from './agent/manuscriptScope.js';
import { sourceTarget } from './externalFiles.js';
import { verifyMcpFiles } from './desktopMcpProposals.js';

// The plugin reads a local file. Only its proposed project path and bytes
// cross the desktop pipe. Never resolve a client-supplied local path here.
const CHUNK_BYTES = 512 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const only = (args, keys) => args && typeof args === 'object' && !Array.isArray(args) &&
  Object.keys(args).every(key => keys.includes(key));

function matchesFormat(path, bytes) {
  if (/\.pdf$/i.test(path)) {
    return bytes.subarray(0, 5).toString('latin1') === '%PDF-' &&
      /%%EOF[\x00\t\n\f\r ]*$/.test(bytes.subarray(-1024).toString('latin1'));
  }
  if (/\.png$/i.test(path)) {
    return bytes.length >= 45 && bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
      bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082';
  }
  return bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
    bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
}

function snapshot(task, path) {
  const { stat } = sourceTarget(task.projectDir, path);
  projectAssetTarget(task.project, path, task.projectDir);
  return stat ? readDeletionTarget(task.project, path, task.projectDir) : null;
}

export function createAssetImporter(ErrorType) {
  let active, timer;
  function reset() {
    clearTimeout(timer);
    active = timer = undefined;
  }
  function hold(upload) {
    active = upload;
    timer = setTimeout(reset, 60_000);
    timer.unref();
  }
  function start(task, args) {
    if (!only(args, ['targetPath', 'sha256', 'overwrite']) || typeof args.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(args.sha256) || (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') ||
        typeof args.targetPath !== 'string' || !args.targetPath.isWellFormed() || args.targetPath.trim() !== args.targetPath ||
        !/\.(pdf|png|jpe?g)$/i.test(args.targetPath))
      throw new ErrorType('INVALID_ARGUMENTS', '请指定项目内 PDF、PNG 或 JPEG 的相对路径及文件 SHA-256。');
    const { targetPath: path, sha256 } = args;
    const outside = manuscriptScopeError('copy_to_project', { targetPath: path }, task);
    if (outside) throw new ErrorType(outside.code, outside.error);
    const draft = task.changesetBuffer.find(f => f.path.toLowerCase() === path.toLowerCase());
    if (draft && (draft.path !== path || draft.encoding !== 'base64' || draft.after === null))
      throw new ErrorType('DRAFT_CONFLICT', '目标与当前草稿中的其他修改冲突，请检查文件名和待审修改。');
    const original = snapshot(task, path);
    const baseline = original && digest(original);
    if (draft && draft.before !== (original?.toString('base64') ?? null))
      throw new ErrorType('BASE_CHANGED', '暂存后原附件已变化，请重新核对。');
    const current = draft ? digest(Buffer.from(draft.after, 'base64')) : baseline;
    if (current && current !== sha256 && !args.overwrite)
      throw new ErrorType('FILE_EXISTS', '已有同名附件，请更换目标路径。仅在用户要求替换时使用 overwrite=true。');
    if (!draft && task.changesetBuffer.length >= 20 && current !== sha256)
      throw new ErrorType('LIMIT', '一次提案最多包含 20 个文件。');
    const uploadId = randomBytes(16).toString('hex');
    hold({ uploadId, path, sha256, baseline, current, draft, parts: [], received: 0 });
    return { uploadId };
  }
  function append(task, args) {
    const upload = active;
    // Release all partial bytes on any error. Only a valid, non-final chunk
    // can re-arm the transfer, and it cannot be resumed on a different pipe.
    reset();
    if (!upload || args?.uploadId !== upload.uploadId)
      throw new ErrorType('UPLOAD_EXPIRED', '附件传输已中断或超时，请重新导入。');
    const { offset, total, dataBase64 } = args;
    if (!only(args, ['uploadId', 'offset', 'total', 'dataBase64']) ||
        offset !== upload.received || !Number.isSafeInteger(total) || total <= offset ||
        total > MAX_DELETION_BYTES || (offset && total !== upload.total) || typeof dataBase64 !== 'string')
      throw new ErrorType('UPLOAD_INVALID', '附件分段顺序或大小无效，单个文件最大 20 MiB。');
    const size = Math.min(CHUNK_BYTES, total - offset);
    if (dataBase64.length !== 4 * Math.ceil(size / 3))
      throw new ErrorType('UPLOAD_INVALID', '附件分段长度不符。');
    const bytes = Buffer.from(dataBase64, 'base64');
    if (bytes.length !== size || bytes.toString('base64') !== dataBase64)
      throw new ErrorType('UPLOAD_INVALID', '附件分段编码无效。');
    upload.parts.push(bytes);
    upload.total = total;
    upload.received += size;
    if (upload.received < total) {
      hold(upload);
      return { received: upload.received };
    }
    const { path, sha256, baseline, current, draft } = upload;
    const content = Buffer.concat(upload.parts, total);
    if (digest(content) !== sha256)
      throw new ErrorType('HASH_MISMATCH', '附件校验失败，请核对源文件并重新导入。');
    if (!matchesFormat(path, content))
      throw new ErrorType('ASSET_FORMAT', '附件格式与扩展名不符或文件不完整。');
    const original = snapshot(task, path);
    if (baseline !== (original && digest(original)))
      throw new ErrorType('BASE_CHANGED', '传输期间原附件已变化，请重新核对。');
    const changed = current !== sha256, staged = baseline !== sha256;
    if (changed) {
      const files = task.changesetBuffer.filter(f => f !== draft);
      if (staged) files.push({ path, before: original?.toString('base64') ?? null,
        after: content.toString('base64'), encoding: 'base64' });
      // Commit only after checking live baselines, all pending reviews, batch
      // size, reserved paths and storage quota together with text changes.
      verifyMcpFiles(task.project, files, { extended: true });
      task.changesetBuffer = files;
    }
    return { path, sha256, bytes: total, staged, changed, scope: 'project', applied: false,
      pendingFiles: task.changesetBuffer.length, nextAction: 'compile_and_preview' };
  }
  return { start, append, reset };
}
