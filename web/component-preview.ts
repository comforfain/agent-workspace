import { useCallback, useEffect, useRef, useState } from 'react';
import { componentPageSource, type ComponentAction, type ComponentFrame, type PreviewItem, type PreviewSource } from '../shared/preview';
import { api } from './api';
import { staticPage, type StaticPage } from './preview-document';

export type ComponentView = {
  page?: StaticPage;
  initialPage?: StaticPage;
  error?: string;
  busy?: boolean;
  revision: number;
};
const endpoint = (id: string) => '/preview/components/' + encodeURIComponent(id);

export function useComponentPreviews(items: PreviewItem[], auto: boolean) {
  const [frames, setFrames] = useState<Record<string, ComponentView>>({});
  const current = useRef<Record<string, ComponentView>>({});
  const open = useRef(false);
  const [started, setStarted] = useState(false);
  const perform = useCallback(async (source: PreviewSource, revision: number, action: ComponentAction | null) => {
    const id = source.componentId;
    if (!id || !open.current) return;
    const before = current.current[id];
    if (before?.busy || before?.error || (before?.revision ?? 0) !== revision) return;
    function update(value: ComponentView) {
      if (!open.current) return;
      current.current = {...current.current, [id!]: value};
      setFrames(current.current);
    }
    update({...before, revision, busy: true});
    try {
      const frame = await api<ComponentFrame>(endpoint(id), {revision, action});
      if (!open.current) return;
      if (frame.revision !== revision + 1) throw new Error('交互版本已过期，请重新读取。');
      const page = staticPage(componentPageSource(source, frame, source.componentStyles || ''));
      // 点选仅使用首次渲染的净化副本，不读取试用过程中填写或回显的内容。
      update({revision: frame.revision, page, initialPage: revision === 0 && !action ? page : before?.initialPage});
    } catch (reason) {
      update({revision, initialPage: before?.initialPage, error: reason instanceof Error ? reason.message : '互动预览已停止，请重新读取。'});
    }
  }, []);
  const start = useCallback(() => {
    setStarted(true);
    for (const item of items) if (!('error' in item) && item.componentId) void perform(item, 0, null);
  }, [items, perform]);
  useEffect(() => {
    open.current = true;
    if (auto) start();
    return () => {
      open.current = false;
      for (const item of items) {
        if (!('error' in item) && item.componentId) void api(endpoint(item.componentId) + '/close', {}).catch(() => {});
      }
    };
  }, [items, auto, start]);
  return {frames, started, start, perform};
}
