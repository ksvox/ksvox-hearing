// 案内メール送信。先生が「案内メールを送る」を押したときだけ送る(自動配信ではない)。
// 送信元 info@ksvox.net は、ロリポップのメールサーバー(smtp.lolipop.jp)へ
// そのアドレスとパスワードでログインして送ることで実現する。
// 必要な環境変数(デプロイナウ側に設定):
//   SMTP_HOST     例 smtp.lolipop.jp
//   SMTP_PORT     465(SSL) または 587
//   SMTP_USER     info@ksvox.net
//   SMTP_PASS     info@ksvox.net のメールパスワード
//   MAIL_FROM     info@ksvox.net(省略時はSMTP_USER)
//   FIREBASE_API_KEY  ログイン確認用(既存の環境変数と同じもの)
import nodemailer from 'nodemailer';
import { GUIDE_SUBJECT, guideMailText } from '../../lib/guideMail';
import { deadlineText } from '../../lib/utils';

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

async function verifyTeacher(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const apiKey = process.env.FIREBASE_API_KEY || '';
  if (!token || !apiKey) return false;
  try {
    const r = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token }),
      }
    );
    if (!r.ok) return false;
    const data = await r.json();
    const email = data.users && data.users[0] && data.users[0].email;
    return email === 'info@ksvox.net';
  } catch (e) {
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POSTのみ' });
    return;
  }
  if (!(await verifyTeacher(req))) {
    res.status(401).json({ error: 'ログイン確認ができませんでした。もう一度ログインしてから送ってください。' });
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
  const port = Number(process.env.SMTP_PORT || 465);
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
  const deadline = date ? deadlineText(date) : '';
  const text = guideMailText(type, name, deadline);
  const attachments = diagnosisHtml
    ? [{ filename: '音声診断結果.html', content: diagnosisHtml, contentType: 'text/html; charset=utf-8' }]
    : [];
  try {
    await transporter.sendMail({
      from: process.env.MAIL_FROM || user,
      to,
      subject: GUIDE_SUBJECT,
      text,
      attachments,
    });
    res.status(200).json({ ok: true });
  } catch (e) {
    console.error('メール送信エラー', e);
    res.status(502).json({ error: 'メールを送れませんでした。送信設定(サーバー名・パスワード)を確認してください。' });
  }
}
