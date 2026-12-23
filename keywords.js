/* 關鍵字建議：點一下加入或拿掉，跟同一個表單的關鍵字輸入框同步 */
(function () {
  'use strict';
  const WORDS = ['影片', '影音', '宣傳片', '形象影片', '微電影', '紀錄片', '短片', '拍攝', '記錄', '紀錄', '動畫',
    '直播', '空拍', '剪輯', '後製', '數位課程', '線上課程', 'Podcast', 'MV'];
  const EXCLUDE = ['-監視', '-攝影機', '-錄影機', '-紀錄器', '-記錄器', '-設備', '-器材', '-會議紀錄', '-會議記錄',
    '-逐字', '-聽打', '-無人機'];
  const field = box => box.closest('form').elements.namedItem('q');

  function parse(text) {
    const parts = text.trim().split(/\s+/);
    const ex = parts.filter(w => w.length > 1 && w.startsWith('-'));
    const rest = parts.filter(w => !(w.length > 1 && w.startsWith('-'))).join(' ');
    return {ex, ors: rest.split(/\s+OR\s+/).map(w => w.trim()).filter(Boolean)};
  }
  function chip(label, on, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.setAttribute('aria-pressed', String(on));
    b.addEventListener('click', onClick);
    return b;
  }
  function draw() {
    for (const box of document.querySelectorAll('.chips')) {
      const input = field(box), {ors, ex} = parse(input.value);
      const set = (o, e) => { input.value = [o.join(' OR '), ...e].filter(Boolean).join(' '); draw(); };
      const title = document.createElement('span');
      title.textContent = '建議關鍵字：';
      const allEx = EXCLUDE.every(w => ex.includes(w));
      box.replaceChildren(title,
        ...WORDS.map(w => chip(w, ors.includes(w), () => set(ors.includes(w) ? ors.filter(x => x !== w) : [...ors, w], ex))),
        chip('排除設備、監視器、會議紀錄', allEx,
          () => set(ors, allEx ? ex.filter(w => !EXCLUDE.includes(w)) : [...new Set([...ex, ...EXCLUDE])])));
    }
  }
  document.addEventListener('input', e => { if (e.target.name === 'q') draw(); });
  // 換頁或按返回時，主程式會改寫輸入框，等它寫完再重畫
  addEventListener('hashchange', () => setTimeout(draw, 0));
  addEventListener('popstate', () => setTimeout(draw, 0));
  setTimeout(draw, 0);
})();
