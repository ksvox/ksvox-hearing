const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

export function splitName(name) {
  const parts = (name || '').trim().split(/[\s　]+/).filter(Boolean);
  return { familyName: parts[0] || '', givenName: parts.slice(1).join(' ') };
}
// 氏名は「苗字 名前」で表示する。
// familyName/givenName/name のどれか一方だけにフルネームが残っていても捨てない。
// (例: familyName='金子', givenName='', name='金子 信子' なら「金子 信子」)
export function namePartsOf(x) {
  if (!x) return { familyName: '', givenName: '', name: '' };
  const split = splitName(x.name);
  const familyName = (x.familyName || '').trim() || split.familyName;
  const givenName = (x.givenName || '').trim() || split.givenName;
  const joined = [familyName, givenName].filter(Boolean).join(' ');
  const raw = (x.name || '').trim();
  const name = raw.length > joined.length ? raw : joined;
  return { familyName, givenName, name };
}
export function fullNameOf(x) {
  return namePartsOf(x).name;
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
