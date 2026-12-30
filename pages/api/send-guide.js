// 案内メール送信。先生が「案内メールを送る」を押したときだけ送る(自動配信ではない)。
// iPad/スマホなど端末による制限はない。送信はすべてサーバー側で行う。
//
// 時間切れ対策(2026-12-30):
//  旧版は「受け口PHP最大30秒 → SMTP465 → SMTP587」を順番に全部試すため、
//  合計が画面側の75秒を超え、理由が返る前に画面だけ時間切れになっていた。
//  本版はサーバー全体を50秒以内に収め、画面側(65秒)より必ず先に結果を返す。
//  受け口PHPが時間切れの場合は、届いたかどうか不明なのでSMTPへは切り替えない
//  (二重送信防止)。受け口が「送っていない」と分かるエラー(合言葉違い等)の
//  ときだけ、SMTPを試す。
//
// 送信経路:
//  1) ロリポップのレンタルサーバー(ksvox.net側)に置いた受け口PHP経由【推奨】
//     環境変数: MAIL_RELAY_URL / MAIL_RELAY_SECRET
//  2) SMTP直接(smtp.lolipop.jp。SMTP_PORTのポートを試し、接続できない場合だけ
//     もう一方を短時間で試す)
//     環境変数: SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS
// 共通の環境変数:
//   GUIDE_BANK_INFO 初期費用の振込先(1行)。公開リポジトリに書かないため環境変数に置く
//   MAIL_FROM       info@ksvox.net(省略時はSMTP_USER、それもなければinfo@ksvox.net)
//   FIREBASE_API_KEY  ログイン確認用(既存の環境変数と同じもの)
//
// 設定確認: POST { checkOnly: true } で、メールを送らずに
//  環境変数の有無・受け口PHPのURLと合言葉・SMTP接続可否を確認できる。
//
// 2026-12-30 v6: 添付はHTMLではなくPDF。保存済みHTMLをサーバー側で
// PDFに変換して添付する(画面から大きなデータを送らない形は維持)。
// 2026-12-30 v5: ログイン確認は X-Id-Token ヘッダーで受け取る。
// 2026-12-30 v4: 本番で確認した403の原因は、デプロイナウ前段
// (CloudFront/WAF)が約16KBを超えるPOST本文を「403 Request blocked」で
// 遮断すること。診断結果HTML(数百KB)を画面から送ると、サーバーに届く前に
// 403になる。そこで添付は画面から送らず、保存済みシートのIDだけを受け取り、
// サーバーがFirestoreから診断結果HTMLを読み取って添付する(本文は数百バイト)。
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { GUIDE_SUBJECT, guideMailText } from '../../lib/guideMail';
import { deadlineText } from '../../lib/utils';
import { diagnosisHtmlToPdf } from '../../lib/diagnosisPdf';

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

const AUTH_MS = 8000;
const RELAY_MS = 25000;
const RELAY_CHECK_MS = 10000;
const SMTP_ATTEMPT_MS = 15000;
const SMTP_CHECK_MS = 10000;
const SERVER_BUDGET_MS = 50000;

function timeoutSignal(ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(timer) };
}

function withDeadline(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(label);
      e.code = 'ETIMEDOUT';
      reject(e);
    }, ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const TEACHER_EMAILS = ['info@ksvox.net', 'nobu@ksvox.net'];
let certCache = { at: 0, certs: null };

function decodeJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const dec = (x) => JSON.parse(Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return { header: dec(parts[0]), payload: dec(parts[1]), signed: `${parts[0]}.${parts[1]}`,
      signature: Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64') };
  } catch (e) {
    return null;
  }
}

// FirebaseのIDトークンの署名をGoogleの公開鍵で直接確かめる。
// identitytoolkitへの問い合わせだけに頼ると、失敗理由が分からなかったため。
async function verifyJwtSignature(jwt) {
  if (!jwt || !jwt.header.kid) return '署名情報がありません';
  if (Date.now() - certCache.at > 3600000 || !certCache.certs) {
    const t = timeoutSignal(AUTH_MS);
    try {
      const r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
        { signal: t.signal });
      if (!r.ok) return `公開鍵を取得できませんでした(HTTP ${r.status})`;
      certCache = { at: Date.now(), certs: await r.json() };
    } catch (e) {
      return `公開鍵を取得できませんでした(${(e && e.name) || e})`;
    } finally {
      t.done();
    }
  }
  const cert = certCache.certs[jwt.header.kid];
  if (!cert) return '公開鍵が見つかりませんでした';
  try {
    const ok = crypto.createVerify('RSA-SHA256').update(jwt.signed).verify(cert, jwt.signature);
    return ok ? '' : '署名が合いませんでした';
  } catch (e) {
    return `署名確認でエラー(${(e && e.message) || e})`;
  }
}

async function verifyTeacher(req) {
  // ログイン情報は Authorization ではなく X-Id-Token で受け取る
  // (クロの指示 2026-12-30。前段で Authorization が止められる対策)
  const token = String(req.headers['x-id-token'] || '').trim();
  const apiKey = (process.env.FIREBASE_API_KEY || '').trim();
  const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (!token) return { ok: false, reason: 'ログイン確認ができませんでした（詳細: ログイン情報が送られていません）。もう一度ログインしてから送ってください。' };
  const jwt = decodeJwt(token);
  if (!jwt) return { ok: false, reason: 'ログイン確認ができませんでした（詳細: ログイン情報の形式が違います）。もう一度ログインしてから送ってください。' };
  const pl = jwt.payload || {};
  const detail = `アカウント=${pl.email || '不明'} / 対象=${pl.aud || '不明'} / 有効期限=${pl.exp ? new Date(pl.exp * 1000).toISOString() : '不明'}`;
  if (pl.exp && pl.exp * 1000 < Date.now()) {
    return { ok: false, reason: `ログイン確認ができませんでした（詳細: ログインの有効期限切れ。${detail}）。一度ログアウトして、もう一度ログインしてから送ってください。` };
  }
  if (projectId && pl.aud !== projectId) {
    return { ok: false, reason: `ログイン確認ができませんでした（詳細: ログイン先が違います。${detail} / サーバー側=${projectId}）。一度ログアウトして、もう一度ログインしてから送ってください。` };
  }
  const sigError = await verifyJwtSignature(jwt);
  if (sigError) {
    // 公開鍵が取れない場合だけ、従来の問い合わせ方式へ切り替える
    if (apiKey) {
      const t = timeoutSignal(AUTH_MS);
      try {
        const r = await fetch(
          `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken: token }), signal: t.signal }
        );
        const data = await r.json().catch(() => ({}));
        if (r.ok && data.users && data.users[0]) {
          const email = data.users[0].email;
          return TEACHER_EMAILS.includes(email)
            ? { ok: true, email, token }
            : { ok: false, reason: `このアカウント（${email}）では案内メールを送れません。` };
        }
        const code = (data.error && data.error.message) || `HTTP ${r.status}`;
        return { ok: false, reason: `ログイン確認ができませんでした（詳細: ${sigError} / 問い合わせ結果=${code} / ${detail}）。一度ログアウトして、もう一度ログインしてから送ってください。` };
      } catch (e) {
        return { ok: false, reason: `ログイン確認ができませんでした（詳細: ${sigError} / 問い合わせ失敗=${(e && e.name) || e} / ${detail}）。少し待って、もう一度送ってください。` };
      } finally {
        t.done();
      }
    }
    return { ok: false, reason: `ログイン確認ができませんでした（詳細: ${sigError} / ${detail}）。一度ログアウトして、もう一度ログインしてから送ってください。` };
  }
  if (!TEACHER_EMAILS.includes(pl.email)) {
    return { ok: false, reason: `このアカウント（${pl.email || '不明'}）では案内メールを送れません。` };
  }
  return { ok: true, email: pl.email, token };
}

// 保存済みシートから診断結果HTMLを読み取る(画面から大きな添付を送らないため)。
// 先生のログイン情報で読むので、Firestoreのルールで許可された範囲だけ読める。
async function fetchDiagnosisHtml(token, hearingId) {
  const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (!projectId) return { error: 'サーバー側のFirebase設定（FIREBASE_PROJECT_ID）が未設定です。' };
  if (!/^[A-Za-z0-9_-]+$/.test(String(hearingId || ''))) return { error: 'シートのIDが正しくありません。' };
  const t = timeoutSignal(10000);
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/hearingSheets/${encodeURIComponent(hearingId)}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: t.signal });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const code = (data.error && (data.error.status || data.error.message)) || `HTTP ${r.status}`;
      return { error: `保存済みの診断結果を読み取れませんでした（${code}）。シートを保存してから、もう一度送ってください。` };
    }
    const html = data.fields && data.fields.voiceDiagnosis
      && data.fields.voiceDiagnosis.mapValue && data.fields.voiceDiagnosis.mapValue.fields
      && data.fields.voiceDiagnosis.mapValue.fields.html
      && data.fields.voiceDiagnosis.mapValue.fields.html.stringValue;
    if (!html) return { error: '保存済みシートに診断結果が見つかりませんでした。音声診断をして保存してから、もう一度送ってください。' };
    return { html };
  } catch (e) {
    return { error: `保存済みの診断結果を読み取れませんでした（${(e && e.name) || e}）。少し待って、もう一度送ってください。` };
  } finally {
    t.done();
  }
}

function readConfig() {
  const host = (process.env.SMTP_HOST || '').trim();
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const relayUrl = (process.env.MAIL_RELAY_URL || '').trim();
  const relaySecret = (process.env.MAIL_RELAY_SECRET || '').trim();
  const bank = (process.env.GUIDE_BANK_INFO || '').replace(/\\n/g, '\n').trim();
  return {
    host, user, pass, relayUrl, relaySecret, bank,
    hasRelay: !!(relayUrl && relaySecret),
    hasSmtp: !!(host && user && pass),
    firstPort: Number((process.env.SMTP_PORT || '465').trim()) || 465,
  };
}

function makeTransporter({ host, port, user, pass }) {
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    family: 4,
    connectionTimeout: 6000,
    greetingTimeout: 6000,
    socketTimeout: 12000,
    dnsTimeout: 6000,
    auth: { user, pass },
  });
}

async function sendOnce(cfg, port, mail) {
  const transporter = makeTransporter({ ...cfg, port });
  try {
    await withDeadline(transporter.sendMail(mail), SMTP_ATTEMPT_MS, `SMTPポート${port}で時間切れ`);
  } finally {
    transporter.close();
  }
}

function describeSmtpError(e, triedPorts) {
  const code = (e && (e.code || e.responseCode)) || '';
  const ports = triedPorts.join('・');
  if (code === 'EAUTH' || code === 535) {
    return `SMTP: メールサーバーにログインできませんでした。環境変数 SMTP_USER / SMTP_PASS（メールパスワード）が合っているか確認してください。（エラー: ${code}）`;
  }
  if (['ETIMEDOUT', 'ECONNREFUSED', 'ESOCKET', 'ECONNECTION', 'EDNS', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return `SMTP: メールサーバーに接続できませんでした（ポート${ports}）。デプロイナウからSMTP接続が通っていない可能性があります。（エラー: ${code}）`;
  }
  const detail = (e && (e.response || e.message)) || '';
  return `SMTP: 送れませんでした。${detail}（エラー: ${code || '不明'}）`;
}

// 受け口PHPへ渡す。err.definite=true は「メールは送られていない」と
// 確定できる失敗で、その場合だけSMTPへ切り替えてよい。
async function sendViaRelay(cfg, mail, diagnosisPdf) {
  const t = timeoutSignal(RELAY_MS);
  try {
    const r = await fetch(cfg.relayUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: cfg.relaySecret,
        to: mail.to,
        from: mail.from,
        subject: mail.subject,
        text: mail.text,
        attachment: diagnosisPdf
          ? { filename: '音声診断結果.pdf', contentType: 'application/pdf', contentB64: diagnosisPdf.toString('base64') }
          : null,
      }),
      signal: t.signal,
      redirect: 'error',
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.ok) {
      const detail = (data && data.error) || `受け口がHTTP ${r.status}を返しました`;
      const err = new Error(`受け口PHP: ${detail}（HTTP ${r.status}）`);
      err.definite = true;
      throw err;
    }
    return data;
  } catch (e) {
    if (e && e.definite) throw e;
    if (e && e.name === 'AbortError') {
      const err = new Error('受け口PHP: 時間切れになりました。届いたかどうか分からないため、別の経路では送り直していません。メールが届いていないか確認してから、もう一度送ってください。');
      err.definite = false;
      throw err;
    }
    const err = new Error(`受け口PHP: 接続できませんでした。環境変数 MAIL_RELAY_URL が合っているか確認してください。（${(e && e.message) || e}）`);
    err.definite = true;
    throw err;
  } finally {
    t.done();
  }
}

// 設定確認(メールは送らない)。両経路を並行して調べ、約10秒で結果を返す。
async function checkConfig(cfg, authInfo, body) {
  const lines = [];
  lines.push(`ログイン確認: OK（${authInfo.email}）`);
  lines.push(`環境変数: 受け口PHP ${cfg.hasRelay ? '設定あり' : '未設定'} / SMTP ${cfg.hasSmtp ? '設定あり' : '未設定'} / 振込先 GUIDE_BANK_INFO ${cfg.bank ? '設定あり' : '未設定'}`);
  if (body && body.hearingId && body.hasDiagnosis) {
    const got = await fetchDiagnosisHtml(authInfo.token, body.hearingId);
    if (got.html) {
      try {
        const pdf = diagnosisHtmlToPdf(got.html);
        lines.push(`添付: 保存済みの診断結果からPDFを作れました（音声診断結果.pdf、約${Math.round(pdf.length / 1024)}KB）。`);
      } catch (e) {
        lines.push(`添付: 診断結果のPDF作成に失敗しました（${(e && e.message) || e}）。`);
      }
    } else {
      lines.push(`添付: ${got.error}`);
    }
  }
  const jobs = [];

  if (cfg.hasRelay) {
    jobs.push((async () => {
      const t = timeoutSignal(RELAY_CHECK_MS);
      try {
        const r = await fetch(cfg.relayUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret: cfg.relaySecret, checkOnly: true }),
          signal: t.signal,
          redirect: 'error',
        });
        const data = await r.json().catch(() => null);
        if (r.ok && data && data.ok && data.checkOnly) {
          return '受け口PHP: URLと合言葉が合っています。送信できます。';
        }
        if (data && data.error) {
          // 旧版の受け口は checkOnly を知らず、合言葉照合の後に宛先で弾く
          if (/宛先|件名または本文/.test(data.error)) {
            return '受け口PHP: URLと合言葉は合っています。ただし受け口PHPが旧版です。新しい send-guide-relay.php に置き換えてください（合言葉は今のまま）。';
          }
          return `受け口PHP: ${data.error}（HTTP ${r.status}）`;
        }
        return `受け口PHP: 応答が想定と違います（HTTP ${r.status}）。MAIL_RELAY_URL が受け口PHPのURLか確認してください。`;
      } catch (e) {
        if (e && e.name === 'AbortError') {
          return '受け口PHP: 10秒待っても応答がありません。MAIL_RELAY_URL の置き場所か、レンタルサーバー側の状態を確認してください。';
        }
        return `受け口PHP: 接続できませんでした。（${(e && e.message) || e}）MAIL_RELAY_URL を確認してください。`;
      } finally {
        t.done();
      }
    })());
  }

  if (cfg.hasSmtp) {
    jobs.push((async () => {
      const transporter = makeTransporter({ ...cfg, port: cfg.firstPort });
      try {
        await withDeadline(transporter.verify(), SMTP_CHECK_MS, 'SMTP確認で時間切れ');
        return `SMTP: ${cfg.host} ポート${cfg.firstPort} へ接続とログインができました。`;
      } catch (e) {
        return describeSmtpError(e, [cfg.firstPort]);
      } finally {
        transporter.close();
      }
    })());
  }

  const results = await Promise.all(jobs);
  return lines.concat(results).join('\n');
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POSTのみ' });
    return;
  }
  const auth = await verifyTeacher(req);
  if (!auth.ok) {
    res.status(401).json({ error: auth.reason });
    return;
  }

  const cfg = readConfig();
  const body = req.body || {};

  if (body.checkOnly) {
    const report = await checkConfig(cfg, auth, body);
    res.status(200).json({ ok: true, checkOnly: true, report });
    return;
  }

  const { to, name, type, date } = body;
  let diagnosisHtml = '';
  if (body.hearingId && body.hasDiagnosis) {
    const got = await fetchDiagnosisHtml(auth.token, body.hearingId);
    if (!got.html) {
      res.status(502).json({ error: got.error });
      return;
    }
    diagnosisHtml = got.html;
  }
  if (!diagnosisHtml && body.diagnosisHtmlB64) {
    try {
      diagnosisHtml = Buffer.from(String(body.diagnosisHtmlB64), 'base64').toString('utf8');
    } catch (e) {
      diagnosisHtml = '';
    }
  } else if (!diagnosisHtml && body.diagnosisHtml) {
    diagnosisHtml = String(body.diagnosisHtml);
  }
  const attachmentKb = diagnosisHtml ? Math.round(Buffer.byteLength(diagnosisHtml, 'utf8') / 1024) : 0;

  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
    res.status(400).json({ error: '宛先メールアドレスが正しくありません。' });
    return;
  }
  if (!cfg.hasRelay && !cfg.hasSmtp) {
    res.status(500).json({
      error: 'メール送信の設定が未完了です。環境変数 MAIL_RELAY_URL / MAIL_RELAY_SECRET（受け口PHP）か、SMTP_HOST / SMTP_USER / SMTP_PASS を設定してください。',
    });
    return;
  }
  if (type !== 'counseling' && !cfg.bank) {
    res.status(500).json({
      error: '振込先が未設定です。デプロイナウの環境変数に GUIDE_BANK_INFO（振込先1行）を追加してから送ってください。',
    });
    return;
  }
  if (diagnosisHtml && diagnosisHtml.length > 3 * 1024 * 1024) {
    res.status(413).json({
      error: `診断結果の添付が大きすぎて送れません（約${attachmentKb}KB）。音声診断をやり直してから送ってください。`,
    });
    return;
  }

  let diagnosisPdf = null;
  if (diagnosisHtml) {
    try {
      diagnosisPdf = diagnosisHtmlToPdf(diagnosisHtml);
    } catch (e) {
      console.error('診断結果PDF作成エラー', e && e.message);
      res.status(502).json({
        error: `診断結果のPDFを作成できませんでした（${(e && e.message) || e}）。音声診断をやり直して保存してから、もう一度送ってください。この表示をそのままシロに伝えてください。`,
      });
      return;
    }
  }
  const pdfKb = diagnosisPdf ? Math.round(diagnosisPdf.length / 1024) : 0;

  const deadline = date ? deadlineText(date) : '';
  const mail = {
    from: (process.env.MAIL_FROM || '').trim() || cfg.user || 'info@ksvox.net',
    to,
    subject: GUIDE_SUBJECT,
    text: guideMailText(type, name, deadline, cfg.bank),
    attachments: diagnosisPdf
      ? [{ filename: '音声診断結果.pdf', content: diagnosisPdf, contentType: 'application/pdf' }]
      : [],
  };

  const errors = [];

  if (cfg.hasRelay) {
    try {
      await sendViaRelay(cfg, mail, diagnosisPdf);
      res.status(200).json({ ok: true, via: 'relay', attachmentKb: pdfKb });
      return;
    } catch (e) {
      errors.push(e.message);
      console.error('案内メール送信エラー(relay)', e && e.message);
      if (!e.definite) {
        res.status(502).json({
          error: `メールを送れませんでした。${errors.join(' / ')}（添付PDF 約${pdfKb}KB）この表示をそのままシロに伝えてください。`,
        });
        return;
      }
    }
  }

  if (cfg.hasSmtp) {
    const ports = cfg.firstPort === 587 ? [587, 465] : [465, 587];
    const tried = [];
    let lastError = null;
    for (const port of ports) {
      if (elapsed() + SMTP_ATTEMPT_MS > SERVER_BUDGET_MS) break;
      tried.push(port);
      try {
        // eslint-disable-next-line no-await-in-loop
        await sendOnce(cfg, port, mail);
        res.status(200).json({ ok: true, via: 'smtp', port, attachmentKb: pdfKb });
        return;
      } catch (e) {
        lastError = e;
        console.error(`案内メール送信エラー(smtp port=${port})`, e && e.code, e && e.message);
        const code = e && (e.code || e.responseCode);
        if (code === 'EAUTH' || code === 535 || code === 'ETIMEDOUT') break;
      }
    }
    if (tried.length) errors.push(describeSmtpError(lastError, tried));
  }

  res.status(502).json({
    error: `メールを送れませんでした。${errors.join(' / ')}（添付PDF 約${pdfKb}KB）この表示をそのままシロに伝えてください。`,
  });
}
