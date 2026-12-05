# README banner

`pnpm banner` renders `banner.svg` and `banner.png` from
[`scripts/render-banner.mjs`](../../scripts/render-banner.mjs). Edit the text,
palette, or isometric geometry in that file, then regenerate both assets.
The renderer uses the website's ABC Areal, Areal Mono, and Geist wordmark.
It downloads checksum-pinned fonts from `caveman.so` into `.cache/banner-fonts/`
on the first run, then works offline. SVG text is outlined, so neither output
requires fonts to display. Licensed font files are not redistributed.

The static mascot is the first frame of the Caveman mascot served at
https://caveman.so/mascot/idle.svg.
