# Ladeplaner

Web-App für Fahrten mit dem E-Auto: Route planen, passende Ladestopps sehen, Alternativen wählen und große Ladeparks in der Nähe der Strecke entdecken. Voreingestellt für einen CUPRA Born 58 kWh (120 kW DC).

**App öffnen:** https://felix99641.github.io/ladeplaner/
Am iPhone in Safari öffnen → Teilen → „Zum Home-Bildschirm“.

## Funktionen

- Bis zu drei Routen zur Auswahl, sortiert nach Gesamtzeit inklusive Laden
- Automatische Ladestopps nach Akkustand, Verbrauch und Ladekurve
- Alternativen pro Stopp mit Zeitunterschied („+3 min“, „6 km früher“)
- Top-Ladeorte (6+ Plätze, 100+ kW) bis 20 km neben der Route, als fester Stopp einplanbar
- Favoriten, die immer auf der Karte bleiben
- Akku-Band: die Fahrt als Kurve des Akkustands und als Zeitleiste
- Fahrmodus mit geschätztem Akkustand und Übergabe an Apple Karten oder Google Maps

## Dateien

| Datei | Inhalt |
|---|---|
| `index.html` | Gerüst der App |
| `style.css` | Aussehen |
| `app.js` | Logik: Orte, Routen, Ladesäulen, Ladeplanung, Ansichten |
| `manifest.webmanifest`, `icon*` | App-Symbol und Vollbild am Homescreen |
| `data/stations.json` | Schnelllader in Deutschland (ab 40 kW, CCS), nach Standort zusammengefasst |
| `tools/build-stations.mjs` | baut `data/stations.json` aus dem Register |

## Datenquellen

- Orte: Nominatim (OpenStreetMap)
- Routen: OSRM (öffentlicher Demo-Server)
- Ladesäulen in Deutschland: Ladesäulenregister der Bundesnetzagentur (CC BY 4.0), aufbereitet von [ratopi/ladesaeule](https://github.com/ratopi/ladesaeule), umgewandelt mit `tools/build-stations.mjs` in `data/stations.json`
- Ladesäulen im Ausland: OpenStreetMap über die Overpass API, falls erreichbar
- Keine Live-Belegung
- Kartenbild: Esri World Street Map

Einstellungen, Favoriten und schon gesuchte Strecken werden nur im Browser des Geräts gespeichert.

## App-Sperre

In `app.js` steht unter „App-Sperre“ die Konstante `LOCK`. Ist sie gesetzt, fragt die App einmal pro Gerät nach dem Passwort. Gespeichert ist nur ein PBKDF2-Hash. Das ist eine Sperre gegen neugierige Besucher, kein echter Datenschutz: der Code der App ist öffentlich.
