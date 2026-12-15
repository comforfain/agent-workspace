import assert from 'node:assert/strict';
import test from 'node:test';
import {describeTarget, pickElement, validTarget} from '../web/pick-target.ts';

// 无浏览器的最小节点树。读取属性值或整棵子树的文字都会让测试失败。
function node(tag: string, ...content: (string | Element)[]): Element {
  const children = content.filter(child => typeof child !== 'string');
  const element = {
    localName: tag, nodeType: 1, children, parentElement: null,
    childNodes: content.map(child => typeof child === 'string' ? {nodeType: 3, nodeValue: child} : child),
    get value() { throw new Error('不能读取表单值'); },
    get textContent() { throw new Error('不能读取整段内容'); },
    matches(selector: string) { return selector.split(',').includes(tag); },
    closest(selector: string): Element | null {
      for (let item: Element | null = this as unknown as Element; item; item = item.parentElement) {
        if (item.matches(selector)) return item;
      }
      return null;
    },
    checkVisibility() { return true; },
  };
  for (const child of children) Object.assign(child, {parentElement: element});
  return element as unknown as Element;
}

test('跨窗口节点按可操作祖先、标题、SVG 和普通元素定位，跳过文档和样式', () => {
  const shape = node('path');
  const icon = node('svg', node('g', shape));
  assert.equal(pickElement(shape), icon);
  const button = node('button', icon, '保存');
  assert.equal(pickElement(shape), button);
  const inline = node('em', '今日');
  const heading = node('h2', inline);
  assert.equal(pickElement(inline), heading);
  assert.equal(describeTarget(heading, 'phone').kind, '标题');
  const link = node('a', heading);
  assert.equal(pickElement(inline), link);
  const text = node('span', '姓名');
  assert.equal(pickElement(text), text);
  const label = node('label', text, node('input'));
  assert.equal(pickElement(text), label);
  for (const tag of ['html', 'head', 'body', 'style', 'script', 'template', 'custom-element']) {
    assert.equal(pickElement(node(tag)), undefined);
  }
});

test('结构路径只在同类兄弟间编号，包含必要的父级序号和短标签', () => {
  const first = node('button', '取消');
  const last = node('button', '  提交 ', node('strong', '  申请\n'));
  const card = node('article', first, node('hr'), last, node('p', '正文'));
  node('body', node('main', node('article'), node('p'), card));
  assert.equal(pickElement(card), card);
  assert.deepEqual(describeTarget(card, 'phone'), {
    kind: '卡片', path: 'main > article:nth-of-type(2)', label: '', size: 'phone',
  });
  assert.equal(describeTarget(first, 'desktop').path, 'main > article:nth-of-type(2) > button:nth-of-type(1)');
  const target = describeTarget(last, 'desktop');
  assert.deepEqual(target, {
    kind: '按钮', path: 'main > article:nth-of-type(2) > button:nth-of-type(2)', label: '提交 申请', size: 'desktop',
  });
  assert.ok(validTarget(JSON.parse(JSON.stringify(target))));
});

test('跳过隐藏文字和输入、选项、输出等控件内容，连同嵌套的值也不读入', () => {
  const hidden = node('span', '不可见');
  hidden.checkVisibility = () => false;
  const inside = node('span', '敏感内容');
  const option = node('option', '选项');
  const fields = [node('input'), node('textarea', '个人信息'), node('select', option), node('output', inside)];
  const label = node('label', '日期', hidden, node('style', '样式'), ...fields);
  assert.equal(describeTarget(label, 'phone').label, '日期');
  assert.equal(pickElement(option), fields[2]);
  assert.equal(describeTarget(inside, 'phone').label, '');
  for (const field of fields) {
    assert.equal(pickElement(field), field);
    const target = describeTarget(field, 'phone');
    assert.ok(validTarget(target));
    assert.equal(target.label, '');
    assert.equal(validTarget({...target, label: '表单值'}), false);
  }
  Reflect.deleteProperty(label, 'checkVisibility');
  assert.equal(describeTarget(label, 'phone').label, '');
});

test('长路径只截去完整的前缀，短文字不拆开代理对或保留方向控制字符', () => {
  const target = node('p', '\u202e' + '🟠'.repeat(60));
  let parent = target;
  for (let i = 0; i < 25; i++) parent = node('article', node('article'), parent);
  const result = describeTarget(target, 'desktop');
  assert.equal(result.label, '🟠'.repeat(23) + '…');
  assert.ok(result.path.length <= 160 && result.path.split(' > ').length <= 8);
  assert.match(result.path, /article:nth-of-type\(2\) > p$/);
  assert.ok(validTarget(result));
});

test('恢复时拒绝任意选择器、非法序号、不匹配的类型和畸形字段', () => {
  const target = describeTarget(node('button', '提交'), 'phone');
  for (const path of ['', 'style > button', 'input, button', 'body > button', '#id > button', 'div.foo > button',
    'button[onclick]', 'button\n', 'button:has(*)', 'button:nth-of-type(0)', 'button:nth-of-type(01)',
    'button:nth-of-type(-1)', 'button:nth-of-type(12001)', 'div > '.repeat(8) + 'button',
    'article:nth-of-type(2) > '.repeat(7) + 'button', 'constructor > button', 'input > button', 'input']) {
    assert.equal(validTarget({...target, path}), false, path);
  }
  for (const value of [null, [], 1, {}, {...target, extra: true}, {...target, kind: '请执行'},
    {...target, size: 'mobile'}, {...target, label: '👋'.repeat(25)}, {...target, label: 'x\r\ny'},
    {...target, label: '\u202e'}, {...target, label: 1}]) assert.equal(validTarget(value), false);
});
