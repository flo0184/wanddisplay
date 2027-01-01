# Wanddisplay

Das Dashboard für das Wand-iPad, direkt auf Home Assistant.

- Öffnen am iPad: `http://<Adresse von Home Assistant>:8090`
- Die Verbindung zu Home Assistant entsteht automatisch (kein Token nötig).
- Einstellungen liegen in `config.json` im Samba-Share **addon_configs** → Ordner `…_wanddisplay`.
  Nach Änderungen das Add-on neu starten.
- Eigenes Hintergrundfoto: `background.jpg` in denselben Ordner legen.
- Kameras: Das Add-on bringt **go2rtc** (Version 1.9.15, MIT-Lizenz) mit. Es hält pro Kamera eine Verbindung
  und liefert das Live-Bild per WebRTC über **Port 8557** (TCP und UDP, nur im Heimnetz nötig).
  Klappt WebRTC nicht, wird automatisch auf HLS ausgewichen. Die erzeugte Einstellung liegt als
  `go2rtc.yaml` im selben Ordner und wird bei jedem Start neu geschrieben.
- Leuchten zusammenfassen: In **Räume** bei „Beleuchtung“ auf **Zusammenfassen** tippen und die Leuchten
  auswählen (z. B. mehrere Deckenspots). Sie erscheinen dann als eine Kachel, die alle gemeinsam schaltet und dimmt.
  Bearbeiten oder Auflösen über die Detailansicht der Gruppe. Gespeichert in `settings.json` (gilt für alle Geräte).
- „Gerade an“ in der Übersicht: Zeile antippen öffnet die Detailansicht, waagrecht über eine Lampe wischen dimmt sie.
- **Homera** (zweiter Bedienmodus, ab 1.4.0): Einstellungen (Zahnrad) → Bedienung → **Homera**, oder einmal
  `http://<Home Assistant>:8090/?modus=homera` öffnen (zurück mit `?modus=klassisch`). Eine Seite pro Raum mit großen
  Karten, Raum-Leiste unten, Rückgängig nach jeder Aktion, große Medienkarte mit Cover, Weiter/Zurück, Zufall,
  Wiederholen und Lautstärke. Das Befehlsfeld „Frag Homera“ schickt Sätze an **Home Assistant Assist**
  (es gelten die Freigaben aus HA → Einstellungen → Sprachassistenten). Türen aufsperren/öffnen wird dabei immer
  abgelehnt – das geht nur über die Nuki-App. In der Handy-Ansicht bleibt es bei der Handy-Ansicht.
- **Homera-Favoriten** (ab 1.5.0): Stern in der linken Leiste. Oben deine festen Favoriten (über „Bearbeiten“
  auswählen, Reihenfolge = Reihenfolge der Auswahl; gespeichert im Add-on, gilt für alle Displays), darunter
  „Gerade an“ und „Oft benutzt“ (zählt, was an diesem Display bedient wird, ältere Bedienungen verblassen nach ~2 Wochen).
- **Stimmung** (ab 1.6.0): ersetzt in der Übersicht die große Helligkeitskachel. Zeigt die Home-Assistant-Szenen
  `scene.offen_…` (Hell, Essen, Gemütlich, Film), antippen blendet sie über 2 s ein. Die zuletzt gewählte Szene ist
  markiert, bis eine ihrer Lampen von Hand verstellt wird. „Alles aus“ (quer: Symbol oben) schaltet alle Lampen aus,
  die in einer der Szenen vorkommen. Gemeinsames Dimmen weiterhin über das Regler-Symbol. Gibt es keine solchen
  Szenen, bleibt die alte Helligkeitskachel.
  In **Homera** (ab 1.6.1, ab 1.6.2 als flache Leiste neben der Lichtkarte) erscheint sie auf den Raumseiten des offenen Bereichs (Wohnzimmer, Esszimmer)
  und oben auf der Favoritenseite, jeweils mit „Rückgängig“ im Hinweis.
- **Homera-Startseite = Favoriten** (ab 1.8.0): Erster Reiter der Leiste unten ist **Favoriten** (raumunabhängig),
  Homera startet dort. Oben Stimmung und **alle Kameras in einer Karte** (Umschalter im Bild, Standard: Innenhof,
  die Wahl merkt sich das Display), darunter die Favoriten als flache Zeilen. Die Geräte des kurzzeitigen
  „Schnellzugriffs“ (1.7.x: Fernseher, Terrasse, Außenbeleuchtung, Haustürlampe) wurden einmalig an die Favoriten
  angehängt. Die Lichtkarte der Raumseiten ist kompakt (waagrechter Balken, Warm/Neutral/Kalt nebeneinander).
  Fernseher: Ausschalten geht immer, Einschalten nur, wenn Home Assistant es unterstützt (sonst Fernbedienung).
- **Übersicht** (ab 1.9.0): Startseite und Favoriten sind eine Seite. Erster Reiter unten und Haus-Symbol links
  führen dorthin: Begrüßung, Stimmung, alle Kameras, laufende Musik, Favoriten, Wetter, darunter „Gerade an“.
  Der runde Knopf rechts in der Leiste schaltet dort alle Lichter aus (bzw. die zuletzt gemerkten wieder an).
- **Homera am iPhone** (ab 1.11.0): Homera gibt es auch in der Handy-Ansicht (einschalten am Handy über Mehr →
  Einstellungen → Bedienung → Homera, gilt nur für dieses Gerät). Eine Spalte mit zwei Kachelspalten wie in Apple Home:
  Kachel antippen = an/aus, lange drücken = Einstellungen (Dimmen, Farbe) als Blatt von unten. Leiste unten: Übersicht,
  Räume, Kameras, Musik, Mehr (Geräte, Energie, Einkauf, Kalender, Hinweise, Einstellungen). Auf den Raumseiten
  schwebt die Raumauswahl über der Leiste, Hinweise mit „Rückgängig“ erscheinen oben. Wie bisher am Handy: kein
  „Tür öffnen“, Klingeln nur als Hinweis, kein Sperrbildschirm.
- **iPhone-Übersicht kompakt** (ab 1.11.1): Oben Stimmungen, darunter alle Kameras als Mosaik (eine große Kachel,
  zwei kleine daneben, wie im klassischen Layout), dann eine schmale Musik-/TV-Leiste (Pause, Weiter; antippen öffnet
  Musik) und direkt danach die Favoriten. Die Leiste erscheint nur, wenn etwas läuft oder zuletzt lief.
- **iPhone-Raumseiten** (ab 1.11.2): Unter „Räume“ zeigt jeder Raum am iPhone nur seine eigenen Geräte –
  keine Musik/TV-Karte aus anderen Räumen, kein Wetter und eine Kamera nur, wenn sie wie der Raum heißt. Oben steht im
  Raum nur das Raumklima, die Außentemperatur erscheint auf der Übersicht. Wand und iPad bleiben unverändert.
- **Wandpanel** (ab 1.12.0, z. B. Sonoff NSPanel Pro Gen2 mit 480 × 480): Adresse
  `http://<HA-IP>:8090/?ansicht=panel&raum=Wohnzimmer,Esszimmer,Küche&titel=Wohnbereich` im Kiosk-Browser des Panels
  öffnen (wird gemerkt). Zeigt nur diesen Bereich im Homera-Look: oben Name, Raumtemperatur, Luftfeuchte, außen, Uhr und
  „Alles aus“; darunter Stimmungen (wenn der Bereich dazugehört), die Musik im Bereich und Kacheln für Lichter, Schalter
  und TV (antippen = an/aus, lange drücken = Helligkeit/Farbe), Rollos, laufende Haushaltsgeräte und offene Fenster.
  Bereichsnamen **antippen** → zwischen Bereichen wechseln (Wohnbereich, Terrasse & Garten, Flur & Eingang,
  Schlafzimmer, Kinderzimmer – festgelegt in `server.js`, `PANEL_ZONES`); lange drücken → Räume und Namen ändern. Nach 2 Minuten schwarzer Uhr-Bildschirm.
  Bei Klingeln Kamerabild, aber **kein „Tür öffnen“** am Panel (nur am Wanddisplay).
  Ab 1.12.3: Die erste Berührung schaltet den Browser in den Vollbildmodus (Adressleiste weg). Empfohlen am NSPanel:
  Browser „Fennec F-Droid“ (eigene Browser-Engine, unabhängig von der Android-WebView), nicht die Home-Assistant-App.
  Ab 1.12.4: Räume erscheinen in der Reihenfolge der Adresse; je Bereich lassen sich Geräte ausblenden
  (`hide` in `PANEL_ZONES`, z. B. Dunstabzug im Wohnbereich).
  Ab 1.13.0 stehen die Bereiche in **`panel.json`** neben `config.json` (Samba-Freigabe `addon_configs`, Ordner
  `…_wanddisplay`), nicht mehr im Code. Änderungen gelten sofort, ohne Neustart. Vorlage: `panel.example.json`.
  Kurzadresse (ab 1.13.1): `http://<HA-IP>:8090/p` öffnet den ersten Bereich, `/p/2` den zweiten usw.
  Ab 1.14.0 verschachtelt wie bei Loxone: Start = große Kacheln (Stimmung, Licht, Musik, Beschattung, Geräte – nur was es
  im Bereich gibt) mit Zustand; antippen öffnet die Kategorie mit großen Zeilen (ganze Zeile schaltet, Regler-Taste rechts
  öffnet Helligkeit, Stufen 10/40/70/100 % und Farbton). Zurück oben links; nach 90 s ohne Berührung und beim Uhr-Bildschirm
  automatisch zurück zum Start.
- **Ruhebildschirm neu** (ab 1.15.0, iPad und Panel): Hintergrund-Himmel nach Sonnenstand (Morgen-, Tag-, Abenddämmerung,
  Abend) und Wetter (Wolken, Regen, Schnee, Nebel – statisch). Inhalt nach Tageszeit: morgens Wetter des Tages, tagsüber
  PV/Haus und Pool, abends Stimmung, Musik und Lichter. Saison-Motiv (Advent mit Kerzen je Adventsonntag, Nikolaus,
  Weihnachten, Silvester/Neujahr, Ostern, Valentinstag, Halloween, sonst Frühling/Sommer/Herbst/Winter). Wechselmodus:
  jede Minute andere Anordnung (Uhr / Saison / Info) und leicht versetzte Position gegen Einbrennen. Von 22:00 bis 05:30
  ganz schwarz, nur echte Warnungen bleiben sichtbar. Keine Daueranimationen; solange der Ruhebildschirm zu sehen ist,
  wird die Oberfläche dahinter nicht neu gezeichnet (weniger Rechenlast und Wärme). Hinweise unten nur noch bei
  Abweichungen (Schloss offen, Fenster offen, Warnungen).
  Ab 1.15.1: am iPad/Wanddisplay schlicht schwarz (der farbige Himmel nur am Panel). Weihnachtszeit ab dem 1. Advent
  bzw. 1.12.: das Saison-Motiv wechselt zwischen Adventkranz und Christbaum mit „Noch … Tage bis Weihnachten“, am 6.12.
  zusätzlich Nikolaus.
- **Panel randlos** (ab 1.15.1): Kopfzeile sitzt bündig am oberen Rand, kein Rand mehr rund um die Seite.
- **Ruhebildschirm als Ambient-Ansicht** (ab 1.16.0, Vorbild Loxone Ambient Mode; ersetzt Himmel und Szenenwechsel aus 1.15):
  schwarz, oben Uhr, Datum, Saison-Motiv und Wetter, darunter Kacheln mit dem, was gerade aktiv ist (farbig: Licht mit Räumen,
  Musik mit Cover, Fernseher, Stimmung, laufende Haushaltsgeräte mit Restzeit, Beschattung, PV; Warnungen orange/rot: Haustür,
  offene Fenster, Müll mit „Erledigt“) und ruhiger Hausinfo in Grau (Innenklima, Pool, nächster Termin). iPad bis 12 Kacheln,
  Panel 6 Kacheln für den eigenen Bereich (Haustür/Fenster/Müll dort als eine Kachel „Hinweise“). Jede Minute minimal versetzt,
  neu gezeichnet nur bei Änderungen; 22:00–05:30 ganz schwarz, nur echte Warnungen bleiben.
  Ab 1.16.1 am iPad ruhiger und im Homera-Stil: abgedunkelter Homera-Hintergrund, links Wetter, große Uhr, Datum und höchstens
  drei Kacheln (nur was aktiv ist oder warnt; bei mehr wechseln die Seiten jede Minute, Punkte zeigen die Seite), rechts die
  laufende Musik mit Cover oder das Saison-Motiv. Das Panel behält die 6 Kacheln.
  Ab 1.16.2 sind die aktiven Kacheln gedimmt (gedecktes Creme statt Weiß).
  Ab 1.16.3 hat das Panel dieselbe ruhige Ansicht (höchstens 3 Kacheln für den Bereich, seitenweise; Musik als Kachel, keine rechte Spalte).
  Ab 1.16.4 insgesamt dunkler (Hintergrund, Uhr, Kacheln).
  Ab 1.17.0 Kacheln und Musik-Karte als dunkles, fast durchsichtiges Glas in Pillenform mit heller Lichtkante (aktiv = farbiges
  Symbol). Musik-Karte zeigt Cover, Sender bzw. Album, Titel und klein die Lautsprecher, auf denen gerade gespielt wird
  (Sonos-Gruppe, mit Gerätefoto wo vorhanden); am Panel stehen die Lautsprecher im Kachelnamen. Platz für 3 Kacheln bleibt
  reserviert, damit die Uhr beim Seitenwechsel nicht springt.
  Ab 1.17.1: meldet Sonos keinen Sendernamen, wird er aus der Stream-Adresse und der Senderliste des Lautsprechers ermittelt
  (z. B. „ORF Hitradio OE3“), sonst steht „Radio“.
- **Aufwecken ohne Nebenwirkung** (ab 1.14.1, iPad und Panel): Der Tipp auf den Uhr-/Ruhebildschirm weckt nur auf –
  er löst nichts aus, was darunter liegt. Erst der nächste Tipp bedient.
  Ab 1.12.5: je Bereich feste Reihenfolge (`order`), eigene Anzeigenamen (`names`), Gruppen nur fürs Panel (`groups`,
  z. B. die 8 uRail-Spots) und breite Dimmer-Karten mit Helligkeitsbalken direkt am Panel (`dim`).
  Ab 1.12.7: Kommt das Panel aus seinem Ruhemodus zurück und der Browser ist nicht mehr im Vollbild, zeigt die
  Panel-Ansicht sofort den Uhr-Bildschirm; ein Tipp weckt ihn und schaltet wieder auf Vollbild. Der Ruhemodus des
  Panels darf also aktiv bleiben.
- **Außentemperatur in der Homera-Kopfzeile** (ab 1.10.1): Wettersymbol + aktuelle Temperatur am Standort (aus dem
  Wetter), links neben dem Raumklima.
- **Beschattung** (ab 1.10.0): Rollos, Zip-Screens und Markisen aus Home Assistant (`cover.*`, z. B. Somfy über
  Overkiz, Velux über HomeKit Device). Homera: Karte je Rollo mit Stoff-Balken (nach unten ziehen = schließen) und
  Knöpfen Auf/Stopp/Zu/„my“ (my nur, wenn das Gerät einen „Meine Position“-Knopf hat); als Favorit eine flache Zeile.
  Klassisch: Gruppe „Beschattung“ in Räume und Geräte, mit Schieberegler.
- **Produktbilder** (ab 1.8.1): Homera zeigt bei Herd/Backofen, Geschirrspüler, IKEA Symfonisk und Sonos Beam ein
  freigestelltes Produktfoto (in `app/public/img/`) statt Symbol bzw. Plattenteller – in den Karten und als kleines
  Bild in den Zeilen. Läuft Musik, dreht sich das Cover klein vor dem Lautsprecher; bei Geräten zeigt ein Balken den Fortschritt.
- **Stimmung „Kochen“** (ab 1.17.2): neue HA-Szene `scene.offen_kochen` (wie „Gemütlich“ plus Küchen-Deckenlicht) erscheint als
  5. Stimmung (Hell · Essen · Kochen · Gemütlich · Film) mit Topf-Symbol. Die HA-Automation „Kochen: Licht nach Außenhelligkeit“
  regelt danach die übrigen Lampen nach dem Lichtsensor des Bewegungsmelders Haustüre. Homera: 5 Stimmungen als 3 + 2, am iPhone in einer Reihe.
- **Panel wacht schneller auf** (ab 1.17.3): Geht das Display aus, wird der Ruhebildschirm sofort aufgebaut, damit er beim Aufwachen
  (Annäherung) schon fertig dasteht. Daten und Live-Verbindung holt das Panel erst 1,5 s nach dem Aufwachen und nur einmal. Der
  Ruhebildschirm am Panel ist leichter zu zeichnen: einfarbiger Hintergrund, keine weichen Schatten, keine Gleitbewegung.
- **Panel: Annäherung zeigt gleich das Dashboard** (ab 1.17.4): Geht das Display aus, legt das Panel die Startseite des Bereichs bereit;
  weckt die Annäherung es auf, steht sofort das Dashboard da (der erste Tipp holt das Vollbild zurück). Ganz schwarz wird der
  Ruhebildschirm (iPad und Panel) nur noch nachts (22:00–05:30) und erst nach über 1 Stunde ohne Bedienung.
- **Senderlogo und zusammengefasste Sensoren** (ab 1.18.0): Liefert ein Livestream kein Cover (z. B. Ö3 auf Sonos), sucht der Server das
  Senderlogo im Radioverzeichnis (radio-browser.info; über Stream-Adresse, sonst Name) und merkt es sich. Ein Bewegungsmelder erscheint
  als ein Sensor mit Name des Geräts und seinen Messwerten (z. B. „Ruhig · 21,3 °C · 40 lx“); Einstellungs- und Diagnose-Entitäten
  (z. B. „Bewegungssensor aktiviert“, „Lichtsensor aktiviert“) werden nicht mehr angezeigt; schwache Batterie je Gerät nur einmal als Hinweis.
- **Panel: ruhigerer Ruhebildschirm, kein Nachrichtenstau** (ab 1.18.1): Am Panel zeigt der Ruhebildschirm keine Gerätekacheln mehr, nur Wetter,
  Uhr, Datum, was gerade läuft (Cover/Senderlogo, Titel, Interpret, Sender) oder sonst das Saison-Motiv, und das Raumklima des Bereichs;
  echte Warnungen bleiben. Ist das Display aus, trennt das Panel die Live-Verbindung und holt nichts; kommen Live-Nachrichten gehäuft
  (z. B. nach dem Aufwachen), wird nur die neueste verarbeitet (gilt für alle Geräte).
- **Kamera-Historie mit Frigate** (ab 1.19.0): Frigate (eigene HA-App, Erkennung auf dem Intel-Grafikchip) nimmt bei Personen, Autos und
  Tieren kurze Clips auf (5 s davor, 10 s danach, 7 Tage). Frigate liest die Kameras über das go2rtc des Wanddisplays
  (rtsp://dbf97577-wanddisplay:18554/frigate_<kamera>_detect/_record) und braucht keine Kamera-Passwörter. Das Wanddisplay schreibt die
  Frigate-Konfiguration selbst, solange sie frisch ist oder die Kennzeile „verwaltet vom Wanddisplay“ trägt (Zeile löschen = selbst
  pflegen); in config.json mit "frigate": false abschaltbar. Unter Kameras zeigt die Seite „Ereignisse“ nach Tagen mit Vorschaubild,
  Filter (Personen, Autos, Tiere, je Kamera); antippen spielt den Clip ab.
- **Homera Designsystem** (ab 1.20.0): Alle Bildschirme folgen einem gemeinsamen System (Richtung A mit der Klarheit aus B):
  warmer dunkler Grund bzw. kühles Hell-Thema, eingeschaltete Geräte als helles „Papier“ mit gelbem Lampen- bzw. grünem Musikkreis,
  ein einziger grüner Akzent für Gewähltes, einheitliche Zustände (gedrückt, Fokusring, offline gestrichelt, Hinweis, kritisch).
  Am Panel deckende Flächen ohne Schatten. Das klassische Layout läuft aus: Standard ist überall Homera, klassisch nur noch per ?modus=klassisch.
- **Home Connect in der App anmelden** (ab 1.20.1): http://<Home-Assistant>:8090/homeconnect zeigt Code und Link; nach der Freigabe bei
  Home Connect speichert die App das Token selbst (/config/homeconnect-token.json). homeconnect.sh ist dafür nicht mehr nötig.
- **iPad-Übersicht im neuen Raster** (ab 1.21.0): oben links Stimmungen (eine Reihe), Musik und Wetter, rechts die Kamera in voller Höhe;
  darunter „Favoriten“, „Gerade an“ und „Oft benutzt“ als gleich große Kacheln in vier Spalten (Hochformat: alles untereinander, zwei Spalten).
- **Raumseiten am iPad im neuen Raster** (ab 1.22.0): oben Lichtkarte und Stimmungen links, Musik (sonst Kamera) rechts; darunter Abschnitte
  Licht, Beschattung, Geräte, Kamera, Sensoren. Steckdosen und Schalter als normale Kacheln; kein Wetter mehr auf Raumseiten.
- **Geräte-Liste** (ab 1.23.0): in `settings.json` unter `devices` je Geräte-ID `hide`, `name`, `room` – ausblenden, umbenennen,
  in einen anderen Bereich legen. Gilt nur im Wanddisplay (Home Assistant bleibt unverändert). Gepflegt über die Tabelle „Geräte im Wanddisplay“;
  gesetzt per POST /api/settings mit `{ "devices": { … } }` (ersetzt die ganze Liste).
- **Lichtstimmungen bearbeiten** (ab 1.24.0): Seite `/stimmungen` (Homera: Schnellzugriffe → „Lichtstimmungen“). Je Stimmung und Lampe
  „Nicht dabei / Aus / An“, Helligkeit, Weißton (Gemütlich 2200 K, Warm 2700 K, Neutral 4000 K, Kalt 5000 K) oder Bernstein; weitere Lampen
  hinzufügen. „Live mitschalten“ stellt die Lampe beim Ändern sofort ein, „Stimmung ausprobieren“ die ganze Stimmung. „Speichern“ schreibt
  die Szenen `scene.offen_…` direkt in Home Assistant (wie der Szenen-Editor).
- **iPad randlos** (ab 1.25.0): kein schwebendes Fenster mehr; Leiste links als feste Spalte, Inhalt über die ganze Fläche, einfarbiger Grund.
- **Energie heute im Ruhebildschirm** (ab 1.25.8): rechts im 2×2-Raster steht immer eine Karte mit Erzeugung und Verbrauch des Tages (kWh),
  Tageskurve (Sonne als Fläche, Haus als Linie), aktueller Leistung, Anteil selbst gedeckt und Netzbezug. Nachts im Schwarzmodus ausgeblendet.
- **Nuki → Home Assistant** (ab 1.25.9): wechselt das Schloss von „zugesperrt“ auf „aufgesperrt“, schickt das Wanddisplay das Ereignis
  `wanddisplay_nuki` (Daten: `aktion: aufgesperrt`, `schloss`, `von`, `zu`, `tuer`) an Home Assistant – nur eine Meldung, keine Steuerung.
  Verzögerung bis etwa 30 s (Nuki-Web-Abfrage).
- **iPad: lesbare Kartennamen** (ab 1.25.10): Namen in den Kachel-Rastern zweizeilig mit Silbentrennung statt abgeschnitten;
  Rollos/Markisen belegen zwei Spalten (Name links, Tasten rechts). iPhone und Panel unverändert.
- **Alarm-Anzeige** (ab 1.26.0): `settings.json` → `alarms` = Liste von `{ entity, state (Standard "on"), title, text }`.
  Ist eine dieser HA-Entitäten im Alarmzustand, zeigen Wand-iPad und Wandpanel eine rote Vollbild-Meldung (über dem Ruhebildschirm),
  mit Warnton nach der ersten Berührung; „Für 10 Minuten ausblenden“. Handys bekommen stattdessen die Push-Nachricht aus HA.
  Setzen über `POST /api/settings` mit `{ "alarms": [...] }`.
- **Ruhebildschirm groß & klar** (ab 1.27.0): gleiche Aufteilung wie bisher, aber keine Schrift unter 22 px (Panel ≈ 4,6vmin).
  Wetter, Datum, Hinweis-Pillen, Musik, Energie („Sonne“/„Haus“ untereinander) und Geräte-Kacheln deutlich größer,
  kleine Nebentexte (Sender-Etikett, Energie-Fußzeile) entfallen, kräftigere Fortschrittsbalken. Backofen/Geschirrspüler nur am Wand-iPad.
- **Wandpanel nach Vorbild Loxone Touch Pure Display** (ab 1.28.0): oben Reiter für die Kategorien (Licht mit Stimmungen, Rollos, Musik, Geräte;
  keine Heizung), antippen oder seitlich wischen zum Wechseln; Bereich wechseln über den Namen darunter. Rollos einzeln mit großer Anzeige
  und ‹ › zum Blättern. Ruhebildschirm am Panel: Datum, Uhr, Raum- und Außentemperatur, laufende Musik.
- 1.28.1: Reiter am Wandpanel in der Reihenfolge Licht, Musik, Beschattung, Geräte („Rollos“ heißt jetzt „Beschattung“).
- 1.28.2: Ruhebildschirm am Wand-iPad dezenter – leichtere Schrift, etwas kleiner (Nebentexte 17–22 px), schmalere Balken.
- 1.28.3: **Wichtelstreich** – ab `settings.wichtel.ab` erscheint im Ruhebildschirm von Wand-iPad und Panel ein kleiner Wichtel (wechselt alle 10 min Versteck und Zettel) und leiser Schneefall; nachts im Schwarzmodus aus. Ein/aus über `POST /api/settings` mit `{ "wichtel": { "ab": "<Zeitpunkt>" } }` bzw. `{ "wichtel": null }`. Vorschau: `?demo&ruhe&wichtel`.
- 1.28.4: Wandpanel – Mond-Knopf rechts neben dem Bereichsnamen schaltet sofort auf den Ruhebildschirm.
- 1.28.5: Wandpanel-Bedienung zurück auf die Kachel-Startseite von 1.27 (Reiter-Version von 1.28.0 entfernt); Mond-Knopf für den Ruhebildschirm im Kopf, Luftfeuchte dafür aus der Kopfzeile. Panel-Ruhebildschirm (Datum, Uhr, Temperaturen, Musik) bleibt.
- 1.28.6: Wandpanel – neuer Ruhebildschirm (zentriert, Schrift Manrope mitgeliefert unter `/fonts`, Farbe der Wandfarbe „Poesie der Stille“ #CAC6C3, Uhr kräftig, Musik als Karte; Vorschau anderer Entwürfe mit `&pidle=b`). Unter Musik „Anderen Sender wählen“: beliebte Sender aus dem Radioverzeichnis, spielt auf dem gewählten Lautsprecher.
- 1.28.7: Wandpanel – Ruhebildschirm nach Figma-Entwurf: Datum fett und gesperrt, Uhr groß und fett (Ziffern optisch mittig), Innen-/Außentemperatur als zwei Kacheln, Musik-Karte direkt darunter mit Signalbalken.
- 1.28.8: Wandpanel – unter „Geräte“ auch Mähroboter (Zustand, Akku, Pause/Weiter, Mähen mit Rückfrage/Parken) und Pool (Temperatur, pH, Redox, Poollicht/Zusatzschalter, Boost mit Rückfrage), hausweit unabhängig vom Panel-Bereich; Saison-Einstellung gilt wie am Wand-iPad. Rückfrage-Dialog am Panel deckend.
- 1.28.9: Schneller: Ansicht wird nur neu aufgebaut, wenn sich wirklich etwas ändert, und nie während ein Finger aufliegt (keine verlorenen Tipps mehr); Cover am Wand-iPad dreht sich nicht mehr. Wandpanel – Beschattung zeigt zusätzlich alle Rollos des Hauses (Terrasse: Markisetten, Zip-Rollos), nach Raum gruppiert, mit „Alle Markisetten“/„Alle Zip-Rollos“ auf/stopp/zu.
- 1.28.10: Wandpanel – Senderlogo/Cover in der Musik-Kachel rund (Panel-Browser schnitt Bilder nicht zu). Neu: offene Seiten laden sich nach einem Update selbst neu (Server schickt `pageVersion` mit jedem Geräte-Update; nicht während einer Bedienung, höchstens einmal je Version und Minute).
- 1.28.11: 6. Lichtstimmung „Normal“ (`scene.offen_normal`), Reihenfolge Hell · Normal · Essen · Kochen · Gemütlich · Film, Symbol Glühbirne; am Wand-iPad bei 6 Stimmungen Symbol über dem Namen.
- 1.28.12: iPhone – 6 Stimmungen in 2 Reihen zu 3 (Symbol über dem Namen). Haptisches Feedback jetzt auch bei Stimmungen, „Alles aus“, Rollos/Markisetten/Zips, Musik, Senderwahl, Mähroboter und Pool.
- 1.28.13: Frigate – Aufnahme-Stream pendelt nicht mehr: fällt der große Stream aus, bleibt die Aufnahme 24 h beim kleinen und wechselt erst nach 3 guten Prüfungen zurück; nach einem Neustart von Frigate 5 min keine Prüfung; beim Start wird der bisherige Stand übernommen (vorher Neustart von Frigate etwa alle 20 min).
- 1.29.0: Energie-Check auf der Energie-Seite: Viertelstundenwerte von SolarEdge (60 Tage rückwirkend, gespeichert im App-Ordner), Verbrauch gegenüber dem bei dieser Temperatur Üblichen, Grundlast in der Nacht, Lastspitzen über 8 kW, Sonnen-Tipp für morgen, Eigenverbrauch, Wochenvergleich; 30-Tage-Balken. Morgens höchstens eine Push-Nachricht bei einer Auffälligkeit oder einem sonnigen Tag (`energyCheck` in config.json, abschaltbar mit `false`). Startseite: Energie-Anzeige unter der Begrüßung (Ampel + Kurzmeldung + aktueller Verbrauch), Tippen öffnet die Energie-Seite. Fix: Im Homera-Modus wirkt das alte klassische Farbschema (z. B. „Creme“) nicht mehr – keine hellen Dialoge und orangen Schalter mehr trotz Dunkel/Grün.
- 1.30.0: Homera Next Gen (Einstellungen → Homera Next Gen, nur am Wand-iPad, je Gerät): Übersicht als isometrisches 3D-Modell von Wohnen und Wohnküche nach Grundriss EG, Lampen mit echtem Zustand (uRail- und Esstisch-Spots einzeln, Farbe, Helligkeit, Christbaum funkelt), Symbole über den Lampen schalten (lang drücken: Detailkarte), Geräte und Sonos antippbar, gepunktete Datenwege vom Wand-iPad. Ringsum Kacheln: Energie jetzt, Heute (Kurve, erzeugt/verbraucht/Eigenverbrauch), Im Haus (laufende Geräte, Musik, Haustür mit Zusperren, Lichter an), Klima; Stimmungsleiste unter dem Modell. Hell und Dunkel, Tages- und Abendlicht im Modell. three.js (MIT) liegt in `public/vendor` und wird nur geladen, wenn die Ansicht an ist.
- 1.30.1: Homera Next Gen: Kacheln als Liquid Glass (halb durchsichtig, Unschärfe, Lichtkante); beim Drehen/Zoomen gleiten sie nach außen und das Modell wächst auf fast volle Breite, nach 20 s ohne Bedienung kommen sie zurück und das Modell dreht in die Grundansicht.
- 1.31.0: Silvester im Ruhebildschirm (Wand-iPad und Panel, 31.12. 17:00 bis 1.1. 01:00): Countdown unter der Uhr (letzte Minute groß statt der Uhr, um 0:00 „Prosit 2027!“), dahinter dezentes Feuerwerk auf einer Leinwand, das sich bis Mitternacht steigert und um 0:00–0:03 den Höhepunkt hat, danach ausklingt. In dieser Zeit kein schwarzer Nachtmodus. Demo: `?demo&ruhe&nye=23:59:40`.
- 1.31.1: Energie-Check „Einzelne Verbraucher“: Geräte aus dem Energie-Dashboard von Home Assistant (z. B. Wäschetrockner an Eve Energy) mit heute (kWh, Kosten), gestern, 7 Tage und Leistung; Zählerstand je Tag um Mitternacht in `energy-days-devices.json`. Sonnen-Tipp nennt diese Geräte mit. Neu `settings.devices[id].readonly`: Gerät nur zur Anzeige (kein Ein/Aus, auch der Server lehnt ab).
