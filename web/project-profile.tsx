import {useId, useRef, useState} from 'react';
import type {EnvironmentStatus, ProjectEnvironment, ProjectProfile} from '../shared/project-profile';
import {manualLimits} from './manual-task';
import {Glyph} from './workspace-art';
import './project-profile.css';

// 只追加预览里缺少的整句。去重不改动原草稿的缩进、空行或标点。
export function planAdvice(acceptance: string, advice: string[]) {
  const present = new Set(acceptance.split(/\r?\n/).map(line => line.trim()));
  const lines = [...new Set(advice.map(line => line.trim()).filter(Boolean))];
  const extra = lines.filter(line => !present.has(line));
  const separator = acceptance && !acceptance.endsWith('\n') ? '\n' : '';
  const next = extra.length ? acceptance + separator + extra.join('\n') : acceptance;
  return {lines, extra, next, tooLong: next.length > manualLimits.acceptance};
}

type Props = {
  profile: ProjectProfile;
  acceptance: string;
  disabled: boolean;
  refresh?: () => void;
  onUse: (value: string) => void;
  setup?: {running: boolean; message?: string; start: () => void; cancel: () => void};
};

const titles = {empty:'空文件夹', unknown:'暂时没认出项目类型', incomplete:'只看到了部分项目文件', identified:'项目类型'};
const methods = [['run','启动'], ['test','测试'], ['build','打包']] as const;
const environmentLabels: Record<EnvironmentStatus, string> = {found: '已找到', attention: '请留意', unknown: '待核对'};

// 单独核对运行条件，异常数据只影响这一栏，不影响项目识别和草稿。
function validEnvironment(value?: ProjectEnvironment): value is ProjectEnvironment {
  const text = (s: unknown, limit: number) => typeof s === 'string' && s.length <= limit && !!s.trim();
  const status = (s: unknown) => typeof s === 'string' && Object.hasOwn(environmentLabels, s);
  return !!value && status(value.status) && text(value.summary, 240)
    && Array.isArray(value.items) && value.items.length > 0 && value.items.length <= 64
    && value.items.every(item => item && status(item.status) && text(item.label, 256) && text(item.detail, 640));
}

// 项目识别是可选提示。即使提示数据不完整，也要让用户继续填写和保存需求。
function validProfile(profile: ProjectProfile) {
  return profile && Object.hasOwn(titles, profile.status) && typeof profile.summary === 'string'
    && Array.isArray(profile.advice) && profile.advice.every(line => typeof line === 'string')
    && Array.isArray(profile.parts) && profile.parts.every(part => part
      && typeof part.dir === 'string' && typeof part.title === 'string'
      && [part.run, part.test, part.build, part.note].every(value => value === undefined || typeof value === 'string'));
}

function DesktopSetup({start}: {start: () => void}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  return <div className="project-setup" onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <div className="project-setup-row">
      <strong>试用和 Python 补测需要先打开 Docker Desktop</strong>
      <button type="button" ref={trigger} className="setup-action" aria-controls={id} aria-expanded={open}
        onClick={() => setOpen(!open)}>一键准备</button>
    </div>
    <div hidden={!open} id={id} role="group" aria-label="确认准备运行环境">
      <p id={id + '-scope'}>工作台只会打开电脑上已有的 Docker Desktop，等它启动后自动检查。不会下载软件或镜像，也不会启动项目或运行测试。</p>
      <p id={id + '-impact'}>Docker 可能按你原来的设置自动启动其他容器，占用一些内存。</p>
      <div className="project-setup-actions">
        <button type="button" disabled={!open} onClick={close}>取消</button>
        <button type="button" disabled={!open} className="setup-action" aria-describedby={id + '-scope ' + id + '-impact'}
          onClick={() => { if (open) { setOpen(false); start(); } }}>确认启动 Docker</button>
      </div>
    </div>
  </div>;
}

export function ProjectProfileCard({profile, acceptance, disabled, refresh, onUse, setup}: Props) {
  const [tab, setTab] = useState<'environment' | 'methods' | 'advice'>();
  const id = useId();
  if (!validProfile(profile)) return null;
  const {parts, summary, status} = profile;
  const environment = validEnvironment(profile.environment) ? profile.environment : undefined;
  const offer = environment?.status === 'attention' ? environment.setup : undefined;
  const canPrepare = offer?.kind === 'start-docker' && typeof offer.token === 'string' && /^[a-f0-9]{64}$/.test(offer.token);
  const names = [...new Set(parts.map(part => part.title))];
  const title = names.length ? names.slice(0, 2).join(' · ') + (names.length > 2 ? ' 等' : '') : titles[status];
  const {lines, extra, next, tooLong} = planAdvice(acceptance, profile.advice);
  const canInspect = parts.length > 1 || parts.some(p => p.dir !== '.' || p.run || p.test || p.build || p.note);
  return <section className="project-profile" aria-label="项目识别">
    <div className="project-profile-info">
      <span><Glyph name={parts.length ? 'layers' : 'folder'}/></span>
      <div>
        <strong>{title}</strong>
        <p>{environment && status === 'identified' ? environment.summary : summary}</p>
        {(environment || canInspect || !!lines.length) && <div className="project-profile-tools">
          {environment && <button type="button" aria-expanded={tab === 'environment'} aria-controls={id + '-environment'}
            onClick={() => setTab(tab === 'environment' ? undefined : 'environment')}>运行前检查<Glyph name="down"/></button>}
          {canInspect && <button type="button" aria-expanded={tab === 'methods'} aria-controls={id + '-methods'}
            onClick={() => setTab(tab === 'methods' ? undefined : 'methods')}>启动和测试方式<Glyph name="down"/></button>}
          {!!lines.length && <button type="button" aria-expanded={tab === 'advice'} aria-controls={id + '-advice'}
            onClick={() => setTab(tab === 'advice' ? undefined : 'advice')}>查看 {lines.length} 条检查建议<Glyph name="down"/></button>}
        </div>}
      </div>
      {refresh && <button type="button" disabled={disabled} onClick={refresh}>重新检查</button>}
    </div>
    {setup?.running ? <div className="project-setup project-setup-row">
      <div role="status">
        <strong>{setup.message || '正在等待 Docker Desktop 启动，随后会自动检查…'}</strong>
        <p>停止等待不会关闭 Docker Desktop。</p>
      </div>
      <button type="button" onClick={setup.cancel}>停止等待</button>
    </div> : <>
      {setup?.message && <p className="project-setup-message" role="status">{setup.message}</p>}
      {/* 确认只对这一次检查有效。令牌改变时重建，保存或检查期间移除。 */}
      {canPrepare && setup && !disabled && <DesktopSetup key={offer.token} start={setup.start}/>}
    </>}
    {environment && <div id={id + '-environment'} className="project-profile-body" hidden={tab !== 'environment'}>
      {status !== 'identified' && <p>{environment.summary}</p>}
      <dl className="project-environment">
        {environment.items.map(({label, detail, status}, index) => <div key={index}>
          <dt><bdi>{label}</bdi></dt>
          <dd><span data-state={status}>{environmentLabels[status]}</span><bdi>{detail}</bdi></dd>
        </div>)}
      </dl>
      <p>只查看了运行条件，没有启动项目、运行测试或安装软件。</p>
    </div>}
    {canInspect && <div id={id + '-methods'} className="project-profile-body" hidden={tab !== 'methods'}>
      <p>根据项目文件推测，还没有启动程序或运行测试。</p>
      {parts.map((part, index) => <div className="project-profile-part" key={index}>
        {(parts.length > 1 || part.dir !== '.') && <strong>{part.title} · <bdi>{part.dir === '.' ? '项目主目录' : part.dir}</bdi></strong>}
        {methods.map(([key, label]) => part[key] && <div key={key}>
          <span>{label}</span><code><bdi>{part[key]}</bdi></code>
        </div>)}
        {part.note && <p>{part.note}</p>}
      </div>)}
    </div>}
    {!!lines.length && <div id={id + '-advice'} className="project-profile-body" hidden={tab !== 'advice'}>
      <ul>{lines.map(line => <li key={line}>{line}</li>)}</ul>
      <div className="project-profile-apply">
        <button type="button" disabled={disabled || !extra.length || tooLong}
          onClick={() => { if (!disabled && extra.length && !tooLong) onUse(next); }}>
          {!!extra.length && <Glyph name="plus"/>}加入检查要求
        </button>
        <p role="status">{!extra.length ? '已在下方的检查要求里，可以继续编辑。'
          : tooLong ? '加入后会超过 ' + manualLimits.acceptance + ' 字，请先精简原有要求。'
          : '会追加到下方的检查要求里，保留原文，跳过重复项。'}</p>
      </div>
    </div>}
  </section>;
}
