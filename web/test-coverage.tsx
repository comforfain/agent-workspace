import type {TestInventory} from '../shared/test-inventory';
import {Glyph} from './workspace-art';
import './project-ready.css';

type Props = {
  inventory?: TestInventory;
  result?: boolean;
  supplemented?: boolean;
  refresh?: () => void;
};

// 清单统计的是文件。一个文件可能有许多测试，不能把文件数算进下方的通过或失败项。
export function TestCoverage({inventory, result, refresh, supplemented}: Props) {
  if (!inventory) return null;
  if (inventory.status === 'complete') return result
    ? <p className="check-scope">这里只统计工作台的自动检查，项目自带的测试结果另计。</p>
    : null;
  const {missingCount, samples} = inventory;
  const unknown = inventory.status === 'unknown';
  if (result && unknown && !missingCount) return <p className="check-scope">
    这里只统计工作台的自动检查，暂时无法确认副本是否包含原项目的全部测试。
  </p>;
  const files = samples.slice(0, 5);
  const count = (unknown ? '至少 ' : '') + missingCount + ' 个测试文件';
  if (result && supplemented && !unknown) return files.length
    ? <details className="supplemented-files">
      <summary>补测包含了原先漏掉的 {count}，查看文件名{files.length < missingCount && '（部分）'}</summary>
      {files.map(file => <code key={file}><bdi>{file}</bdi></code>)}
    </details>
    : <p className="check-scope">补测包含了原先漏掉的 {count}。</p>;
  return <div className="test-coverage">
    <div>
      <strong>{missingCount > 0
        ? result ? '原项目现在有 ' + count + '不在这次的起始版本里。' : count + '不会带进副本'
        : '没能核对全部测试文件'}</strong>
      <p>{result ? '下方只统计工作台的自动检查。' : '可以继续。'}
        {missingCount > 0
          ? result ? '工作台没有自动复制这些文件。如果已经在原项目里补测过，请参考那次结果。' : '文件会留在原项目里，工作台不会自动复制。建议之后用包含它们的版本补测。'
          : '还不能确定副本里是否有项目的全部测试。'}</p>
      {!!files.length && <details>
        <summary>查看文件名{(files.length < missingCount || unknown) && '（只列出 ' + files.length + ' 个）'}<Glyph name="down"/></summary>
        {files.map(file => <code key={file}><bdi>{file}</bdi></code>)}
      </details>}
    </div>
    {refresh && <button type="button" onClick={refresh}>重新检查</button>}
  </div>;
}
