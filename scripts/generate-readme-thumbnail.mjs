#!/usr/bin/env node
// Renders docs/images/webmap.jpg → docs/images/webmap-thumb.jpg, 640 px wide.
// The README shows the thumbnail at 320 px and links to the full photo; 640 px keeps it
// sharp on high-DPI screens without making every visitor download the 9.6 MB original.
// Run when webmap.jpg changes; the resulting thumbnail is committed. sharp drops the
// photo's EXIF block, so the thumbnail carries no camera metadata.
//
// Usage: npm run thumb

import sharp from 'sharp';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const sourcePath = resolve(here, '..', 'docs', 'images', 'webmap.jpg');
const thumbPath = resolve(here, '..', 'docs', 'images', 'webmap-thumb.jpg');

const jpg = await sharp(sourcePath)
  .rotate() // apply the EXIF orientation before the metadata is dropped
  .resize({ width: 640 })
  .jpeg({ quality: 80, mozjpeg: true })
  .toBuffer();
await writeFile(thumbPath, jpg);

console.log(`webmap-thumb.jpg written (${jpg.byteLength} bytes)`);
