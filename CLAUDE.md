# CLAUDE.md – Wanddisplay

Hinweise für Claude Code in diesem Repository. **Mit dem Nutzer immer auf Deutsch sprechen.**
Hintergrund und frühere Entscheidungen: Claude-Projekt „Smarthome Dashboard“, Dokument `claude/entscheidungen.md`.

## Was das ist

Home-Assistant-App (früher „Add-on“) **Wanddisplay**, Port 8090, läuft unter HA OS auf einem Dell OptiPlex 3070.
Ein Node-Server (`wanddisplay/app/server.js`) plus eine einzige große Seite (`wanddisplay/app/public/index.html`,
HTML + CSS + JS in einer Datei) für drei Geräte:

- **Wand-iPad**: Modus „Homera“, randlos (seit 1.25.0), Ruhebildschirm nach 2 min.
- **iPhone**: Homera-Handyansicht (`html.homera.phone`).
- **Sonoff NSPanel Pro** (480 × 480, Browser Fennec): Panel-Ansicht unter `/p` (`html.panel`), keine Unschärfe-Effekte.

Weitere Module in `wanddisplay/app/`: `ha.js` (HA-WebSocket/REST, Szenen-Editor), `nuki.js` (Nuki Web, nur Status/Zusperren),
`homeconnect.js`, `cameras.js`/`go2rtc.js`/`frigate.js`, `solar.js`/`solarportal.js`, `bring.js`, `weather.js`, `radio.js`.
Zusatzseite `public/stimmungen.html` (Lichtstimmungen bearbeiten, ab 1.24.0).

Hausbezogene Daten stehen **nicht** im Code, sondern im App-Ordner (`addon_configs/dbf97577_wanddisplay/`):
`config.json` (Zugangsdaten, Modus 600), `settings.json`, `panel.json`.

## Ausliefern (Ablauf, jedes Mal)

1. Änderung machen, **vorher dem Nutzer zeigen** (bei Oberflächen: Screenshot-Vorschau, siehe unten).
2. Version in `wanddisplay/config.yaml` erhöhen; bei Änderungen an `index.html` auch `<meta name="dashboard-version">` setzen
   (die Seiten laden dann selbst neu – über `pageVersion` im Geräte-Update, ab 1.28.10). Eintrag unten in `wanddisplay/DOCS.md`.
3. Commit (Nachricht beginnt mit der Version, z. B. `1.25.10: …`), `git -c push.negotiate=true push` auf `main`.
4. Über ha-mcp: `ha_manage_app(action="check_updates")`, dann `ha_manage_app(action="update", slug="dbf97577_wanddisplay")`.
5. Prüfen: `ha_manage_app(slug="dbf97577_wanddisplay", path="/", port=8090, python_transform=…)` (z. B. ob die neue Meta-Version ausgeliefert wird),
   Protokoll über `ha_get_logs(source="supervisor", slug="dbf97577_wanddisplay")`.

## Testen

- Syntax: die `<script>`-Blöcke aus `index.html` in eine Datei ziehen und `node --check` darauf; `node --check server.js`.
- Vorschau ohne echtes Haus: `index.html?demo` (Beispieldaten). Nützlich: `&ansicht=handy`, `&ansicht=panel`, `&ruhe` (Ruhebildschirm),
  `&modus=klassisch`. Per Playwright als `file://` öffnen (ein lokaler `http.server` war unzuverlässig) und Screenshots machen:
  iPad quer 1080 × 810 bzw. 1180 × 820, iPhone 390 × 844, Panel 480 × 480.
- Server lokal: `DASHBOARD_CONFIG=<test-config.json> NUKI_MOCK=http://127.0.0.1:<port> node server.js` mit Attrappen-Servern.

## Regeln des Nutzers (immer einhalten)

- Jede Änderung (Code, HA-Konfiguration) **vorher zeigen**; Löschen nur nach ausdrücklichem OK.
- **Keine Portfreigaben.** Fernzugriff nur über Nabu Casa.
- **Nuki (geändert 20.12.2026):** Der Nuki Smart Lock Pro (5. Gen.) ist per Matter als vollwertiges Schloss in HA (`lock.eingangstur_nuki_pro`,
  zusätzlich zu Apple Home). Nicht für Alexa/Google/Assist freigeben, keine Automation, die automatisch aufsperrt.
  Wanddisplay: nur Zusperren; „Tür öffnen“ nur nach dem Klingeln mit PIN am Wand-iPad (läuft weiter über Nuki Web) – nicht am Handy,
  nicht am Panel. „Frag Homera“ blockiert Aufsperr-Sätze. Das Nuki-Web-Gerät ist im Wanddisplay ausgeblendet (`settings.devices`).
- Nie in den Chat oder ins Repository (es ist öffentlich): Tokens, API-Schlüssel, Kennwörter, HomeKit-/Matter-Codes,
  Somfy/Velux/SwitchBot-Zugangsdaten, Webhook-/Cloudhook-Adressen, die Nabu-Casa-Adresse, die ha-mcp-Verbindungsadresse,
  das Frigate-Admin-Kennwort, den Einrichtungscode des Wanddisplays und E-Mail-Adressen aus Protokollen.
  Zugangsdaten trägt der Nutzer selbst in HA oder in `config.json` ein.

## Home Assistant (über den Connector HA-MCP)

- Vor Schreib-Tools `ha_get_skill_guide()` lesen; der `BestPracticeKey` wechselt stündlich.
- Lichtstimmungen offener Bereich: 5 Szenen `scene.offen_hell|essen|kochen|gemutlich|film`. Werte pflegt der Nutzer in der Claude-Tabelle
  „Lichtstimmungen offener Bereich“ oder auf `/stimmungen`; danach die Szenen in HA nachziehen.
  Kommt bei „Kochen“ eine Lampe dazu, auch `automation.kochen_licht_nach_aussenhelligkeit` ergänzen.
- Automationen dieser Zeit: `automation.aussenbeleuchtung_bei_dammerung` (Lux am Bewegungsmelder Haustüre < 30 lx, 23:30 aus),
  `automation.heimkommen_stimmung_kochen` (Nuki wird aufgesperrt + `binary_sensor.haus_ruhig` + dämmrig + offener Bereich dunkel → Stimmung Kochen).
  `binary_sensor.haus_ruhig`: Template-Helfer, an nach 30 min ohne Bewegung in Flur/Bad/WC, aus erst 3 min nach Bewegung.
- Person „Florian“ nutzt nur noch das iPhone als Tracker (Wand-iPad „iPad von Anna“, iPad Flo und Panel nicht). Person „Anna“ mit eigenem Zugang und iPhone.
- Poolschacht (Shelly 1 mit Shelly-HomeKit-Firmware, per HomeKit Device): `automation.poolschacht_wasseralarm` (kritische Push an iPhone Florian, iPhone Anna, Wand-iPad; alle 10 min; Sonos-Durchsage; Entwarnung) und `automation.poolschacht_pegelsensor_nicht_erreichbar`.

## Offen (Stand 24.12.2026)

- Zuletzt ausgeliefert: **1.28.10** (Panel-Ruhebildschirm nach Figma, Pool/Mäher und Terrassen-Beschattung am Panel, schnelleres Neuzeichnen, Selbst-Aktualisierung).
- Farbkonzept nochmals überarbeiten (Richtung „Aeros“, rund, navy) – Nutzer will iterieren.
- Fußbodenheizung: Polysan-Verteiler, 7 Kreise, Ventile wohl M30 × 1,5, Abstand vermutlich 50 mm → TRVZB (59 mm) zu breit,
  TRV Gen2 (50 mm) knapp; Maße (Mitte–Mitte, Tiefe bis Tür) fehlen noch. ZHA mit Sonoff-Stick läuft seit 20.12.2026 (noch keine Geräte).
- Terrasse: ob Wandleuchten/Terrassenspots zur Dämmerungs-Automation dazu sollen.
- Ältere Punkte: siehe `claude/entscheidungen.md` im Claude-Projekt.
