// 對照測試：同一個查詢分別跑 Python 原版（tools/pcc.py）與網頁版（pcc.js），逐欄比對。
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

vm.runInThisContext(readFileSync(new URL('../pcc.js', import.meta.url), 'utf8'));
const PCC = globalThis.PCC;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CASES = [
  ['new', 'new', ['影片 OR 宣傳片', '--days', '3'], {q: '影片 OR 宣傳片', days: 3}],
  ['search', 'search', ['宣傳影片 OR 形象影片', '--open', '--limit', '15'], {q: '宣傳影片 OR 形象影片', open: 1, limit: 15}],
  ['case', 'case', ['3.82.25', '1151214A'], {unit: '3.82.25', job: '1151214A'}],
  ['vendor', 'vendor', ['無有有限公司', '--years', '3', '--limit', '40'], {name: '無有有限公司', years: 3, limit: 40}],
  ['unit', 'unit', ['新竹市政府', '--q', '影片 OR 宣傳', '--years', '3', '--limit', '30'], {unit: '新竹市政府', q_f: '影片 OR 宣傳', years: 3, limit: 30}],
  ['market', 'market', ['宣傳影片', '--years', '3', '--pages', '4', '--sample', '30'], {q: '宣傳影片', years: 3, pages: 4, sample: 30}],
  ['retender', 'retender', ['宣傳影片 OR 形象影片', '--pages', '4'], {q: '宣傳影片 OR 形象影片', pages: 4}],
  ['price', 'price', ['3.82.25', '1151214A', '--q', '空拍', '--years', '3', '--sample', '20'], {unit: '3.82.25', job: '1151214A', q_f: '空拍', years: 3, sample: 20}],
  ['h2h', 'h2h', ['無有有限公司', '寅禾室內裝修有限公司', '--years', '5'], {a: '無有有限公司', b: '寅禾室內裝修有限公司', years: 5}],
];

function diff(a, b, path, out) {
  if (out.length > 30) return;
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (a && typeof a === 'object' && b && typeof b === 'object') {
    if (Array.isArray(a) !== Array.isArray(b)) { out.push(path + ' 型態不同'); return; }
    if (Array.isArray(a)) {
      if (a.length !== b.length) out.push(`${path} 長度 py=${a.length} js=${b.length}`);
      for (let i = 0; i < Math.min(a.length, b.length); i++) diff(a[i], b[i], `${path}[${i}]`, out);
      return;
    }
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (k !== 'partial_warning') diff(a[k], b[k], `${path}.${k}`, out);
    return;
  }
  const n = v => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v);
  if (n(a) !== n(b)) out.push(`${path}: py=${JSON.stringify(a)} js=${JSON.stringify(b)}`.slice(0, 240));
}

const only = process.argv.slice(2);
let bad = 0;
for (const [name, cmd, pyArgs, jsParams] of CASES) {
  if (only.length && !only.includes(name)) continue;
  let py;
  try { py = JSON.parse(execFileSync('python3', ['tools/pcc.py', cmd, ...pyArgs], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 900000})); }
  catch (e) { try { py = JSON.parse(e.stdout); } catch { py = {error: 'python 失敗'}; } }
  await sleep(5000);
  const t0 = Date.now();
  const js = await PCC.run(cmd, jsParams, {});
  const d = [];
  diff(py, js, name, d);
  const pw = [py.partial_warning, js.partial_warning].filter(Boolean);
  console.log(`\n=== ${name}：${d.length ? '有差異 ' + d.length : '一致'}（網頁版 ${Math.round((Date.now() - t0) / 1000)} 秒）${py.error ? ' py錯誤：' + py.error : ''}${js.error ? ' js錯誤：' + js.error : ''}`);
  if (pw.length) console.log('  限流警告：', pw.join(' / '));
  d.forEach(x => console.log('  ' + x));
  if (d.length || py.error || js.error) bad++;
  await sleep(15000);
}
console.log(`\n完成，${bad} 項需要檢查`);
