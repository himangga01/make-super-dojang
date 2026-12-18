// 헤드리스 Chrome 하나를 띄워 두고 mcp/render.js 의 함수를 부른다.
// 페이지는 가짜 주소(https://dojang.render)로 열고 저장소 파일을 직접 돌려준다. 외부로는 Google Fonts 만 나간다.
import { existsSync, readdirSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ORIGIN = 'https://dojang.render';
const PAGE_URL = `${ORIGIN}/mcp/render.html`;
const FONT_HOSTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
const SERVABLE = /^(js\/.+\.js|mcp\/render\.js)$/;
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' };

// 사이트 코드가 바뀌면(새 모양·고친 그림) 열어 둔 페이지를 새로 읽는다. 서버를 다시 켜지 않아도 반영되게.
// 버전 = js/·js/core/·mcp/render.js·index.html 의 가장 늦은 수정 시각. 부를 때마다 재지 않고 2초 동안 기억한다
const VERSION_TTL_MS = 2000;
async function codeVersion() {
  const files = [join(ROOT, 'index.html'), join(ROOT, 'mcp', 'render.js')];
  for (const dir of ['js', join('js', 'core')]) {
    for (const f of await readdir(join(ROOT, dir)).catch(() => [])) if (f.endsWith('.js')) files.push(join(ROOT, dir, f));
  }
  const times = await Promise.all(files.map((f) => stat(f).then((st) => st.mtimeMs, () => 0)));
  return Math.max(...times);
}

export class UserError extends Error {}
export class BusyError extends Error {}

// ───────────── 어떤 Chrome 으로 그릴지 ─────────────
// 1) DOJANG_CHROME (실행 파일 경로)  2) mcp/.browsers 에 받아 둔 Chrome Headless Shell  3) 시스템 Chrome (channel 'chrome')
// 시스템 Chrome 을 헤드리스로 띄우면 macOS 는 그것을 사용자의 'Google Chrome' 앱으로 여긴다. 사용자 Chrome 이 꺼져 있으면
// Dock 에서 Chrome 을 눌러도 창 없는 이 Chrome 이 대신 앞으로 오고, '종료'를 누르면 이쪽 페이지가 모두 닫혔다 (2026-12-10).
// Headless Shell 은 앱 번들이 아닌 실행 파일이라 번들 ID 가 없고 Dock 에도 나오지 않는다(UIElement). 그래서 사용자 Chrome 으로 오인되지 않는다.
// 받기: cd mcp && npm run install-browser
const BROWSERS_DIR = join(ROOT, 'mcp', '.browsers');

/** mcp/.browsers 에서 가장 새 Chrome Headless Shell 실행 파일 경로. 없으면 null */
export function headlessShellPath(dir = BROWSERS_DIR) {
  if (!existsSync(dir)) return null;
  const revisions = readdirSync(dir)
    .filter((n) => /^chromium_headless_shell-\d+$/.test(n))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const rev of revisions) {
    for (const sub of readdirSync(join(dir, rev)).filter((n) => n.startsWith('chrome-headless-shell-'))) {
      for (const exe of ['chrome-headless-shell', 'chrome-headless-shell.exe']) {
        const path = join(dir, rev, sub, exe);
        if (existsSync(path)) return path;
      }
    }
  }
  return null;
}

/** chromium.launch 에 넘길 옵션 (테스트도 같은 것을 쓴다) */
export function launchOptions() {
  if (process.env.DOJANG_CHROME) return { headless: true, executablePath: process.env.DOJANG_CHROME };
  const shell = headlessShellPath();
  return shell ? { headless: true, executablePath: shell } : { headless: true, channel: 'chrome' };
}

// 페이지·브라우저가 닫히거나 죽어서 난 오류인지. 그리는 코드의 잘못이 아니므로 새 페이지에서 한 번 더 그린다.
// 시스템 Chrome 을 쓸 때 Dock 의 '종료'가 이쪽으로 오면 프로세스는 살아 있고 열어 둔 페이지만 모두 닫힌다 (위 설명).
class PageGone extends Error {}
const GONE = /has been closed|Target closed|Target crashed|page crashed|Page closed|Browser closed|browser has disconnected/i;
const isGone = (err) => err instanceof PageGone || GONE.test(err?.message ?? '');

async function pageHtml() {
  // 글꼴 링크는 index.html 의 것을 그대로 쓴다 (글꼴 목록을 바꿔도 따로 고칠 곳이 없게)
  const index = await readFile(join(ROOT, 'index.html'), 'utf8');
  const link = index.match(/<link id="font-css"[^>]*>/)?.[0];
  if (!link) throw new Error('index.html 에서 글꼴 링크를 찾지 못했습니다');
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">${link}</head><body><script type="module" src="/mcp/render.js"></script></body></html>`;
}

export class Renderer {
  /**
   * @param {object} [o]
   * @param {number} [o.pages] 동시에 그릴 페이지 수
   * @param {number} [o.queueLimit] 기다릴 수 있는 요청 수. 넘으면 BusyError
   * @param {number} [o.timeoutMs] 한 번 부를 때 최대 시간
   */
  constructor({ pages = 2, queueLimit = 16, timeoutMs = 90_000 } = {}) {
    this.size = pages;
    this.queueLimit = queueLimit;
    this.timeoutMs = timeoutMs;
    this.idle = [];
    this.waiting = [];
    this.starting = null;
    this.browser = null;
    this.context = null;
  }

  async #start() {
    const options = launchOptions();
    const browser = await chromium.launch(options);
    this.browserLabel = `${options.executablePath ? (/headless-shell/.test(options.executablePath) ? 'Chrome Headless Shell' : options.executablePath) : '시스템 Chrome'} ${browser.version()}`;
    console.error(`[render] 브라우저 시작: ${this.browserLabel}`);
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', deviceScaleFactor: 1 });
    await context.route('**/*', async (route) => {
      const url = route.request().url();
      if (FONT_HOSTS.test(url)) return route.continue();
      if (!url.startsWith(`${ORIGIN}/`)) return route.abort('blockedbyclient');
      const path = decodeURIComponent(new URL(url).pathname).slice(1);
      const noStore = { 'Cache-Control': 'no-store' };
      if (path === 'mcp/render.html') return route.fulfill({ status: 200, contentType: TYPES['.html'], headers: noStore, body: await pageHtml() });
      const file = normalize(join(ROOT, path));
      const rel = relative(ROOT, file);
      if (!SERVABLE.test(rel.split('\\').join('/')) || rel.startsWith('..') || isAbsolute(rel)) return route.fulfill({ status: 404, body: '' });
      try {
        return route.fulfill({ status: 200, contentType: TYPES[extname(file)], headers: noStore, body: await readFile(file) });
      } catch {
        return route.fulfill({ status: 404, body: '' });
      }
    });
    browser.on('disconnected', () => {
      if (this.browser === browser) this.#reset();
    });
    this.browser = browser;
    this.context = context;
    for (let i = 0; i < this.size; i++) this.idle.push(await this.#newPage());
  }

  async #newPage() {
    const page = await this.context.newPage();
    page.on('pageerror', (err) => console.error('[render] page error:', err.message));
    await this.#load(page);
    return page;
  }

  async #load(page) {
    const version = await this.#version();
    await page.goto(PAGE_URL);
    await page.waitForFunction(() => window.dojangReady === true, null, { timeout: 30_000 });
    page.dojangVersion = version;
  }

  async #version() {
    const now = Date.now();
    if (!this.versionAt || now - this.versionAt > VERSION_TTL_MS) {
      this.versionValue = await codeVersion();
      this.versionAt = now;
    }
    return this.versionValue;
  }

  #reset() {
    this.browser = null;
    this.context = null;
    this.idle = [];
    this.starting = null;
  }

  #ready() {
    this.starting ??= this.#start().catch((err) => {
      this.#reset();
      throw err;
    });
    return this.starting;
  }

  async #acquire() {
    await this.#ready();
    const page = this.idle.pop();
    if (page) return page.isClosed() ? this.#replace(page) : page;
    if (this.waiting.length >= this.queueLimit) throw new BusyError('지금 요청이 많아요. 잠시 뒤에 다시 시도해 주세요.');
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  // 쉬는 동안 닫힌 페이지는 같은 자리에 새로 연다
  async #replace(page) {
    // 워치독이 로그에서 볼 수 있게 남긴다 (Dock 의 Chrome '종료' 같은 바깥 일이 있었다는 표시)
    console.error('[render] warn: 쉬던 페이지가 닫혀 있어 새로 엽니다');
    const fresh = await this.#renew(page);
    if (!fresh) throw new PageGone('쉬던 페이지가 닫혀 있었고 새 페이지도 열지 못했습니다');
    return fresh;
  }

  #release(page) {
    const next = this.waiting.shift();
    if (next) next.resolve(page);
    else this.idle.push(page);
  }

  /** render.js 의 함수를 부른다. 입력 문제는 UserError 로 던진다 */
  async call(fn, ...args) {
    try {
      return await this.#run(fn, args);
    } catch (err) {
      if (!isGone(err)) throw err;
      // 페이지·브라우저가 밖에서 닫혔다. #run 이 새 페이지(필요하면 새 브라우저)를 마련해 두었으니 한 번만 다시 그린다
      console.error(`[render] warn: 페이지가 닫혀 새로 열고 다시 그립니다: ${String(err.message).split('\n')[0]}`);
      return this.#run(fn, args);
    }
  }

  async #run(fn, args) {
    let page = await this.#acquire();
    let timer;
    try {
      if (page.isClosed()) throw new PageGone('쉬던 페이지가 닫혀 있었습니다');
      if (page.dojangVersion !== (await this.#version())) await this.#load(page); // 코드가 바뀌었으면 새로 읽는다
      const result = await Promise.race([
        page.evaluate(([f, a]) => window.dojang.call(f, a), [fn, args]),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), this.timeoutMs); }),
      ]);
      if (!result.ok) throw result.user ? new UserError(result.message) : new Error(result.message);
      return result.value;
    } catch (err) {
      // 멈추거나 죽은 페이지는 버리고 같은 자리에 새로 연다
      if (!(err instanceof UserError)) page = await this.#renew(page);
      if (err.message === 'timeout') throw new UserError('그리는 데 시간이 너무 오래 걸려 멈췄어요. 이미지를 줄이거나 다시 시도해 주세요.');
      throw err;
    } finally {
      clearTimeout(timer);
      if (page && !page.isClosed() && page.context() === this.context) this.#release(page);
      else {
        // 브라우저를 새로 띄우는 중이면 기다리던 요청을 새 브라우저로 넘긴다
        const next = this.waiting.shift();
        if (next) this.#acquire().then(next.resolve, next.reject);
      }
    }
  }

  /** 쓸 수 없게 된 페이지를 닫고 새 페이지를 연다. 새 페이지도 못 열면(컨텍스트가 죽음) 브라우저째 다시 띄우도록 비운다 */
  async #renew(page) {
    await page.close().catch(() => {});
    if (!this.context || page.context() !== this.context) return null; // 이미 다른 브라우저로 바뀌었다
    try {
      return await this.#newPage();
    } catch {
      await this.close();
      return null;
    }
  }

  async close() {
    const b = this.browser;
    this.#reset();
    await b?.close().catch(() => {});
  }
}
