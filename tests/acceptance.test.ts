import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateSource, parseSuite } from '../server/acceptance.ts'
import { markdownCases } from '../shared/markdown-cases.ts'

const row = { name: '输入为空', args: [], expected: null }
const suite = { modulePath: 'src/check.mjs', exportName: 'check', cases: [row] }

test('只接受有界 JSON 套件、相对模块路径和无重名用例', () => {
  assert.deepEqual(parseSuite(suite), suite)
  assert.equal(parseSuite({ ...suite, cases: markdownCases }).cases.length, 17)
  for (const change of [
    { modulePath: '../秘密.js' }, { modulePath: 'file:///a.js' }, { exportName: 'check()' },
    { cases: [] }, { cases: Array(65).fill(row) }, { cases: [row, { ...row, name: ' 输入为空 ' }] },
    { cases: [{ name: '无预期', args: [] }] }, { cases: [{ ...row, args: Array(17).fill(true) }] },
    { cases: [{ ...row, expected: Infinity }] }, { cases: [{ ...row, args: ['长'.repeat(24000)] }] },
    { cases: [{ ...row, expected: JSON.parse('['.repeat(34) + ']'.repeat(34)) }] },
  ]) assert.throws(() => parseSuite({ ...suite, ...change }), { statusCode: 400 })
})

test('每例独立运行，宿主按 JSON 值判断，对象键顺序无关，失败保留实际值', async () => {
  const cases = [1, 2, 3, 4].map(n => ({ name: String(n), args: [n], expected: { n: 1, list: [n, null] } }))
  const results = await evaluateSource(`
    let n = 0
    export function check(x) {
      JSON.stringify = () => 'null'
      if (x === 3) throw new Error('候选异常')
      return {list: [x === 2 ? false : x, null], n: ++n}
    }
  `, { ...suite, cases })
  assert.deepEqual(results.map(result => result.status), ['passed', 'failed', 'error', 'passed'])
  assert.equal(results[1].actual, '{"list":[false,null],"n":1}')
  assert.match(results[2].error!, /候选异常/)
})

test('禁止加载外部模块，运行环境没有宿主权限，模块异常与断言失败分开报告', async () => {
  for (const source of [
    'import fs from "node:fs"; export function check() {return fs}',
    'import "./helper.js"; export function check() {}',
    'throw Error("oops")', 'export const check = ;',
  ]) await assert.rejects(evaluateSource(source, suite), /模块加载失败/)
  await assert.rejects(evaluateSource('export const check = 2', suite), /未导出函数/)
  await assert.rejects(evaluateSource('export const check = await 1', suite), /顶层 await/)
  const results = await evaluateSource(`export function check() {
    return [typeof process,typeof require,typeof fetch,typeof global,typeof WebSocket,typeof workerData]
  }`, { ...suite, cases: [{ ...row, expected: Array(6).fill('undefined') }] })
  assert.equal(results[0].status, 'passed')
})

test('中断死循环并继续下一例，拒绝异步、循环引用和会丢失信息的返回值', async () => {
  const results = await evaluateSource(`
    export function check(i) {
      if (i === 0) while (true) {}
      const obj = {}; obj.loop = obj
      return [null, undefined, Promise.resolve(), NaN, [,,], { x: undefined }, obj, 1n, null][i]
    }
  `, { ...suite, cases: Array.from({length: 9}, (_, i) => ({ ...row, name: String(i), args: [i] })) })
  assert.match(results[0].error!, /超时/)
  assert.ok(results.slice(0, -1).every(result => result.status === 'error'))
  assert.equal(results.at(-1)!.status, 'passed')
})
