// 根据 Markdown 任务计数的验收标准重建。预期值独立于 A、B 的实现。
export const markdownCases: {
  name: string
  args: [string]
  expected: { total: number; done: number; open: number }
}[] = [
  { name: '空字符串', args: [''], expected: { total: 0, done: 0, open: 0 } },
  { name: '只有空白与换行', args: [' \n\t\r\n  '], expected: { total: 0, done: 0, open: 0 } },
  { name: '单条待办', args: ['- [ ] 核对改动'], expected: { total: 1, done: 0, open: 1 } },
  { name: '小写勾选', args: ['- [x] 已复核'], expected: { total: 1, done: 1, open: 0 } },
  { name: '大写勾选', args: ['- [X] 已复核'], expected: { total: 1, done: 1, open: 0 } },
  {
    name: '行首空格与制表符',
    args: ['  - [ ] 计划\n\t- [x] 实现\n \t - [X] 发布'],
    expected: { total: 3, done: 2, open: 1 },
  },
  {
    name: '普通列表和段落',
    args: ['- 普通列表\n正文中的 - [x] 标记\n* [ ] 星号\n1. [X] 编号'],
    expected: { total: 0, done: 0, open: 0 },
  },
  {
    name: '无效勾选符',
    args: ['- [✓] 完成\n- [-] 进行中\n- [xx] 两个字母\n- [] 空标记\n-[x] 缺空格\n-  [x] 多空格'],
    expected: { total: 0, done: 0, open: 0 },
  },
  {
    name: '混合内容使用 LF',
    args: ['# 清单\n- [ ] 设计\n\n- [x] 编码\n备注\n- [ ] 复核\n'],
    expected: { total: 3, done: 1, open: 2 },
  },
  {
    name: '混合内容使用 CRLF',
    args: ['# 清单\r\n- [X] 设计\r\n\r\n- [x] 编码\r\n备注\r\n- [ ] 复核\r\n'],
    expected: { total: 3, done: 2, open: 1 },
  },
  {
    name: '同一行只算一个',
    args: ['- [ ] 先做 - [X] 再做 - [x] 最后做'],
    expected: { total: 1, done: 0, open: 1 },
  },
  {
    name: '连续重复任务',
    args: ['- [x] 检查\n- [x] 检查\n- [ ] 检查\n- [ ] 检查'],
    expected: { total: 4, done: 2, open: 2 },
  },
  {
    name: '跨行的符号不能拼成任务',
    args: ['- \n[x] 甲\n- [\n ] 乙\n- [x\r\n] 丙'],
    expected: { total: 0, done: 0, open: 0 },
  },
  { name: '纯普通文本 CRLF', args: ['会议记录\r\n已讨论\r\n'], expected: { total: 0, done: 0, open: 0 } },
  { name: '标记后立即行末', args: ['- [ ]\r\n- [x]\n- [X]'], expected: { total: 3, done: 2, open: 1 } },
  { name: '标记后是制表符', args: ['- [ ]\t待办\n- [X]\t完成'], expected: { total: 2, done: 1, open: 1 } },
  { name: '标记紧接正文', args: ['- [x]文字\n- [ ]other\n- [X]!'], expected: { total: 0, done: 0, open: 0 } },
]
