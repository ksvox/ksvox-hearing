// 案内メール送信。先生が「案内メールを送る」を押したときだけ送る(自動配信ではない)。
// iPad/スマホなど端末による制限はない。送信はすべてサーバー側で行う。
//
// 送信経路は2つ。どちらか一方でも通れば送れる。
//  1) ロリポップのレンタルサーバー(ksvox.net側)に置いた受け口PHP経由【推奨】
//     デプロイナウからSMTP接続(465/587)が通らない場合でも、こちらはHTTPSなので通る。
//     環境変数: MAIL_RELAY_URL(受け口PHPのURL) / MAIL_RELAY_SECRET(PHP側と同じ合言葉)
//  2) SMTP直接(smtp.lolipop.jp 465→587の順に試す)
//     環境変数: SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS
// 共通の環境変数:
//   GUIDE_BANK_INFO 初期費用の振込先(1行)。公開リポジトリに書かないため環境変数に置く
//   MAIL_FROM       info@ksvox.net(省略時はSMTP_USER、それもなければinfo@ksvox.net)
//   FIREBASE_API_KEY  ログイン確認用(既存の環境変数と同じもの)
import nodemailer from 'nodemailer';
import { GUIDE_SUBJECT, guideMailText } from '../../lib/guideMail';
import { deadlineText } from '../../lib/utils';

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

const CONNECT_MS = 8000;
const GREETING_MS = 8000;
const SOCKET_MS = 20000;
const RELAY_MS = 30000;

// AbortSignal.timeout は古いブラウザ/Nodeで使えないことがあるため、手で作る
function timeoutSignal(ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(timer) };
}

async function verifyTeacher(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const apiKey = (process.env.FIREBASE_API_KEY || '').trim();
  if (!token || !apiKey) return { ok: false, reason: 'ログイン確認ができませんでした。もう一度ログインしてから送ってください。' };
  const t = timeoutSignal(10000);
  try {
    const r = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token }),
        signal: t.signal,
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
  } finally {
    t.done();
  }
}

function sendOnce({ host, port, user, pass, mail }) {
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    family: 4,
    connectionTimeout: CONNECT_MS,
    greetingTimeout: GREETING_MS,
    socketTimeout: SOCKET_MS,
    dnsTimeout: CONNECT_MS,
    auth: { user, pass },
  });
  return transporter.sendMail(mail).finally(() => transporter.close());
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

// ロリポップのレンタルサーバー側の受け口PHPへHTTPSで渡して送ってもらう
async function sendViaRelay({ url, secret, mail, diagnosisHtml }) {
  const t = timeoutSignal(RELAY_MS);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret,
        to: mail.to,
        from: mail.from,
        subject: mail.subject,
        text: mail.text,
        attachment: diagnosisHtml
          ? {
              filename: '音声診断結果.html',
              contentB64: Buffer.from(diagnosisHtml, 'utf8').toString('base64'),
            }
          : null,
      }),
      signal: t.signal,
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.ok) {
      const detail = (data && data.error) || `受け口がHTTP ${r.status}を返しました`;
      throw new Error(`受け口PHP: ${detail}（HTTP ${r.status}）`);
    }
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new Error('受け口PHP: 時間切れになりました。メールが届いていないか確認してから、もう一度送ってください。');
    }
    if (e && /^受け口PHP:/.test(e.message || '')) throw e;
    throw new Error(`受け口PHP: 接続できませんでした。環境変数 MAIL_RELAY_URL が合っているか確認してください。（${(e && e.message) || e}）`);
  } finally {
    t.done();
  }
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
  const body = req.body || {};
  const { to, name, type, date } = body;
  // 添付HTMLは、通信途中で中身を検査する仕組み(WAF等)に止められないよう
  // 画面側でbase64にして送ってくる。旧形式(そのまま)も受け付ける。
  let diagnosisHtml = '';
  if (body.diagnosisHtmlB64) {
    try {
      diagnosisHtml = Buffer.from(String(body.diagnosisHtmlB64), 'base64').toString('utf8');
    } catch (e) {
      diagnosisHtml = '';
    }
  } else if (body.diagnosisHtml) {
    diagnosisHtml = String(body.diagnosisHtml);
  }
  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
    res.status(400).json({ error: '宛先メールアドレスが正しくありません。' });
    return;
  }
  // 環境変数は貼り付け時の前後の空白・改行で失敗しやすいので落とす
  const host = (process.env.SMTP_HOST || '').trim();
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const relayUrl = (process.env.MAIL_RELAY_URL || '').trim();
  const relaySecret = (process.env.MAIL_RELAY_SECRET || '').trim();
  const hasRelay = !!(relayUrl && relaySecret);
  const hasSmtp = !!(host && user && pass);
  if (!hasRelay && !hasSmtp) {
    res.status(500).json({
      error: 'メール送信の設定が未完了です。環境変数 MAIL_RELAY_URL / MAIL_RELAY_SECRET（受け口PHP）か、SMTP_HOST / SMTP_USER / SMTP_PASS を設定してください。',
    });
    return;
  }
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
    from: (process.env.MAIL_FROM || '').trim() || user || 'info@ksvox.net',
    to,
    subject: GUIDE_SUBJECT,
    text: guideMailText(type, name, deadline, bank),
    attachments: diagnosisHtml
      ? [{ filename: '音声診断結果.html', content: diagnosisHtml, contentType: 'text/html; charset=utf-8' }]
      : [],
  };

  const errors = [];

  // 1) 受け口PHPが設定されていれば、まずそちら(HTTPSなので接続制限を受けにくい)
  if (hasRelay) {
    try {
      await sendViaRelay({ url: relayUrl, secret: relaySecret, mail, diagnosisHtml });
      res.status(200).json({ ok: true, via: 'relay' });
      return;
    } catch (e) {
      errors.push(e.message);
      console.error('案内メール送信エラー(relay)', e && e.message);
    }
  }

  // 2) SMTP直接(465→587。SMTP_PORTが587なら逆順)
  if (hasSmtp) {
    const firstPort = Number((process.env.SMTP_PORT || '465').trim()) || 465;
    const ports = firstPort === 587 ? [587, 465] : [465, 587];
    const tried = [];
    let lastError = null;
    for (const port of ports) {
      tried.push(port);
      try {
        // eslint-disable-next-line no-await-in-loop
        await sendOnce({ host, port, user, pass, mail });
        res.status(200).json({ ok: true, via: 'smtp', port });
        return;
      } catch (e) {
        lastError = e;
        console.error(`案内メール送信エラー(smtp port=${port})`, e && e.code, e && e.message);
        if (e && (e.code === 'EAUTH' || e.responseCode === 535)) break;
      }
    }
    errors.push(describeSmtpError(lastError, tried));
  }

  res.status(502).json({
    error: `メールを送れませんでした。${errors.join(' / ')} この表示をそのままシロに伝えてください。`,
  });
}
