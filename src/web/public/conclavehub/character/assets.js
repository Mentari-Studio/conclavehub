export function characterAssetUrl(id, name, hash) {
  return `api/agents/${encodeURIComponent(id)}/character/${name}/${hash}.webp`;
}

/** A Blob's bytes as base64, the way the character routes take pictures. */
export const blobToBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
