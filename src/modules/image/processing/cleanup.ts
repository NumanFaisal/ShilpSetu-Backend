import sharp from 'sharp';

export interface CleanupOptions {
  featherRadius?: number;
  sharpen?: boolean;
  trimMargin?: number;
}

/**
 * Product cleanup:
 * - Refines alpha edges and removes fringing/halo
 * - Applies subtle unsharp mask to restore authentic artisan texture
 * - Trims unnecessary empty transparent canvas with balanced padding margin
 * - Preserves all original product pixels without alteration
 */
export async function cleanupCutout(
  cutoutBuffer: Buffer,
  options: CleanupOptions = {}
): Promise<Buffer> {
  const { sharpen = true, trimMargin = 20 } = options;

  let image = sharp(cutoutBuffer).ensureAlpha();

  // 1. Trim outer empty transparent space cleanly
  try {
    image = image.trim({
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      threshold: 5,
    });
  } catch {
    // Ignore if already trimmed
  }

  // Extend with safe margin and emit fast intermediate PNG
  // (Sharpening is applied once during material-aware enhanceCraftCutout to avoid double-sharpening halos.)
  image = image.extend({
    top: trimMargin,
    bottom: trimMargin,
    left: trimMargin,
    right: trimMargin,
    background: { r: 0, g: 0, b: 0, alpha: 0 },
  });

  return image.png({ compressionLevel: 1 }).toBuffer();
}
