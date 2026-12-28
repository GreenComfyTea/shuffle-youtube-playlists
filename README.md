# Shuffle — a true-random YouTube playlist player

Paste a YouTube **playlist link or ID** and play every video in a *genuinely* random
order. No API key, no account, no server — it all runs in your browser.

## Why?

YouTube's built-in "shuffle" isn't a true shuffle (it's biased and re-orders using its
own logic). This tool reads the playlist's actual video IDs and applies a **Fisher–Yates
shuffle**, then plays exactly that order — so every video is equally likely to come up
first, with no hidden algorithm.

## Features

- **Paste anything** — a full `youtube.com/playlist?list=…` link, a
  `youtu.be/playlist?list=…` link, a YouTube Music playlist, *or* just the bare playlist
  ID.
- **Multiple playlists** — paste several (on separate lines, comma- or semicolon-separated);
  they're combined and shuffled together. Duplicate videos are removed.
- **True shuffle** — real Fisher–Yates over the full video list (up to YouTube's limits),
  using `crypto.getRandomValues` when available so there's no modulo bias.
- **More size options** — *Fit to viewport*, *Fit to width*, *Fit to height*, plus fixed
  240 / 360 / 480 / 720 / 1080 / 1440 / 2160. The chosen size is applied immediately,
  always, and re-applied on window resize and orientation change.
- **Video first** — the player sits at the top; below it, controls are on the left and the
  queue on the right (side-by-side on wide screens, stacked on narrow ones).
- **Everything is remembered** — size, autoplay and loop settings are saved in
  `localStorage`. Your shuffled queue — including the playlist link you pasted and the
  video you were on — survives a reload, so you can resume exactly where you left off.
- **Queue with live titles** — video titles and authors load lazily via YouTube's public
  oEmbed as you scroll; thumbnails always work. Click any row to jump straight to it.
- **Queue filter** — live filtering by title, author, or video ID, re-applied as titles
  finish loading.
- **Auto-skip unplayable videos** — removed, private, age-restricted, or
  embedding-disabled videos are detected and the player moves on to the next
  one, showing why it was skipped.
- **Clear storage** — one click wipes the saved queue and settings and drops the
  page back to a first-visit state.
- **Keyboard shortcuts** — `N` next · `P` previous · `R` reshuffle ·
  `M` mute · `Space` play/pause · `Esc` leave the input field. Shortcuts stay out of the
  way of browser key combos (Ctrl/Cmd/Alt) and while you're typing.
- **Dark theme** — true-grayscale neutrals tuned for WCAG AA contrast.

## Run it

It's a static site — no build step.

**Option A — just open it**
Double-click [`index.html`](index.html). (Some browsers restrict clipboard/autoplay from
`file://`, so Option B is recommended for the full experience.)

**Option B — serve it locally (recommended)**

```bash
# Python 3
python3 -m http.server 8000
# then visit http://localhost:8000