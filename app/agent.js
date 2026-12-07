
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
// Modell und Stärke (--model / --effort). Läuft über Tims Claude-Abo, nicht über API-Kosten.
const AGENT_MODELLE = {opus: 'Opus 5.5', sonnet: 'Sonnet 5.5', haiku: 'Haiku 5.5', 'claude-fable-5-2': 'Fable 5.2'};
const AGENT_STAERKE = {low: 'Tief', medium: 'Mittel', high: 'Hoch', xhigh: 'Sehr hoch', max: 'Max'};
const AGENT_PREF_KEY = 'dash_agent_pref';
function agentPref() {
  let p = {}; try { p = JSON.parse(localStorage.getItem(AGENT_PREF_KEY)) || {}; } catch {}
  return {model: AGENT_MODELLE[p.model] ? p.model : 'sonnet', effort: AGENT_STAERKE[p.effort] ? p.effort : 'medium'};
}
// Verbrauch eines Laufs aus dem result-Eintrag von claude -p (Tokens aller Modelle, inkl. Cache)
function agentVerbrauch(res) {
  if (!res) return null;
  const mu = Object.values(res.modelUsage || {});
  const tok = mu.length
    ? mu.reduce((a, m) => a + (m.inputTokens || 0) + (m.outputTokens || 0) + (m.cacheReadInputTokens || 0) + (m.cacheCreationInputTokens || 0), 0)
    : ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((a, k) => a + (res.usage?.[k] || 0), 0);
  return {tokens: tok, usd: Number(res.total_cost_usd) || 0, dauer: Number(res.duration_ms) || 0, schritte: Number(res.num_turns) || 0};
}
const fmtTok = n => n >= 1e6 ? (n / 1e6).toLocaleString('de-CH', {maximumFractionDigits: 1}) + ' Mio.' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n);
function agentVerbrauchText(a) {
  const v = a.verbrauch, teile = [AGENT_MODELLE[a.model] || '', AGENT_STAERKE[a.effort] || ''].filter(Boolean);
  if (v) teile.push(fmtDur(Math.max(60000, v.dauer)), fmtTok(v.tokens) + ' Tokens', '≈ ' + v.usd.toFixed(2) + ' USD API-Gegenwert');
  return teile.join(' · ');
}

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
function agentScript(lauf, ordner, model, effort) {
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
$a = @('-p', ('Lies die Datei auftrag.md im Ordner ' + $dir + ' und erledige den Auftrag darin.'), '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--model', ${psq(model)}, '--effort', ${psq(effort)}, '--add-dir', $dir, '--allowedTools', ${psq(AGENT_ALLOW.join(' '))}, '--disallowedTools', ${psq(AGENT_DENY.join(' '))})
& $claude @a 2>&1 | ForEach-Object { [IO.File]::AppendAllText($log, "$_" + [char]10, $utf8) }
Done $LASTEXITCODE ''
`;
}

// Startet den Lauf losgelöst vom Cockpit-Fenster (Start-Process), damit er ein Schliessen übersteht.
async function agentStart(id, auftrag, ziel, ordnerRoh, model, effort) {
  const t = todoById(id); if (!t) return;
  if (!AGENT_MODELLE[model]) model = 'sonnet';
  if (!AGENT_STAERKE[effort]) effort = 'medium';
  const lauf = agentPath(`${AGENT_ROOT}/${agentSlug(t)}`);
  const ordner = agentPath(ordnerRoh.trim() || lauf);
  t.agent = {status: 'läuft', start: Date.now(), ziel, ordner, lauf, auftrag, model, effort, host: agentHost};
  agentSave();
  try {
    await desktop.fs.mkdir(lauf, {recursive: true});
    for (const f of ['fertig.json', 'pid.txt', 'log.jsonl', 'resultat.md'])
      if (await desktop.fs.exists(`${lauf}\\${f}`)) await desktop.fs.rm(`${lauf}\\${f}`);   // nur eigene Dateien des letzten Laufs
    await desktop.fs.writeFile(`${lauf}\\auftrag.md`, agentPrompt(t, auftrag, ziel, ordner, lauf), 'utf8');
    await desktop.fs.writeFile(`${lauf}\\run.ps1`, '\ufeff' + agentScript(lauf, ordner, model, effort), 'utf8');
    await desktop.fs.writeFile(`${lauf}\\start.ps1`, '\ufeff' +
      "Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('\"' + (Join-Path $PSScriptRoot 'run.ps1') + '\"'))\n", 'utf8');
    const r = await desktop.childProcess.exec(`powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${lauf}\\start.ps1"`, {timeout: 30000});
    if (r.code !== 0) throw new Error(r.stderr || 'Start fehlgeschlagen');
  } catch (e) {
    agentFinish(id, 'fehler', 'Konnte nicht starten: ' + (e.message || e));
  }
}

function agentFinish(id, status, info, verbrauch) {
  const t = todoById(id); if (!t || !t.agent) return;
  t.agent = {...t.agent, status, ende: Date.now(), info: String(info || '').slice(0, AGENT_INFO_MAX), ...(verbrauch ? {verbrauch} : {})};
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
// × : Status entfernen und den Lauf-Ordner gleich in den Papierkorb (sonst räumt agentCleanup nach 7 Tagen auf).
// Nur eigene, fertige Läufe, nur Ordner direkt unter ~/Cockpit-Agent, die das Cockpit angelegt hat.
function agentClear(id) {
  const t = todoById(id); if (!t) return;
  const a = t.agent;
  delete t.agent; agentOpenInfo.delete(String(id)); agentMd.delete(String(id)); agentSave();
  if (a) agentTrashLauf(a);
}
async function agentTrashLauf(a) {
  if (!agentOk || a.host !== agentHost || a.status === 'läuft' || !a.lauf) return;
  const root = agentPath(AGENT_ROOT).toLowerCase() + '\\', p = String(a.lauf);
  const rest = p.toLowerCase().startsWith(root) ? p.slice(root.length) : '';
  if (!rest || /[\\/]|^\.\.?$/.test(rest)) return;
  if (todos.some(x => x.agent && String(x.agent.lauf).toLowerCase() === p.toLowerCase())) return;
  try {
    if (!(await desktop.fs.exists(`${p}\\auftrag.md`)) || !(await desktop.fs.exists(`${p}\\run.ps1`))) return;
    await desktop.shell.trashItem(p);
  } catch {}
}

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
        const login = /not logged in|\/login/i.test(text), v = agentVerbrauch(res);
        if (login) agentFinish(t.id, 'fehler', 'Claude Code ist auf diesem Computer nicht angemeldet. Öffne PowerShell, gib «claude auth login» ein und melde dich an.');
        else if (/does not support this model|claude update|winget upgrade/i.test(text)) agentFinish(t.id, 'fehler', 'Claude Code ist zu alt für dieses Modell. Öffne PowerShell und gib «winget upgrade Anthropic.ClaudeCode» ein.', v);
        else if (res && !res.is_error && f.code === 0) agentFinish(t.id, 'fertig', text || (await read('resultat.md')) || 'Fertig, aber ohne Zusammenfassung.', v);
        else agentFinish(t.id, 'fehler', text || `Claude Code hat mit Code ${f.code} aufgehört.`, v);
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
    const mod = [AGENT_MODELLE[a.model], AGENT_STAERKE[a.effort]].filter(Boolean).join(' · ');
    txt.append(` seit ${hhmm(a.start)} · ${AGENT_ZIELE[a.ziel] || ''}${mod ? ' · ' + mod : ''}${n ? ` · ${n} Schritt${n === 1 ? '' : 'e'}` : ''}${mine ? '' : ' · auf anderem Computer'}`);
    if (mine) btns.appendChild(btn('Stoppen', () => agentStop(id)));
  } else {
    // Zugeklappt: Zusammenfassung in einer Zeile. Aufgeklappt (▾): ganzes Resultat formatiert darunter.
    const key = String(id), info = a.info || '', open = agentOpenInfo.has(key);
    row.classList.add('aklick'); row.title = open ? 'Zuklappen' : 'Resultat anzeigen';
    row.onclick = e => { if (e.target.closest('button,a,.amd')) return; agentToggle(t); };
    head.textContent = (open ? '▾ ' : '▸ ') + head.textContent;
    txt.append(' · ', el('span', 'asum', info.replace(/\s+/g, ' ')));
    const vt = agentVerbrauchText(a);
    if (vt) { const v = el('div', 'averb', vt); v.title = 'Läuft über dein Claude-Abo. Der USD-Betrag zeigt nur, was der Lauf über die API gekostet hätte.'; txt.appendChild(v); }
    if (mine && a.ordner) btns.appendChild(btn('Ordner', () => desktop.shell.openPath(a.ordner).catch(() => appAlert('Der Ordner existiert nicht mehr.')), a.ordner));
    btns.appendChild(btn('×', () => agentClear(id), 'Entfernen. Der Lauf-Ordner kommt in den Papierkorb.'));
    row.append(txt, btns);
    if (!open) return row;
    const wrap = el('div', 'abox'); wrap.appendChild(row);
    const panel = el('div', 'amd');
    const md = agentMd.get(key);
    if (md === undefined) panel.appendChild(el('div', 'averb', 'Wird geladen …'));
    else if (md) panel.innerHTML = mdHtml(md);   // mdHtml escaped alles selbst
    else { panel.appendChild(el('p', '', info)); panel.appendChild(el('div', 'averb', mine ? 'Die Datei resultat.md gibt es nicht mehr (nach 7 Tagen aufgeräumt oder verschoben).' : 'Das ausführliche Resultat liegt auf dem anderen Computer.')); }
    wrap.appendChild(panel);
    return wrap;
  }
  row.append(txt, btns);
  return row;
}

// Aufklappen: resultat.md einmal lesen und merken
const agentMd = new Map();   // Aufgaben-ID → Inhalt von resultat.md ('' = nicht vorhanden)
function agentToggle(t) {
  const key = String(t.id);
  if (agentOpenInfo.has(key)) { agentOpenInfo.delete(key); agentRender(); return; }
  agentOpenInfo.add(key); agentMd.delete(key); agentRender();
  const a = t.agent;
  const lesen = a.host === agentHost && a.lauf ? desktop.fs.readFile(`${a.lauf}\\resultat.md`, 'utf8') : Promise.reject();
  lesen.then(x => x.replace(/^﻿/, ''), () => '').then(x => { agentMd.set(key, x); agentRender(); });
}

// Kleines, sicheres Markdown → HTML (alles wird zuerst escaped; Links nur https://)
function mdInline(s) {
  const links = [];
  const keep = (text, url) => { links.push(`<a href="${escA(url)}" target="_blank" rel="noopener">${text}</a>`); return `\u0000${links.length - 1}\u0000`; };
  s = s.replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, (m, x, u) => keep(esc(x), u));
  s = s.replace(/https:\/\/[^\s<>)\]]+[^\s<>)\].,;:!?'"]/g, u => keep(esc(u), u));
  s = esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<i>$2</i>');
  return s.replace(/\u0000(\d+)\u0000/g, (m, i) => links[+i]);
}
function mdHtml(src) {
  const lines = src.replace(/\r/g, '').split('\n'), out = [];
  let list = null, para = [], code = null, table = null;
  const flush = () => {
    if (para.length) { out.push('<p>' + para.map(mdInline).join('<br>') + '</p>'); para = []; }
    if (list) { out.push(`<${list.tag}>` + list.items.map(x => '<li>' + mdInline(x) + '</li>').join('') + `</${list.tag}>`); list = null; }
    if (table) { out.push('<table>' + table.map((r, i) => '<tr>' + r.map(c => `<${i ? 'td' : 'th'}>${mdInline(c)}</${i ? 'td' : 'th'}>`).join('') + '</tr>').join('') + '</table>'); table = null; }
  };
  for (const l of lines) {
    if (code) { if (/^```/.test(l)) { out.push('<pre>' + esc(code.join('\n')) + '</pre>'); code = null; } else code.push(l); continue; }
    if (/^```/.test(l)) { flush(); code = []; continue; }
    let m;
    if (/^\s*\|.*\|\s*$/.test(l)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(l)) continue;   // Trennzeile der Tabelle
      if (!table) flush();
      table = table || []; table.push(l.trim().slice(1, -1).split('|').map(c => c.trim())); continue;
    }
    if (table) flush();
    if (!l.trim()) { flush(); continue; }
    if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) { flush(); const n = Math.min(4, m[1].length + 1); out.push(`<h${n}>${mdInline(m[2])}</h${n}>`); continue; }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(l)) { flush(); out.push('<hr>'); continue; }
    if ((m = /^\s*[-*+]\s+(.*)$/.exec(l)) || (m = /^\s*\d+[.)]\s+(.*)$/.exec(l))) {
      const tag = /^\s*\d/.test(l) ? 'ol' : 'ul';
      if (para.length || (list && list.tag !== tag)) flush();
      list = list || {tag, items: []}; list.items.push(m[1]); continue;
    }
    if ((m = /^>\s?(.*)$/.exec(l))) { flush(); out.push('<blockquote>' + mdInline(m[1]) + '</blockquote>'); continue; }
    if (list) flush();
    para.push(l.trim());
  }
  if (code) out.push('<pre>' + esc(code.join('\n')) + '</pre>');
  flush();
  return out.join('');
}

// ── Aufräumen: Lauf-Ordner unter ~/Cockpit-Agent, die seit über 7 Tagen fertig sind, in den Papierkorb ──
// Nur Ordner, die das Cockpit selbst angelegt hat (auftrag.md + run.ps1 vorhanden), nie laufende,
// nie Ordner ausserhalb von ~/Cockpit-Agent (z.B. ein Projektordner als Arbeitsordner).
const AGENT_KEEP_MS = 7 * 24 * 3600000;
async function agentCleanup() {
  const root = agentPath(AGENT_ROOT);
  let dirs; try { dirs = await desktop.fs.readdir(root); } catch { return; }
  const busy = new Set(todos.filter(t => t.agent && t.agent.status === 'läuft').map(t => String(t.agent.lauf).toLowerCase()));
  for (const d of dirs) {
    if (!d.isDirectory || d.isSymbolicLink) continue;
    const p = `${root}\\${d.name}`;
    if (busy.has(p.toLowerCase())) continue;
    try {
      if (!(await desktop.fs.exists(`${p}\\auftrag.md`)) || !(await desktop.fs.exists(`${p}\\run.ps1`))) continue;
      let ende = 0;
      try { ende = JSON.parse((await desktop.fs.readFile(`${p}\\fertig.json`, 'utf8')).replace(/^﻿/, '')).ende || 0; } catch {}
      if (!ende) continue;   // ohne Abschluss: nicht anfassen
      if (Date.now() - ende > AGENT_KEEP_MS) await desktop.shell.trashItem(p);
    } catch {}
  }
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
  const pref = t.agent && AGENT_MODELLE[t.agent.model] ? {model: t.agent.model, effort: t.agent.effort} : agentPref();
  const auswahl = (werte, v) => { const s = document.createElement('select'); s.className = 'tsel';
    Object.entries(werte).forEach(([k, l]) => { const o = document.createElement('option'); o.value = k; o.textContent = l; o.selected = k === v; s.appendChild(o); }); return s; };
  const selModel = auswahl(AGENT_MODELLE, pref.model), selEffort = auswahl(AGENT_STAERKE, pref.effort || 'medium');
  const mrow = el('div', 'amrow');
  const mcol = (lab, s) => { const c = el('div', 'amcol'); c.append(el('div', 'alab', lab), s); return c; };
  mrow.append(mcol('Modell', selModel), mcol('Stärke', selEffort));
  box.append(mrow, el('div', 'ahint', 'Läuft über dein Claude-Abo. Opus und hohe Stärke sind gründlicher, brauchen aber mehr von deinem Kontingent.'));
  const ord = document.createElement('input'); ord.className = 'stmin';
  ord.value = t.agent?.ordner && t.agent.ordner !== t.agent.lauf ? t.agent.ordner : `${AGENT_ROOT}/${agentSlug(t)}`;
  box.append(el('div', 'alab', 'Arbeitsordner'), ord,
    el('div', 'ahint', 'Hier liest und schreibt der Agent. Für eine bestehende Arbeit (z.B. Risikomanagement) den Projektordner eintragen. Der Agent löscht nichts und verschickt keine E-Mails, er erstellt höchstens einen Entwurf.'));
  const row = el('div', 'dlg-row');
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey, true); };
  const go = () => {
    const auftrag = ta.value.trim(); if (!auftrag) { ta.focus(); return; }
    const ziel = box.querySelector('input[name=aziel]:checked')?.value || 'aufgabe';
    const model = selModel.value, effort = selEffort.value;
    try { localStorage.setItem(AGENT_PREF_KEY, JSON.stringify({model, effort})); } catch {}
    close(); agentStart(t.id, auftrag, ziel, ord.value, model, effort);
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
  if (agentOk) {
    renderTodos(); agentPoll(true); setInterval(() => agentPoll(false), 4000);
    setTimeout(agentCleanup, 30000); setInterval(agentCleanup, 6 * 3600000);
  }
};
