import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import {
  addDoc, collection, deleteDoc, deleteField, doc, getDocs, onSnapshot, query, serverTimestamp, setDoc,
  updateDoc, where, writeBatch,
} from 'firebase/firestore';
import { loadFirebaseConfig, initFirebase } from '../lib/firebase';
import { useCollectionData, useDocData, useOnline } from '../lib/useFirestore';
import { getPending, upsertPending, removePending, getKiosk, setKiosk, getLocalPin, setLocalPin } from '../lib/local';
import { emptyAnswers } from '../lib/formDef';
import { todayStr, expireDate, closedYearMonthOf, newId, quiet, withTimeout, fullNameOf, namePartsOf } from '../lib/utils';
import Login from './Login';
import PinSetup from './PinSetup';
import ListScreen from './ListScreen';
import StartScreen from './StartScreen';
import FormScreen from './FormScreen';
import DoneScreen from './DoneScreen';
import SheetScreen from './SheetScreen';
import { EnrollDialog, WithdrawDialog, SettingsDialog, KioskExitDialog } from './Dialogs';

export default function App() {
  const [phase, setPhase] = useState('loading');
  const [fb, setFb] = useState(null);

  useEffect(() => {
    let unsub = () => {};
    (async () => {
      const config = await loadFirebaseConfig();
      if (!config) {
        setPhase('noconfig');
        return;
      }
      const inst = initFirebase(config);
      setFb(inst);
      unsub = onAuthStateChanged(inst.auth, (u) => setPhase(u ? 'ready' : 'login'));
    })();
    return () => unsub();
  }, []);

  if (phase === 'loading') return <div className="center-screen muted">読み込み中…</div>;
  if (phase === 'noconfig') {
    return (
      <div className="center-screen">
        <p style={{ fontSize: 20 }}>接続の準備ができませんでした。</p>
        <p className="muted">初めて開く時はネット接続が必要です。接続を確認して、もう一度開いてください。</p>
        <button className="btn outline" style={{ marginTop: 16 }} onClick={() => window.location.reload()}>もう一度読み込む</button>
      </div>
    );
  }
  if (phase === 'login') return <Login auth={fb.auth} />;
  return <Main db={fb.db} auth={fb.auth} />;
}

// 削除後に残すのは年月・区分・名前だけ。それ以外の項目は消す
const CLOSED_DROP_FIELDS = ['date', 'type', 'kana', 'hopeClass', 'enrolledAt', 'enrolledClass', 'withdrawnAt', 'createdAt'];
function closedRecordFields(status, yearMonth) {
  const fields = { status, closedYearMonth: yearMonth, sheetDeleted: true };
  CLOSED_DROP_FIELDS.forEach((k) => { fields[k] = deleteField(); });
  return fields;
}

// 受講日から31日(1ヶ月)たっても入門していないシートの中身を削除する(アプリを開いた時に実行)。
// 既に未入門・退学になっている旧記録も、年月・区分・名前だけに絞る
async function cleanupExpired(db) {
  const today = todayStr();
  const [pendingSnap, closedSnap] = await Promise.all([
    getDocs(query(collection(db, 'hearings'), where('status', '==', 'pending'))),
    getDocs(query(collection(db, 'hearings'), where('status', 'in', ['notEnrolled', 'withdrawn']))),
  ]);
  const batch = writeBatch(db);
  let ops = 0;
  pendingSnap.docs
    .filter((d) => d.data().date && expireDate(d.data().date) <= today)
    .forEach((d) => {
      batch.update(doc(db, 'hearings', d.id),
        closedRecordFields('notEnrolled', expireDate(d.data().date).slice(0, 7)));
      batch.delete(doc(db, 'hearingSheets', d.id));
      ops += 1;
    });
  closedSnap.docs.forEach((d) => {
    const data = d.data();
    const needsScrub = !data.closedYearMonth || CLOSED_DROP_FIELDS.some((k) => k in data);
    if (!needsScrub) return;
    batch.update(doc(db, 'hearings', d.id),
      closedRecordFields(data.status, closedYearMonthOf(data)));
    batch.delete(doc(db, 'hearingSheets', d.id));
    ops += 1;
  });
  if (ops) await batch.commit();
}

function Main({ db, auth }) {
  const online = useOnline();
  const hearings = useCollectionData(collection(db, 'hearings'), [db]);
  const sheets = useCollectionData(collection(db, 'hearingSheets'), [db]);
  const keikoSettings = useDocData(doc(db, 'settings', 'main'), [db]);
  const [pending, setPendingState] = useState(() => getPending());
  const [kiosk, setKioskState] = useState(() => getKiosk());
  const [pinHash, setPinHash] = useState(() => getLocalPin());
  const [pinChecked, setPinChecked] = useState(!!getLocalPin());
  const [nav, setNav] = useState({ screen: 'list' });
  const [dialog, setDialog] = useState(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  const refreshPending = () => setPendingState(getPending());

  useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => setNotice(''), 3200);
    return () => clearTimeout(t);
  }, [notice]);

  // 暗証番号: iPadの控えとFirebaseの両方に置く
  useEffect(() => {
    const ref = doc(db, 'hearingSettings', 'main');
    return onSnapshot(
      ref,
      { includeMetadataChanges: true },
      (snap) => {
        if (snap.exists() && snap.data().pinHash) {
          setPinHash(snap.data().pinHash);
          setLocalPin(snap.data().pinHash);
          setPinChecked(true);
        } else if (!snap.metadata.fromCache) {
          const local = getLocalPin();
          if (local) quiet(setDoc(ref, { pinHash: local }));
          setPinChecked(true);
        }
      },
      () => setPinChecked(true)
    );
  }, [db]);

  const savePin = (h) => {
    setPinHash(h);
    setLocalPin(h);
    quiet(setDoc(doc(db, 'hearingSettings', 'main'), { pinHash: h }));
  };

  // 期限切れシートの自動削除(開いた時・ネットにつながった時)
  useEffect(() => {
    if (!online) return;
    cleanupExpired(db).catch((e) => console.warn('自動削除エラー', e));
  }, [db, online]);

  // ---- 受付モード ----
  const updateKiosk = (v) => {
    setKiosk(v);
    setKioskState(v);
  };
  const startKiosk = (type) => {
    updateKiosk({ stage: 'form', draft: { id: newId(), type, date: todayStr(), answers: emptyAnswers() } });
    setNav({ screen: 'list' });
  };
  const unlockKiosk = () => {
    const d = kiosk.draft;
    upsertPending({ ...d, strokes: [], createdAt: Date.now() });
    refreshPending();
    updateKiosk(null);
    setNav({ screen: 'sheet', id: d.id });
  };

  // ---- 保存(iPad → Firebase) ----
  const sendOne = async (p) => {
    const parts = namePartsOf(p.answers);
    const answers = { ...p.answers, ...parts };
    const batch = writeBatch(db);
    batch.set(doc(db, 'hearings', p.id), {
      date: p.date,
      type: p.type,
      name: parts.name, familyName: parts.familyName, givenName: parts.givenName,
      kana: p.answers.kana || '',
      hopeClass: p.type === 'counseling' ? '' : p.answers.hopeClass || '',
      status: 'pending',
      enrolledAt: null,
      enrolledClass: null,
      withdrawnAt: null,
      sheetDeleted: false,
      createdAt: serverTimestamp(),
    });
    batch.set(doc(db, 'hearingSheets', p.id), { answers, strokes: p.strokes || [], voiceDiagnosis: p.voiceDiagnosis || null, guideSentAt: p.guideSentAt || null });
    await withTimeout(batch.commit(), 20000);
    removePending(p.id);
  };

  const saveAll = async () => {
    if (!navigator.onLine) {
      setNotice('ネットに接続してから「保存」を押してください。');
      return;
    }
    setSaving(true);
    let ok = 0;
    try {
      for (const p of getPending()) {
        // eslint-disable-next-line no-await-in-loop
        await sendOne(p);
        ok += 1;
      }
      setNotice(`${ok}件を保存しました。`);
    } catch (e) {
      console.warn(e);
      setNotice('保存できませんでした。ネット接続を確認して、もう一度「保存」を押してください。');
    } finally {
      refreshPending();
      setSaving(false);
    }
  };

  // 所見画面の「保存して一覧へ」(つながっていなければ未保存のまま一覧へ)
  const saveOneAndBack = async (id) => {
    setNav({ screen: 'list' });
    const p = getPending().find((x) => x.id === id);
    if (!p) return;
    if (!navigator.onLine) {
      setNotice('ネットにつながっていないため、iPadに一時保存しました。後で一覧の「保存」を押してください。');
      refreshPending();
      return;
    }
    setSaving(true);
    try {
      await sendOne(p);
      setNotice('保存しました。');
    } catch (e) {
      console.warn(e);
      setNotice('送信できなかったため、iPadに一時保存しました。後で一覧の「保存」を押してください。');
    } finally {
      refreshPending();
      setSaving(false);
    }
  };

  // ---- リストの行 ----
  const rows = useMemo(() => {
    const sheetName = new Map((sheets || []).map((s) => [s.id, fullNameOf(s.answers)]));
    const saved = (hearings || []).filter((h) => !pending.some((p) => p.id === h.id)).map((h) => {
      const fromSheet = sheetName.get(h.id) || '';
      const own = fullNameOf(h);
      // 一覧用データが苗字だけでも、シート側にフルネームがあればそちらを表示
      const name = fromSheet.length > own.length ? fromSheet : own;
      return { ...h, ...namePartsOf({ ...h, name }) };
    });
    const local = pending.map((p) => ({
      id: p.id, date: p.date, type: p.type, ...namePartsOf(p.answers), hopeClass: p.type === 'counseling' ? '' : p.answers.hopeClass,
      status: 'unsaved', createdAtMs: p.createdAt,
    }));
    const ms = (h) => h.createdAtMs || (h.createdAt && h.createdAt.toMillis ? h.createdAt.toMillis() : 0);
    const sortDate = (h) => h.date || (h.closedYearMonth ? `${h.closedYearMonth}-01` : '');
    return [...local, ...saved].sort((a, b) => (sortDate(a) === sortDate(b) ? ms(b) - ms(a) : sortDate(a) < sortDate(b) ? 1 : -1));
  }, [hearings, pending, sheets]);

  // ---- 入門・退学・削除 ----
  const enroll = (row, { date, cls, addRoster }) => {
    quiet(updateDoc(doc(db, 'hearings', row.id), { status: 'enrolled', enrolledAt: date, enrolledClass: cls }));
    if (addRoster) {
      quiet(addDoc(collection(db, 'students'), {
        name: row.name, className: cls, currentSongId: null, archived: false, createdAt: serverTimestamp(),
      }));
    }
    setNotice(`${row.name}さんの入門を記録しました。${addRoster ? '稽古帳の名簿にも追加しました。' : ''}`);
  };
  const withdraw = (row, date) => {
    const batch = writeBatch(db);
    batch.update(doc(db, 'hearings', row.id), closedRecordFields('withdrawn', date.slice(0, 7)));
    batch.delete(doc(db, 'hearingSheets', row.id));
    quiet(batch.commit());
    setNotice(`${row.name}さんを退学にし、シートの中身を削除しました。`);
  };
  const deleteRecord = (id, isLocal) => {
    if (isLocal) {
      removePending(id);
      refreshPending();
    } else {
      quiet(deleteDoc(doc(db, 'hearingSheets', id)));
      quiet(deleteDoc(doc(db, 'hearings', id)));
    }
    setNav({ screen: 'list' });
    setNotice('記録を削除しました。');
  };

  // ---- 画面の切り替え ----
  if (!pinChecked) return <div className="center-screen muted">読み込み中…</div>;
  if (!pinHash) {
    return (
      <div className="page">
        <PinSetup title="講師用の暗証番号を設定" onDone={savePin} />
      </div>
    );
  }

  if (kiosk) {
    if (kiosk.stage === 'done') {
      return <DoneScreen name={fullNameOf(kiosk.draft.answers)} pinHash={pinHash} onUnlock={unlockKiosk} />;
    }
    return (
      <>
        <FormScreen
          draft={kiosk.draft}
          onChange={(d) => updateKiosk({ ...kiosk, draft: d })}
          onComplete={() => updateKiosk({ ...kiosk, stage: 'done' })}
          onTeacher={() => setDialog({ kind: 'kioskExit' })}
        />
        {dialog?.kind === 'kioskExit' && (
          <KioskExitDialog
            pinHash={pinHash}
            onClose={() => setDialog(null)}
            onDiscard={() => {
              setDialog(null);
              updateKiosk(null);
            }}
          />
        )}
      </>
    );
  }

  let screen;
  if (nav.screen === 'start') {
    screen = <StartScreen onStart={startKiosk} onBack={() => setNav({ screen: 'list' })} />;
  } else if (nav.screen === 'sheet') {
    screen = <SheetRoute key={nav.id} db={db} auth={auth} id={nav.id} hearings={hearings} pending={pending} refreshPending={refreshPending}
      onBack={() => setNav({ screen: 'list' })} onDelete={deleteRecord} onSaveNow={saveOneAndBack} />;
  } else {
    screen = (
      <ListScreen
        rows={rows}
        pendingCount={pending.length}
        online={online}
        saving={saving}
        onSave={saveAll}
        onNew={() => setNav({ screen: 'start' })}
        onOpen={(r) => setNav({ screen: 'sheet', id: r.id })}
        onEnroll={(r) => setDialog({ kind: 'enroll', row: r })}
        onWithdraw={(r) => setDialog({ kind: 'withdraw', row: r })}
        onSettings={() => setDialog({ kind: 'settings' })}
      />
    );
  }

  return (
    <>
      {screen}
      {dialog?.kind === 'enroll' && (
        <EnrollDialog
          row={dialog.row}
          classes={keikoSettings?.classes}
          onClose={() => setDialog(null)}
          onConfirm={(v) => { enroll(dialog.row, v); setDialog(null); }}
        />
      )}
      {dialog?.kind === 'withdraw' && (
        <WithdrawDialog row={dialog.row} onClose={() => setDialog(null)} onConfirm={(date) => { withdraw(dialog.row, date); setDialog(null); }} />
      )}
      {dialog?.kind === 'settings' && (
        <SettingsDialog pinHash={pinHash} onClose={() => setDialog(null)} onPinChange={savePin} onLogout={() => signOut(auth)} />
      )}
      {notice && <div className="toast">{notice}</div>}
    </>
  );
}

// 1件のシートを開く(未保存ならiPadから、保存済みならFirebaseから)
function SheetRoute({ db, auth, id, hearings, pending, refreshPending, onBack, onDelete, onSaveNow }) {
  const local = pending.find((p) => p.id === id);
  const meta = (hearings || []).find((h) => h.id === id);
  const remote = useDocData(local ? null : doc(db, 'hearingSheets', id), [id, !!local]);
  const timer = useRef(null);
  const latest = useRef(null);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const strokes = latest.current;
    if (!strokes) return;
    latest.current = null;
    if (local) {
      const cur = getPending().find((p) => p.id === id);
      if (cur) upsertPending({ ...cur, strokes });
    } else {
      quiet(setDoc(doc(db, 'hearingSheets', id), { strokes }, { merge: true }));
    }
  }, [db, id, local]);

  useEffect(() => () => flush(), [flush]);

  const onStrokes = (strokes) => {
    latest.current = strokes;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, 600);
  };

  const back = () => {
    flush();
    refreshPending();
    onBack();
  };

  // 氏名の修正(既存記録で名前が落ちていた場合もここで直せる)。
  // 一覧用データ(hearings)とシート本体(hearingSheets)の両方を同じ値にする
  const onUpdateName = async (familyName, givenName) => {
    const parts = namePartsOf({ familyName, givenName });
    if (local) {
      const cur = getPending().find((x) => x.id === id);
      if (cur) {
        upsertPending({ ...cur, answers: { ...cur.answers, ...parts } });
        refreshPending();
      }
      return;
    }
    const batch = writeBatch(db);
    batch.update(doc(db, 'hearings', id), { ...parts });
    batch.update(doc(db, 'hearingSheets', id), {
      'answers.name': parts.name,
      'answers.familyName': parts.familyName,
      'answers.givenName': parts.givenName,
    });
    await batch.commit();
  };

  // 片方だけにフルネームが残っていたら、もう片方へ自動で補う
  const backfilled = useRef('');
  useEffect(() => {
    if (local || !meta || meta.sheetDeleted || !remote || !remote.answers) return;
    const fromSheet = namePartsOf(remote.answers);
    const fromMeta = namePartsOf(meta);
    const best = fromSheet.name.length >= fromMeta.name.length ? fromSheet : fromMeta;
    const key = `${id}:${best.name}`;
    if (!best.name || backfilled.current === key) return;
    const metaStale = meta.name !== best.name || (meta.familyName || '') !== best.familyName
      || (meta.givenName || '') !== best.givenName;
    const sheetStale = remote.answers.name !== best.name
      || (remote.answers.familyName || '') !== best.familyName
      || (remote.answers.givenName || '') !== best.givenName;
    if (!metaStale && !sheetStale) return;
    backfilled.current = key;
    const batch = writeBatch(db);
    if (metaStale) batch.update(doc(db, 'hearings', id), { ...best });
    if (sheetStale) {
      batch.update(doc(db, 'hearingSheets', id), {
        'answers.name': best.name,
        'answers.familyName': best.familyName,
        'answers.givenName': best.givenName,
      });
    }
    quiet(batch.commit());
  }, [db, id, local, meta, remote]);

  const onDiagnosis = (diagnosis) => {
    if (local) {
      const cur = getPending().find((p) => p.id === id);
      if (cur) { upsertPending({ ...cur, voiceDiagnosis: diagnosis }); refreshPending(); }
    } else {
      quiet(setDoc(doc(db, 'hearingSheets', id), { voiceDiagnosis: diagnosis }, { merge: true }));
    }
  };

  const postSendGuide = async (body, timeoutMs) => {
    if (!navigator.onLine) throw new Error('ネットに接続してから送ってください。');
    const user = auth && auth.currentUser;
    if (!user) throw new Error('ログインし直してから送ってください。');
    // ログイン確認の取得も含めて時間切れにする(iPadで画面が変わらない対策)。
    // AbortSignal.timeout は古いSafariで使えないため、手で時間切れを作る
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const token = await Promise.race([
        user.getIdToken(),
        new Promise((_, reject) => {
          const check = setInterval(() => {
            if (ctrl.signal.aborted) {
              clearInterval(check);
              const e = new Error('timeout'); e.name = 'AbortError'; reject(e);
            }
          }, 200);
          setTimeout(() => clearInterval(check), timeoutMs + 1000);
        }),
      ]);
      const r = await fetch('/api/send-guide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data.error
          || `メールを送れませんでした。サーバーが理由を返しませんでした。（HTTP ${r.status}）この表示をそのままシロに伝えてください。`);
      }
      return data;
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new Error('送信で時間切れになりました。メールが届いていないか確認してから、もう一度送ってください。この表示をそのままシロに伝えてください。');
      }
      if (e && /メールを送れませんでした|ログイン|ネットに接続/.test(e.message || '')) throw e;
      throw new Error(`送信できませんでした。ネット接続を確認して、もう一度送ってください。（${(e && e.message) || e}）この表示をそのままシロに伝えてください。`);
    } finally {
      clearTimeout(timer);
    }
  };

  // 送信設定の確認(メールは送らない)。受け口PHPのURL・合言葉と
  // SMTP接続が合っているかを、サーバー側で調べて表示する
  const onCheckMailConfig = async () => {
    const data = await postSendGuide({ checkOnly: true }, 30000);
    return data.report || '設定確認の結果が返りませんでした。';
  };

  const onSendGuide = async (payload) => {
    // 添付HTMLはbase64にして送る(通信途中の検査で止められにくくするため)。
    // 端末(iPad等)による送信制限はない。送信はサーバー側で行う。
    const { diagnosisHtml, ...rest } = payload || {};
    const body = { ...rest };
    if (diagnosisHtml) {
      const bytes = new TextEncoder().encode(diagnosisHtml);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      body.diagnosisHtmlB64 = btoa(bin);
    }
    // サーバーは50秒以内に必ず結果を返す。画面側は65秒で見切る
    await postSendGuide(body, 65000);
    const sentAt = new Date().toISOString();
    if (local) {
      const cur = getPending().find((p) => p.id === id);
      if (cur) { upsertPending({ ...cur, guideSentAt: sentAt }); refreshPending(); }
    } else {
      quiet(setDoc(doc(db, 'hearingSheets', id), { guideSentAt: sentAt }, { merge: true }));
    }
  };

  if (local) {
    return (
      <SheetScreen
        meta={{ id, date: local.date, type: local.type, name: fullNameOf(local.answers) }}
        sheet={{ answers: local.answers, strokes: local.strokes, voiceDiagnosis: local.voiceDiagnosis }}
        unsaved
        onStrokes={onStrokes}
        onBack={back}
        onSaveNow={() => {
          flush();
          onSaveNow(id);
        }}
        onDelete={() => onDelete(id, true)}
        onDiagnosis={onDiagnosis}
        onSendGuide={onSendGuide}
        onCheckMailConfig={onCheckMailConfig}
        onUpdateName={onUpdateName}
      />
    );
  }
  if (!meta) {
    return <div className="center-screen muted">読み込み中…<button className="link-btn" onClick={onBack}>一覧に戻る</button></div>;
  }
  return (
    <SheetScreen
      meta={{ ...meta, id }}
      sheet={meta.sheetDeleted ? null : remote}
      onDiagnosis={onDiagnosis}
      onSendGuide={onSendGuide}
      onCheckMailConfig={onCheckMailConfig}
      onUpdateName={onUpdateName}
      onStrokes={onStrokes}
      onBack={back}
      onDelete={() => onDelete(id, false)}
      onCancelEnroll={meta.status === 'enrolled' ? () => {
        quiet(updateDoc(doc(db, 'hearings', id), { status: 'pending', enrolledAt: null, enrolledClass: null }));
        onBack();
      } : undefined}
    />
  );
}
