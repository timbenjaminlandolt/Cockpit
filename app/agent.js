
// ── Agent (Claude Code) ────────────────────────────────────────────────────────
// Läuft nach app.js. Ein 🤖-Knopf an jeder offenen Aufgabe startet Claude Code
// (`claude -p`) auf diesem Computer. Jeder Lauf hat einen Ordner unter
// ~/Cockpit-Agent/<aufgabe>/ mit auftrag.md, run.ps1, log.jsonl, pid.txt,
// fertig.json und resultat.md. Der Lauf ist vom Cockpit-Fenster gelöst: er geht
// weiter, wenn das Cockpit geschlossen wird; beim nächsten Öffnen wird der Stand
// aus dem Ordner gelesen.
//
// Status an der Aufgabe (wird mit data.json synchronisiert):
// t.agent = {status:'läuft'|'fertig'|'fehler'|'abgebrochen', start, ende?, ziel:'aufgabe'|'ordner'|'gmail',
//            ordner, lauf, auftrag, info?, host}

const AGENT_ROOT = '~/Cockpit-Agent';
const AGENT_INFO_MAX = 2000;
// Was der Agent ohne Rückfrage darf (alles andere wird ohne Rückfrage abgelehnt).
// Kein Bash: er löscht nichts. Connectors nur lesen; Gmail zusätzlich Entwürfe, nie senden.
const AGENT_MCP = {
  Gmail: ['search_threads', 'get_thread', 'get_message', 'list_labels', 'list_drafts', 'get_draft', 'create_draft', 'update_draft'],
  Google_Calendar: ['list_calendars', 'list_events', 'get_event', 'search_events', 'suggest_time'],
  Google_Drive: ['search_files', 'read_file_content', 'download_file_content', 'get_file_metadata', 'list_recent_files'],
  Notion: ['notion-search', 'notion-fetch']
};
const AGENT_ALLOW = ['WebSearch', 'WebFetch', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'Task', 'ToolSearch',
  ...Object.entries(AGENT_MCP).flatMap(([s, tools]) => tools.map(x => `mcp__claude_ai_${s}__${x}`))];
const AGENT_DENY = ['Bash', 'PowerShell', 'mcp__claude_ai_Gmail__send_message', 'mcp__claude_ai_Gmail__forward', 'mcp__claude_ai_Gmail__reply',
  'mcp__gmail__send'];
const AGENT_ZIELE = {aufgabe: 'An der Aufgabe', ordner: 'In einen Ordner', gmail: 'Gmail-Entwurf an mich'};

let agentHome = '', agentHost = '', agentOk = false;
const agentOpenInfo = new Set();   // Aufgaben, deren Details aufgeklappt sind

const agentPath = p => p.replace(/^~(?=$|[\\/])/, agentHome).replace(/\//g, '\\');
const agentSlug = t => (String(t.text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w]+/g, '-')
  .replace(/^-+|-+$/g, '').slice(0, 40) || 'aufgabe') + '-' + String(t.id).slice(-4);
const psq = s => "'" + String(s).replace(/'/g, "''") + "'";   // PowerShell-String in einfachen Anführungszeichen

// Auftrag, wie ihn der Agent liest (Tims Text bleibt wörtlich)
function agentPrompt(t, auftrag, ziel, ordner, lauf) {
  const m = t.mod && modById(t.mod);
  const zielText = {
    aufgabe: 'Schreibe das vollständige Resultat nach resultat.md. Tim liest deine Zusammenfassung direkt an der Aufgabe im Cockpit.',
    ordner: `Lege die erarbeiteten Dateien im Arbeitsordner ab (${ordner}). Schreibe in resultat.md eine kurze Übersicht, welche Dateien wo liegen.`,
    gmail: `Erstelle mit dem Gmail-Connector einen E-Mail-ENTWURF an Tims eigene Gmail-Adresse mit dem Resultat (Betreff: «Cockpit-Agent: ${t.text}»). Den Entwurf NICHT senden. Schreibe das Resultat zusätzlich nach resultat.md. Hast du keinen Gmail-Zugriff, sag das in der Zusammenfassung.`
  }[ziel];
  return `# Auftrag aus dem Cockpit

Aufgabe: ${t.text}
Modul: ${m ? m.name : '–'}
Gestartet: ${new Date().toLocaleString('de-CH')}

## Auftrag von Tim (wörtlich)

${auftrag}

## Wohin mit dem Resultat

${zielText}

## Regeln

- Du arbeitest allein, niemand beantwortet Rückfragen. Fehlt dir etwas, triff eine vernünftige Annahme und schreib sie ins Resultat.
- Arbeitsordner: ${ordner}. Lege neue Dateien nur dort oder in ${lauf} an. Lösche keine Dateien.
- E-Mails oder Nachrichten niemals senden. Höchstens einen Gmail-Entwurf an Tim erstellen.
- Schreibe dein Resultat (Markdown, Deutsch) nach ${lauf}\\resultat.md.
- Deine letzte Antwort ist eine Zusammenfassung auf Deutsch in höchstens 5 Sätzen: was du gemacht hast und wo das Resultat liegt.
`;
}

// Skript, das den Lauf ausführt. Es läuft in einem eigenen, versteckten PowerShell-Prozess.
function agentScript(lauf, ordner) {
  return `$ErrorActionPreference = 'Continue'
foreach ($n in @(Get-ChildItem env: | Where-Object { $_.Name -match '^(CLAUDE|ANTHROPIC)' } | ForEach-Object Name)) { [Environment]::SetEnvironmentVariable($n, $null, 'Process') }
$utf8 = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = $utf8; [Console]::OutputEncoding = $utf8
$dir = ${psq(lauf)}; $work = ${psq(ordner)}
$log = Join-Path $dir 'log.jsonl'
function Done($code, $msg) { [IO.File]::WriteAllText((Join-Path $dir 'fertig.json'), (@{ code = $code; msg = $msg; ende = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress), $utf8) }
[IO.File]::WriteAllText((Join-Path $dir 'pid.txt'), "$PID", $utf8)
$claude = (Get-Command claude -ErrorAction SilentlyContinue).Source
if (-not $claude) { Done 127 'Claude Code (claude) wurde auf diesem Computer nicht gefunden.'; exit }
try { New-Item -ItemType Directory -Force -Path $work | Out-Null; Set-Location -LiteralPath $work } catch { Done 2 ('Arbeitsordner nicht nutzbar: ' + $work); exit }
$a = @('-p', ('Lies die Datei auftrag.md im Ordner ' + $dir + ' und erledige den Auftrag darin.'), '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--add-dir', $dir, '--allowedTools', ${psq(AGENT_ALLOW.join(' '))}, '--disallowedTools', ${psq(AGENT_DENY.join(' '))})
& $claude @a 2>&1 | ForEach-Object { [IO.File]::AppendAllText($log, "$_" + [char]10, $utf8) }
Done $LASTEXITCODE ''
`;
}

// Startet den Lauf losgelöst vom Cockpit-Fenster (Start-Process), damit er ein Schliessen übersteht.
async function agentStart(id, auftrag, ziel, ordnerRoh) {
  const t = todoById(id); if (!t) return;
  const lauf = agentPath(`${AGENT_ROOT}/${agentSlug(t)}`);
  const ordner = agentPath(ordnerRoh.trim() || lauf);
  t.agent = {status: 'läuft', start: Date.now(), ziel, ordner, lauf, auftrag, host: agentHost};
  agentSave();
  try {
    await desktop.fs.mkdir(lauf, {recursive: true});
    for (const f of ['fertig.json', 'pid.txt', 'log.jsonl', 'resultat.md'])
      if (await desktop.fs.exists(`${lauf}\\${f}`)) await desktop.fs.rm(`${lauf}\\${f}`);   // nur eigene Dateien des letzten Laufs
    await desktop.fs.writeFile(`${lauf}\\auftrag.md`, agentPrompt(t, auftrag, ziel, ordner, lauf), 'utf8');
    await desktop.fs.writeFile(`${lauf}\\run.ps1`, '\ufeff' + agentScript(lauf, ordner), 'utf8');
    await desktop.fs.writeFile(`${lauf}\\start.ps1`, '\ufeff' +
      "Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('\"' + (Join-Path $PSScriptRoot 'run.ps1') + '\"'))\n", 'utf8');
    const r = await desktop.childProcess.exec(`powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${lauf}\\start.ps1"`, {timeout: 30000});
    if (r.code !== 0) throw new Error(r.stderr || 'Start fehlgeschlagen');
  } catch (e) {
    agentFinish(id, 'fehler', 'Konnte nicht starten: ' + (e.message || e));
  }
}

function agentFinish(id, status, info) {
  const t = todoById(id); if (!t || !t.agent) return;
  t.agent = {...t.agent, status, ende: Date.now(), info: String(info || '').slice(0, AGENT_INFO_MAX)};
  agentSave();
  const label = {fertig: 'fertig', fehler: 'Fehler', abgebrochen: 'abgebrochen'}[status];
  try { desktop.notification.show({body: `🤖 ${label}: ${t.text}`.slice(0, 300)}).catch(() => {}); } catch {}
}

async function agentKill(t) {
  try {
    const pid = (await desktop.fs.readFile(`${t.agent.lauf}\\pid.txt`, 'utf8')).trim();
    if (/^\d+$/.test(pid)) await desktop.childProcess.exec(`taskkill /PID ${pid} /T /F`, {timeout: 15000});
  } catch {}
}
async function agentStop(id) {
  const t = todoById(id); if (!t || !t.agent || t.agent.status !== 'läuft') return;
  if (t.agent.host === agentHost) await agentKill(t);
  agentFinish(id, 'abgebrochen', 'Von dir gestoppt.');
}
function agentClear(id) { const t = todoById(id); if (t) { delete t.agent; agentOpenInfo.delete(String(id)); agentSave(); } }

// Speichern und neu zeichnen, ohne eine laufende Texteingabe zu unterbrechen
function agentSave() { localStorage.setItem('dash_todos', JSON.stringify(todos)); scheduleSave(); agentRender(); }
function agentRender() {
  const ae = document.activeElement;
  if (ae && ae.classList && ae.classList.contains('edit-in')) return;
  renderTodos(); if (cur()) renderMTodos();
}

// Liest das Ende des Laufs aus dem Ordner. Läuft alle paar Sekunden für eigene, laufende Aufträge.
function agentResult(log) {
  const lines = log.replace(/^\ufeff/, '').split('\n');
  let res = null, steps = 0;
  for (const l of lines) {
    if (!l.startsWith('{')) continue;
    try {
      const j = JSON.parse(l);
      if (j.type === 'result') res = j;
      else if (j.type === 'assistant') steps += (j.message?.content || []).filter(c => c.type === 'tool_use').length;
    } catch {}
  }
  return {res, steps, tail: lines.filter(l => l.trim() && !l.startsWith('{')).slice(-3).join('\n')};
}
const agentSteps = new Map();
let agentPolling = false;
async function agentPoll(startup) {
  if (agentPolling) return; agentPolling = true;
  try {
    for (const t of todos.filter(t => t.agent && t.agent.status === 'läuft' && t.agent.host === agentHost)) {
      const lauf = t.agent.lauf, read = f => desktop.fs.readFile(`${lauf}\\${f}`, 'utf8').catch(() => '');
      const fertig = await read('fertig.json');
      const {res, steps, tail} = agentResult(await read('log.jsonl'));
      if (agentSteps.get(String(t.id)) !== steps) { agentSteps.set(String(t.id), steps); if (!fertig) agentRender(); }   // nur anzeigen, nicht synchronisieren
      if (fertig) {
        let f = {}; try { f = JSON.parse(fertig.replace(/^\ufeff/, '')); } catch {}
        const text = res?.result || f.msg || tail || '';
        const login = /not logged in|\/login/i.test(text);
        if (login) agentFinish(t.id, 'fehler', 'Claude Code ist auf diesem Computer nicht angemeldet. Öffne PowerShell, gib «claude auth login» ein und melde dich an.');
        else if (res && !res.is_error && f.code === 0) agentFinish(t.id, 'fertig', text || (await read('resultat.md')) || 'Fertig, aber ohne Zusammenfassung.');
        else agentFinish(t.id, 'fehler', text || `Claude Code hat mit Code ${f.code} aufgehört.`);
      } else if (startup || Date.now() - t.agent.start > 60000) {
        // Kein Abschluss: läuft der Prozess noch? (nach Neustart des Computers z.B. nicht)
        const pid = (await read('pid.txt')).trim();
        if (!pid && Date.now() - t.agent.start < 60000) continue;
        const r = pid ? await desktop.childProcess.exec(`tasklist /FI "PID eq ${pid.replace(/\D/g, '')}" /NH`, {timeout: 15000}).catch(() => null) : null;
        if (!pid || (r && !new RegExp('\\s' + pid + '\\s').test(r.stdout))) agentFinish(t.id, 'abgebrochen', 'Der Lauf wurde unterbrochen (z.B. Computer neu gestartet).');
      }
    }
  } finally { agentPolling = false; }
}

// ── Oberfläche ──
const btn = (label, onclick, title) => { const b = el('button', 'bsm', label); b.onclick = e => { e.stopPropagation(); onclick(); }; if (title) b.title = title; return b; };

function agentLine(t) {
  const a = t.agent, id = t.id, mine = a.host === agentHost;
  const row = el('div', 'aline' + (a.status === 'läuft' ? ' run' : a.status === 'fertig' ? '' : ' err'));
  const txt = el('div', 'atxt'), btns = el('div', 'abtns');
  const head = el('b', a.status === 'läuft' ? 'alive' : '', {läuft: '🤖 läuft …', fertig: '🤖 fertig', fehler: '🤖 Fehler', abgebrochen: '🤖 abgebrochen'}[a.status] || '🤖');
  txt.appendChild(head);
  if (a.status === 'läuft') {
    const n = agentSteps.get(String(id)) || 0;
    txt.append(` seit ${hhmm(a.start)} · ${AGENT_ZIELE[a.ziel] || ''}${n ? ` · ${n} Schritt${n === 1 ? '' : 'e'}` : ''}${mine ? '' : ' · auf anderem Computer'}`);
    if (mine) btns.appendChild(btn('Stoppen', () => agentStop(id)));
  } else {
    const info = a.info || '', open = agentOpenInfo.has(String(id)), long = info.length > 160;
    txt.append(' · ' + (open ? '' : long ? info.slice(0, 160).replace(/\s+\S*$/, '') + ' …' : info));
    if (open) txt.appendChild(el('div', 'afull', info));
    if (long) btns.appendChild(btn(open ? 'Weniger' : 'Details', () => { open ? agentOpenInfo.delete(String(id)) : agentOpenInfo.add(String(id)); agentSave(); }));
    if (mine && a.lauf) btns.appendChild(btn('Resultat', () => desktop.fs.exists(`${a.lauf}\\resultat.md`).then(x => x ? desktop.shell.openPath(`${a.lauf}\\resultat.md`) : desktop.shell.openPath(a.ordner || a.lauf)).catch(() => {}), 'resultat.md öffnen'));
    if (mine && a.ordner) btns.appendChild(btn('Ordner', () => desktop.shell.openPath(a.ordner).catch(() => {}), a.ordner));
    btns.appendChild(btn('×', () => agentClear(id), 'Agent-Status entfernen'));
  }
  row.append(txt, btns);
  return row;
}

// 🤖-Knopf neben ▶ und Statuszeile unter der Aufgabe einfügen
function agentDecorate(root) {
  if (!root) return;
  root.querySelectorAll('.nitem').forEach(row => {
    const play = row.querySelector('.tplay');
    const m = play && /trkToggleTodo\((.*)\)/.exec(play.getAttribute('onclick') || '');
    let id; try { id = m && JSON.parse(m[1]); } catch { return; }
    const t = id != null && todoById(id); if (!t) return;
    if (agentOk) {
      const on = t.agent && t.agent.status === 'läuft';
      const b = el('button', 'tagent' + (on ? ' on' : ''), '🤖');
      b.title = on ? 'Agent arbeitet daran' : 'Agent losschicken';
      b.onclick = e => { e.stopPropagation(); agentDialog(t.id); };
      play.after(b);
    }
    if (t.agent) row.after(agentLine(t));
  });
}

function agentDialog(id) {
  const t = todoById(id); if (!t) return;
  if (t.agent && t.agent.status === 'läuft') { appAlert('Der Agent arbeitet schon an dieser Aufgabe. Stoppe ihn zuerst, um ihn neu loszuschicken.'); return; }
  const wrap = el('div', 'dlg'), box = el('div', 'dlg-box adlg');
  box.append(el('h3', '', '🤖 Agent losschicken'), el('div', 'atask', t.text));
  const ta = document.createElement('textarea');
  ta.placeholder = 'Was soll der Agent tun? z.B. «Finde 3 Spa-Hotels in Österreich für 29.–31. Januar, 2 Personen, unter 600 CHF, mit Link und Preis.»';
  ta.value = t.agent?.auftrag || '';
  box.append(el('div', 'alab', 'Auftrag'), ta, el('div', 'alab', 'Resultat'));
  const ziele = el('div', 'aziel');
  Object.entries(AGENT_ZIELE).forEach(([k, label], i) => {
    const l = document.createElement('label'), r = document.createElement('input');
    r.type = 'radio'; r.name = 'aziel'; r.value = k; r.checked = (t.agent?.ziel || 'aufgabe') === k;
    l.append(r, document.createTextNode(label)); ziele.appendChild(l);
  });
  box.appendChild(ziele);
  const ord = document.createElement('input'); ord.className = 'stmin';
  ord.value = t.agent?.ordner && t.agent.ordner !== t.agent.lauf ? t.agent.ordner : `${AGENT_ROOT}/${agentSlug(t)}`;
  box.append(el('div', 'alab', 'Arbeitsordner'), ord,
    el('div', 'ahint', 'Hier liest und schreibt der Agent. Für eine bestehende Arbeit (z.B. Risikomanagement) den Projektordner eintragen. Der Agent löscht nichts und verschickt keine E-Mails, er erstellt höchstens einen Entwurf.'));
  const row = el('div', 'dlg-row');
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey, true); };
  const go = () => {
    const auftrag = ta.value.trim(); if (!auftrag) { ta.focus(); return; }
    const ziel = box.querySelector('input[name=aziel]:checked')?.value || 'aufgabe';
    close(); agentStart(t.id, auftrag, ziel, ord.value);
  };
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); go(); }
  };
  const cancel = el('button', 'bsm', 'Abbrechen'); cancel.onclick = close;
  const ok = el('button', 'dlg-ok', 'Losschicken'); ok.title = 'Ctrl+Enter'; ok.onclick = go;
  row.append(cancel, ok); box.appendChild(row);
  wrap.appendChild(box); document.body.appendChild(wrap);
  document.addEventListener('keydown', onKey, true);
  ta.focus();
}

// ── Einhängen ──
const renderTodosApp = renderTodos, renderMTodosApp = renderMTodos;
renderTodos = () => { renderTodosApp(); agentDecorate($('tScr')); };
renderMTodos = () => { renderMTodosApp(); agentDecorate($('mtScr')); };
// Aufgabe gelöscht oder erledigt: laufenden Agenten stoppen
const todoDelApp = todoDel, todoToggleApp = todoToggle;
todoDel = id => { const t = todoById(id); if (t?.agent?.status === 'läuft' && t.agent.host === agentHost) agentKill(t); todoDelApp(id); };
todoToggle = id => { const t = todoById(id); if (t && !t.done && t.agent?.status === 'läuft') agentStop(id); todoToggleApp(id); };

const runApp = run;
run = async () => {
  try {
    if (desktop?.childProcess && platform === 'win32') {
      agentHome = await desktop.os.homedir(); agentHost = await desktop.os.hostname(); agentOk = true;
    }
  } catch {}
  await runApp();
  if (agentOk) { renderTodos(); agentPoll(true); setInterval(() => agentPoll(false), 4000); }
};
