import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const sizes = [
  16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 96,
  120, 128, 144, 152, 167, 180, 192, 256, 384, 512, 1024, 2048,
];
const themes = { light: '#f3f0e8', dark: '#171a17' };

function windowsIcon(images) {
  const frames = [...images].filter(([size]) => size <= 256);
  // ICO entries point at complete PNGs. The size byte 0 denotes 256 px.
  const header = Buffer.alloc(6 + frames.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach(([size, png], index) => {
    const entry = 6 + index * 16;
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...frames.map(([, png]) => png)]);
}

async function macIcon(directory, name) {
  const temp = await mkdtemp(join(tmpdir(), 'rockfox-icons-'));
  try {
    const iconset = join(temp, `${name}.iconset`);
    await mkdir(iconset);
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const file = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
        await copyFile(join(directory, 'transparent', `${name}-${size * scale}.png`), join(iconset, file));
      }
    }
    execFileSync('iconutil', ['-c', 'icns', '-o', join(directory, `${name}.icns`), iconset]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const name of ['rockfox', 'camp']) {
    const directory = join(import.meta.dirname, name);
    const source = await readFile(new URL(`../../admin/${name}.svg`, import.meta.url), 'utf8');
    const images = new Map();
    for (const mode of ['transparent', 'light', 'dark']) {
      const folder = join(directory, mode);
      const base = mode === 'transparent' ? name : `${name}-${mode}`;
      await mkdir(folder, { recursive: true });
      const svg = mode === 'transparent' ? source : await page.evaluate(({ source, color }) => {
        const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
        const root = doc.documentElement;
        const background = doc.createElementNS(root.namespaceURI, 'rect');
        root.setAttribute('viewBox', '-10 -10 84 84');
        for (const [key, value] of Object.entries({ x: -10, y: -10, width: 84, height: 84, fill: color })) {
          background.setAttribute(key, value);
        }
        root.querySelector('path').before(background, '\n  ');
        return new XMLSerializer().serializeToString(doc) + '\n';
      }, { source, color: themes[mode] });
      if (mode !== 'transparent') await writeFile(join(folder, `${base}.svg`), svg);
      const url = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
      for (const size of sizes) {
        const encoded = await page.evaluate(async ({ url, size, alpha }) => {
          const image = new Image(size, size);
          image.src = url;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = size;
          canvas.getContext('2d', { alpha }).drawImage(image, 0, 0, size, size);
          return canvas.toDataURL().split(',')[1];
        }, { url, size, alpha: mode === 'transparent' });
        const png = Buffer.from(encoded, 'base64');
        await writeFile(join(folder, `${base}-${size}.png`), png);
        if (mode === 'transparent') images.set(size, png);
      }
    }
    await writeFile(join(directory, `${name}.ico`), windowsIcon(images));
    if (process.platform === 'darwin') await macIcon(directory, name);
    else console.log(`Skipping ${name}.icns: iconutil requires macOS.`);
  }
} finally {
  await browser.close();
}
