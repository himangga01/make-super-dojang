// 페이지·정적 서버 점검: 공개 파일만 내보내는지, 페이지가 가리키는 파일이 실제로 있는지
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { request } from 'node:http';

const root = new URL('../', import.meta.url);
const html = readFileSync(new URL('index.html', root), 'utf8');
const PORT = 8769;
let server;

before(async () => {
  server = spawn(process.execPath, [new URL('scripts/serve.mjs', root).pathname, String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(server.stdout, 'data');
});
after(() => server.kill());

/** fetch 는 주소의 .. 을 미리 정리해 버려서, 보낸 그대로 가도록 http 로 부른다 */
function get(path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, path, method, headers }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('서버: 화면에 쓰는 파일은 내보낸다', async () => {
  const files = ['/', '/index.html', '/css/style.css', '/js/app.js', '/js/core/zip.js', '/assets/favicon.svg', '/assets/og.png', '/favicon.ico', '/robots.txt', '/sitemap.xml'];
  for (const f of files) assert.equal((await get(f)).status, 200, f);
});

test('서버: 작업 기록·문서·코드 저장소 파일은 내보내지 않는다 (대소문자·경로 우회 포함)', async () => {
  const files = [
    '/works-log.md', '/Works-Log.md', '/HANDOFF.md', '/README.md', '/docs/DESIGN.md', '/package.json', '/scripts/serve.mjs', '/tests/site.test.js',
    '/mcp/server.mjs', '/MCP/server.mjs', '/js/../works-log.md', '/js/..%2fworks-log.md', '/css/..%5cworks-log.md', '//works-log.md', '/js', '/js/', '/%00', '/%E0%A4%A',
  ];
  for (const f of [...files, '/.git/config']) assert.ok([403, 404].includes((await get(f)).status), f);
});

test('서버: 보안 헤더, 읽기 전용, HTML 압축과 304', async () => {
  const res = await get('/', { headers: { 'accept-encoding': 'gzip' } });
  assert.match(res.headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.match(res.headers['cache-control'], /no-transform/);
  const again = await get('/', { headers: { 'accept-encoding': 'gzip', 'if-none-match': res.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal((await get('/')).body.toString(), html);
  assert.equal((await get('/', { method: 'POST' })).status, 405);
  assert.equal((await get('/', { method: 'HEAD' })).status, 200);
  assert.equal((await get('/', { headers: { host: 'evil.example' } })).status, 421);
});

test('서버: 없는 주소는 사람에게는 안내 화면, 파일 요청에는 짧은 글', async () => {
  const page = await get('/nope', { headers: { accept: 'text/html,*/*' } });
  assert.equal(page.status, 404);
  assert.match(page.body.toString(), /페이지를 찾을 수 없어요/);
  assert.equal((await get('/nope.js')).body.toString(), 'Not found');
});

test('페이지: 가리키는 파일이 모두 있고, 미리 불러올 모듈 목록이 실제 모듈과 같다', () => {
  const refs = [...html.matchAll(/(?:href|src)="((?:css|js|assets)\/[^"?]+|favicon\.ico)"/g)].map((m) => m[1]);
  for (const r of refs) assert.ok(existsSync(new URL(r, root)), r);
  const og = html.match(/og:image" content="https:\/\/[^/]+\/([^"]+)"/)[1];
  assert.ok(existsSync(new URL(og, root)), og);
  const list = (dir) => readdirSync(new URL(dir, root)).filter((f) => f.endsWith('.js')).map((f) => dir + f);
  const preload = [...html.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(preload.sort(), [...list('js/'), ...list('js/core/')].sort());
});

test('페이지: 구조화 데이터는 올바른 JSON 이고, 개수 안내가 실제와 같다', async () => {
  assert.equal(JSON.parse(html.match(/ld\+json">([\s\S]*?)<\/script>/)[1]).name, '슈퍼도장');
  const { STAMP_SHAPES } = await import('../js/stamp-gen.js');
  const { SIGNATURE_STYLES } = await import('../js/signature-styles.js');
  for (const [, n] of html.matchAll(/도장(?: 후보)? (\d+)가지/g)) assert.equal(Number(n), STAMP_SHAPES.length);
  for (const [, n] of html.matchAll(/서명(?: 후보)? (\d+)가지/g)) assert.equal(Number(n), SIGNATURE_STYLES.ko.length);
});
