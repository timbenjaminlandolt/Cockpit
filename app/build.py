"""Baut aus der Website (cockpit3.html) die Claude-App (app/dist/cockpit.html).

    python app/build.py

Die Website bleibt die einzige Quelle für Aussehen und Funktionen. Was die App
anders braucht, steht in app.js, app.css und in den Ersetzungen unten. Jede
Ersetzung prüft, wie oft ihre Stelle vorkommt: ändert sich die Website an so
einer Stelle, bricht der Build ab, statt eine halb funktionierende App zu bauen.
"""
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parent
source = (HERE.parent / 'cockpit3.html').read_text(encoding='utf-8')


def between(text, start, end):
    a = text.index(start) + len(start)
    return text[a:text.index(end, a)]


css = between(source, '<style>\n', '</style>')
body = between(source, '<body>\n', '<script>\n')
js = between(source, '<script>\n', '</script>')


def sub(text, old, new, count=1):
    found = text.count(old)
    if found != count:
        raise SystemExit(f'Stelle {count}x erwartet, {found}x gefunden: {old[:70]!r}')
    return text.replace(old, new)


# ── HTML ──
body, n = re.subn(r'<iframe src="https://calendar\.google\.com/[^>]*></iframe>', '<div id="calList"></div>', body)
if n != 1:
    raise SystemExit('Kalender-Einbettung nicht gefunden')
body = sub(body, '<p>Alle Felder optional — jederzeit ergänzbar.</p>',
           '<p>Füge einmal deinen GitHub-Token ein, dann lädt die App deine Daten.<br>Den Rest kannst du so lassen.</p>')
body = sub(body, 'placeholder="ghp_… GitHub PAT">', 'placeholder="ghp_… GitHub PAT">\n    <span id="patHint"></span>')
for old, new, count in [('href="#/kalender"', 'href="#kalender"', 2), ('href="#/lernplan"', 'href="#lernplan"', 2),
                        ('href="#/zeit"', 'href="#zeit"', 2), ('href="#/"', 'href="#home"', 2)]:
    body = sub(body, old, new, count)

# ── Navigation: in der App sind nur einfache #namen erlaubt ──
js = sub(js, 'href="#/m/', 'href="#m-', 4)
js = sub(js, 'href="#/zeit"', 'href="#zeit"')
js = sub(js, r"location.hash.match(/^#\/m\/([\w-]+)/)", r"location.hash.match(/^#m-([\w-]+)/)")
js = sub(js, "if (hit && !m) history.replaceState(null, '', location.pathname + location.search);",
         "if (hit && !m) location.hash = '#home';")
for name in ('lernplan', 'kalender', 'zeit'):
    js = sub(js, f"location.hash === '#/{name}'", f"location.hash === '#{name}'")
js = sub(js, "location.hash = '#/';", "location.hash = '#home';", 2)

# ── GitHub: über curl statt direkt aus der Seite ──
js = sub(js, 'await fetch(repoUrl()', 'await ghFetch(repoUrl()', 3)
js = sub(js, 'await fetch(`https://api.github.com/gists/', 'await ghFetch(`https://api.github.com/gists/', 2)
if re.search(r'(?<![A-Za-z])fetch\(', js):
    raise SystemExit('Es gibt noch einen direkten fetch()-Aufruf')

# ── Dialoge: confirm/prompt/alert tun in der App nichts ──
for name in ('modDelete', 'pDelRow', 'pDelCol', 'pAddSheet', 'pRenameSheet', 'pDelSheet'):
    js = sub(js, f'function {name}(', f'async function {name}(')
js = sub(js, '!confirm(', '!await appConfirm(', 4)
js = sub(js, "alert('", "appAlert('", 2)
js = sub(js, "const name = prompt(", "const name = await appPrompt(", 2)
if re.search(r'(?<![A-Za-z.])(confirm|prompt|alert)\(', js):
    raise SystemExit('Es gibt noch ein confirm/prompt/alert')

# ── CSV-Export ──
js, n = re.subn(r"  const blob = new Blob\(\['﻿' \+ lines\.join\('\\r\\n'\)\].*\n  const a = document\.createElement\('a'\).*\n",
                "  appSaveCsv(`Lernplan – ${s.name}.csv`, '\\\\ufeff' + lines.join('\\\\r\\\\n'));\n", js)
if n != 1:
    raise SystemExit('CSV-Export nicht gefunden')

# ── Titel und Start ──
js = sub(js, "'Cockpit — Tim'", "'Cockpit'")
start = "window.addEventListener('load', () => {\n  if (localStorage.getItem('dash_setup_done')) {\n    $('setup').style.display = 'none'; $('app').style.display = ''; init();\n  }\n});\n"
js = sub(js, start, '')   # in der App startet app.js, erst nach dem Zugriff

gate = '''<div id="gate">
  <img id="gateIcon" alt="">
  <h1>Cockpit</h1>
  <p id="gateText">Wird gestartet …</p>
  <button id="gateBtn" hidden></button>
  <a id="gateSite" target="_blank" rel="noopener" hidden>Website öffnen</a>
</div>
'''

page = (
    '<title>Cockpit</title>\n'
    '<script type="application/json" id="claude-artifacts-manifest">{"permissions": ["full-access", "notifications"]}</script>\n'
    '<style>\n' + css + (HERE / 'app.css').read_text(encoding='utf-8') + (HERE / 'agent.css').read_text(encoding='utf-8') + '</style>\n'
    + body + gate +
    '<script>\n' + js + '</script>\n'
    '<script>\n' + (HERE / 'app.js').read_text(encoding='utf-8') + (HERE / 'agent.js').read_text(encoding='utf-8') + '</script>\n'
)

out = HERE / 'dist' / 'cockpit.html'
out.parent.mkdir(exist_ok=True)
out.write_text(page, encoding='utf-8', newline='\n')
print(f'gebaut: {out} ({len(page.encode()) // 1024} KB)')
