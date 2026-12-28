# Shuffle — a true-random YouTube playlist player

Paste a YouTube **playlist link or ID** and play every video in a *genuinely* random
order. No API key, no account, no server — it all runs in your browser.

![screenshot](screenshot.png)

## Why?

YouTube's built-in "shuffle" isn't a true shuffle (it's biased and re-orders using its
own logic). This tool reads the playlist's actual video IDs and applies a **Fisher–Yates
shuffle**, then plays exactly that order — so every video is equally likely to come up
first, with no hidden algorithm.

## Features

- **Paste anything** — a full `youtube.com/playlist?list=…` link, a `youtu.be` link, a
  YouTube Music playlist, *or* just the bare playlist ID.
- **Multiple playlists** — paste several (on separate lines or comma-separated); they're
  combined and shuffled together. Duplicate videos are removed.
- **True shuffle** — real Fisher–Yates over the full video list (up to YouTube's limits).
- **More size options** — *Fit to width*, *Fit to height*, *Fit to viewport*,
  plus fixed 240 / 360 / 480 / 720 / 1080. The chosen size is applied immediately,
  always, and re-applied on window resize.
- **Video first** — the player sits at the top with all controls underneath it.
- **Everything is remembered** — theme, size, autoplay, loop, titles, and your recent
  playlists are saved in `localStorage` and restored on your next visit.
- **Queue with live titles** — video titles/author load lazily via YouTube's public
  oEmbed as you scroll; thumbnails always work. Click any row to jump to it.
- **Keyboard shortcuts** — `N` next · `P` previous · `R` reshuffle ·
  `M` mute · `Space` play/pause · `Esc` leave the input field.
- **Light & dark themes.**

## Run it

It's a static site — no build step.

**Option A — just open it**
Double-click `index.html`. (Some browsers restrict clipboard/autoplay from `file://`,
so Option B is recommended for the full experience.)

**Option B — serve it locally (recommended)**
```bash
# Python 3
python3 -m http.server 8000
# then visit http://localhost:8000