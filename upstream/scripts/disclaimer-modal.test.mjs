import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';

const filename = 'DisclaimerModal.vue';
const source = await readFile(
  new URL('../src/renderer/components/common/' + filename, import.meta.url),
  'utf8'
);
const { descriptor } = parse(source, { filename });
const script = compileScript(descriptor, { id: 'disclaimer' });
const template = compileTemplate({
  source: descriptor.template.content,
  filename,
  id: 'disclaimer'
});
const { outputText } = ts.transpileModule(script.content, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true
  }
});
const evaluate = new Function(
  'exports',
  'require',
  'localStorage',
  'window',
  'CustomEvent',
  outputText
);

function mountDisclaimer({
  stored = null,
  electron = false,
  lyricWindow = false,
  api = undefined,
  android = undefined
} = {}) {
  const storage = new Map(stored === null ? [] : [['disclaimer_agreed_timestamp', stored]]);
  const dispatched = [];
  let mountedHook = null;
  let closedCount = 0;

  const localStorageMock = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v))
  };
  const windowMock = {
    api,
    AlgerAndroid: android,
    dispatchEvent: (ev) => dispatched.push(ev.type),
    close: () => {
      closedCount++;
    }
  };
  class CustomEventMock {
    constructor(type) {
      this.type = type;
    }
  }

  const deps = {
    vue: {
      ...vue,
      onMounted(fn) {
        mountedHook = fn;
      }
    },
    'vue-i18n': { useI18n: () => ({ t: (key) => key }) },
    '@/utils': {
      isElectron: electron,
      isLyricWindow: vue.ref(lyricWindow)
    }
  };

  const mod = {};
  evaluate(
    mod,
    (key) => {
      assert.ok(Object.hasOwn(deps, key), 'unexpected dependency ' + key);
      return deps[key];
    },
    localStorageMock,
    windowMock,
    CustomEventMock
  );
  const state = mod.default.setup({}, { expose() {} });
  mountedHook?.();
  return { state, storage, dispatched, getClosedCount: () => closedCount };
}

test('使用须知弹窗固定标题与操作区，仅正文容器独立纵向滚动并避让安全区', () => {
  assert.equal(template.errors.length, 0);
  const html = descriptor.template.content;
  const css = descriptor.styles.map((s) => s.content).join('\n');

  assert.match(
    html,
    /class="[^"]*disclaimer-card[^"]*flex\s+flex-col\s+overflow-hidden[^"]*"/,
    '卡片本身应采用弹性纵向布局且不整体滚动'
  );
  assert.doesNotMatch(
    html,
    /disclaimer-card[^"]*overflow-y-auto/,
    '禁止在整张卡片上设置 overflow-y-auto 导致按钮随正文滚走'
  );
  assert.match(
    html,
    /<h2\s+class="[^"]*disclaimer-title[^"]*shrink-0[^"]*"/,
    '标题需固定在卡片顶部且不收缩'
  );
  assert.match(
    html,
    /<div\s+class="[^"]*disclaimer-body[^"]*flex-1\s+min-h-0\s+overflow-y-auto\s+overflow-x-hidden[^"]*"/,
    '正文区需独立承担纵向滚动并禁止横向溢出'
  );
  assert.match(
    html,
    /<div\s+class="[^"]*disclaimer-actions[^"]*shrink-0[^"]*"/,
    '底部双按钮区需固定在卡片底部'
  );
  assert.doesNotMatch(
    html,
    /disclaimer-btn[^"]*transition-all/,
    '按钮不应使用 transition-all 以免字号或视口变化时产生布局过渡漂移'
  );

  assert.match(css, /--safe-area-inset-top/);
  assert.match(css, /--safe-area-inset-bottom/);
  assert.match(css, /\.disclaimer-card\s*\{[^}]*max-height:\s*100%/);
  assert.match(css, /\.disclaimer-btn\s*\{[^}]*min-height:\s*4[4-9]px/);
  assert.match(css, /@media\s*\(max-height:\s*500px\)\s*and\s*\(min-width:\s*480px\)/);
});

test('首次启动展示须知且不预写同意标记，歌词副窗不弹出，同意后记录时间戳并广播事件', () => {
  const lyric = mountDisclaimer({ lyricWindow: true });
  assert.equal(lyric.state.showDisclaimer.value, false);
  assert.equal(lyric.storage.has('disclaimer_agreed_timestamp'), false);

  const alreadyAgreed = mountDisclaimer({ stored: '1700000000000' });
  assert.equal(alreadyAgreed.state.showDisclaimer.value, false);

  const fresh = mountDisclaimer();
  assert.equal(fresh.state.showDisclaimer.value, true);
  assert.equal(fresh.storage.has('disclaimer_agreed_timestamp'), false);

  fresh.state.handleAgree();
  assert.equal(fresh.state.showDisclaimer.value, false);
  assert.match(fresh.storage.get('disclaimer_agreed_timestamp') ?? '', /^\d+$/);
  assert.deepEqual(fresh.dispatched, ['xiaopang-disclaimer-agreed']);
});

test('不同意时在桌面、Android 与网页端分别走退出或留窗提示路径，且绝不写入同意状态', () => {
  let quitCalled = 0;
  const desktop = mountDisclaimer({
    electron: true,
    api: { quitApp: () => quitCalled++ }
  });
  desktop.state.handleDisagree();
  assert.equal(quitCalled, 1);
  assert.equal(desktop.storage.has('disclaimer_agreed_timestamp'), false);

  let androidExitCalled = 0;
  const android = mountDisclaimer({
    android: { exitApp: () => androidExitCalled++ }
  });
  android.state.handleDisagree();
  assert.equal(androidExitCalled, 1);
  assert.equal(android.storage.has('disclaimer_agreed_timestamp'), false);

  const toasts = [];
  const web = mountDisclaimer({
    android: { showToast: (msg) => toasts.push(msg) }
  });
  web.state.handleDisagree();
  assert.equal(web.state.showDisclaimer.value, true);
  assert.match(web.state.disagreeHint.value, /需同意《使用须知》/);
  assert.equal(toasts.length, 1);
  assert.equal(web.getClosedCount(), 1);
  assert.equal(web.storage.has('disclaimer_agreed_timestamp'), false);
});
