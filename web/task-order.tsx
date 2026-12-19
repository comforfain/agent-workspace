import './task-order.css';

export function TaskOrder({priority, onChange}:{priority:boolean; onChange:(value:boolean)=>void}) {
  return <label className="task-order" title="开启后，进行中、待处理和等你决定各先显示一条。关闭后，进行中的任务排在最近创建的任务前面。">
    <input type="checkbox" checked={priority} onChange={e=>onChange(e.target.checked)}/>
    待办优先
  </label>;
}
