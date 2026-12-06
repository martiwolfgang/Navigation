# GPX Navigation Schweiz

Web-App (PWA) fürs Handy: GPX-Datei öffnen, Route auf der swisstopo-Landeskarte
(map.geo.admin.ch) anzeigen und entlang der Route navigieren.

## Funktionen
- GPX öffnen (Tracks `trkpt`, Routen `rtept`, Wegpunkte `wpt`)
- Karten: Landeskarte farbig/grau, Luftbild SWISSIMAGE, Wanderwege-Overlay
- Live-Standort mit Richtungspfeil, Karte folgt (◎)
- Restdistanz, Rest-Auf-/Abstieg, Wanderzeit (4 km/h, 300 Hm/h ↑, 500 Hm/h ↓), Höhe
- **Abbiegehinweise**: Richtungswechsel werden aus der Route erkannt (leicht/–/scharf links/rechts,
  umkehren). 25 m vorher (einstellbar) wird das Banner grün, es vibriert und – falls aktiv – kommt eine
  Sprachansage („In 25 Metern rechts abbiegen, bei …“ – Ortsname aus einem nahen GPX-Wegpunkt).
- **Korridor-Überwachung**: Korridor 10–30 m (Standard 15 m), auf der Karte blau dargestellt.
  Wird er für mind. 2 Messungen / 3 s verlassen: rote Meldung mit Abstand und Seite, Alarmton,
  Vibration und Ansage, alle 30 s wiederholt, bis man wieder auf der Route ist.
  Ist das GPS ungenauer als der Korridor, erscheint ein Hinweis.
- Einstellungen (⚙️): Korridorbreite, Ansage-Distanz, Sprachausgabe, Alarmton, Vibration; 🔊 schaltet Ansagen schnell ein/aus
- Meldung bei Ziel
- Höhenprofil mit aktueller Position (antippen zeigt den Punkt auf der Karte)
- Route umkehren (⇅), Bildschirm bleibt während der Navigation an
- **Karte offline speichern (📥)**: entlang der Route (Breite 100–1000 m) oder aktueller Ausschnitt,
  Detailstufe wählbar, mit Grössenschätzung, Fortschritt und Abbrechen. Gespeichert werden die aktuelle
  Grundkarte und (falls eingeschaltet) die Wanderwege. Bereits vorhandene Kacheln werden übersprungen.
- Letzte Route bleibt gespeichert; zuletzt angesehene Kartenkacheln werden zusätzlich automatisch zwischengespeichert

## Lokal testen (PC)
```powershell
.\serve.ps1
```
Dann http://localhost:8080 öffnen. `beispiel.gpx` ist eine fiktive Testroute.

## Aufs Handy bringen
GPS im Browser funktioniert nur über **HTTPS**. Den Ordner auf einen statischen Hoster laden,
z. B. GitHub Pages, Netlify (Ordner per Drag & Drop) oder Cloudflare Pages.
Dann die URL am Handy öffnen und **„Zum Home-Bildschirm hinzufügen“** wählen – die App startet
danach wie eine normale App im Vollbild.

## Kartendaten
© swisstopo – Geodaten des Bundes, frei nutzbar mit Quellenangabe (OGD).
