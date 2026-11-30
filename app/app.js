// ── Nur in der Claude-App ──────────────────────────────────────────────────────
// Läuft nach dem Skript aus cockpit3.html (siehe build.py). Hier steht alles, was
// die installierte App anders machen muss als die Website: GitHub-Zugriff,
// Kalender, Dialoge, CSV-Export und der Start.
//
// Wichtig: Die App hat Vollzugriff auf den Computer. Alles, was von aussen kommt
// (data.json, Kalendereinträge), darf deshalb nie ungeprüft als HTML landen.

let desktop = null, mcp = null, platform = 'win32';

// ── Daten absichern ──
// Werte, die das Cockpit ohne Escaping in HTML-Attribute setzt, auf erlaubte Zeichen begrenzen.
function cleanData(x, key) {
  if (Array.isArray(x)) return x.map(v => cleanData(v));
  if (isObj(x)) return Object.fromEntries(Object.entries(x).map(([k, v]) => [k.replace(/[^\w:.-]/g, '_'), cleanData(v, k)]));
  if (key === 'width' || key === 'active') return Number(x) || 0;
  if (typeof x !== 'string') return x;
  if (key === 'id' || key === 'mod' || key === 'todo') return x.replace(/[^\w:.-]/g, '_');
  if (key === 'color') return /^#[0-9a-f]{3,8}$/i.test(x) ? x : '#0a84ff';
  if (key === 'url') return /^https?:\/\//i.test(x.trim()) ? x : '#';
  return x;
}
const normPayloadWeb = normPayload;
normPayload = raw => cleanData(normPayloadWeb(raw));

// ── GitHub über curl ──
// Eine Claude-Seite darf selbst nicht ins Netz. Die installierte App ruft deshalb curl auf.
// Alle Angaben (auch der Token) gehen über die Standardeingabe, nie über die Befehlszeile.
const curlQ = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"';

async function ghFetch(url, {method = 'GET', headers = {}, body} = {}) {
  if (!url.startsWith('https://api.github.com/')) throw new Error('Unerwartete Adresse');
  const cfg = [`url = ${curlQ(url)}`, `request = ${curlQ(method)}`, 'max-time = 30'];
  Object.entries(headers).forEach(([k, v]) => {
    if (/[\r\n]/.test(v)) throw new Error('Ungültige Kopfzeile');
    cfg.push(`header = ${curlQ(`${k}: ${v}`)}`);
  });
  if (body !== undefined) {
    const ascii = body.replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    cfg.push(`data-raw = ${curlQ(ascii)}`);
  }
  cfg.push('write-out = "\\n%{http_code}"');
  const bin = platform === 'win32' ? 'curl.exe' : 'curl';
  const r = await desktop.childProcess.exec(`${bin} -q -sS -K -`, {input: cfg.join('\n') + '\n', timeout: 40000});
  if (r.truncated) throw new Error('Antwort von GitHub ist zu gross');
  if (r.code !== 0) throw new Error(r.stderr || 'curl fehlgeschlagen');
  const cut = r.stdout.lastIndexOf('\n'), status = Number(r.stdout.slice(cut + 1)), text = r.stdout.slice(0, cut);
  return {status, ok: status >= 200 && status < 300, json: async () => JSON.parse(text), text: async () => text};
}

// Änderungen vom Handy holen, auch wenn die App lange offen bleibt
let pulling = false, lastPull = Date.now();
async function pull() {
  const pat = localStorage.getItem('dash_pat');
  if (!pat || pulling || saving || document.hidden || Date.now() - lastPull < 20000) return;
  pulling = true; lastPull = Date.now();
  try {
    if (!repoSha) {                       // beim Start nicht erreichbar gewesen: ganz neu laden
      await dataLoad();
      renderTodos(); loadNotepad(); renderQL(); refreshModules();
    } else {
      const gen = syncGen, res = await repoRead(pat);
      if (res.state === 'ok' && gen === syncGen && !saving) {
        if (res.sha !== repoSha && !staleShas.has(res.sha) && syncIn(res, 'union')) scheduleSave();
        setSyncStatus('synced');
      } else if (res.state === 'denied') setSyncStatus('denied');
      else if (res.state === 'error') setSyncStatus('offline');
    }
  } finally { pulling = false; }
}

// ── Eigene Dialoge (die Fenster des Browsers gibt es in der App nicht) ──
function appDialog({text, value, ok = 'OK', cancel = 'Abbrechen', danger = false}) {
  return new Promise(resolve => {
    const wrap = document.createElement('div'); wrap.className = 'dlg';
    const box = document.createElement('div'); box.className = 'dlg-box';
    const p = document.createElement('p'); p.textContent = text; box.appendChild(p);
    let input = null;
    if (value !== undefined) { input = document.createElement('input'); input.className = 'stmin'; input.value = value; box.appendChild(input); }
    const row = document.createElement('div'); row.className = 'dlg-row';
    const done = yes => { wrap.remove(); document.removeEventListener('keydown', onKey, true); resolve(yes ? (input ? input.value : true) : (input ? null : false)); };
    const btn = (label, cls, yes) => { const b = document.createElement('button'); b.textContent = label; b.className = cls; b.onclick = e => { e.stopPropagation(); done(yes); }; row.appendChild(b); return b; };
    if (cancel) btn(cancel, 'bsm', false);
    const okBtn = btn(ok, danger ? 'dlg-ok danger' : 'dlg-ok', true);
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Enter' && input && document.activeElement === input) { e.preventDefault(); e.stopPropagation(); done(true); }
    };
    document.addEventListener('keydown', onKey, true);
    box.appendChild(row); wrap.appendChild(box); document.body.appendChild(wrap);
    if (input) { input.focus(); input.select(); } else okBtn.focus();
  });
}
const appConfirm = text => appDialog({text, ok: 'Löschen', danger: true});
const appPrompt = (text, value = '') => appDialog({text, value});
const appAlert = text => appDialog({text, cancel: ''});

// ── CSV-Export in den Download-Ordner ──
async function appSaveCsv(name, text) {
  const base = name.replace(/\.csv$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-');
  try {
    let path = `~/Downloads/${base}.csv`;
    for (let i = 2; await desktop.fs.exists(path); i++) path = `~/Downloads/${base} (${i}).csv`;
    await desktop.fs.writeFile(path, text, 'utf8');
    await desktop.shell.showItemInFolder(path).catch(() => appAlert('Gespeichert im Download-Ordner.'));
  } catch (e) { appAlert('CSV konnte nicht gespeichert werden: ' + (e.message || e)); }
}

// ── Kalender (Google-Calendar-Connector, Hauptkalender) ──
const CAL = 'Google Calendar';
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const stamp = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T00:00:00`; };

function parseEvents(result) {
  let p = result.payload;
  if (typeof p === 'string') p = JSON.parse(p);
  if (!isObj(p)) throw new Error('Unbekannte Antwort');
  return (Array.isArray(p.events) ? p.events : []).filter(e => e.status !== 'cancelled' && e.start && e.end).map(e => {
    const allDay = !!e.start.date;
    return {
      title: e.summary || '(Ohne Titel)', place: e.location || '', allDay,
      start: +new Date(allDay ? e.start.date + 'T00:00:00' : e.start.dateTime),
      end: +new Date(allDay ? e.end.date + 'T00:00:00' : e.end.dateTime),   // bei ganztägigen Terminen exklusiv
      link: /^https:\/\//.test(e.htmlLink || '') ? e.htmlLink : ''
    };
  }).sort((a, b) => a.start - b.start);
}

function calCard(ev, day) {
  const card = el(ev.link ? 'a' : 'div', 'cal-ev' + (ev.end <= Date.now() ? ' past' : ''));
  if (ev.link) { card.href = ev.link; card.target = '_blank'; card.rel = 'noopener'; }
  const next = dayStart(day, 1);
  const time = ev.allDay || (ev.start <= day && ev.end >= next) ? 'ganztägig'
    : ev.start < day ? `bis ${hhmm(ev.end)}`
    : ev.end > next ? `ab ${hhmm(ev.start)}`
    : `${hhmm(ev.start)} – ${hhmm(ev.end)}`;
  card.append(el('span', 'cal-time', time), el('span', 'cal-title', ev.title));
  if (ev.place) card.appendChild(el('span', 'cal-place', ev.place));
  return card;
}

// Eine Ansicht (Liste oder Woche), die sich selbst aktuell hält
function calSource(target, range, draw, label) {
  let stop = null, key = '', events = null;
  const message = (text, button) => {
    const box = el('div', 'cal-msg'); box.appendChild(el('p', '', text));
    if (button) { const b = el('button', 'bsm', button); b.onclick = () => start(true); box.appendChild(b); }
    return box;
  };
  const status = (text, bad) => document.querySelectorAll(label).forEach(e => { e.textContent = text; e.style.color = bad ? 'var(--t3)' : ''; });
  const show = () => draw(target(), events);
  async function start(force) {
    const [a, z] = range(), input = {startTime: stamp(a), endTime: stamp(z), orderBy: 'startTime', pageSize: 250};
    const k = input.startTime + input.endTime;
    if (!force && k === key) { if (events) show(); return; }
    if (stop) { stop(); stop = null; }
    key = k; events = null;
    if (!mcp) { key = ''; status('', true); target().replaceChildren(message('Der Kalender ist in dieser Ansicht nicht verfügbar.')); return; }
    target().replaceChildren(message('Kalender wird geladen …'));
    if (force) {                          // nur ein Klick darf Claude um die Erlaubnis fragen lassen
      try { await mcp.callTool(CAL, 'list_events', input, {cache: {refresh: true}}); } catch {}
      if (k !== key) return;
    }
    stop = mcp.watchTool(CAL, 'list_events', input, ev => {
      if (k !== key) return;
      try {
        if (ev.type === 'data') { events = parseEvents(ev.result); status('Live · Google Calendar'); show(); return; }
        throw ev.error;
      } catch (err) {
        const code = err && err.code;
        const denied = ['needs_reauth', 'server_not_connected', 'selection_required', 'approval_required', 'not_in_manifest', 'blocked_by_policy', 'consent_required'].includes(code);
        if (events && !denied) { status('Nicht aktuell', true); return; }
        events = null; status('', true);
        const text = code === 'needs_reauth' ? 'Verbinde Google Calendar neu: claude.ai → Einstellungen → Connectors.'
          : code === 'server_not_connected' || code === 'selection_required' ? 'Füge Google Calendar unter claude.ai → Einstellungen → Connectors hinzu.'
          : denied ? 'Der Zugriff auf deinen Kalender ist noch nicht erlaubt.'
          : 'Der Kalender ist gerade nicht erreichbar.';
        target().replaceChildren(message(text, 'Erneut versuchen'));
      }
    }, {refetchInterval: 300000});
  }
  return {start, redraw: () => { if (events) show(); }};
}

function drawAgenda(box, events) {
  const today = dayStart(Date.now(), 0), days = new Map();
  events.filter(e => e.end > today).forEach(e => {
    const d = dayStart(Math.max(e.start, today), 0);
    if (!days.has(d)) days.set(d, []);
    days.get(d).push(e);
  });
  const out = [];
  [...days.keys()].sort((a, b) => a - b).forEach(d => {
    const name = d === today ? 'Heute' : d === dayStart(today, 1) ? 'Morgen' : new Date(d).toLocaleDateString('de-CH', {weekday: 'short', day: 'numeric', month: 'short'});
    out.push(el('div', 'cal-day', name), ...days.get(d).map(e => calCard(e, d)));
  });
  box.replaceChildren(...(out.length ? out : [el('div', 'cal-msg', 'Keine Termine in den nächsten 30 Tagen.')]));
}

const agenda = calSource(() => $('calList'), () => [dayStart(Date.now(), 0), dayStart(Date.now(), 30)], drawAgenda, '#calLive');

let calWeek = 0;
function drawWeek(box, events) {
  const ws = weekStart(calWeek), today = dayStart(Date.now(), 0);
  const grid = el('div', 'cal-week');
  for (let i = 0; i < 7; i++) {
    const a = dayStart(ws, i), z = dayStart(ws, i + 1);
    const col = el('div', 'cal-col' + (a === today ? ' today' : ''));
    col.appendChild(el('div', 'cal-colhd', `${WD[i]} ${new Date(a).getDate()}.`));
    events.filter(e => e.start < z && e.end > a).forEach(e => col.appendChild(calCard(e, a)));
    grid.appendChild(col);
  }
  box.replaceChildren(grid);
}
const week = calSource(() => $('calWeekBody'), () => [+weekStart(calWeek), +weekStart(calWeek + 1)], drawWeek, '.cvlive');

function showWeek() {
  const ws = weekStart(calWeek), last = new Date(dayStart(ws, 6));
  const fmt = d => d.toLocaleDateString('de-CH', {day: 'numeric', month: 'short'});
  $('calWeekLbl').textContent = `KW ${isoWeek(ws)} · ${fmt(ws)} – ${fmt(last)}`;
  $('calWeekNow').hidden = calWeek === 0;
  week.start();
}
function calStep(n) { calWeek = n === 0 ? 0 : calWeek + n; showWeek(); }

loadBigCal = () => {
  if (!$('calWeekBody')) {
    $('calBig').innerHTML = `<div class="wknav cal-nav"><button class="bsm" onclick="calStep(-1)" title="Vorherige Woche">‹</button><span class="wklbl" id="calWeekLbl"></span><button class="bsm" onclick="calStep(1)" title="Nächste Woche">›</button><button class="bsm" id="calWeekNow" onclick="calStep(0)">Diese Woche</button></div><div id="calWeekBody"></div>`;
  }
  showWeek();
};

// ── Start ──
function drawAppIcon() {
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#0d0d0d'; g.beginPath(); g.roundRect(8, 8, 240, 240, 54); g.fill();
  g.lineWidth = 22; g.lineCap = 'round';
  g.strokeStyle = '#2a2a2a'; g.beginPath(); g.arc(128, 140, 72, Math.PI * .8, Math.PI * 2.2); g.stroke();
  g.strokeStyle = '#0a84ff'; g.beginPath(); g.arc(128, 140, 72, Math.PI * .8, Math.PI * 1.7); g.stroke();
  g.strokeStyle = '#f5f5f7'; g.lineWidth = 14; g.beginPath(); g.moveTo(128, 140); g.lineTo(158, 100); g.stroke();
  g.fillStyle = '#f5f5f7'; g.beginPath(); g.arc(128, 140, 14, 0, Math.PI * 2); g.fill();
  return c.toDataURL('image/png');
}

function gate(text, button, action) {
  $('gate').hidden = false;
  $('gateText').textContent = text;
  const b = $('gateBtn'); b.hidden = !button;
  if (button) {
    b.textContent = button;
    b.onclick = async () => {
      b.disabled = true;
      try { await action(); } catch (e) { $('gateText').textContent = 'Das hat nicht geklappt: ' + (e.message || e); }
      b.disabled = false;
    };
  }
}

let started = false;
async function startApp() {
  if (started) return; started = true;
  $('gate').hidden = true;
  if (localStorage.getItem('dash_setup_done') && localStorage.getItem('dash_pat')) {
    $('setup').style.display = 'none'; $('app').style.display = ''; run();
  } else $('setup').style.display = '';
}

async function run() {
  claudeReady.then(() => { agenda.start(); if (curView === 'cal') showWeek(); });
  await init();
  window.addEventListener('focus', pull);
  setInterval(pull, 180000);
  let day = dayStart(Date.now(), 0);
  setInterval(() => {                       // vergangene Termine abblenden, um Mitternacht neu laden
    const d = dayStart(Date.now(), 0);
    if (d !== day) { day = d; agenda.start(); if (curView === 'cal') showWeek(); }
    else { agenda.redraw(); week.redraw(); }
  }, 60000);
}

const saveSetupWeb = saveSetup;
saveSetup = () => {
  if (!$('patIn').value.trim() && !localStorage.getItem('dash_pat')) {
    $('patHint').textContent = 'Bitte zuerst deinen GitHub-Token einfügen. Ohne ihn lädt die App deine Daten nicht.';
    $('patIn').focus(); return;
  }
  // saveSetup der Website ruft am Ende init() auf; in der App soll stattdessen run() starten
  const initWeb = init;
  init = () => { init = initWeb; run(); };
  saveSetupWeb();
};

const claudeReady = (async () => { mcp = window.claude ? await window.claude.use('mcp') : null; })().catch(() => {});

const WEBSITE = 'https://timbenjaminlandolt.github.io/Cockpit/cockpit3.html';

async function boot() {
  $('setup').style.display = 'none';
  gate('Wird gestartet …');
  const icon = drawAppIcon();
  $('gateIcon').src = icon;
  desktop = window.claude ? await window.claude.use('desktop') : null;

  if (!desktop?.childProcess) {            // normale Ansicht, noch nicht die App
    $('gateSite').hidden = false; $('gateSite').href = WEBSITE;
    const state = desktop ? await desktop.install.state() : 'unavailable';
    if (state === 'available') gate('Installiere das Cockpit als App auf deinem Computer.', 'Als App installieren', async () => {
      const result = await desktop.install.request();
      if (result === 'installed') gate('Installiert. Öffne «Cockpit» über das Windows-Startmenü.');
      else if (result !== 'cancelled') gate('Die Installation hat nicht geklappt. Versuche es im Menü der Seite mit «Install as app».');
    });
    else if (state === 'installed') gate('Das Cockpit ist installiert. Öffne «Cockpit» über das Windows-Startmenü.');
    else gate('Diese Version läuft nur als installierte App am Computer. Am Handy nutzt du deine Website.');
    return;
  }

  desktop.app.dock.setIcon(icon).catch(() => {});
  platform = await desktop.os.platform();

  const check = async () => {
    const state = await desktop.permissions.state('full-access');
    if (state === 'granted') return startApp();
    if (state === 'prompt') gate('Damit die App deine Daten mit GitHub abgleichen kann, braucht sie Vollzugriff. Claude fragt dich gleich danach.', 'Zugriff erlauben', async () => {
      await desktop.permissions.request(['full-access']);
      await check();
    });
    else if (state === 'denied') gate('Der Vollzugriff ist abgelehnt. Ohne ihn kann die App deine Daten nicht abgleichen.', 'Berechtigungen öffnen', async () => {
      await desktop.permissions.manage();
      await check();
    });
    else gate('Claude ist noch nicht bereit. Prüfe, ob du in der Claude-App angemeldet bist.', 'Erneut prüfen', check);
  };
  await check();
}

boot().catch(e => gate('Start fehlgeschlagen: ' + (e.message || e)));
