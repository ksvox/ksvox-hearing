<?php
// K's VOX ヒアリングシート 案内メール送信の受け口
// 置き場所: ロリポップのレンタルサーバー(ksvox.net側)。GitHubには上げないこと。
// 使い方:
//   1) 下の $SECRET を、自分で決めた長い合言葉(20文字以上、英数字)に書き換える
//   2) このファイルを ksvox.net のサーバーへアップロードする
//      例: https://www.ksvox.net/mail-relay/send-guide-relay.php
//   3) デプロイナウの環境変数に次を設定する
//      MAIL_RELAY_URL    … このファイルのURL
//      MAIL_RELAY_SECRET … $SECRET と同じ合言葉
// 合言葉を知らない相手からは送れない。宛先・件名の改行混入も弾く。

$SECRET = 'ここに長い合言葉を入れる';
$FROM = 'info@ksvox.net';

header('Content-Type: application/json; charset=utf-8');

function fail($status, $message) {
    http_response_code($status);
    echo json_encode(array('ok' => false, 'error' => $message), JSON_UNESCAPED_UNICODE);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    fail(405, 'POSTのみ受け付けます');
}
if (strlen($SECRET) < 20 || mb_strpos($SECRET, '合言葉') !== false) {
    fail(500, '受け口PHPの合言葉が未設定です');
}

$raw = file_get_contents('php://input');
if ($raw === false || strlen($raw) > 6 * 1024 * 1024) {
    fail(413, '送信内容が大きすぎます');
}
$data = json_decode($raw, true);
if (!is_array($data)) {
    fail(400, '送信内容を読めませんでした');
}
if (!isset($data['secret']) || !hash_equals($SECRET, (string)$data['secret'])) {
    fail(403, '合言葉が合いません。環境変数 MAIL_RELAY_SECRET と受け口PHPの合言葉を確認してください');
}

// 設定確認(メールは送らない)。URLと合言葉が合っていることだけ返す
if (!empty($data['checkOnly'])) {
    echo json_encode(array('ok' => true, 'checkOnly' => true), JSON_UNESCAPED_UNICODE);
    exit;
}

$to = isset($data['to']) ? trim((string)$data['to']) : '';
$subject = isset($data['subject']) ? trim((string)$data['subject']) : '';
$text = isset($data['text']) ? (string)$data['text'] : '';
if (!filter_var($to, FILTER_VALIDATE_EMAIL) || preg_match('/[\r\n]/', $to)) {
    fail(400, '宛先メールアドレスが正しくありません');
}
if ($subject === '' || preg_match('/[\r\n]/', $subject) || $text === '') {
    fail(400, '件名または本文が空です');
}

mb_language('Japanese');
mb_internal_encoding('UTF-8');

$boundary = 'ksvox_' . bin2hex(random_bytes(12));
$headers = array(
    'From: ' . $FROM,
    'Reply-To: ' . $FROM,
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="' . $boundary . '"',
);

$body = "--{$boundary}\r\n"
    . "Content-Type: text/plain; charset=UTF-8\r\n"
    . "Content-Transfer-Encoding: base64\r\n\r\n"
    . chunk_split(base64_encode($text)) . "\r\n";

if (!empty($data['attachment']) && is_array($data['attachment'])) {
    $filename = isset($data['attachment']['filename']) ? (string)$data['attachment']['filename'] : '音声診断結果.pdf';
    $filename = preg_replace('/[\r\n"\\\\\/]/u', '', $filename);
    if ($filename === '') {
        $filename = '音声診断結果.pdf';
    }
    $content = isset($data['attachment']['contentB64'])
        ? base64_decode((string)$data['attachment']['contentB64'], true)
        : false;
    if ($content === false || strlen($content) > 3 * 1024 * 1024) {
        fail(400, '添付ファイルを読めませんでした');
    }
    // 添付の形式はPDFのみ許可する(2026-12-30 v6)
    $contentType = isset($data['attachment']['contentType']) ? (string)$data['attachment']['contentType'] : 'application/pdf';
    if ($contentType !== 'application/pdf') {
        $contentType = 'application/pdf';
    }
    $encodedName = '=?UTF-8?B?' . base64_encode($filename) . '?=';
    $body .= "--{$boundary}\r\n"
        . "Content-Type: {$contentType}; name=\"{$encodedName}\"\r\n"
        . "Content-Transfer-Encoding: base64\r\n"
        . "Content-Disposition: attachment; filename=\"{$encodedName}\"\r\n\r\n"
        . chunk_split(base64_encode($content)) . "\r\n";
}
$body .= "--{$boundary}--\r\n";

// 差出人を info@ksvox.net にそろえる(エンベロープ送信者も同じにする)
$sent = mb_send_mail(
    $to,
    $subject,
    $body,
    implode("\r\n", $headers),
    '-f' . $FROM
);

if (!$sent) {
    fail(502, 'レンタルサーバー側でメールを送れませんでした');
}
echo json_encode(array('ok' => true), JSON_UNESCAPED_UNICODE);
