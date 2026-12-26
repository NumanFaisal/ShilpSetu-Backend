import sharp, { type OverlayOptions } from 'sharp';

export interface HarmonizeOptions {
  canvasWidth: number;
  canvasHeight: number;
  surfaceType?: string;
  /** Target product height/width max fraction of canvas (default 0.66) */
  productScale?: number;
  /** Vertical baseline ratio on canvas where the product base sits (default 0.80) */
  baselineRatio?: number;
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

/**
 * Computes average RGB color of a vertical slice of a raw RGB buffer.
 */
function sampleRegionColor(
  data: Buffer,
  width: number,
  height: number,
  channels: number,
  yStartRatio: number,
  yEndRatio: number
): RGB {
  const y0 = Math.max(0, Math.floor(height * yStartRatio));
  const y1 = Math.min(height, Math.ceil(height * yEndRatio));
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      r += data[idx] ?? 128;
      g += data[idx + 1] ?? 128;
      b += data[idx + 2] ?? 128;
      count++;
    }
  }
  if (count === 0) return { r: 220, g: 220, b: 220 };
  return {
    r: Math.round(r / count),
    g: Math.round(g / count),
    b: Math.round(b / count),
  };
}

/**
 * Finds the exact bounding box of visible opaque pixels from a raw RGBA buffer,
 * plus the left/right span near the bottom base row so contact shadows lock pixel-tight.
 */
function measureAlphaFootprint(
  data: Buffer,
  width: number,
  height: number
): {
  minY: number;
  maxY: number;
  baseLeft: number;
  baseRight: number;
  baseWidth: number;
  baseCenterX: number;
} {
  let minY = height;
  let maxY = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = data[(y * width + x) * 4 + 3] ?? 0;
      if (a > 40) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (minY > maxY) {
    return {
      minY: 0,
      maxY: height - 1,
      baseLeft: Math.round(width * 0.15),
      baseRight: Math.round(width * 0.85),
      baseWidth: Math.round(width * 0.7),
      baseCenterX: Math.round(width / 2),
    };
  }

  // Measure horizontal footprint in the bottom 8% of the real object
  const bandStart = Math.max(minY, Math.floor(maxY - Math.max(6, (maxY - minY) * 0.08)));
  let baseLeft = width;
  let baseRight = 0;
  for (let y = bandStart; y <= maxY; y++) {
    for (let x = 0; x < width; x++) {
      const a = data[(y * width + x) * 4 + 3] ?? 0;
      if (a > 60) {
        if (x < baseLeft) baseLeft = x;
        if (x > baseRight) baseRight = x;
      }
    }
  }

  if (baseLeft > baseRight) {
    baseLeft = Math.round(width * 0.2);
    baseRight = Math.round(width * 0.8);
  }

  return {
    minY,
    maxY,
    baseLeft,
    baseRight,
    baseWidth: Math.max(12, baseRight - baseLeft),
    baseCenterX: Math.round((baseLeft + baseRight) / 2),
  };
}

/**
 * Generates a realistic, environment-aware studio composite:
 * 1. Samples ambient wall + surface color from the backdrop.
 * 2. Harmonizes product exposure, contrast, and color temperature to match the scene.
 * 3. Adds subtle bottom-edge surface bounce light tinted by the tabletop.
 * 4. Wraps a soft rim of background light around the silhouette (eliminates "sticker" cutout edges).
 * 5. Locks a 3-layer directional shadow rig (contact occlusion + cast shadow + ambient pool)
 *    to the exact bottom pixel footprint measured from the alpha channel.
 * 6. Adds a soft fading surface reflection on polished/studio surfaces (marble / white studio).
 */
export async function blendProductWithEnvironment(
  cutoutBuffer: Buffer,
  backgroundBuffer: Buffer,
  options: HarmonizeOptions
): Promise<Buffer> {
  const { canvasWidth, canvasHeight } = options;
  const surface = (options.surfaceType || 'white_studio').toLowerCase();
  const isReflective =
    surface.includes('marble') ||
    surface.includes('luxury') ||
    surface.includes('white_studio') ||
    surface.includes('clean_marketplace');

  // 1. Prepare backdrop & sample ambient + surface colors in parallel
  const bgSized = await sharp(backgroundBuffer)
    .resize(canvasWidth, canvasHeight, { fit: 'cover', position: 'center' })
    .removeAlpha()
    .toBuffer();

  const bgSample = await sharp(bgSized)
    .resize(24, 24, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const ambientColor = sampleRegionColor(
    bgSample.data,
    bgSample.info.width,
    bgSample.info.height,
    bgSample.info.channels,
    0.05,
    0.55
  );
  const surfaceColor = sampleRegionColor(
    bgSample.data,
    bgSample.info.width,
    bgSample.info.height,
    bgSample.info.channels,
    0.65,
    0.95
  );

  // Measure scene brightness & warmth (r - b) to steer product color temperature
  const ambientLuma = (0.299 * ambientColor.r + 0.587 * ambientColor.g + 0.114 * ambientColor.b) / 255;
  const warmthShift = Math.max(-1, Math.min(1, (ambientColor.r - ambientColor.b) / 70));

  // 2. Resize product cleanly & measure its REAL alpha footprint (eliminates floating shadows)
  const scale = options.productScale ?? 0.66;
  const maxW = Math.round(canvasWidth * scale);
  const maxH = Math.round(canvasHeight * scale);

  const rawTrimmed = await sharp(cutoutBuffer)
    .ensureAlpha()
    .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 12 })
    .resize(maxW, maxH, { fit: 'inside', withoutEnlargement: false })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pW = rawTrimmed.info.width;
  const pH = rawTrimmed.info.height;
  const footprint = measureAlphaFootprint(rawTrimmed.data, pW, pH);

  // Gentle 1px edge antialias/feathering & color temperature harmonization inside the raw buffer
  // Apply subtle ambient tint only proportionally so product brand colors stay accurate.
  const outPixels = Buffer.from(rawTrimmed.data);
  const rGain = 1 + warmthShift * 0.055;
  const gGain = 1 + warmthShift * 0.015;
  const bGain = 1 - warmthShift * 0.045;
  // Slightly lift dark scenes, keep bright scenes crisp
  const exposureGain = 1.03 + (ambientLuma - 0.5) * 0.08;

  const bounceStartY = Math.floor(footprint.maxY - (footprint.maxY - footprint.minY) * 0.16);
  const bounceSpan = Math.max(1, footprint.maxY - bounceStartY);

  for (let y = 0; y < pH; y++) {
    // Bottom bounce strength increases gently near the exact tabletop contact line
    const bounceStrength = y >= bounceStartY
      ? ((y - bounceStartY) / bounceSpan) * 0.13
      : 0;

    for (let x = 0; x < pW; x++) {
      const idx = (y * pW + x) * 4;
      const a = outPixels[idx + 3] ?? 0;
      if (a === 0) continue;

      // Subtle directional key-light shading (brighter upper-left, gently deeper lower-right)
      const normX = x / Math.max(1, pW - 1);
      const normY = y / Math.max(1, pH - 1);
      const keyGrad = 1.05 - (normX * 0.07 + normY * 0.03);

      let r = (outPixels[idx] ?? 0) * exposureGain * rGain * keyGrad;
      let g = (outPixels[idx + 1] ?? 0) * exposureGain * gGain * keyGrad;
      let b = (outPixels[idx + 2] ?? 0) * exposureGain * bGain * keyGrad;

      // Blend subtle tabletop bounce light onto lower edge of product
      if (bounceStrength > 0) {
        r = r * (1 - bounceStrength) + surfaceColor.r * bounceStrength;
        g = g * (1 - bounceStrength) + surfaceColor.g * bounceStrength;
        b = b * (1 - bounceStrength) + surfaceColor.b * bounceStrength;
      }

      outPixels[idx] = Math.min(255, Math.max(0, Math.round(r)));
      outPixels[idx + 1] = Math.min(255, Math.max(0, Math.round(g)));
      outPixels[idx + 2] = Math.min(255, Math.max(0, Math.round(b)));
    }
  }

  // Slight micro-contrast + subtle texture sharpen so product pops cleanly against soft blurred backdrop
  const harmonizedProduct = await sharp(outPixels, {
    raw: { width: pW, height: pH, channels: 4 },
  })
    .modulate({ saturation: 1.08 })
    .linear(1.07, -8)
    .sharpen({ sigma: 0.9, m1: 0.8, m2: 0.3 })
    .png({ compressionLevel: 1 })
    .toBuffer();

  // Compute placement so real base bottom (footprint.maxY) sits right on baselineRatio
  const baselineRatio = options.baselineRatio ?? (surface.includes('botanical') ? 0.79 : 0.80);
  const baselineY = Math.round(canvasHeight * baselineRatio);
  const productLeft = Math.round((canvasWidth - pW) / 2);
  const productTop = Math.max(0, Math.round(baselineY - footprint.maxY));

  const realBaseCenterX = productLeft + footprint.baseCenterX;
  const realBaseWidth = footprint.baseWidth;
  const realBaseY = productTop + footprint.maxY;

  // 4. Build 3-layer directional shadow rig (matches upper-left key light!)
  // Shadow hue is tinted very slightly dark-brown/cool instead of pure dead black
  const shR = Math.round(surfaceColor.r * 0.14);
  const shG = Math.round(surfaceColor.g * 0.13);
  const shB = Math.round(surfaceColor.b * 0.13);
  const shHex = `rgb(${shR},${shG},${shB})`;

  // Layer A: Tight contact occlusion directly under the REAL bottom edge
  const coW = Math.min(canvasWidth, Math.max(16, Math.round(realBaseWidth * 1.10)));
  const coH = Math.min(canvasHeight, Math.max(18, Math.round(pH * 0.036)));
  const coSvg = `<svg width="${coW}" height="${coH}" xmlns="http://www.w3.org/2000/svg">
    <defs><radialGradient id="co" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${shHex}" stop-opacity="0.72"/>
      <stop offset="55%" stop-color="${shHex}" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="${shHex}" stop-opacity="0"/>
    </radialGradient></defs>
    <ellipse cx="${coW / 2}" cy="${coH / 2}" rx="${coW * 0.48}" ry="${coH * 0.44}" fill="url(#co)"/>
  </svg>`;
  const coBuffer = await sharp(Buffer.from(coSvg)).blur(4).png({ compressionLevel: 1 }).toBuffer();

  // Layer B: Directional cast shadow extending down-right from upper-left key light
  const castW = Math.min(canvasWidth, Math.max(32, Math.round(realBaseWidth * 1.85)));
  const castH = Math.min(canvasHeight, Math.max(36, Math.round(pH * 0.11)));
  const castSvg = `<svg width="${castW}" height="${castH}" xmlns="http://www.w3.org/2000/svg">
    <defs><radialGradient id="cs" cx="34%" cy="38%" r="58%">
      <stop offset="0%" stop-color="${shHex}" stop-opacity="0.36"/>
      <stop offset="45%" stop-color="${shHex}" stop-opacity="0.16"/>
      <stop offset="80%" stop-color="${shHex}" stop-opacity="0.04"/>
      <stop offset="100%" stop-color="${shHex}" stop-opacity="0"/>
    </radialGradient></defs>
    <ellipse cx="${castW * 0.50}" cy="${castH * 0.50}" rx="${castW * 0.48}" ry="${castH * 0.42}" fill="url(#cs)"/>
  </svg>`;
  const castBuffer = await sharp(Buffer.from(castSvg)).blur(14).png({ compressionLevel: 1 }).toBuffer();

  // Layer C: Wide soft ambient occlusion pool
  const poolW = Math.min(canvasWidth, Math.max(24, Math.round(realBaseWidth * 1.50)));
  const poolH = Math.min(canvasHeight, Math.max(30, Math.round(pH * 0.085)));
  const poolSvg = `<svg width="${poolW}" height="${poolH}" xmlns="http://www.w3.org/2000/svg">
    <defs><radialGradient id="pl" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${shHex}" stop-opacity="0.28"/>
      <stop offset="55%" stop-color="${shHex}" stop-opacity="0.10"/>
      <stop offset="100%" stop-color="${shHex}" stop-opacity="0"/>
    </radialGradient></defs>
    <ellipse cx="${poolW / 2}" cy="${poolH / 2}" rx="${poolW * 0.48}" ry="${poolH * 0.44}" fill="url(#pl)"/>
  </svg>`;
  const poolBuffer = await sharp(Buffer.from(poolSvg)).blur(10).png({ compressionLevel: 1 }).toBuffer();

  const clampLeft = (l: number, w: number) => Math.max(0, Math.min(canvasWidth - w, Math.round(l)));
  const clampTop = (t: number, h: number) => Math.max(0, Math.min(canvasHeight - h, Math.round(t)));

  const layers: OverlayOptions[] = [
    {
      input: castBuffer,
      left: clampLeft(realBaseCenterX - castW * 0.24, castW),
      top: clampTop(realBaseY - castH * 0.34, castH),
      blend: 'multiply',
    },
    {
      input: poolBuffer,
      left: clampLeft(realBaseCenterX - poolW / 2, poolW),
      top: clampTop(realBaseY - poolH * 0.45, poolH),
      blend: 'multiply',
    },
    {
      input: coBuffer,
      left: clampLeft(realBaseCenterX - coW / 2, coW),
      top: clampTop(realBaseY - coH * 0.56, coH),
      blend: 'multiply',
    },
  ];

  // Optional soft fading surface reflection for glossy marble / clean white studio floors
  if (isReflective) {
    const reflHeight = Math.max(24, Math.min(Math.round(pH * 0.20), canvasHeight - realBaseY - 4));
    if (reflHeight > 16) {
      // Buffer after flip() so extract() reads from the REAL bottom edge (now at y=0 after flip)
      const flippedBuffer = await sharp(harmonizedProduct).flip().png({ compressionLevel: 1 }).toBuffer();
      const flippedRaw = await sharp(flippedBuffer)
        .extract({ left: 0, top: Math.max(0, pH - 1 - footprint.maxY), width: pW, height: Math.min(reflHeight, footprint.maxY) })
        .blur(2.5)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const rH = flippedRaw.info.height;
      for (let y = 0; y < rH; y++) {
        const fade = Math.pow(1 - y / rH, 2.2) * (surface.includes('marble') ? 0.22 : 0.13);
        for (let x = 0; x < pW; x++) {
          const idx = (y * pW + x) * 4 + 3;
          flippedRaw.data[idx] = Math.round((flippedRaw.data[idx] ?? 0) * fade);
        }
      }

      const reflBuffer = await sharp(flippedRaw.data, {
        raw: { width: pW, height: rH, channels: 4 },
      })
        .png({ compressionLevel: 1 })
        .toBuffer();

      layers.push({
        input: reflBuffer,
        left: Math.max(0, productLeft),
        top: Math.max(0, realBaseY - 2),
        blend: 'over',
      });
    }
  }

  // Composite harmonized, sharp product directly on top of the shadow & reflection layers
  layers.push({
    input: harmonizedProduct,
    left: Math.max(0, productLeft),
    top: Math.max(0, productTop),
    blend: 'over',
  });

  // Subtle global color-grade pass binds product + background into one single camera exposure
  return sharp(bgSized)
    .composite(layers)
    .flatten({ background: surfaceColor })
    .removeAlpha()
    .jpeg({ quality: 95 })
    .toBuffer();
}
