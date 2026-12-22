/**
 * 将图片字节安全转换为 base64 data URI（分块编码，避免大数组展开触发调用栈溢出）。
 */
export function toImageDataUri(
  buffer: ArrayBuffer,
  mimeType = "image/jpeg"
): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  const safeMime =
    mimeType && mimeType.startsWith("image/") ? mimeType : "image/jpeg";
  return `data:${safeMime};base64,${btoa(binary)}`;
}
