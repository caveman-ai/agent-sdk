// Rebuild the README artwork from paths and the website's exact typefaces.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Resvg } from '@resvg/resvg-js';
import { create } from 'fontkit';
import { decompress } from 'wawoff2';

const assets = new URL('../docs/assets/', import.meta.url);
const cache = new URL('../.cache/banner-fonts/', import.meta.url);
mkdirSync(cache, { recursive: true });
const fontSpecs = [
  ['areal-latin.4821c496fa9c.woff2', '4821c496fa9c75ab186261e3ce240f9bf5e5551e8f563fcfc34ea55111632954'],
  ['areal-mono-latin.87ffa965f6ce.woff2', '87ffa965f6ce1a8805076a2fff7b486dd1b35de66b183e3852f17bab1843fcff'],
  ['wordmark-sans.2c63acbda7e0.woff2', '2c63acbda7e0b185dd3cd094c8e7b462611bec29fb73a185b6b8b4dce39fde2c'],
];
const fonts = [];
for (const [name, hash] of fontSpecs) {
  const file = new URL(name, cache);
  if (!existsSync(file)) {
    const response = await fetch(`https://caveman.so/fonts/${name}`);
    if (!response.ok) throw new Error(`Font download failed: ${response.status} ${name}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error(`Font checksum mismatch: ${name}`);
    writeFileSync(file, bytes);
  }
  const bytes = readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error(`Font checksum mismatch: ${name}`);
  fonts.push(create(Buffer.from(await decompress(bytes))));
}
const colors = {
  bg: '#09090a', ink: '#f4f4f5', muted: '#ababb2',
  rail: ['#202024', '#17171a', '#101013'],
  lime: ['#bef264', '#8fb836', '#71972b'],
  teal: ['#35d6b3', '#20ad91', '#188a76'],
  violet: ['#af90f3', '#8964d1', '#6746aa'],
  sand: ['#d6c99e', '#b6a87d', '#978960'],
};
const polygon = (points, fill) => `<polygon points="${points.map(p => p.join(',')).join(' ')}" fill="${fill}"/>`;
function text(value, x, y, size, { font = 0, weight = 500, fill = colors.ink, anchor = 'middle', tracking = 0 } = {}) {
  const face = fonts[font].getVariation({ wght: weight });
  const run = face.layout(value);
  const scale = size / face.unitsPerEm;
  const width = run.positions.reduce((sum, p) => sum + p.xAdvance * scale, 0) + tracking * (run.glyphs.length - 1);
  let cursor = x - (anchor === 'middle' ? width / 2 : anchor === 'end' ? width : 0);
  const paths = run.glyphs.map((glyph, i) => {
    const p = run.positions[i];
    const path = `<path transform="translate(${cursor + p.xOffset * scale} ${y - p.yOffset * scale}) scale(${scale} ${-scale})" d="${glyph.path.toSVG()}"/>`;
    cursor += p.xAdvance * scale + tracking;
    return path;
  });
  const label = value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<g fill="${fill}" aria-label="${label}">${paths.join('')}</g>`;
}

// Each cuboid shares one projection, so blocks, belts, and gates line up.
function box(x, y, width, depth, height, palette, flip = false, slope = .5) {
  const project = (u, v, z) => [x + (flip ? -1 : 1) * (u - v), y + slope * (u + v) - z];
  const p = (u, v, z) => project(u, v, z);
  return polygon([p(0, 0, height), p(width, 0, height), p(width, depth, height), p(0, depth, height)], palette[0])
    + polygon([p(0, depth, height), p(width, depth, height), p(width, depth, 0), p(0, depth, 0)], palette[1])
    + polygon([p(width, 0, height), p(width, depth, height), p(width, depth, 0), p(width, 0, 0)], palette[2]);
}

function belt(x, y, length, flip = false) {
  const segments = [];
  for (let u = 0; u < length; u += 32) segments.push(box(x + (flip ? -u : u), y + .26 * u, 32, 56, 18, colors.rail, flip, .26));
  return segments.join('');
}

function gate(x, y, palette, flip = false) {
  // Back post, lintel, then front post: correct overlap at the belt crossing.
  return box(x, y, 32, 24, 132, palette, flip, .26)
    + box(x, y - 132, 32, 118, 20, palette, flip, .26)
    + box(x + (flip ? 94 : -94), y + 24.44, 32, 24, 132, palette, flip, .26)
    + box(x + (flip ? 32 : -32), y - 143.68, 48, 48, 20, colors.rail, flip, .26);
}

const mascot = readFileSync(new URL('mascot.svg', assets), 'utf8')
  .replace('<svg ', '<svg x="946" y="511" ');
const mark = [
  '00011000', '00111100', '00111100', '01100110',
  '01100110', '11000011', '01100110', '00111100',
].flatMap((row, y) => [...row].flatMap((pixel, x) => pixel === '1'
  ? [`<rect x="${64 + x * 6}" y="${40 + y * 6}" width="4.5" height="4.5" rx=".5"/>`] : [])).join('');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1760" height="640" viewBox="0 0 1760 640">
  <title>Caveman Agent SDK</title>
  <desc>Build and run AI agents in TypeScript. The same Harness that powers Caveman Code. Install with npm i @caveman-ai/agent.</desc>
  <rect width="1760" height="640" fill="${colors.bg}"/>
  <g fill="${colors.ink}">${mark}</g>
  ${text('Caveman', 128, 78, 38, { font: 2, anchor: 'start', tracking: -1 })}
  ${text('Apache-2.0', 1696, 76, 30, { weight: 400, anchor: 'end', fill: colors.muted })}
  ${text('Agent SDK', 880, 205, 128, { tracking: -5 })}
  ${text('Build and run AI agents in TypeScript.', 880, 288, 48, { tracking: -1 })}
  ${text('The same Harness that powers Caveman Code.', 880, 354, 36, { weight: 400, fill: colors.muted, tracking: -.6 })}
  ${text('npm i @caveman-ai/agent', 880, 438, 38, { font: 1, weight: 400 })}
  ${belt(112, 500, 480)}
  ${belt(1648, 500, 480, true)}
  ${polygon([[592, 606.8], [1168, 606.8], [1224, 621.36], [536, 621.36]], colors.rail[0])}
  ${polygon([[536, 621.36], [1224, 621.36], [1224, 639.36], [536, 639.36]], colors.rail[1])}
  ${gate(196, 521.84, colors.lime)}
  ${box(312, 544, 28, 28, 38, colors.teal)}
  ${box(452, 580.4, 28, 28, 38, colors.violet)}
  ${gate(1436, 555.12, colors.sand, true)}
  ${box(1602, 503.96, 28, 28, 38, colors.violet, true)}
  ${box(1368, 564.8, 28, 28, 38, colors.teal, true)}
  ${mascot}
</svg>\n`;

const rendered = new Resvg(svg, {
  font: { loadSystemFonts: false },
}).render();
writeFileSync(new URL('banner.svg', assets), svg);
writeFileSync(new URL('banner.png', assets), rendered.asPng());
console.log(`Rendered banner.svg and banner.png (${rendered.width} × ${rendered.height}).`);
