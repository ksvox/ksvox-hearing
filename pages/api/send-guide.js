// 案内メール送信。先生が「案内メールを送る」を押したときだけ送る(自動配信ではない)。
// 送信元 info@ksvox.net は、ロリポップのメールサーバー(smtp.lolipop.jp)へ
// そのアドレスとパスワードでログインして送ることで実現する。
// 必要な環境変数(デプロイナウ側に設定):
//   SMTP_HOST       例 smtp.lolipop.jp
//   SMTP_PORT       465(SSL) または 587。つながらない場合はもう一方へ自動で切り替える
//   SMTP_USER       info@ksvox.net
//   SMTP_PASS       info@ksvox.net のメールパスワード
//   GUIDE_BANK_INFO 初期費用の振込先(1行)。公開リポジトリに書かないため環境変数に置く
//   MAIL_FROM       info@ksvox.net(省略時はSMTP_USER)
//   FIREBASE_API_KEY  ログイン確認用(既存の環境変数と同じもの)
import nodemailer from 'nodemailer';
import { GUIDE_SUBJECT, guideMailText } from '../../lib/guideMail';
import { deadlineText } from '../../lib/utils';

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

// 無限に待たないための上限。以前はタイムアウト指定がなく、
// 接続が止まると画面が「送信中…」のまま何分も戻らなかった。
const CONNECT_MS = 8000; // 接続が開くまで
const GREETING_MS = 8000; // サーバーの応答が来るまで
const SOCKET_MS = 20000; // 送信中の無応答

async function verifyTeacher(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const apiKey = process.env.FIREBASE_API_KEY || '';
  if (!token || !apiKey) return { ok: false, reason: 'ログイン確認ができませんでした。もう一度ログインしてから送ってください。' };
  try {
    const r = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token }),
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!r.ok) return { ok: false, reason: 'ログイン確認ができませんでした。もう一度ログインしてから送ってください。' };
    const data = await r.json();
    const email = data.users && data.users[0] && data.users[0].email;
    return email === 'info@ksvox.net'
      ? { ok: true }
      : { ok: false, reason: 'このアカウントでは案内メールを送れません。' };
  } catch (e) {
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return {
      ok: false,
      reason: timedOut
        ? 'ログイン確認で時間切れになりました。少し待って、もう一度送ってください。'
        : 'ログイン確認ができませんでした。もう一度ログインしてから送ってください。',
    };
  }
}

function sendOnce({ host, port, user, pass, mail }) {
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465, // 465=最初からSSL / 587=STARTTLS
    requireTLS: port !== 465,
    family: 4, // IPv6側で止まる事故を避ける
    connectionTimeout: CONNECT_MS,
    greetingTimeout: GREETING_MS,
    socketTimeout: SOCKET_MS,
    dnsTimeout: CONNECT_MS,
    auth: { user, pass },
  });
  return transporter.sendMail(mail).finally(() => transporter.close());
}

function describeError(e, triedPorts) {
  const code = (e && (e.code || e.responseCode)) || '';
  const ports = triedPorts.join('・');
  if (code === 'EAUTH' || code === 535) {
    return `メールサーバーにログインできませんでした。環境変数 SMTP_USER / SMTP_PASS（メールパスワード）が合っているか確認してください。（エラー: ${code}）`;
  }
  if (['ETIMEDOUT', 'ECONNREFUSED', 'ESOCKET', 'ECONNECTION', 'EDNS', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return `メールサーバーに接続できませんでした（ポート${ports}）。デプロイナウからメール送信の接続が通っていない可能性があります。この表示をそのままシロに伝えてください。（エラー: ${code}）`;
  }
  const detail = (e && (e.response || e.message)) || '';
  return `メールを送れませんでした。${detail}（エラー: ${code || '不明'}）この表示をそのままシロに伝えてください。`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POSTのみ' });
    return;
  }
  const auth = await verifyTeacher(req);
  if (!auth.ok) {
    res.status(401).json({ error: auth.reason });
    return;
  }
  const { to, name, type, date, diagnosisHtml } = req.body || {};
  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
    res.status(400).json({ error: '宛先メールアドレスが正しくありません。' });
    return;
  }
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) {
    res.status(500).json({
      error: 'メール送信の設定が未完了です。環境変数 SMTP_HOST / SMTP_USER / SMTP_PASS を設定してください。',
    });
    return;
  }
  // 振込先は環境変数から。お試し用文面にだけ必要なので、未設定のまま送らない。
  const bank = (process.env.GUIDE_BANK_INFO || '').replace(/\\n/g, '\n').trim();
  if (type !== 'counseling' && !bank) {
    res.status(500).json({
      error: '振込先が未設定です。デプロイナウの環境変数に GUIDE_BANK_INFO（振込先1行）を追加してから送ってください。',
    });
    return;
  }
  if (diagnosisHtml && diagnosisHtml.length > 3 * 1024 * 1024) {
    res.status(413).json({
      error: '診断結果の添付が大きすぎて送れません。音声診断をやり直してから送ってください。',
    });
    return;
  }
  const deadline = date ? deadlineText(date) : '';
  const mail = {
    from: process.env.MAIL_FROM || user,
    to,
    subject: GUIDE_SUBJECT,
    text: guideMailText(type, name, deadline, bank),
    attachments: diagnosisHtml
      ? [{ filename: '音声診断結果.html', content: diagnosisHtml, contentType: 'text/html; charset=utf-8' }]
      : [],
  };
  const firstPort = Number(process.env.SMTP_PORT || 465);
  const ports = firstPort === 587 ? [587, 465] : [465, 587];
  const tried = [];
  let lastError = null;
  for (const port of ports) {
    tried.push(port);
    try {
      await sendOnce({ host, port, user, pass, mail });
      res.status(200).json({ ok: true, port });
      return;
    } catch (e) {
      lastError = e;
      console.error(`メール送信エラー(port=${port})`, e && e.code, e && e.message);
      // パスワード違いはポートを変えても直らないので、すぐ理由を出す
      if (e && (e.code === 'EAUTH' || e.responseCode === 535)) break;
    }
  }
  res.status(502).json({ error: describeError(lastError, tried) });
}
