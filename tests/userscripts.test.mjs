import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { Script, runInNewContext } from 'node:vm';

const read = name => readFileSync(`scripts/${name}.user.js`, 'utf8');

for (const directory of ['scripts', 'libraries']) {
  for (const file of readdirSync(directory).filter(name => name.endsWith('.js'))) {
    test(file + ' parses and has release metadata', () => {
      const source = readFileSync(directory + '/' + file, 'utf8');
      new Script(source, { filename: file });
      const header = source.split('// ==/UserScript==')[0];
      assert.match(header, /^\/\/ @version\s+\d+\.\d+\.\d+$/m);
      assert.doesNotMatch(header, /^\/\/ @(download|update)URL/m);
      for (const [, description] of header.matchAll(/^\/\/ @description\S* +(.+)$/gm)) {
        assert.ok(description.length <= 300);
      }
    });
  }
}

for (const name of ['ctrip-mobile-lite', 'instagram-lite', 'jd-lite', 'jd-mobile-lite',
  'taobao-tmall-lite', 'taobao-tmall-mobile-lite', 'wsj-dark-mode', 'xiaohongshu-lite']) {
  test(name + ' waits for the document root', () => {
    const document = { documentElement: null };
    let observer;
    class MutationObserver {
      constructor(callback) { this.callback = callback; }
      observe(target, options) {
        assert.equal(target, document);
        assert.equal(options.childList, true);
        observer = this;
      }
      disconnect() { observer = null; }
    }
    // No other browser APIs are available until the parser inserts <html>.
    // Stop at the first statement after the guard to verify one startup.
    const context = { document, MutationObserver, starts: 0 };
    const source = read(name).replace(/(waitForRoot\.observe.*\n *return;\n *})/, '$1 globalThis.starts++; return;');
    runInNewContext(source, context);
    assert.ok(observer);
    observer.callback();
    assert.ok(observer);
    assert.equal(context.starts, 0);
    document.documentElement = {};
    observer.callback();
    assert.equal(observer, null);
    assert.equal(context.starts, 1);
  });
}

// Evaluate private helpers in isolation so tests never contact a site.
test('Douban treats unavailable cookies as signed out', () => {
  const source = read('douban-mobile-lite');
  const document = { cookie: 'other=1; ck=%22abc%22' };
  const ck = runInNewContext(source.slice(source.indexOf('const getCookie ='), source.indexOf('const loggedIn =')) + 'ck', { document });
  assert.equal(ck(), 'abc');
  document.cookie = 'ck=%FF';
  assert.equal(ck(), '');
  Object.defineProperty(document, 'cookie', { get() { throw Error('blocked'); } });
  assert.equal(ck(), '');
});

test('Taobao preserves encoded query values in nested links', () => {
  const source = read('taobao-tmall-mobile-lite');
  const constants = source.match(/const (?:APP_SCHEMES|WEB_URL) = .+;/g).join('\n');
  const helper = source.slice(source.indexOf('function webFallbackFromAppUrl'), source.indexOf('function interceptAppLinks'));
  const fallback = runInNewContext(constants + '\n' + helper + 'webFallbackFromAppUrl', { URL });
  const target = 'https://m.taobao.com/?q=a%26b%23c%2Bd%25';
  const encoded = encodeURIComponent(target);
  assert.equal(fallback('taobao://open?h5Url=' + encoded), target);
  assert.equal(fallback('tbopen://open?url=' + encodeURIComponent(encoded)), target);
  assert.equal(fallback('tmall://open?url=javascript%3Avoid(0)'), null);
});

test('PiP follows the clicked player across video replacements', async () => {
  let selected, refresh;
  const controls = [1, 2].map(id => ({
    video: { requestPictureInPicture() { selected = id; } },
    querySelector(selector) { return selector === '.PiPifierButton' ? this.button : this.video; },
    appendChild(button) { assert.ok(!this.button); this.button = button; button.closest = () => this; },
  }));
  const document = {
    readyState: 'complete',
    querySelector: selector => selector === '.ytp-right-controls' ? controls[0] : controls[0].querySelector(selector),
    querySelectorAll: () => controls,
    createElementNS: () => ({ setAttribute() {}, appendChild() {} }),
    createElement: () => ({ style: {}, appendChild() {}, set innerHTML(_) { throw Error('Trusted Types'); }, addEventListener(type, listener) { this[type] = listener; } }),
  };
  runInNewContext(read('pipifier'), {
    document, requestAnimationFrame: callback => callback(),
    MutationObserver: class {
      constructor(callback) { refresh = callback; }
      observe() {}
    },
  });
  refresh();
  const { button } = controls[1];
  await button.click({ currentTarget: button });
  assert.equal(selected, 2);
  controls[1].video = { requestPictureInPicture() { selected = 3; } };
  await button.click({ currentTarget: button });
  assert.equal(selected, 3);
});

test('SponsorBlock keeps the main video when a preview appears first', () => {
  const source = read('sponsorblock-lite');
  const helpers = source.slice(source.indexOf('function findVideoElement()'), source.indexOf('function setupVideoObserver()'));
  const main = {}, preview = {};
  for (const selector of ['#movie_player video.html5-main-video', '.bpx-player-video-area video', 'ytm-player video']) {
    const context = {
      IS_BILIBILI: selector.startsWith('.bpx'), IS_MOBILE_YOUTUBE: selector.startsWith('ytm'), IS_VINEGAR: false,
      document: { querySelector: key => key === 'video' ? preview : key === selector ? main : null },
      video: main, currentVideoID: null, log() {}, updateVinegarDetection() {},
    };
    runInNewContext(helpers + '\ncheckVideoElement()', context);
    assert.equal(context.video, main);
  }
});

test('Xiaohongshu keeps the RED destination label in the signed-out chat slot', () => {
  const source = read('xiaohongshu-lite');
  const helpers = source.slice(source.indexOf('const TABS ='), source.indexOf('function enableSwipe()'));
  const link = {};
  const slot = {
    dataset: {}, textContent: 'RED', matches: () => false,
    querySelector: key => key === 'use' ? { getAttribute: () => '#red' } : link,
  };
  const document = { querySelector: () => ({ children: [slot] }) };
  runInNewContext(helpers + '\ntagBar()', { document });
  assert.equal(slot.dataset.xlk, 'dots');
  assert.equal(link.title, 'RED');
});

test('Feishu Docs installs hooks before the root and follows route changes', () => {
  const location = { pathname: '/drive/', search: '' };
  const document = { documentElement: null, createElement: () => ({}) };
  let rootReady, headReady, routeChanged, installed = false;
  const FeishuLiteBlocker = {
    install() { installed = true; },
    whenRoot(fn) { rootReady = fn; },
    whenHead(fn) { headReady = fn; },
    onRoute(fn) { routeChanged = fn; },
  };
  runInNewContext(read('feishu-docs-lite'), { document, location, URLSearchParams, FeishuLiteBlocker });
  assert.ok(installed);
  const classes = new Set();
  document.documentElement = {
    classList: { add: key => classes.add(key), remove: key => classes.delete(key) },
    append: style => assert.equal(style.className, 'fdl-style'),
  };
  rootReady();
  headReady();
  assert.deepEqual([...classes], ['fdl', 'fdl-drive']);
  location.pathname = '/wiki/example';
  routeChanged();
  assert.deepEqual([...classes], ['fdl', 'fdl-wiki']);
});
