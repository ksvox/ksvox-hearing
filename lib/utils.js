const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

export function splitName(name) {
  const parts = (name || '').trim().split(/[\s　]+/).filter(Boolean);
  return { familyName: parts[0] || '', givenName: parts.slice(1).join(' ') };
}
function cleanName(s) {
  const tokens = (s || '').trim().split(/[\s　]+/).filter(Boolean);
  const out = [];
  tokens.forEach((t) => { if (out[out.length - 1] !== t) out.push(t); });
  return out.join(' ');
}
// 氏名は「苗字 名前」で表示する(クロの指示 2026-12-30)。
// 受講者が最初に記入した苗字・名前を使う。既存記録の形がばらばらでも
// 再入力なしでフルネームにする:
//  - familyName='金子', givenName='信子', name='金子'        -> 金子 信子
//  - familyName='金子 信子', givenName='信子'                 -> 金子 信子(重ねない)
//  - familyName='金子信子', givenName='信子'                  -> 金子 信子(重ねない)
//  - familyName='金子', givenName='', name='金子 信子'        -> 金子 信子
//  - name='金子 信子 信子'(すでに重なって保存された記録)      -> 金子 信子
export function namePartsOf(x) {
  if (!x) return { familyName: '', givenName: '', name: '' };
  let familyName = cleanName(x.familyName);
  let givenName = cleanName(x.givenName);
  const rawName = cleanName(x.name);
  // 苗字欄にフルネームが入っている場合は、名前の分を苗字から外す
  if (familyName.includes(' ')) {
    const sp = splitName(familyName);
    if (!givenName) { familyName = sp.familyName; givenName = sp.givenName; }
    else if (familyName === `${sp.familyName} ${givenName}` || familyName.endsWith(` ${givenName}`)) {
      familyName = familyName.slice(0, familyName.length - givenName.length).trim();
    }
  } else if (givenName && familyName.length > givenName.length && familyName.endsWith(givenName)) {
    familyName = familyName.slice(0, familyName.length - givenName.length);
  }
  // 名前欄にフルネームが入っている場合も同様に外す
  if (givenName.includes(' ') && familyName && givenName.startsWith(`${familyName} `)) {
    givenName = givenName.slice(familyName.length + 1).trim();
  }
  // name欄から不足分を補う(nameにすでに名前が含まれる場合は足さない)
  const fromName = splitName(rawName);
  if (!familyName) familyName = fromName.familyName;
  if (!givenName && fromName.givenName) givenName = fromName.givenName;
  if (!givenName && rawName && familyName && rawName !== familyName
      && rawName.startsWith(familyName)) {
    givenName = rawName.slice(familyName.length).trim();
  }
  const joined = [familyName, givenName].filter(Boolean).join(' ');
  // name欄の方が情報が多い(空白なしフルネーム等)場合だけそちらを使う。
  // ただし苗字・名前の両方が分かっている時は joined を正とする
  const name = (familyName && givenName) ? joined
    : (rawName.length > joined.length ? rawName : joined);
  const parts = splitName(name);
  return {
    familyName: familyName || parts.familyName,
    givenName: givenName || parts.givenName,
    name,
  };
}
// 同じ語の繰り返し(「金子 信子 金子 信子」)や、つなげた形との併記
// (「金子信子 金子 信子」)を取り除く
export function uniqueName(s) {
  const tokens = [...new Set((s || '').split(/[\s　]+/).filter(Boolean))];
  return tokens.filter((t) => !tokens.some((a) => a !== t
    && tokens.some((b) => b !== t && a !== b && a + b === t))).join(' ');
}
export function fullNameOf(x) {
  return uniqueName(namePartsOf(x).name);
}
// 一覧用データ(hearings)とシート本体(answers)の両方から氏名を集める。
// どちらか一方にしか名前が残っていなくてもフルネームにする
export function bestNameParts(...sources) {
  const merged = { familyName: '', givenName: '', name: '' };
  sources.forEach((src) => {
    if (!src) return;
    const p = namePartsOf(src);
    if (!merged.familyName && p.familyName) merged.familyName = p.familyName;
    if (!merged.givenName && p.givenName) merged.givenName = p.givenName;
    if (p.name.length > merged.name.length) merged.name = p.name;
  });
  return namePartsOf(merged);
}

export function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatDate(s, withWeek = false) {
  if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  const base = `${y}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
  if (!withWeek) return base;
  return `${base}(${WEEK[new Date(y, m - 1, d).getDay()]})`;
}

// 受講日から31日後の日付(入門期限。この日を過ぎたらシートの中身を削除)
export function expireDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d + 31);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export function daysUntil(s) {
  const [y, m, d] = s.split('-').map(Number);
  const now = new Date();
  const a = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((new Date(y, m - 1, d) - a) / 86400000);
}

export function newId() {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 8);
  return `h${t}${r}`;
}

export function calcAge(birth) {
  if (!birth || !birth.y || !birth.m || !birth.d) return null;
  const now = new Date();
  let age = now.getFullYear() - birth.y;
  if (now.getMonth() + 1 < birth.m || (now.getMonth() + 1 === birth.m && now.getDate() < birth.d)) age -= 1;
  return age;
}

export async function hashPin(pin) {
  const data = new TextEncoder().encode(`ksvox-hearing:${pin}`);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function quiet(promise) {
  if (promise && promise.catch) promise.catch((e) => console.warn('保存エラー:', e));
}

export function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

// 未入門・退学の記録年月(「2026-12」)。削除後は年月・区分・名前だけを残す。
// 旧記録(closedYearMonthがないもの)は退学日／入門期限の月から求める
export function closedYearMonthOf(r) {
  if (!r) return '';
  if (r.closedYearMonth) return r.closedYearMonth;
  if (r.status === 'withdrawn' && r.withdrawnAt) return r.withdrawnAt.slice(0, 7);
  if (r.status === 'notEnrolled' && r.date) return expireDate(r.date).slice(0, 7);
  return r.date ? r.date.slice(0, 7) : '';
}

export function formatYearMonth(ym) {
  if (!ym) return '';
  const [y, m] = ym.split('-').map(Number);
  return `${y}年${m}月`;
}

// 入門期限(お試し受講日から31日後)を「2027年1月31日」の形で
export function deadlineText(s) {
  const e = expireDate(s);
  const [y, m, d] = e.split('-').map(Number);
  return `${y}年${m}月${d}日`;
}
