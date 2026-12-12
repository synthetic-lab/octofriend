import path from "path";

// NOTE: not every model will support all image mime types.
const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

export type ImageInfo = {
  mimeType: ImageMimeType;
  base64Data: string;
  dataUrl: string;
  filePath: string;
  sizeBytes: number;
};

const IMAGE_EXTENSIONS: Record<string, ImageMimeType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function isFilePath(input: string): boolean {
  const trimmed = input.trim();
  const parsed = path.parse(trimmed);
  return parsed.dir !== "" || parsed.ext !== "";
}

export function isImagePath(filePath: string): boolean {
  if (!isFilePath(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  return ext in IMAGE_EXTENSIONS;
}

export function getMimeTypeFromPath(filePath: string): ImageMimeType {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = IMAGE_EXTENSIONS[ext];
  if (!mimeType) {
    throw new Error(`Unsupported image format for file: ${filePath}`);
  }
  return mimeType;
}

export function createDataUrl(mimeType: ImageMimeType, base64Data: string): string {
  return `data:${mimeType};base64,${base64Data}`;
}

export function encodeImage(filePath: string, bytes: Uint8Array): ImageInfo {
  const mimeType = getMimeTypeFromPath(filePath);
  const base64Data = Buffer.from(bytes).toString("base64");
  const dataUrl = createDataUrl(mimeType, base64Data);

  return {
    mimeType,
    base64Data,
    dataUrl,
    filePath,
    sizeBytes: bytes.byteLength,
  };
}

export const isSupportedImageMimeType = (mimeType: string): mimeType is ImageMimeType => {
  return (IMAGE_MIME_TYPES as readonly string[]).includes(mimeType);
};

export function getMimeTypeFromDataUrl(dataUrl: string): ImageMimeType | undefined {
  const marker = ";base64,";
  const idx = dataUrl.indexOf(marker);
  if (idx === -1) return undefined;
  const mimeType = dataUrl.slice("data:".length, idx);
  return isSupportedImageMimeType(mimeType) ? mimeType : undefined;
}

export function extractBase64FromDataUrl(dataUrl: string): string {
  const marker = ";base64,";
  const idx = dataUrl.indexOf(marker);
  if (idx === -1) return dataUrl;
  return dataUrl.slice(idx + marker.length);
}
