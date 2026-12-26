// 브라우저 확인: node scripts/e2e.mjs [결과 폴더]
// 다른 브라우저로: E2E_BROWSER=webkit(사파리 엔진) 또는 firefox. 여러 개를 함께 돌릴 때는 E2E_PORT 를 다르게 준다
// 로컬 서버를 띄우고 모든 탭의 생성·저장 흐름을 실제 브라우저에서 확인한다.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// 전역 설치된 playwright 도 찾도록 require 를 쓴다
const playwright = createRequire(import.meta.url)('playwright');
const engine = process.env.E2E_BROWSER ?? 'chromium';

const outDir = process.argv[2] ?? 'e2e-output';
mkdirSync(outDir, { recursive: true });
const port = Number(process.env.E2E_PORT ?? 8765);
const server = spawn(process.execPath, ['scripts/serve.mjs', String(port)], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 500));

const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } : undefined;
// 로케일이 UTF-8 이 아니면 Chromium 이 한글 파일 이름을 'download' 로 바꿔 버린다
const browser = await playwright[engine].launch({ proxy, executablePath: process.env.E2E_EXECUTABLE || undefined, env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
const context = await browser.newContext({ viewport: { width: 400, height: 860 }, acceptDownloads: true, ignoreHTTPSErrors: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

let failed = 0;
function check(cond, msg) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!cond) failed++;
}

/** 이미지 파일의 크기와 지정한 점들의 RGBA (음수 좌표는 오른쪽·아래 끝에서) */
async function inspectImage(path, points = [[0, 0]]) {
  const b64 = readFileSync(path).toString('base64');
  const type = path.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
  return page.evaluate(async ({ src, type, points }) => {
    const img = new Image();
    img.src = `data:${type};base64,${src}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const px = points.map(([x, y]) => Array.from(ctx.getImageData(x < 0 ? img.width + x : x, y < 0 ? img.height + y : y, 1, 1).data));
    return { w: img.width, h: img.height, px };
  }, { src: b64, type, points });
}

async function saveDownload(trigger) {
  const [dl] = await Promise.all([page.waitForEvent('download'), trigger()]);
  const path = join(outDir, dl.suggestedFilename());
  await dl.saveAs(path);
  return { path, name: dl.suggestedFilename() };
}

/** 브라우저 안에서 테스트용 이미지를 만들어 파일 버퍼로 돌려준다 */
async function makeImage(kind) {
  const b64 = await page.evaluate((kind) => {
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d');
    if (kind === 'photo') {
      // 그늘진 종이에 쓴 서명 사진 흉내
      c.width = 900;
      c.height = 500;
      const g = ctx.createLinearGradient(0, 0, 900, 500);
      g.addColorStop(0, '#9a958c');
      g.addColorStop(1, '#f4f1ea');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 900, 500);
      ctx.strokeStyle = '#1a2a6c';
      ctx.lineWidth = 9;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(150, 320);
      ctx.bezierCurveTo(250, 80, 330, 420, 430, 220);
      ctx.bezierCurveTo(520, 60, 600, 380, 760, 260);
      ctx.stroke();
      for (let i = 0; i < 300; i++) { // 종이 잡티
        ctx.fillStyle = 'rgba(80,70,60,0.5)';
        ctx.fillRect(Math.random() * 900, Math.random() * 500, 1, 1);
      }
    } else {
      c.width = 1240;
      c.height = 1754;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = '#222';
      ctx.font = 'bold 60px sans-serif';
      ctx.fillText('계약서', 520, 200);
      ctx.font = '28px sans-serif';
      for (let i = 0; i < 20; i++) ctx.fillRect(140, 320 + i * 50, 960, 6);
      ctx.fillText('서명:', 700, 1500);
    }
    return c.toDataURL(kind === 'photo' ? 'image/jpeg' : 'image/png').split(',')[1];
  }, kind);
  return Buffer.from(b64, 'base64');
}

try {
  await page.goto(`http://localhost:${port}/`);

  // ── 1) 직접 서명: 그리기
  const pad = await page.locator('#pad').boundingBox();
  await page.mouse.move(pad.x + 40, pad.y + pad.height * 0.7);
  await page.mouse.down();
  for (let i = 0; i <= 30; i++) {
    const t = i / 30;
    await page.mouse.move(pad.x + 40 + t * (pad.width - 80), pad.y + pad.height * (0.5 + 0.25 * Math.sin(t * 9)), { steps: 2 });
  }
  await page.mouse.up();
  await page.waitForFunction(() => !document.querySelector('#download').disabled, null, { timeout: 5000 }).catch(() => {});
  check(await page.locator('#download').isEnabled(), '직접 서명 후 다운로드 버튼 활성화');
  let file = await saveDownload(() => page.click('#download'));
  let img = await inspectImage(file.path, [[0, 0], [-1, -1]]);
  check(/^서명_\d{8}\.png$/.test(file.name.normalize('NFC')), `직접 서명 파일 이름: ${file.name}`);
  check(img.px.every((p) => p[3] === 0), `투명 배경 모서리 알파 0 (${img.w}×${img.h})`);
  await page.click('#save-library');
  await page.waitForSelector('#library-grid .lib-item');
  check((await page.locator('#library-grid .lib-item').count()) === 1, '보관함 저장');
  await page.screenshot({ path: join(outDir, '1-draw.png'), fullPage: true });

  // ── 2) 직접 서명: 사진에서 가져오기
  await page.click('#panel-draw .seg label:nth-child(2)');
  await page.setInputFiles('#photo-file', { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: await makeImage('photo') });
  await page.waitForFunction(() => document.querySelector('#preview canvas'), null, { timeout: 10000 });
  file = await saveDownload(() => page.click('#download'));
  img = await inspectImage(file.path, [[0, 0], [-1, -1], [2, -3]]);
  check(img.px.every((p) => p[3] === 0), `사진 서명 배경 제거 (${img.w}×${img.h})`);
  check(img.w > 400 && img.w < 900 && img.h < 450, '사진 서명 영역만 잘라냄');
  await page.screenshot({ path: join(outDir, '2-photo.png'), fullPage: true });

  // ── 3) 서명 생성
  await page.click('#tab-sign');
  await page.fill('#sign-name', '홍길동');
  await page.click('#panel-sign button[type="submit"]');
  await page.waitForFunction(() => document.querySelectorAll('#sign-results .card').length === 24);
  check(true, '한글 서명 형태 24가지');
  check((await page.locator('#sign-results .card-warn').count()) === 0, '한글 서명 글꼴 모두 로드');
  await page.locator('#sign-results .card-select').nth(4).click();
  await page.click('[data-bg="#ffffff"]');
  file = await saveDownload(() => page.click('#download'));
  img = await inspectImage(file.path);
  check(file.name.normalize('NFC').startsWith('서명_홍길동_') && img.px[0][0] === 255 && img.px[0][3] === 255, `흰 배경 서명: ${file.name}`);
  await page.click('[data-bg="transparent"]');
  file = await saveDownload(() => page.click('#sign-zip'));
  const zipList = execFileSync('unzip', ['-Z1', file.path]).toString().trim().split('\n');
  execFileSync('unzip', ['-tq', file.path]);
  check(zipList.length === 24 && zipList[0].endsWith('.png'), `서명 전체 ZIP: ${file.name} (${zipList.length}개)`);
  await page.screenshot({ path: join(outDir, '3-sign-ko.png'), fullPage: true });

  // ZIP 을 만드는 도중 잉크 색을 바꾸면: ZIP 은 처음 색 그대로, 화면과 따로 받은 PNG 는 새 색
  const zipWait = page.waitForEvent('download');
  await page.click('#sign-zip');
  await page.click('[data-ink="#1f5fd1"]');
  const zipDl = await zipWait;
  await zipDl.saveAs(join(outDir, 'mid.zip'));
  const isBlue = (path) => page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = new OffscreenCanvas(img.width, img.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, img.width, img.height).data;
    let blue = 0;
    let ink = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 250) { ink++; if (d[i + 2] > 180) blue++; }
    return blue > ink / 2;
  }, `data:image/png;base64,${path}`);
  const lastInZip = execFileSync('unzip', ['-p', join(outDir, 'mid.zip'), '24_*'], { maxBuffer: 1 << 26 }).toString('base64');
  const cardPng = await page.evaluate(() => document.querySelector('#sign-results .card.selected canvas').toDataURL().split(',')[1]);
  file = await saveDownload(() => page.click('#download'));
  check(!(await isBlue(lastInZip)) && await isBlue(cardPng) && await isBlue(readFileSync(file.path).toString('base64')), 'ZIP 도중 색을 바꿔도 ZIP 은 처음 색, 카드와 PNG 는 새 색');
  await page.click('[data-ink="#111111"]');

  // 검증 오류도 스크린리더에 알린다
  await page.click('#panel-sign .seg label:nth-child(3)');
  await page.waitForFunction(() => document.querySelector('#announce').textContent.startsWith('영문 모드'));
  check(true, '이름 오류를 소리로도 알린다');
  await page.click('#panel-sign .seg label:nth-child(1)');

  await page.fill('#sign-name', 'Jane Doe');
  await page.waitForFunction(() => document.querySelector('#sign-results .card-label')?.textContent.startsWith('Classic'));
  check((await page.locator('#sign-results .card').count()) === 24, '영문 서명 형태 24가지');
  check((await page.locator('#sign-results .card-warn').count()) === 0, '영문 서명 글꼴 모두 로드');
  file = await saveDownload(() => page.locator('#sign-results .card-dl').nth(21).click());
  check(file.name.normalize('NFC').startsWith('서명_Jane_Doe_'), `카드 바로 다운로드: ${file.name}`);

  // ── 4) 도장 생성
  await page.click('#tab-stamp');
  await page.fill('#stamp-name', '홍길동');
  await page.click('#panel-stamp button[type="submit"]');
  await page.waitForFunction(() => document.querySelectorAll('#stamp-results .card').length === 105);
  check(true, '한글 도장 105가지');
  for (const width of [320, 400]) {
    await page.setViewportSize({ width, height: 860 });
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(over <= 0, `도장 탭이 옆으로 밀리지 않음 (폭 ${width}px, 넘침 ${over}px)`);
  }
  check((await page.locator('#stamp-results .card-warn').count()) === 0, '한글 도장 글꼴 모두 로드');
  await page.screenshot({ path: join(outDir, '4-stamp-ko.png'), fullPage: true });
  await page.click('#stamp-cats [data-cat="office"]');
  await page.waitForFunction(() => document.querySelectorAll('#stamp-results .card').length === 4);
  check(true, '분류 필터 (날짜·결재 4가지)');
  await page.locator('#stamp-results .card-select').nth(0).click();
  await page.check('input[name="res"][value="2.5"]');
  file = await saveDownload(() => page.click('#download'));
  img = await inspectImage(file.path);
  check(file.name.normalize('NFC').startsWith('도장_홍길동_') && img.px[0][3] === 0 && img.w > 900, `날짜 도장 고해상도 투명 PNG (${img.w}×${img.h})`);
  await page.click('#save-library');
  await page.waitForFunction(() => document.querySelectorAll('#library-grid .lib-item').length === 2);
  check(true, '도장 보관함 저장');
  await page.click('#stamp-cats [data-cat="ring"]');
  await page.waitForFunction(() => document.querySelectorAll('#stamp-results .card').length === 31);
  check(true, '분류 필터 (둘레글자 31가지)');
  await page.click('#stamp-cats [data-cat="seal"]');
  await page.waitForFunction(() => document.querySelectorAll('#stamp-results .card').length === 25);
  check(true, '분류 필터 (인장체 25가지)');
  const sealSubs = await page.locator('#stamp-results .card-label .sub').allTextContents();
  check(sealSubs.length === 25 && sealSubs.every((t) => t === '인장체' || t === '인감체'), `인장체 카드 이름표 (${sealSubs.join(', ')})`);

  await page.click('#stamp-cats [data-cat="all"]');
  await page.check('#stamp-texture');
  await page.check('#stamp-bleed');
  // 세부 옵션은 처음부터 펼쳐져 있다
  check(await page.locator('details.more').evaluate((d) => d.open), '세부 옵션 기본으로 펼침');
  await page.locator('#stamp-rotation').fill('-8');
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(outDir, '5-stamp-effects.png'), fullPage: true });

  await page.fill('#stamp-name', 'Jane Doe');
  await page.waitForFunction(() => document.querySelectorAll('#stamp-results .card').length === 105 && document.querySelector('#stamp-font').dataset.lang === 'en');
  check(await page.locator('#stamp-order').isHidden(), '영문 도장에서 한글 전용 옵션 숨김');
  check((await page.locator('#stamp-results .card-warn').count()) === 0, '영문 도장 글꼴 모두 로드');

  // ── 5) 문서에 넣기
  await page.click('#tab-doc');
  check(await page.locator('#export-panel').isHidden(), '문서 탭에서는 저장 패널 숨김');
  await page.setInputFiles('#doc-file', { name: 'contract.png', mimeType: 'image/png', buffer: await makeImage('doc') });
  await page.waitForSelector('#doc-stage.has-doc');
  await page.click('#doc-add [data-add="stamp"]');
  await page.click('#doc-add [data-add="draw"]');
  check((await page.locator('#doc-stage .overlay').count()) === 2, '문서에 도장·서명 올리기');
  await page.locator('#library-grid [data-act="doc"]').first().click();
  const libAdded = await page.waitForFunction(() => document.querySelectorAll('#doc-stage .overlay').length === 3, null, { timeout: 5000 }).then(() => true, () => false);
  check(libAdded, '보관함 항목 문서에 올리기');
  // 끌어서 옮기기 (넣을 때 화면이 부드럽게 스크롤되므로 멈출 때까지 기다린다)
  await page.waitForTimeout(900);
  const ov = await page.locator('#doc-stage .overlay').first().boundingBox();
  await page.mouse.move(ov.x + ov.width / 2, ov.y + ov.height / 2);
  await page.mouse.down();
  await page.mouse.move(ov.x + ov.width / 2 - 60, ov.y + ov.height / 2 - 120, { steps: 5 });
  await page.mouse.up();
  const ov2 = await page.locator('#doc-stage .overlay').last().boundingBox(); // 선택하면 맨 위(마지막)로 간다
  check(Math.abs(ov2.x - (ov.x - 60)) < 3 && Math.abs(ov2.y - (ov.y - 120)) < 3, '올린 항목 끌어서 옮기기');
  await page.screenshot({ path: join(outDir, '6-doc.png'), fullPage: true });
  file = await saveDownload(() => page.click('#doc-download'));
  img = await inspectImage(file.path, [[5, 5]]);
  check(file.name.normalize('NFC').startsWith('contract_서명완료_') && img.w === 1240 && img.h === 1754 && img.px[0][0] === 255, `완성 문서 원본 해상도 (${file.name})`);

  // ── 6) 작은 동작들
  await page.locator('#doc-stage .overlay').last().focus();
  await page.keyboard.press('Delete');
  check((await page.locator('#doc-stage .overlay').count()) === 2 && await page.evaluate(() => document.activeElement.classList.contains('overlay')), '키보드로 뺀 뒤 초점이 남은 항목으로 간다');
  await page.setInputFiles('#doc-file', { name: 'a.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  await page.waitForFunction(() => document.querySelector('#status-text').textContent.startsWith('PDF'));
  check((await page.locator('#doc-stage .overlay').count()) === 2, 'PDF 를 고르면 안내하고 올린 항목은 그대로 둔다');
  await page.setInputFiles('#doc-file', { name: 'b.png', mimeType: 'image/png', buffer: await makeImage('doc') });
  await page.waitForFunction(() => document.querySelector('#status-text').textContent.includes('2개는 뺐어요'));
  check(true, '문서를 바꾸면 뺀 개수를 알린다');
  check(page.url().endsWith('/#doc'), '주소에 탭 이름이 붙는다');
  await page.reload();
  await page.waitForSelector('#library-grid .lib-item');
  check(await page.locator('#panel-doc').isVisible(), '새로고침해도 같은 탭');
  check((await page.locator('#library-grid .lib-item').count()) === 2, '새로고침해도 보관함이 남는다');
  await page.locator('#library-grid [data-act="del"]').first().click();
  await page.click('#status-action');
  await page.waitForFunction(() => document.querySelectorAll('#library-grid .lib-item').length === 2);
  check(await page.locator('#library-grid img').evaluateAll(async (list) => { await Promise.all(list.map((i) => i.decode())); return list.every((i) => i.naturalWidth > 0); }), '지운 항목을 되돌리면 그림도 살아 있다');
  await page.mouse.move(5, 5);
  await page.locator('#library-title').focus();
  await page.waitForTimeout(3800); // '되살렸어요' 알림이 사라질 때까지
  await page.locator('#library-grid [data-act="del"]').first().click();
  const deletedText = async (left) => {
    await page.waitForFunction((n) => document.querySelectorAll('#library-grid .lib-item').length === n
      && !document.querySelector('#status-action').hidden && document.querySelector('#status').classList.contains('show'), left);
    return page.textContent('#status-text');
  };
  check((await deletedText(1)) === '보관함에서 삭제했어요.', '앞서 되돌린 항목은 다음 삭제 개수에 섞이지 않는다');
  await page.mouse.move(5, 5);
  await page.waitForFunction(() => !document.querySelector('#status').classList.contains('show'), null, { timeout: 12000 });
  check(await page.locator('#status-action').isHidden(), '알림이 사라지면 되돌리기 버튼도 사라진다');
  await page.locator('#library-grid [data-act="del"]').first().click();
  check((await deletedText(0)) === '보관함에서 삭제했어요.', '되돌리기 시간이 지난 항목은 되살아나지 않는다');
  await page.locator('.skip').focus();
  await page.keyboard.press('Enter');
  check(page.url().endsWith('/#doc') && await page.evaluate(() => document.activeElement.id === 'main'), '건너뛰기 링크가 주소의 탭 이름을 지우지 않는다');

  const dropped = await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'a.png', { type: 'image/png' }));
    const e = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  });
  check(dropped, '선택 칸 밖에 파일을 떨어뜨려도 페이지를 떠나지 않는다');

  // 이름도 보관함도 없으면 '모두 지우기'가 나오지 않는다
  const fresh = await (await browser.newContext()).newPage();
  await fresh.goto(`http://localhost:${port}/#stamp`);
  await fresh.click('#stamp-cats [data-cat="ring"]');
  check(await fresh.locator('#panel-stamp').isVisible() && await fresh.locator('#library-clear').isHidden(), "#stamp 주소로 바로 열리고, 지울 것이 없으면 '모두 지우기'를 숨긴다");

  check(errors.length === 0, `콘솔 오류 없음 ${errors.length ? JSON.stringify(errors) : ''}`);
} catch (err) {
  console.error(err);
  failed++;
} finally {
  await browser.close();
  server.kill();
}
console.log(failed ? `\n${failed}개 실패` : '\n모두 통과');
process.exit(failed ? 1 : 0);
