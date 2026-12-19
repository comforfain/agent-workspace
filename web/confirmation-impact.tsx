import type {MergePreview} from '../shared/merge';
import './confirmation-impact.css';

// 只识别服务端给出的明确原因，避免从文件名或其他错误片段推断项目状态。
export function conflictAdvice(conflicts: string[]): string {
  const starts = (message: string) => conflicts.some(reason => reason.startsWith(message));
  if (starts('目标分支应为 ')) return '原项目当前的分支和任务记录不一致。请先保留现有改动，核对分支。';
  if (starts('目标 HEAD 已改变')) return '原项目的版本已变化。请保留现在的文件，对照项目历史核对后续改动。';
  if (starts('项目存在未提交修改')) return '原项目里有还没提交的修改。请先保留并处理这些改动，再重新核对。';
  if (starts('目标有未完成的 Git 操作')) return '原项目还有未完成的版本操作。请先检查并完成该操作，再重新核对。';
  return '请保留现有文件，核对项目和任务记录后再试。';
}

export function ConfirmationImpact({preview}: {preview: MergePreview}) {
  const {files, conflicts, operation} = preview;
  const undo = operation === 'rollback';
  // 冲突时，后台可能跳过未能核对的文件。不能把不完整的预览当作全部改动。
  if (conflicts.length || !preview.id || !files.length) {
    return <p className="confirmation-pending">现在还没改文件。{conflicts.length || !preview.id
      ? '还不能确定这次' + (undo ? '撤销' : '采用') + '会影响哪些文件。'
      : '这份预览里没有列出要改的文件。'}</p>;
  }

  // 撤销预览已经按实际操作方向列出变动，不能再把新增和删除对调。
  const added = files.filter(file => file.status === 'added').length;
  const modified = files.filter(file => file.status === 'modified').length;
  const removed = files.filter(file => file.status === 'deleted');
  const effects = [
    added && (undo ? '找回当时删除的 ' : '新增 ') + added + ' 个文件',
    modified && (undo ? '把 ' + modified + ' 个文件改回采用前的样子' : '修改 ' + modified + ' 个已有文件'),
    removed.length && (undo ? '移除当时新增的 ' : '删除 ') + removed.length + ' 个文件',
  ].filter(Boolean);
  const names = undo ? removed.slice(0, 2) : [];
  return <section className="confirmation-impact" aria-label="文件影响">
    <p className="impact-scope">{undo ? '只撤销这次采用带来的改动。' : '原项目'}预计{effects.join('，')}。</p>
    {names.length > 0 && <div className="impact-removals">
      <strong>要移除的文件</strong>
      {names.map(file => <bdi key={file.path}>{file.path}</bdi>)}
      {removed.length > names.length && <span>另有 {removed.length - names.length} 个，见下方标为「删除」的文件</span>}
    </div>}
    <p>现在还没改文件。工作台会再核对项目版本和文件，核对一致才会在本机保存新版本。之前的版本也会保留，不会上传。</p>
  </section>;
}
