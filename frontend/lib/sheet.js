/**
 * A PDF drawing sheet, drawn on a canvas.
 *
 * The server reads one page of the stored PDF into a display list
 * (`backend/src/evidence/pdfsheet.ts`): paths, clips, text and images, in
 * points as printed, the origin top-left. This draws it, at the width the
 * screen gives it, sharp at the device's pixel ratio. Points marked on it are
 * in the same points, which is what the registration is fitted in.
 */

const CAPS = ['butt', 'round', 'square'];
const JOINS = ['miter', 'round', 'bevel'];
/** The thinnest a line is drawn, in device pixels: a zero-width line is the thinnest the device can show. */
const HAIRLINE = 0.75;

function loadImage(src) {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(undefined);
    image.src = src;
  });
}

/**
 * Draw `sheet` on `canvas`, `cssWidth` CSS pixels wide. Resolves once every
 * image in it has been decoded and drawn.
 */
export async function drawSheet(canvas, sheet, cssWidth) {
  const ratio = window.devicePixelRatio || 1;
  // Whole device pixels, and the box sized from them: a box a fraction wider
  // than its pixels shows a sliver of the page behind it down one edge.
  canvas.width = Math.max(1, Math.round(cssWidth * ratio));
  const k = canvas.width / sheet.width;
  canvas.height = Math.max(1, Math.round(sheet.height * k));
  canvas.style.width = `${canvas.width / ratio}px`;
  canvas.style.height = `${canvas.height / ratio}px`;
  const images = new Map();
  await Promise.all(sheet.items.filter((item) => item.op === 'image' && item.src).map(async (item) => images.set(item, await loadImage(item.src))));

  const context = canvas.getContext('2d');
  context.setTransform(1, 0, 0, 1, 0, 0);
  // Paper is white whatever the screen's theme: a drawing's black lines are drawn for it.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.setTransform(k, 0, 0, k, 0, 0);
  for (const item of sheet.items) {
    switch (item.op) {
      case 'save':
        context.save();
        break;
      case 'restore':
        context.restore();
        break;
      case 'clip':
        context.clip(new Path2D(item.d), item.evenOdd ? 'evenodd' : 'nonzero');
        break;
      case 'path': {
        const path = new Path2D(item.d);
        if (item.fill) {
          context.fillStyle = item.fill;
          context.fill(path, item.evenOdd ? 'evenodd' : 'nonzero');
        }
        if (item.stroke) {
          context.strokeStyle = item.stroke;
          context.lineWidth = Math.max(item.width ?? 0, HAIRLINE / k);
          context.lineCap = CAPS[item.cap ?? 0] ?? 'butt';
          context.lineJoin = JOINS[item.join ?? 0] ?? 'miter';
          context.setLineDash(item.dash ?? []);
          context.stroke(path);
        }
        break;
      }
      case 'text':
        context.save();
        context.translate(item.x, item.y);
        context.rotate(item.angle);
        context.fillStyle = item.fill;
        // The font's own outlines are not read: a plain face, at the size and place the sheet sets.
        context.font = `${item.size}px Helvetica, Arial, sans-serif`;
        context.fillText(item.text, 0, 0);
        context.restore();
        break;
      case 'image': {
        const [a, b, c, d, e, f] = item.matrix;
        context.save();
        context.transform(a, b, c, d, e, f);
        const image = images.get(item);
        if (image) context.drawImage(image, 0, 0, 1, 1);
        else {
          // Not read here: its place on the sheet, as a box.
          context.fillStyle = 'rgba(128,128,128,0.15)';
          context.fillRect(0, 0, 1, 1);
        }
        context.restore();
        break;
      }
      default:
        break;
    }
  }
}

/** What the sheet could not show, said in a sentence, or '' when it shows everything. */
export function sheetGaps(sheet) {
  const parts = [];
  if (sheet.notShown.images) parts.push(`${sheet.notShown.images} image${sheet.notShown.images === 1 ? '' : 's'} in a coding not read here (shown as a box)`);
  if (sheet.notShown.shadings) parts.push(`${sheet.notShown.shadings} shaded area${sheet.notShown.shadings === 1 ? '' : 's'}`);
  if (sheet.approximated.patterns) parts.push(`${sheet.approximated.patterns} hatched or patterned fill${sheet.approximated.patterns === 1 ? '' : 's'} (shown as a light tone)`);
  if (sheet.truncated) parts.push('the rest of a very large sheet (it stops at the platform’s limit)');
  return parts.length ? `Not drawn here: ${parts.join('; ')}. Text is drawn in a plain face.` : '';
}
