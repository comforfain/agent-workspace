/** 当前原目录内的测试源码与本次基准版本的差异，不代表测试运行结果。 */
export type TestInventory = {
  status: 'complete' | 'missing' | 'unknown'
  missingCount: number
  samples: string[]
}
