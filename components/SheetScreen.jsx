import { useEffect, useState } from 'react';
import { ChevronLeft, CloudUpload } from 'lucide-react';
import AnswerSummary from './AnswerSummary';
import InkPad from './InkPad';
import Modal from './Modal';
import { formatDate, deadlineText, fullNameOf, namePartsOf } from '../lib/utils';
import { emailOf } from '../lib/formDef';
import { GUIDE_SUBJECT, guideMailText } from '../lib/guideMail';

// シートの中身(回答のまとめ+所見の手書き)
export default function SheetScreen({ meta, sheet, unsaved, onStrokes, onBack, onDelete, onCancelEnroll, onSaveNow, onDiagnosis, onSendGuide, onCheckMailConfig, onUpdateName }) {
  const [askDelete, setAskDelete] = useState(false);
  const [askCancel, setAskCancel] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [askSend, setAskSend] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendMsg, setSendMsg] = useState('');
  const [checking, setChecking] = useState(false);
  const [checkMsg, setCheckMsg] = useState('');

  const diagnosis = sheet && sheet.voiceDiagnosis;
  const to = sheet && sheet.answers ? emailOf(sheet.answers) : '';
  // メールの宛名は「苗字 名前 さま」。一覧用データが苗字だけでも、
  // シート側にフルネームがあればそちらを使う
  const fullName = [fullNameOf(sheet && sheet.answers), fullNameOf(meta), meta.name || '']
    .sort((a, b) => b.length - a.length)[0] || '';
  // 氏名の修正欄(一覧・宛名に名前が出ていない記録はここで直す)
  const [nameEdit, setNameEdit] = useState(null);
  const [nameMsg, setNameMsg] = useState('');
  const sheetParts = namePartsOf(sheet && sheet.answers);
  const metaParts = namePartsOf(meta);
  const curParts = sheetParts.name.length >= metaParts.name.length ? sheetParts : metaParts;
  const editParts = nameEdit || curParts;
  const saveName = async () => {
    if (!editParts.familyName.trim() || !editParts.givenName.trim()) {
      setNameMsg('苗字と名前の両方を入れてください。');
      return;
    }
    try {
      await onUpdateName(editParts.familyName.trim(), editParts.givenName.trim());
      setNameEdit(null);
      setNameMsg('氏名を保存しました。一覧と案内メールの宛名に反映されます。');
    } catch (e) {
      setNameMsg('氏名を保存できませんでした。ネット接続を確認してください。');
    }
  };
  const guideText = meta.date ? guideMailText(meta.type, fullName, deadlineText(meta.date)) : '';
  const hasTodo = guideText.includes('【要入力');

  // 音声診断(iframe)から結果を受け取る
  useEffect(() => {
    const onMsg = (e) => {
      if (e.origin !== window.location.origin) return;
      const d = e.data;
      if (d && d.type === 'ksvox-voice-diagnosis' && d.hearingId === meta.id && onDiagnosis) {
        onDiagnosis(d.diagnosis);
        setSendMsg('音声診断の結果を保存しました。');
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [meta.id, onDiagnosis]);

  const sendGuide = async () => {
    setSending(true);
    setSendMsg('');
    try {
      await onSendGuide({ to, name: fullName, type: meta.type, date: meta.date,
        diagnosisHtml: diagnosis ? diagnosis.html : '' });
      setAskSend(false);
      setSendMsg(`案内メールを ${to} へ送りました。`);
    } catch (err) {
      setSendMsg(err && err.message ? err.message : 'メールを送れませんでした。');
    } finally {
      setSending(false);
    }
  };

  const attachmentKb = diagnosis && diagnosis.html
    ? Math.round(new TextEncoder().encode(diagnosis.html).length / 1024) : 0;

  const checkMailConfig = async () => {
    if (!onCheckMailConfig) return;
    setChecking(true);
    setCheckMsg('');
    try {
      setCheckMsg(await onCheckMailConfig());
    } catch (err) {
      setCheckMsg(err && err.message ? err.message : '設定確認ができませんでした。');
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="page">
      <header className="topbar">
        <button className="icon-btn" onClick={onBack} aria-label="一覧に戻る"><ChevronLeft size={26} /></button>
        <h1>所見</h1>
        <span className="topbar-sub">{formatDate(meta.date, true)}</span>
        {unsaved && <span className="pill warn">未保存</span>}
        <span className="spacer" />
        {unsaved && onSaveNow ? (
          <button className="btn primary small" onClick={onSaveNow}><CloudUpload size={18} /> 保存して一覧へ</button>
        ) : (
          <button className="btn small" onClick={onBack}>一覧へ</button>
        )}
      </header>

      <div className="page-body narrow">
        {sheet === undefined && <p className="muted">読み込み中…</p>}
        {sheet === null && (
          <div className="card deleted-note">
            <p>このシートの中身は削除済みです。</p>
            <p className="muted">年月・区分・名前の記録({meta.name}さん)だけが残っています。</p>
          </div>
        )}
        {sheet && (
          <>
            <AnswerSummary type={meta.type} answers={sheet.answers} />
            {onUpdateName && (
              <div className="card" style={{ marginTop: 18 }}>
                <h3 className="ink-title" style={{ marginTop: 0 }}>氏名（一覧・案内メールの宛名）</h3>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  <label>苗字 <input className="f-input" style={{ width: 140 }} value={editParts.familyName}
                    onChange={(e) => setNameEdit({ ...editParts, familyName: e.target.value })} /></label>
                  <label>名前 <input className="f-input" style={{ width: 140 }} value={editParts.givenName}
                    onChange={(e) => setNameEdit({ ...editParts, givenName: e.target.value })} /></label>
                  <button className="btn primary small" onClick={saveName}>氏名を保存</button>
                </div>
                {nameMsg && <p style={{ fontWeight: 700 }}>{nameMsg}</p>}
              </div>
            )}
            <div className="card" style={{ marginTop: 18 }}>
              <h3 className="ink-title" style={{ marginTop: 0 }}>音声診断</h3>
              {diagnosis ? (
                <p>
                  診断済み（{diagnosis.diagnosisDate || ''}）
                  {diagnosis.genre ? `：${diagnosis.genre}` : ''}
                  {diagnosis.secondGenre ? `／${diagnosis.secondGenre}` : ''}
                  {diagnosis.contour != null ? `　音の輪郭度 ${diagnosis.contour}` : ''}
                </p>
              ) : (
                <p className="muted">まだ診断していません。お試し・カウンセリングの場で測ってください。</p>
              )}
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <button className="btn primary" onClick={() => setDiagOpen(true)}>
                  {diagnosis ? '音声診断をやり直す' : '音声診断を開く'}
                </button>
                <button className="btn outline" disabled={!to || !onSendGuide}
                  onClick={() => setAskSend(true)}>
                  案内メールを送る
                </button>
              </div>
              {!to && <p className="muted">メールアドレスが未記入のため、案内メールは送れません。</p>}
              {!diagnosis && <p className="muted">診断結果がないまま送ると、添付なしの案内メールになります。</p>}
              {sendMsg && <p style={{ fontWeight: 700 }}>{sendMsg}</p>}
            </div>
            <h3 className="ink-title">所見</h3>
            <InkPad initialStrokes={sheet.strokes || []} onChange={onStrokes} />
          </>
        )}

        <div className="danger-zone">
          {onCancelEnroll && (
            <button className="btn outline" onClick={() => setAskCancel(true)}>入門を取り消す</button>
          )}
          <button className="btn danger" onClick={() => setAskDelete(true)}>この記録を完全に削除</button>
        </div>
      </div>

      {diagOpen && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 200, background: '#fff', display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 14px', borderBottom: '1px solid #ddd' }}>
            <strong>音声診断（{fullName}さん）</strong>
            <span className="spacer" />
            <button className="btn small" onClick={() => setDiagOpen(false)}>閉じる</button>
          </div>
          <iframe title="音声診断" allow="microphone"
            src={`/voice-diagnosis.html?hearingId=${encodeURIComponent(meta.id)}`}
            style={{ flex: 1, border: 0, width: '100%' }} />
        </div>
      )}
      {askSend && (
        <Modal title="案内メールの送信" onClose={() => setAskSend(false)}>
          <p className="modal-text">{to} へ送ります</p>
          <p className="muted">件名：{GUIDE_SUBJECT}<br />
            添付：{diagnosis ? `音声診断結果.html（約${attachmentKb}KB）` : 'なし'}
            {meta.type !== 'counseling' && <><br />入門期限：{deadlineText(meta.date)}</>}
          </p>
          {hasTodo && <p style={{ color: '#b3261e', fontWeight: 700 }}>
            文面に【要入力】が残っています（振込先など）。このまま送ると、その文字も一緒に送られます。</p>}
          <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 260, overflowY: 'auto', background: '#f7f7f7', padding: 12, borderRadius: 10, fontSize: 13 }}>{guideText}</pre>
          {sendMsg && <p style={{ color: '#b3261e', fontWeight: 700 }}>{sendMsg}</p>}
          {checkMsg && <pre style={{ whiteSpace: 'pre-wrap', background: '#f7f7f7', padding: 12, borderRadius: 10, fontSize: 13 }}>{checkMsg}</pre>}
          <div className="modal-actions">
            <button className="btn" disabled={checking || sending} onClick={checkMailConfig}>
              {checking ? '確認中…' : '送信設定を確認'}
            </button>
            <button className="btn" onClick={() => setAskSend(false)}>やめる</button>
            <button className="btn primary" disabled={sending} onClick={sendGuide}>
              {sending ? '送信中…（最大1分ほど）' : 'この内容で送る'}
            </button>
          </div>
        </Modal>
      )}
      {askDelete && (
        <Modal title="記録の削除" onClose={() => setAskDelete(false)}>
          <p className="modal-text">{fullName || 'この'}さんを本当に削除しますか?</p>
          <p className="muted">リストの行も含めてすべて消え、元に戻せません。</p>
          <div className="modal-actions">
            <button className="btn" onClick={() => setAskDelete(false)}>やめる</button>
            <button className="btn danger-fill" onClick={() => { setAskDelete(false); onDelete(); }}>削除する</button>
          </div>
        </Modal>
      )}
      {askCancel && (
        <Modal title="入門の取り消し" onClose={() => setAskCancel(false)}>
          <p className="modal-text">{fullName}さんの入門を取り消して「検討中」に戻しますか?</p>
          <p className="muted">稽古帳の名簿に追加された分は、稽古帳の側で整理してください。</p>
          <div className="modal-actions">
            <button className="btn" onClick={() => setAskCancel(false)}>やめる</button>
            <button className="btn primary" onClick={() => { setAskCancel(false); onCancelEnroll(); }}>取り消す</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
