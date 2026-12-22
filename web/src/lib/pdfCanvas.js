function hasInk({ data }) {
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] && (data[i] < 250 || data[i + 1] < 250 || data[i + 2] < 250)) return true;
  }
  return false;
}

// A thumbnail can prove the page contains ink, but small text or a thin line
// can disappear at that scale. Only report a blank page after checking every
// pixel. Skip the optional diagnostic on very large zoomed-in canvases.
export function isCanvasLikelyBlank(canvas) {
  const { width, height } = canvas;
  if (!width || !height || width * height > 8_000_000) return false;
  try {
    const probe = canvas.ownerDocument.createElement('canvas');
    probe.width = probe.height = 128;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.drawImage(canvas, 0, 0, 128, 128);
    if (hasInk(ctx.getImageData(0, 0, 128, 128))) return false;
    const original = canvas.getContext('2d');
    return !!original && !hasInk(original.getImageData(0, 0, width, height));
  } catch {
    return false;
  }
}
