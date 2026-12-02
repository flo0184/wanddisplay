# Wanddisplay – Home-Assistant-App

Dashboard für Wand-iPad, iPhone und Wandpanel (Sonoff NSPanel Pro) mit klassischem Layout und dem Bedienmodus „Homera“.

## Installation

1. In Home Assistant: **Einstellungen → Apps → App-Store → ⋮ → Repositories**
2. `https://github.com/flo0184/wanddisplay` hinzufügen
3. App **Wanddisplay** installieren und starten, dann `http://<Home-Assistant-IP>:8090/` öffnen

Zugangsdaten (Homebridge, Nuki, Bring!, SolarEdge …) stehen nicht hier, sondern in `config.json` im Ordner der App
(Samba-Freigabe `addon_configs`). Wandpanel-Bereiche stehen in `panel.json` daneben – Vorlage: `wanddisplay/panel.example.json`.

Details: [wanddisplay/DOCS.md](wanddisplay/DOCS.md)
