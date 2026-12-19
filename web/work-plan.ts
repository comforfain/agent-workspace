export const methods = [
  {mode:'solo', icon:'doc', name:'单人修改', fit:'改文字或样式', description:'A 改一次，工作台在本机检查。', scope:'只改 A 的副本，B 不参与。'},
  {mode:'pair', icon:'team', name:'双人协作', fit:'改功能或修故障', description:'A 负责修改，B 检查问题。', scope:'A 修改，B 只复核改动，不写文件。'},
  {mode:'compare', icon:'layers', name:'并行竞技', fit:'对比两种做法', description:'两人各做一版，你对比后再选。', scope:'A、B 各改一份，由你选用哪一版。'},
] as const;
export type WorkMode = typeof methods[number]['mode'];

export function method(mode: WorkMode) {
  return methods.find(item => item.mode === mode)!;
}

// 只计算助手调用。本机检查不占次数，提前停止可能少于这里的上限。
export function workPlan(mode: WorkMode, compareRepair = true) {
  const maxCalls = mode === 'solo' ? 1 : mode === 'compare' && !compareRepair ? 2 : 4;
  const limit = '最多调用 AI ' + maxCalls + ' 次';
  if (mode === 'solo') return {limit, cost:limit, steps:['A 修改', '本机检查', '你看结果']};
  if (mode === 'pair') return {
    limit, cost:'通常 2 次，' + limit,
    steps:['A 修改', '本机检查', 'B 复核', '按需修复一次', '你看结果'],
  };
  return {
    limit, cost:compareRepair ? '调用 AI 2 次，含修复最多 ' + maxCalls + ' 次' : '不自动修复，' + limit,
    steps:['A、B 各做一版', '分别检查', ...(compareRepair ? ['按需各修一次'] : []), '你对比选版'],
  };
}
