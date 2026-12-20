import { v2 as cloudinary } from 'cloudinary';
import { env } from '../../../config/env';

let isConfigured = false;

function ensureCloudinary(): boolean {
  if (isConfigured) return true;
  if (env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET) {
    cloudinary.config({
      cloud_name: env.CLOUDINARY_CLOUD_NAME,
      api_key: env.CLOUDINARY_API_KEY,
      api_secret: env.CLOUDINARY_API_SECRET,
    });
    isConfigured = true;
    return true;
  }
  return false;
}

/**
 * Uses Cloudinary Generative AI (`gen_background_replace`) to dynamically generate
 * an AI studio background tailored to the object and composite it with realistic lighting.
 */
export async function generateAIBackgroundFromCutout(
  cutoutBuffer: Buffer,
  prompt: string,
  options?: {
    folder?: string;
    timeoutMs?: number;
  }
): Promise<{ buffer: Buffer; url: string; promptUsed: string } | null> {
  if (!ensureCloudinary()) {
    console.warn('[Cloudinary AI] Missing Cloudinary credentials, skipping GenAI background replace');
    return null;
  }

  // Sanitize prompt: Cloudinary URL parameters cannot contain commas
  const sanitizedPrompt = prompt
    .replace(/,/g, ' ')
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const folder = options?.folder || 'shilpsetu_ai_studio';
  const timeoutMs = options?.timeoutMs || 3000;
  const deadline = Date.now() + timeoutMs;

  try {
    // 1. Upload transparent cutout (bounded by overall timeout budget)
    const uploadResult: any = await Promise.race([
      new Promise((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
          {
            folder,
            resource_type: 'image',
            format: 'png',
          },
          (error, result) => {
            if (error) reject(error);
            else resolve(result);
          }
        );
        uploadStream.end(cutoutBuffer);
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Cloudinary upload timed out after ${timeoutMs}ms`)), timeoutMs)
      ),
    ]);

    if (!uploadResult?.public_id) {
      return null;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs < 300) {
      return null;
    }

    // 2. Generate transformation URL with gen_background_replace
    const genAiUrl = cloudinary.url(uploadResult.public_id, {
      transformation: [
        { effect: `gen_background_replace:prompt_${sanitizedPrompt}` },
        { fetch_format: 'png' },
        { quality: 'auto:good' },
      ],
    });

    // 3. Fetch the AI generated image within remaining timeout budget
    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), remainingMs);

    const response = await fetch(genAiUrl, { signal: controller.signal });
    clearTimeout(timeoutTimer);

    if (!response.ok) {
      if (response.status === 423) {
        console.warn('[Cloudinary AI] GenAI background still generating (423 Locked) — skipping for sub-5s budget.');
      } else {
        const errorText = await response.text().catch(() => '');
        console.warn(`[Cloudinary AI] GenAI request failed (${response.status}): ${errorText.slice(0, 150)}`);
      }
      return null;
    }

    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);

    console.log(`[Cloudinary AI] ✅ Generated AI background (${buffer.length} bytes)`);

    return {
      buffer,
      url: genAiUrl,
      promptUsed: sanitizedPrompt,
    };
  } catch (err: any) {
    console.warn('[Cloudinary AI] Generative background replace skipped:', err.message);
    return null;
  }
}
