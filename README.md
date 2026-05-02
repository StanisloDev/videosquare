# VideoSquare Web 🟨

Strona internetowa do konwertowania filmów do formatu **1:1 (kwadrat)** przez rozciąganie.

## Wymagania

- **Node.js** 18+ → https://nodejs.org
- **FFmpeg** jest instalowany automatycznie przez pakiet `ffmpeg-static`

## Uruchomienie

```bash
# 1. Zainstaluj zależności
npm install

# 2. Uruchom serwer
npm start

# 3. Otwórz w przeglądarce
# http://localhost:3000
```

## Co robi

1. Przeciągasz lub wybierasz filmy (do 50 naraz, do 2 GB każdy)
2. Opcjonalnie ustawiasz jakość (CRF 18–28, domyślnie 23)
3. Klikasz **KONWERTUJ** — pasek postępu dla każdego pliku
4. Pobierasz gotowy **ZIP** z wszystkimi filmami 1:1

## Algorytm

Dla każdego filmu:
```
side = max(szerokość, wysokość)
ffmpeg -vf scale=side:side:flags=lanczos -c:v libx264 -crf 23 -preset fast -c:a copy
```

Rozdzielczość **nigdy nie maleje** — film 1920×1080 → 1920×1920.

## Wdrożenie na serwer (np. Railway, Render, VPS)

```bash
# Railway
railway init && railway up

# Render — ustaw Start Command na: node server.js

# VPS z PM2
npm install -g pm2
pm2 start server.js --name videosquare
pm2 save
```

## Zmienne środowiskowe

| Zmienna | Domyślna | Opis |
|---------|----------|------|
| `PORT`  | `3000`   | Port serwera |
