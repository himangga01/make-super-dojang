// 의존성 없는 로컬 정적 서버: node scripts/serve.mjs [port]
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const realRoot = await realpath(root);
const port = Number(process.argv[2] ?? process.env.PORT ?? 8080);
// 일부 셸이 HOST 를 자동으로 내보내므로 전용 변수만 본다
const host = process.env.SERVE_HOST ?? '127.0.0.1';
const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
// 캐시 헤더가 없으면 Cloudflare가 JS·CSS를 4시간 캐시해서, 고친 HTML과 옛 모듈이 섞여 화면이 깨질 수 있다.
// 그래서 매번 확인(no-cache)하게 하고, 내용이 같으면 ETag로 304를 돌려줘 다시 받지 않게 한다.
const NO_STORE = { 'Cache-Control': 'no-store' };
const etagOf = (body) => `"${createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`;
// If-None-Match 는 약한 비교: Cloudflare가 압축하면서 W/ 를 붙여도 같은 것으로 본다
const sameTag = (header, etag) => header.split(',').some((t) => t.trim() === '*' || t.trim().replace(/^W\//, '') === etag);

// 저장소 폴더를 그대로 여는 서버라, 화면에 쓰는 것만 내보낸다. 나머지(작업 기록·문서·스크립트·테스트·mcp)는 404.
// 대소문자까지 같아야 한다: macOS 파일 시스템은 /MCP/ 로도 mcp/ 를 연다
const PUBLIC_DIRS = new Set(['css', 'js', 'assets']);
const PUBLIC_FILES = new Set(['', 'index.html', 'robots.txt', 'sitemap.xml', 'favicon.ico']);
const isPublic = (rel) => {
  const segs = rel.split(/[\\/]/);
  return PUBLIC_FILES.has(rel) || (segs.length > 1 && PUBLIC_DIRS.has(segs[0]));
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

// frame-ancestors 는 meta CSP 로는 걸 수 없어 헤더로 보낸다 (다른 사이트가 이 페이지를 틀 안에 넣어 누르게 하는 것 방지)
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "frame-ancestors 'self'",
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

const notFoundPage = await readFile(join(root, 'assets', '404.html')).catch(() => null);
/** 주소를 잘못 친 사람에게는 안내 화면을, 파일을 찾는 요청에는 짧은 글을 돌려준다 */
function notFound(req, res) {
  const page = notFoundPage && (req.headers.accept ?? '').includes('text/html');
  res.writeHead(404, { 'Content-Type': page ? TYPES['.html'] : TYPES['.txt'], ...SECURITY, ...NO_STORE });
  res.end(page ? notFoundPage : 'Not found');
}

createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', ...NO_STORE }).end();
    return;
  }
  try {
    // URL 로 풀면 //이름 을 호스트로 읽어 첫 화면을 돌려주므로 물음표 앞만 잘라 쓴다
    let path = normalize(join(root, decodeURIComponent(req.url.split(/[?#]/)[0])));
    const rel = relative(root, path);
    // 루트 밖(이름이 비슷한 이웃 폴더 포함)과 .git 같은 점 파일은 막는다
    if (rel.startsWith('..') || isAbsolute(rel) || rel.split(/[\\/]/).some((seg) => seg.startsWith('.'))) {
      res.writeHead(403, NO_STORE).end();
      return;
    }
    // DNS 리바인딩 막기: 로컬 주소로 들어온 요청만 받는다 (SERVE_HOST 로 바꾸면 검사하지 않는다)
    if (!process.env.SERVE_HOST && !allowedHosts.has(req.headers.host ?? '')) {
      res.writeHead(421, NO_STORE).end();
      return;
    }
    if (!isPublic(rel)) {
      notFound(req, res);
      return;
    }
    if ((await stat(path).catch(() => null))?.isDirectory()) path = join(path, 'index.html');
    // 저장소 안의 심볼릭 링크가 루트 밖을 가리키면 막는다
    const real = await realpath(path);
    const realRel = relative(realRoot, real);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      res.writeHead(403, NO_STORE).end();
      return;
    }
    path = real;
    const body = await readFile(path);
    const etag = etagOf(body);
    const type = TYPES[extname(path)] ?? 'application/octet-stream';
    const headers = { 'Content-Type': type, ...SECURITY, 'Cache-Control': 'no-cache', ETag: etag };
    let out = body;
    if (type === TYPES['.html']) {
      // no-transform: Cloudflare 가 HTML 에 통계 스크립트를 끼워 넣지 않게 한다 (CSP 가 막아 방문할 때마다 콘솔 오류가 났다).
      // 그러면 Cloudflare 가 압축도 하지 않으므로 여기서 압축한다
      headers['Cache-Control'] = 'no-cache, no-transform';
      headers.Vary = 'Accept-Encoding';
      if (/\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
        headers['Content-Encoding'] = 'gzip';
        headers.ETag = `W/${etag}`; // 압축한 것과 안 한 것은 바이트가 달라 약한 태그로
        out = gzipSync(body);
      }
    }
    if (sameTag(req.headers['if-none-match'] ?? '', etag)) {
      const { 'Content-Type': _type, 'Content-Encoding': _enc, ...rest } = headers;
      res.writeHead(304, rest).end();
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': out.length });
    res.end(out);
  } catch {
    notFound(req, res);
  }
}).listen(port, host, () => {
  console.log(`슈퍼도장: http://${host === '127.0.0.1' ? 'localhost' : host}:${port}`);
});
