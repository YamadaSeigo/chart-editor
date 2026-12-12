/**
 * MS2026 譜面ボード（Google スプレッドシートに貼り付ける Apps Script）
 *
 * 「作るべき譜面のリスト」と「誰がどの譜面を作成中か」を charts シートに保存し、
 * chart-editor のページ（index.html / 各エディタ）から読み書きする。
 * 音源フォルダ（AUDIO_FOLDER_ID）の中の音声ファイルの一覧と中身も返す（ページから音源を直接読み込むため）。
 * ノーツ保存フォルダ（NOTES_FOLDER_ID）に、エディタで作った譜面（.asset）を保存・一覧・読み込みする。
 * Time Shift / Sync Action の拍（ShiftSyncChart の .asset）は専用のフォルダ（SHIFTSYNC_FOLDER_ID）に保存する（パート名は SHIFTSYNC）。
 * 画面の両端の演出（SideHypeChart の .asset）は、ノーツ保存フォルダの中の HYPE フォルダに保存する（パート名は HYPE）。
 * 曲（SongData の組み合わせ。どの譜面・SHIFTSYNC・HYPE を使うかをアセット名で持つ JSON）は SONG_FOLDER_ID に保存する（パート名は SONG）。
 * いらなくなった譜面はゴミ箱フォルダ（TRASH_FOLDER_ID）へ移す（Google ドライブのゴミ箱ではなく、普通のフォルダ。消えないので戻せる）。
 * 設定方法は BOARD_SETUP.md を参照。
 */
// 音源を入れる Google ドライブのフォルダ（URL の folders/ の後ろ）。このフォルダ（とその中のフォルダ）以外のファイルは返さない
const AUDIO_FOLDER_ID = '12SSJ2qgAaitkxpuXNrYUMcT1_6AIrxLT';
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|aac|flac|opus|webm)$/i;
const AUDIO_CHUNK = 6 * 1024 * 1024; // 1回で返す大きさ（base64 にすると約 8MB）
// ノーツ（.asset）を保存する Google ドライブのフォルダ。中に TECH / POWER / HYPE のフォルダを作って分けて保存する
const NOTES_FOLDER_ID = '10ugDZ9dDHFa9-Q3CwKn8Z6v_aOJqW1xI';
const HYPE = 'HYPE';
const PARTS = ['TECH', 'POWER', HYPE];
// Time Shift / Sync Action（ShiftSyncChart）を保存する Google ドライブのフォルダ。パート名は SHIFTSYNC
const SHIFTSYNC_FOLDER_ID = '1q7bq6uNX7Kvt0WWNdnjr8Wm3RXxGkgLY';
const SHIFTSYNC = 'SHIFTSYNC';
// 曲（SongData を作るための JSON。format: 'ms2026-song'）を保存する Google ドライブのフォルダ。パート名は SONG
const SONG_FOLDER_ID = '1sTwoT5fBbZ-SyAMueKsQWn9-Jx9quE24';
const SONG = 'SONG';
// ノーツ保存フォルダの外にある、パート専用の保存フォルダ
const PART_FOLDERS = { SHIFTSYNC: SHIFTSYNC_FOLDER_ID, SONG: SONG_FOLDER_ID };
const SAVE_PARTS = PARTS.concat(Object.keys(PART_FOLDERS));
// いらなくなった譜面を移すフォルダ
const TRASH_FOLDER_ID = '1zECm_gPsxV2vmoACMdmRhDINRZzx89m2';
const SHEET_NAME = 'charts';
const HEAD = ['id', 'part', 'song', 'difficulty', 'asset', 'status', 'assignee', 'due', 'note',
  'updatedAt', 'updatedBy', 'editingBy', 'editingAt'];
const EDITABLE = ['part', 'song', 'difficulty', 'asset', 'status', 'assignee', 'due', 'note'];

/**
 * 権限の承認用。Apps Script のエディタでこの関数を選んで「実行」すると、
 * スプレッドシートとドライブ（音源フォルダ）を読む権限の承認画面が出る。
 * デプロイを更新するだけでは新しい権限の承認は出ないので、権限が増えたときは一度これを実行する
 */
function authorize() {
  const folder = DriveApp.getFolderById(AUDIO_FOLDER_ID);
  const notes = DriveApp.getFolderById(NOTES_FOLDER_ID);
  DriveApp.getFolderById(TRASH_FOLDER_ID);
  const shiftSync = DriveApp.getFolderById(SHIFTSYNC_FOLDER_ID);
  const song = DriveApp.getFolderById(SONG_FOLDER_ID);
  PARTS.forEach(partFolder_); // 保存先のフォルダを作る（書き込みの権限もここで承認される）
  sheet_();
  Logger.log('OK: 音源フォルダ「' + folder.getName() + '」の音声ファイル ' + listAudio_().length + ' 件 / ' +
    'ノーツ保存フォルダ「' + notes.getName() + '」の譜面 ' + listCharts_().length + ' 件（Time Shift / Sync Action のフォルダ「' + shiftSync.getName() + '」・曲のフォルダ「' + song.getName() + '」を含む）');
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    if (p.action === 'audioList') return json_({ ok: true, files: cachedList_(AUDIO_LIST_KEY, 600, listAudio_, p.force), now: new Date().toISOString() });
    if (p.action === 'audio') return json_(audioChunk_(p.id, Number(p.offset) || 0));
    if (p.action === 'charts') return json_({ ok: true, files: cachedList_(CHARTS_LIST_KEY, 60, listCharts_, p.force), now: new Date().toISOString() });
    if (p.action === 'chart') return json_(readChart_(p.id));
    return json_({ ok: true, rows: readRows_(sheet_()), now: new Date().toISOString() });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

// ---------------- 一覧のキャッシュ ----------------
// フォルダをたどるのは時間がかかるので、結果をしばらく取っておく（force=1 のときと、保存・ゴミ箱へ移したときは読み直す）
const AUDIO_LIST_KEY = 'list_audio', CHARTS_LIST_KEY = 'list_charts';
function cachedList_(key, seconds, build, force) {
  const cache = CacheService.getScriptCache();
  if (!force) {
    try { const hit = cache.get(key); if (hit) return JSON.parse(hit); } catch (e) { }
  }
  const list = build();
  try { cache.put(key, JSON.stringify(list), seconds); } catch (e) { /* 大きすぎるときは取っておかない */ }
  return list;
}
function forgetList_(key) { try { CacheService.getScriptCache().remove(key); } catch (e) { } }

/** 音源フォルダの音声ファイル一覧（中のフォルダも含む。path はフォルダ名/） */
function listAudio_() {
  const out = [];
  const walk = (folder, path, depth) => {
    const files = folder.getFiles();
    while (files.hasNext()) {
      const f = files.next();
      if (!AUDIO_EXT.test(f.getName()) && !/^audio\//.test(f.getMimeType())) continue;
      out.push({ id: f.getId(), name: f.getName(), path: path, size: f.getSize(), mime: f.getMimeType(), updated: f.getLastUpdated().toISOString() });
    }
    if (depth >= 3) return;
    const subs = folder.getFolders();
    while (subs.hasNext()) { const sub = subs.next(); walk(sub, path + sub.getName() + '/', depth + 1); }
  };
  walk(DriveApp.getFolderById(AUDIO_FOLDER_ID), '', 0);
  return out.sort((a, b) => (a.path + a.name).localeCompare(b.path + b.name));
}

// ---------------- ノーツ（譜面ファイル） ----------------

function partFolder_(part) {
  if (PART_FOLDERS[part]) return DriveApp.getFolderById(PART_FOLDERS[part]);
  const root = DriveApp.getFolderById(NOTES_FOLDER_ID);
  const it = root.getFoldersByName(part);
  return it.hasNext() ? it.next() : root.createFolder(part);
}

/** 中身からパートとノーツ数を調べる（SHIFTSYNC は Time Shift と Sync Action の数の合計） */
function chartInfo_(text) {
  const song = songInfo_(text);
  if (song) return song;
  if (/App\.ShiftSyncChart/.test(text)) {
    const shifts = shiftBeatCount_(text), cues = (text.match(/^\s*-\s*beat:/gm) || []).length;
    return { part: SHIFTSYNC, notes: shifts + cues, shifts: shifts, cues: cues };
  }
  if (/App\.SideHypeChart/.test(text)) return { part: HYPE, notes: (text.match(/^\s*-\s*beat:/gm) || []).length };
  const part = /App\.PowerChart/.test(text) ? 'POWER' : /App\.NotesRecord/.test(text) ? 'TECH' : '';
  const notes = (text.match(part === 'POWER' ? /^\s*-\s*beat:/gm : /^\s*-\s*spawnTime:/gm) || []).length;
  return { part, notes };
}
/** 曲の JSON なら、選んである譜面の数・曲名・歌い手・ジャケットの有無（曲の JSON でなければ null。ジャケットの画像そのものは一覧に入れない） */
function songInfo_(text) {
  if (!/^\s*\{/.test(text)) return null;
  let o;
  try { o = JSON.parse(text); } catch (e) { return null; }
  if (!o || o.format !== 'ms2026-song') return null;
  const charts = [].concat(o.powerCharts || [], o.techCharts || []).filter(Boolean).length;
  return { part: SONG, notes: charts + (o.shiftSync ? 1 : 0) + (o.hype ? 1 : 0), charts: charts, title: String(o.title || ''), vocal: String(o.vocal || ''),
    hasShiftSync: !!o.shiftSync, hasHype: !!o.hype, hasJacket: /^data:image\//.test(o.jacket || '') };
}
/** ShiftSyncChart の timeShiftBeats の数（「  - 45」の行） */
function shiftBeatCount_(text) {
  let inList = false, n = 0;
  text.split(/\r?\n/).forEach(line => {
    if (/^  \w+:/.test(line)) inList = /^  timeShiftBeats:\s*$/.test(line);
    else if (inList && /^\s*-\s*[-\d.eE+]+\s*$/.test(line)) n++;
  });
  return n;
}
/** 保存先のどれかのフォルダ（ノーツ保存フォルダ・Time Shift / Sync Action のフォルダ）の中のファイルか */
function inChartFolders_(f) {
  return inFolder_(f, NOTES_FOLDER_ID) || Object.keys(PART_FOLDERS).some(k => inFolder_(f, PART_FOLDERS[k]));
}
/** パート専用の保存フォルダの中のファイルなら、そのパート名 */
function partFolderOf_(f) {
  return Object.keys(PART_FOLDERS).find(k => inFolder_(f, PART_FOLDERS[k])) || '';
}

// ノーツ数は中身を読まないと分からないので、更新日時ごとにキャッシュする
const infoKey_ = (id, updated) => 'ci_' + id + '_' + updated.getTime();
function fileInfo_(f, path, known) {
  const id = f.getId(), updated = f.getLastUpdated(), key = infoKey_(id, updated);
  let info = known ? known[key] : null;
  if (!info) {
    try { info = JSON.parse(CacheService.getScriptCache().get(key)); } catch (e) { }
  }
  if (!info) { info = chartInfo_(f.getBlob().getDataAsString()); CacheService.getScriptCache().put(key, JSON.stringify(info), 21600); }
  return {
    id: id, name: f.getName(), asset: f.getName().replace(/\.[^.]+$/, ''), path: path,
    part: info.part || (SAVE_PARTS.indexOf(path.split('/')[0]) >= 0 ? path.split('/')[0] : ''), notes: info.notes,
    shifts: info.shifts, cues: info.cues, charts: info.charts, title: info.title, vocal: info.vocal, hasShiftSync: info.hasShiftSync, hasHype: info.hasHype, hasJacket: info.hasJacket,
    size: f.getSize(), updated: updated.toISOString(), savedBy: f.getDescription() || '', url: f.getUrl(),
  };
}

/** ノーツ保存フォルダと Time Shift / Sync Action のフォルダの譜面ファイル（.asset / .json）の一覧（中のフォルダも2段まで） */
function listCharts_() {
  // まずファイルを集めて、ノーツ数のキャッシュはまとめて読む（1件ずつ読むより速い）
  const found = [], seen = {};
  const walk = (folder, path, depth) => {
    const files = folder.getFiles();
    while (files.hasNext()) {
      const f = files.next();
      if (/\.(asset|json)$/i.test(f.getName()) && !seen[f.getId()]) { seen[f.getId()] = true; found.push({ f: f, path: path }); }
    }
    if (depth >= 2) return;
    const subs = folder.getFolders();
    while (subs.hasNext()) {
      const sub = subs.next();
      if (sub.getId() !== TRASH_FOLDER_ID && !Object.keys(PART_FOLDERS).some(k => PART_FOLDERS[k] === sub.getId())) walk(sub, path + sub.getName() + '/', depth + 1);
    }
  };
  walk(DriveApp.getFolderById(NOTES_FOLDER_ID), '', 0);
  Object.keys(PART_FOLDERS).forEach(k => walk(DriveApp.getFolderById(PART_FOLDERS[k]), k + '/', 1));
  let known = {};
  try { known = CacheService.getScriptCache().getAll(found.map(x => infoKey_(x.f.getId(), x.f.getLastUpdated()))); } catch (e) { }
  Object.keys(known).forEach(k => { try { known[k] = JSON.parse(known[k]); } catch (e) { delete known[k]; } });
  const out = found.map(x => fileInfo_(x.f, x.path, known));
  return out.sort((a, b) => (a.path + a.name).localeCompare(b.path + b.name));
}

function readChart_(id) {
  const f = DriveApp.getFileById(String(id));
  if (!inChartFolders_(f)) return { ok: false, error: 'ノーツ保存フォルダの外のファイルです' };
  const parents = f.getParents(), own = partFolderOf_(f), path = own ? own + '/' : parents.hasNext() ? parents.next().getName() + '/' : '';
  return { ok: true, file: fileInfo_(f, path), content: f.getBlob().getDataAsString() };
}

/**
 * 譜面を保存する（パートのフォルダの「アセット名.asset」。あれば上書き）。
 * baseUpdated（前に読んだ・保存したときの更新日時）と今の更新日時が違えば、ほかの人が先に保存したので force がない限り止める
 */
function saveChart_(req, user, rows, sh, now) {
  const part = String(req.part || ''), asset = String(req.asset || '').trim(), content = String(req.content || '');
  if (SAVE_PARTS.indexOf(part) < 0) return { ok: false, error: 'パートが不正です' };
  if (!/^[\w\-. ]{1,80}$/.test(asset)) return { ok: false, error: 'アセット名は英数字・_・-・. で 80 文字までにしてください' };
  const isSong = part === SONG;
  if (content.length > 5 * 1024 * 1024) return { ok: false, error: '譜面の中身が大きすぎます' };
  if (isSong ? !songInfo_(content) : !/MonoBehaviour:/.test(content)) return { ok: false, error: '譜面の中身が不正です' };
  const info = chartInfo_(content);
  if (info.part && info.part !== part) return { ok: false, error: 'パートと中身が合いません' };

  // 曲は .json（Unity の .asset ではない。Unity 側の DriveChartSync が SongData に組み立てる）
  const folder = partFolder_(part), name = asset + (isSong ? '.json' : '.asset');
  const it = folder.getFilesByName(name);
  let file = it.hasNext() ? it.next() : null;
  if (file && !req.force && req.baseUpdated !== file.getLastUpdated().toISOString()) {
    return { ok: false, conflict: true, error: 'ドライブの譜面がほかで更新されています', file: fileInfo_(file, part + '/') };
  }
  if (file) file.setContent(content);
  else file = folder.createFile(name, content, 'text/plain');
  file.setDescription(user);

  // ボードの同じ譜面：未着手なら作成中にする
  rows.filter(r => r.part === part && String(r.asset).toLowerCase() === asset.toLowerCase()).forEach(r => {
    if (r.status === 'todo') r.status = 'doing';
    if (!r.assignee) r.assignee = user;
    r.updatedAt = now; r.updatedBy = user;
    writeRow_(sh, r);
  });
  return { ok: true, file: fileInfo_(DriveApp.getFileById(file.getId()), part + '/') };
}

/** 譜面をゴミ箱フォルダへ移す（ノーツ保存フォルダの中のものだけ）。誰がいつ移したかを説明に残す */
function trashCharts_(ids, user) {
  const trash = DriveApp.getFolderById(TRASH_FOLDER_ID);
  const stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
  let moved = 0;
  (ids || []).slice(0, 100).forEach(id => {
    const f = DriveApp.getFileById(String(id));
    if (!inChartFolders_(f) || inFolder_(f, TRASH_FOLDER_ID)) return;
    const parents = f.getParents(), from = parents.hasNext() ? parents.next().getName() + '/' : '';
    f.setDescription(`${f.getDescription() || ''}（${stamp} に ${user || '?'} がゴミ箱へ。元の場所: ${from}）`.trim());
    f.moveTo(trash);
    moved++;
  });
  return moved;
}

/** フォルダ（rootId）の中にあるファイルか（親を数段さかのぼって確かめる） */
function inFolder_(file, rootId) {
  let level = [file];
  for (let depth = 0; depth < 5 && level.length; depth++) {
    const next = [];
    for (const item of level) {
      const parents = item.getParents();
      while (parents.hasNext()) {
        const parent = parents.next();
        if (parent.getId() === rootId) return true;
        next.push(parent);
      }
    }
    level = next;
  }
  return false;
}

/** 音源フォルダの中にあるファイルか（親を数段さかのぼって確かめる） */
function inAudioFolder_(file) {
  return inFolder_(file, AUDIO_FOLDER_ID);
}


/** 音声ファイルの中身を offset から AUDIO_CHUNK バイトだけ base64 で返す（大きいファイルは何回かに分けて読む） */
function audioChunk_(id, offset) {
  const file = DriveApp.getFileById(String(id));
  if (!inAudioFolder_(file)) return { ok: false, error: '音源フォルダの外のファイルです' };
  const bytes = file.getBlob().getBytes();
  const end = Math.min(bytes.length, offset + AUDIO_CHUNK);
  return {
    ok: true, id: file.getId(), name: file.getName(), mime: file.getMimeType(), size: bytes.length,
    updated: file.getLastUpdated().toISOString(), offset: offset, next: end < bytes.length ? end : null,
    data: Utilities.base64Encode(bytes.slice(offset, end)),
  };
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const req = JSON.parse(e.postData.contents || '{}');
    const key = PropertiesService.getScriptProperties().getProperty('KEY');
    if (key && req.key !== key) return json_({ ok: false, error: 'キーが違います' });

    const sh = sheet_();
    const rows = readRows_(sh);
    const now = new Date().toISOString();
    const user = String(req.user || '').slice(0, 40);
    const find = id => rows.find(r => r.id === id);

    switch (req.action) {
      case 'add':
      case 'addMany': {
        // 同じマス（パート × 曲 × 難易度。SHIFTSYNC・HYPE・SONG は難易度なし）がもうあれば足さない。
        // 「追加」を続けて押したときや、二人が同時に追加したときに同じ行が2つできないように
        const have = {};
        rows.forEach(r => { have[cellKey_(r)] = true; });
        const src = req.action === 'add' ? [req.row || {}] : (req.rows || []).slice(0, 50);
        const list = [];
        src.forEach(s => {
          const row = { id: Utilities.getUuid().slice(0, 8), status: 'todo' };
          EDITABLE.forEach(k => { if (s[k] != null) row[k] = String(s[k]); });
          const key = cellKey_(row);
          if (have[key]) return;
          have[key] = true;
          row.updatedAt = now; row.updatedBy = user;
          list.push(HEAD.map(k => row[k] == null ? '' : row[k]));
        });
        if (list.length) sh.getRange(sh.getLastRow() + 1, 1, list.length, HEAD.length).setValues(list);
        break;
      }
      case 'removeMany': {
        // 下の行から消す（上から消すと行番号がずれる）
        const ids = {};
        (req.ids || []).slice(0, 200).forEach(id => { ids[id] = true; });
        rows.filter(r => ids[r.id]).sort((a, b) => b._row - a._row).forEach(r => sh.deleteRow(r._row));
        break;
      }
      case 'update': {
        const r = find(req.id);
        if (!r) return json_({ ok: false, error: '見つかりません' });
        EDITABLE.forEach(k => { if (req.fields && req.fields[k] != null) r[k] = String(req.fields[k]); });
        r.updatedAt = now; r.updatedBy = user;
        writeRow_(sh, r);
        break;
      }
      case 'remove': {
        const r = find(req.id);
        if (r) sh.deleteRow(r._row);
        break;
      }
      case 'trashCharts': {
        const moved = trashCharts_(req.ids, user);
        return json_({ ok: true, moved, files: cachedList_(CHARTS_LIST_KEY, 60, listCharts_, true), rows, now });
      }
      case 'saveChart': {
        const res = saveChart_(req, user, rows, sh, now);
        if (!res.ok) return json_(res);
        forgetList_(CHARTS_LIST_KEY);
        return json_({ ok: true, file: res.file, rows: readRows_(sh), now });
      }
      case 'heartbeat': {
        // エディタで開いている譜面（パート + アセット名）を「作成中」にする。leaving なら解除
        const asset = String(req.asset || '').toLowerCase();
        rows.filter(r => r.part === req.part && String(r.asset).toLowerCase() === asset).forEach(r => {
          if (req.leaving) {
            if (r.editingBy === user) { r.editingBy = ''; r.editingAt = ''; writeRow_(sh, r); }
            return;
          }
          r.editingBy = user; r.editingAt = now;
          if (r.status === 'todo') { r.status = 'doing'; r.updatedAt = now; r.updatedBy = user; }
          if (!r.assignee) r.assignee = user;
          writeRow_(sh, r);
        });
        break;
      }
      default:
        return json_({ ok: false, error: '不明な操作: ' + req.action });
    }
    return json_({ ok: true, rows: readRows_(sh), now });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

/** ボードの1マスを表すキー（パート|曲名|難易度）。曲名は大文字小文字・空白・記号の違いを無視（drive-audio.js の norm と同じ） */
function cellKey_(r) {
  const part = String(r.part || '');
  const song = String(r.song || '').toLowerCase().replace(/[\s_\-・.]+/g, '');
  const diff = (part === SHIFTSYNC || part === HYPE || part === SONG) ? '' : String(r.difficulty || '');
  return part + '|' + song + '|' + diff;
}

function sheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) sh = ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEAD);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEAD.length).setFontWeight('bold');
  }
  return sh;
}

function readRows_(sh) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  const values = sh.getRange(2, 1, last - 1, HEAD.length).getValues();
  return values.map((v, i) => {
    const r = { _row: i + 2 };
    HEAD.forEach((k, j) => { r[k] = v[j] instanceof Date ? v[j].toISOString() : String(v[j]); });
    return r;
  }).filter(r => r.id);
}

function writeRow_(sh, r) {
  sh.getRange(r._row, 1, 1, HEAD.length).setValues([HEAD.map(k => r[k] == null ? '' : r[k])]);
}

function json_(o) {
  if (o.rows) o.rows = o.rows.map(r => { const c = Object.assign({}, r); delete c._row; return c; });
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
