// WebUI 分頁標題測試：標題帶「N 執行中」與「M 失敗未讀」，切走分頁也看得到任務狀態。
// 不用 jsdom：把 webui.html 的主 inline script 丟進 node:vm，配一個最小假 DOM；
// fetch 永不回應，讓 refresh 不去改 state，測試自己塞 state.tasks 再呼叫 renderTasks()。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'agent', 'webui.html'), 'utf8');

function mainScriptSource() {
  const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  const main = scripts.find((source) => source.includes('async function refresh()'));
  assert.ok(main, 'webui.html 找不到含 refresh() 的 inline script');
  return main;
}

function fakeElement() {
  const classes = new Set();
  return {
    textContent: '', innerHTML: '', className: '', disabled: false, value: '',
    dataset: {}, style: {}, scrollTop: 0, scrollHeight: 0, children: [],
    classList: {
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
    },
    setAttribute() {}, removeAttribute() {}, addEventListener() {},
    closest: () => null,
    appendChild(child) { this.children.push(child); return child; },
  };
}

function loadWebui() {
  const elements = new Map();
  const listeners = {};
  const document = {
    title: 'AIWFF Runtime 控制台',
    hidden: false,
    documentElement: fakeElement(),
    getElementById(id) {
      if (id === 'jhud-reactor') return null;
      if (!elements.has(id)) elements.set(id, fakeElement());
      return elements.get(id);
    },
    querySelectorAll: () => [],
    createElement: () => fakeElement(),
    addEventListener(type, fn) { listeners[type] = fn; },
  };
  const context = {
    document,
    window: { addEventListener() {} },
    location: { hash: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: () => new Promise(() => {}),
    setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout,
    requestAnimationFrame: () => 0,
    console, Date, Promise, JSON, Math, Error,
  };
  vm.createContext(context);
  vm.runInContext(mainScriptSource(), context, { filename: 'webui.html#main-script' });
  const setTasks = (tasks) => {
    context.state.tasks = tasks;
    context.renderTasks();
  };
  return { document, listeners, setTasks };
}

test('標題帶執行中筆數，沒有任務在跑時回到原標題', () => {
  const ui = loadWebui();
  ui.setTasks([{ id: 'a', status: 'running' }, { id: 'b', status: 'running' }, { id: 'c', status: 'done' }]);
  assert.equal(ui.document.title, '(2 執行中) AIWFF Runtime 控制台');
  ui.setTasks([{ id: 'a', status: 'done' }, { id: 'b', status: 'done' }, { id: 'c', status: 'done' }]);
  assert.equal(ui.document.title, 'AIWFF Runtime 控制台');
});

test('切走期間新出現的失敗算未讀，切回來清掉；載入時已存在的失敗不算', () => {
  const ui = loadWebui();
  ui.setTasks([{ id: 'old', status: 'failed' }, { id: 'a', status: 'running' }]);
  assert.equal(ui.document.title, '(1 執行中) AIWFF Runtime 控制台');

  ui.document.hidden = true;
  ui.setTasks([{ id: 'old', status: 'failed' }, { id: 'a', status: 'failed' }]);
  assert.equal(ui.document.title, '(1 失敗未讀) AIWFF Runtime 控制台');

  ui.document.hidden = false;
  ui.listeners.visibilitychange();
  assert.equal(ui.document.title, 'AIWFF Runtime 控制台');
});

test('頁面看著時出現的失敗不算未讀（已經看得到）', () => {
  const ui = loadWebui();
  ui.setTasks([{ id: 'a', status: 'running' }]);
  ui.setTasks([{ id: 'a', status: 'failed' }]);
  assert.equal(ui.document.title, 'AIWFF Runtime 控制台');
});
