import assert from 'node:assert/strict'
import {test} from 'node:test'
import {goalChecks} from '../web/goal-checks.ts'

test('任务管理页面的筛选、保留业务逻辑和电脑布局各得到一条可核对的建议',()=>{
  const goal = '帮我重新设计任务管理页面，增加筛选功能，保留原有业务逻辑。'
  const result = goalChecks(goal)
  assert.equal(result.length,3)
  assert.match(result[0],/筛选条件.*恢复/)
  assert.match(result[1],/修改前后.*业务逻辑/)
  assert.match(result[2],/电脑.*遮挡/)
  assert.deepEqual(goalChecks(goal),result)
})

test('同类需求去重，排序不要求额外方向、控件或新功能',()=>{
  const result = goalChecks('给列表加搜索和筛选，增加筛选条件，按时间排序。')
  assert.equal(result.length,2)
  assert.match(result[0],/搜索和筛选/)
  assert.match(result[1],/排序.*条目/)
  assert.doesNotMatch(result.join(''),/升序|降序|按钮|增加|一键/)
  assert.doesNotMatch(goalChecks('给搜索页加筛选').join(''),/搜索/)
  assert.match(goalChecks('给列表加个搜索框').join(''),/找不到.*关键词/)
  assert.equal(goalChecks('重新设计电脑端首页，增加筛选和搜索，修复排序失败的问题，保持业务逻辑不变。').length,3)
})

test('只改文案或外观时，不把位置和引号里的例子当成功能',()=>{
  const title = goalChecks('只改标题')
  assert.equal(title.length,1)
  assert.match(title[0],/文字.*样式.*原来的操作/)
  for (const goal of [
    '不加筛选，只改标题。','不要增加搜索、筛选和排序，只调整按钮的颜色。',
    '改一下筛选框的字号，不新增排序。','仅修改标题，不需要搜索。','先别增加筛选，只改标题',
    '把文案从“修复排序失败”改成「增加筛选」','把标题换成『增加搜索』，只改标题。',
    '改正错别字，代码示例：增加筛选。','将搜索页按钮颜色改成蓝色，其他不动。',
    '把标题从『请两人各做一版』改为『返回』', '只改标题。\n> 请给列表增加筛选。',
    '只改标题。\n~~~\n增加搜索\n~~~',
  ]) assert.deepEqual(goalChecks(goal),title,goal)
})

test('故障、重构和电脑页面区分检查重点，否定后半句不取消前面提出的需求',()=>{
  assert.match(goalChecks('修复标题和登录接口').join(''),/重现问题.*复查/)
  assert.match(goalChecks('修复登录接口和标题').join(''),/重现问题.*复查/)
  assert.deepEqual(goalChecks('只改登录接口页面的标题'),goalChecks('只改标题'))
  assert.match(goalChecks('修复列表加载失败的问题')[0],/重现问题.*复查/)
  assert.match(goalChecks("保留 user's 资料，增加筛选")[0],/筛选条件/)
  assert.match(goalChecks('用示例数据增加筛选')[0],/筛选条件/)
  assert.match(goalChecks('示例：增加排序。实际只改标题。')[0],/文字.*样式/)
  assert.match(goalChecks('重构列表处理模块')[0],/重构前后/)
  assert.match(goalChecks('重构任务列表，不改变原有业务逻辑。')[0],/业务逻辑/)
  assert.match(goalChecks('优化桌面端界面布局')[0],/电脑/)
  const result = goalChecks('支持按时间排序，但不要增加筛选。')
  assert.equal(result.length,1)
  assert.match(result[0],/排序/)
  const preserved = goalChecks('在不改变原有业务逻辑的前提下增加筛选')
  assert.match(preserved[0],/筛选/)
  assert.match(preserved[1],/业务逻辑/)
  assert.match(goalChecks('请重构列表但不要改动原有功能')[0],/业务逻辑/)
})

test('不执行、删除功能、引用或示例、模糊需求均不追加检查',()=>{
  for (const goal of [
    '', '请帮我看看', '。'.repeat(12000), '加筛选'.repeat(4100),
    '只讨论怎么增加筛选。', '增加筛选，先不要实际执行。', '暂时不运行测试，添加搜索。',
    '移除筛选功能，去掉排序按钮。','筛选先不做，暂时不考虑排序。','先别实现搜索。','不打算增加筛选。',
    '“增加筛选，按时间排序。”','\x60增加筛选\x60', '> 增加排序功能',
    '示例：修复列表搜索失败。', '\x60\x60\x60ts\nconst a = "增加搜索";\n\x60\x60\x60',
    '~~~\n增加筛选\n~~~', '“增加排序', '\x60\x60\x60\n修复搜索',
    '修改文字识别准确率', '重新设计手机页面。',
  ]) assert.deepEqual(goalChecks(goal),[],goal.slice(0,60))
})

test('只输出固定中文，不回显命令、账号、路径和用户输入',()=>{
  const original = goalChecks('修复筛选失效')
  const input = '修复筛选失效。D:\\private\\hello.txt。npm install demo。使用账号 secret-token。'
  assert.deepEqual(goalChecks(input),original)
  assert.doesNotMatch(original.join(''),/账号|上传|登录|下载|安装|授权|提交|真实数据|[a-zA-Z\\]/)
})
