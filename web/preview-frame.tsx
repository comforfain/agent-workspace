import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { visualSizes } from '../shared/visual';
import { listenToComponent, type Interact } from './component-events';
import type { StaticPage } from './preview-document';
import { listenForPick, type PickActions } from './pick-events';
import { previewLabel } from './preview-stage';

export function PreviewFrame({page, slot, interact, revision, busy, picker, trial}: {
  page: StaticPage; slot: string; interact?: Interact; revision?: number; busy?: boolean; picker?: PickActions;
  trial?: (doc: Document | null) => (() => void) | undefined;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const cleanup = useRef<() => void>(undefined);
  const scroll = useRef(0);
  useEffect(() => () => cleanup.current?.(), []);
  const [width, setWidth] = useState(0);
  const {width: w, height: h} = visualSizes.desktop;
  useLayoutEffect(() => {
    const host = ref.current!;
    const measure = () => setWidth(host.clientWidth);
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(host);
    return () => watcher.disconnect();
  }, []);
  const scale = Math.min(1, width / w);
  return <div className="preview-window" ref={ref} aria-busy={!!busy} style={{height: Math.ceil(h * scale)}}>
    <iframe key={picker ? 'pick' : interact ? 'interactive' + revision : 'static'}
      title={picker ? '点选区域 · ' + slot : previewLabel(slot) + (interact || trial ? ' 的交互页面' : ' 的静态页面')}
      sandbox={interact || picker || trial ? 'allow-same-origin' : ''} referrerPolicy="no-referrer" tabIndex={interact || picker || trial ? 0 : -1}
      onLoad={event => {
        cleanup.current?.();
        const doc = event.currentTarget.contentDocument;
        if (trial) {
          cleanup.current = trial(doc);
          return;
        }
        if (picker && doc) {
          cleanup.current = listenForPick(doc, 'desktop', picker);
          return;
        }
        if (!doc || !interact || !revision) return;
        doc.defaultView?.scrollTo(0, scroll.current);
        cleanup.current = listenToComponent(doc, revision, (action, shown) => {
          scroll.current = doc.defaultView?.scrollY ?? 0;
          interact(action, shown);
        });
      }}
      width={w} height={h} style={{transform: 'scale(' + scale + ')', left: Math.max(0, (width - w) / 2),
        height: trial && scale ? 100 / scale + '%' : undefined}} srcDoc={page.srcDoc}/>
  </div>;
}

const previewPaths = {
  refresh: 'M20 10a8 8 0 1 0-.5 6M20 4v6h-6',
  expand: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5',
  close: 'm6 6 12 12M18 6 6 18',
  check: 'm7 12 3 3 7-7M21 12a9 9 0 1 1-9-9h2',
  play: 'M6 4v16l14-8Z',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM12 15v2',
  heart: 'M12 21 3.8 13C-1.6 7.6 6 .1 11.3 5.5l.7.7.7-.7C18 .1 25.6 7.6 20.2 13Z',
  page: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM2 9h20M6 6.5h.1M9 6.5h.1M7 13h10M7 16h6',
};

export function PreviewIcon({name}: {name: keyof typeof previewPaths}) {
  return <svg aria-hidden="true" className="preview-icon" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d={previewPaths[name]}/>
  </svg>;
}
