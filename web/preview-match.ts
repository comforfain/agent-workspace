import type { Competition } from '../server/competition-store';
import type { PreviewResponse } from '../shared/preview';

// 文件采用和网页预览必须使用同一轮执行与验收快照。
export function matchesPreview(record: Competition, response: PreviewResponse | null | undefined) {
  return !!response && response.competitionId === record.id && response.runId === (record.acceptance?.id ?? null)
    && Array.isArray(response.items) && response.items.length === record.candidates.length && record.candidates.every((candidate, i) => {
      const item = response.items[i];
      const lane = record.acceptance?.lanes.find(lane => lane.candidateId === candidate.id);
      return !!item && item.candidateId === candidate.id && item.slot === candidate.slot &&
        item.executionId === candidate.executions.at(-1)?.id &&
        ('error' in item || !lane?.snapshot || lane.snapshot.hash === item.snapshotHash);
    });
}
