// Build app icons from the logo picture. The picture has black corners
// outside the rounded square, so we flood-fill them away and keep the
// blue shape with a clean alpha edge.
import sharp from "sharp";
import { mkdir } from "node:fs/promises";

const SRC = "public/logos/logo.jpg";
const OUT = "public";

const { data, info } = await sharp(SRC).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const { width: W, height: H, channels: C } = info;

const dark = new Uint8Array(W * H);
for (let i = 0, p = 0; i < W * H; i++, p += C) {
  if (Math.max(data[p], data[p + 1], data[p + 2]) < 120) dark[i] = 1;
}

// Flood fill the dark area from the border.
const outside = new Uint8Array(W * H);
const stack = [];
const push = (x, y) => {
  const i = y * W + x;
  if (dark[i] && !outside[i]) {
    outside[i] = 1;
    stack.push(i);
  }
};
for (let x = 0; x < W; x++) {
  push(x, 0);
  push(x, H - 1);
}
for (let y = 0; y < H; y++) {
  push(0, y);
  push(W - 1, y);
}
while (stack.length) {
  const i = stack.pop();
  const x = i % W;
  const y = (i - x) / W;
  if (x > 0) push(x - 1, y);
  if (x < W - 1) push(x + 1, y);
  if (y > 0) push(x, y - 1);
  if (y < H - 1) push(x, y + 1);
}

// Opaque only where the flood fill did not reach. Shrink 2 px so the dark
// anti-aliased rim goes away, then feather 1 px.
let mask = new Uint8Array(W * H);
for (let i = 0; i < W * H; i++) mask[i] = outside[i] ? 0 : 255;
for (let pass = 0; pass < 2; pass++) {
  const next = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      let m = 255;
      if (x > 0) m = Math.min(m, mask[i - 1]);
      if (x < W - 1) m = Math.min(m, mask[i + 1]);
      if (y > 0) m = Math.min(m, mask[i - W]);
      if (y < H - 1) m = Math.min(m, mask[i + W]);
      next[i] = m;
    }
  }
  mask = next;
}
for (let i = 0, p = 3; i < W * H; i++, p += C) data[p] = mask[i];

const clean = await sharp(data, { raw: { width: W, height: H, channels: C } })
  .blur(0.6)
  .png()
  .toBuffer();

const square = (size) => sharp(clean).resize(size, size, { fit: "cover", kernel: "lanczos3" });

await mkdir(OUT, { recursive: true });
await square(256).png({ compressionLevel: 9 }).toFile(`${OUT}/logo.png`);
await square(192).png({ compressionLevel: 9 }).toFile(`${OUT}/icon-192.png`);
await square(512).png({ compressionLevel: 9 }).toFile(`${OUT}/icon-512.png`);
await square(180).flatten({ background: "#2f6bff" }).png({ compressionLevel: 9 }).toFile(`${OUT}/apple-touch-icon.png`);

console.log("wrote logo.png, icon-192.png, icon-512.png, apple-touch-icon.png");
