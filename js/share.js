// js/share.js
//
// Turns a section's picks into a branded image people can post on X,
// WhatsApp or Instagram. The image is drawn on a canvas from the same data
// the page shows (not a screenshot), so it always looks the same whatever
// the screen size or theme.
//
// Tapping Share opens a preview first. That is deliberate: phones only allow
// the share menu straight after a tap, and drawing the image can take long
// enough that Safari no longer counts the original tap. The Share button in
// the preview is a fresh tap, so it always works.

const SITE = 'the-differential.netlify.app';

const WIDTH = 1080;
const MIN_HEIGHT = 1080; // square at least
const MAX_HEIGHT = 1350; // 4:5, the tallest X and Instagram show uncropped
const PAD = 72;
const FOOTER_HEIGHT = 128;

const COLOURS = {
  pitch: '#1f4535',
  text: '#f6f3ea',
  gold: '#e3c878',
  muted: 'rgba(246, 243, 234, 0.68)',
  card: 'rgba(246, 243, 234, 0.08)',
  line: 'rgba(246, 243, 234, 0.13)',
  note: {
    good: '#a8dcb9',
    risk: '#f2b3a3',
    neutral: 'rgba(246, 243, 234, 0.82)',
  },
};

// Pill colours, matching the tags on the site.
const PILLS = {
  Get: { bg: '#e3efe7', fg: '#2f6b47' },
  Monitor: { bg: '#efece2', fg: '#6b6a5f' },
  Avoid: { bg: '#f3e2de', fg: '#9c4a3a' },
  plain: { bg: 'rgba(246, 243, 234, 0.14)', fg: '#f6f3ea' },
};

const FONTS = {
  kicker: '600 30px Inter, sans-serif',
  title: '700 66px Sora, sans-serif',
  subtitle: '500 30px Inter, sans-serif',
  group: '600 32px Sora, sans-serif',
  groupRight: '600 26px Inter, sans-serif',
  name: '600 40px Sora, sans-serif',
  sub: '500 26px Inter, sans-serif',
  note: '500 29px Inter, sans-serif',
  pill: '600 25px Inter, sans-serif',
  footer: '600 28px Inter, sans-serif',
  footerRight: '500 24px Inter, sans-serif',
};

// ---------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------

async function loadFonts() {
  if (!document.fonts) return;
  try {
    await Promise.all([
      document.fonts.load(FONTS.title),
      document.fonts.load(FONTS.name),
      document.fonts.load(FONTS.subtitle),
      document.fonts.load(FONTS.kicker),
    ]);
  } catch {
    /* fall back to system fonts - the image still works */
  }
}

// Splits text into lines that fit maxWidth, ending with … if it runs over
// maxLines.
function wrapText(ctx, text, maxWidth, maxLines) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width <= maxWidth || !line) {
      line = test;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last && ctx.measureText(`${last}…`).width > maxWidth) {
      last = last.replace(/\s*\S+$/, '');
    }
    kept[maxLines - 1] = `${last}…`;
    return kept;
  }
  return lines;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Draws a pill with its right edge at `right`; returns its width.
function drawPill(ctx, text, right, centreY, style) {
  ctx.font = FONTS.pill;
  const w = ctx.measureText(text).width + 36;
  const h = 46;
  ctx.fillStyle = style.bg;
  roundRect(ctx, right - w, centreY - h / 2, w, h, 12);
  ctx.fill();
  ctx.fillStyle = style.fg;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, right - w + 18, centreY + 1);
  ctx.textBaseline = 'alphabetic';
  return w;
}

// Works out every block's height first, so the card can drop whatever
// doesn't fit before anything is drawn.
function layout(ctx, card) {
  const inner = WIDTH - PAD * 2;

  ctx.font = FONTS.subtitle;
  const subtitleLines = card.subtitle ? wrapText(ctx, card.subtitle, inner - 170, 2) : [];
  const headerHeight = PAD + 40 + 84 + subtitleLines.length * 42 + 38;

  const groups = card.groups.map((group) => ({
    heading: group.heading,
    headingRight: group.headingRight,
    headingHeight: group.heading ? 64 : 0,
    rows: group.rows.map((row) => {
      ctx.font = FONTS.note;
      const noteLines = row.note ? wrapText(ctx, row.note, inner - 56, row.noteLines || 2) : [];
      const height = 22 + 46 + (row.sub ? 38 : 0) + (noteLines.length ? 8 + noteLines.length * 38 : 0) + 18;
      return { ...row, noteLines, height };
    }),
  }));

  const rowGap = 12;
  const groupGap = 18;
  const contentHeight = () => groups.reduce((sum, g, i) =>
    sum + (i ? groupGap : 0) + g.headingHeight
      + g.rows.reduce((s, r, j) => s + (j ? rowGap : 0) + r.height, 0), 0);

  // Keep the image no taller than 4:5: drop whole groups first, then rows.
  const room = MAX_HEIGHT - headerHeight - FOOTER_HEIGHT - 24;
  while (contentHeight() > room) {
    const last = groups[groups.length - 1];
    if (groups.length > 1) groups.pop();
    else if (last.rows.length > 1) last.rows.pop();
    else break;
  }

  const height = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, headerHeight + contentHeight() + 24 + FOOTER_HEIGHT));
  return { subtitleLines, headerHeight, groups, rowGap, groupGap, height };
}

export async function renderCard(card) {
  await loadFonts();

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const plan = layout(ctx, card);
  canvas.width = WIDTH;
  canvas.height = plan.height;
  const inner = WIDTH - PAD * 2;

  // Background and the faint centre-circle markings, as on the site.
  ctx.fillStyle = COLOURS.pitch;
  ctx.fillRect(0, 0, WIDTH, plan.height);
  ctx.strokeStyle = COLOURS.line;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(WIDTH + 10, 110, 170, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = COLOURS.gold;
  ctx.beginPath();
  ctx.arc(WIDTH - 44, 110, 12, 0, Math.PI * 2);
  ctx.fill();

  // Header
  let y = PAD + 30;
  ctx.fillStyle = COLOURS.gold;
  ctx.font = FONTS.kicker;
  ctx.fillText(card.kicker, PAD, y);
  y += 84;
  ctx.fillStyle = COLOURS.text;
  ctx.font = FONTS.title;
  ctx.fillText(card.title, PAD, y);
  y += 10;
  ctx.fillStyle = COLOURS.muted;
  ctx.font = FONTS.subtitle;
  for (const line of plan.subtitleLines) {
    y += 42;
    ctx.fillText(line, PAD, y);
  }
  y = plan.headerHeight;

  // Groups and rows
  plan.groups.forEach((group, gi) => {
    if (gi) y += plan.groupGap;
    if (group.heading) {
      ctx.fillStyle = COLOURS.gold;
      ctx.font = FONTS.group;
      ctx.fillText(group.heading, PAD, y + 38);
      if (group.headingRight) {
        ctx.font = FONTS.groupRight;
        ctx.fillStyle = COLOURS.muted;
        ctx.textAlign = 'right';
        ctx.fillText(group.headingRight, WIDTH - PAD, y + 38);
        ctx.textAlign = 'left';
      }
      y += group.headingHeight;
    }

    group.rows.forEach((row, ri) => {
      if (ri) y += plan.rowGap;
      ctx.fillStyle = COLOURS.card;
      roundRect(ctx, PAD, y, inner, row.height, 22);
      ctx.fill();

      const left = PAD + 28;
      let ry = y + 22;
      const pillWidth = row.pill
        ? drawPill(ctx, row.pill, WIDTH - PAD - 26, ry + 23, PILLS[row.pillStyle] || PILLS.plain)
        : 0;

      ctx.fillStyle = COLOURS.text;
      ctx.font = FONTS.name;
      const nameLine = wrapText(ctx, row.name, inner - 56 - pillWidth - 20, 1)[0] || '';
      ctx.fillText(nameLine, left, ry + 38);
      ry += 46;

      if (row.sub) {
        ctx.fillStyle = COLOURS.muted;
        ctx.font = FONTS.sub;
        ctx.fillText(wrapText(ctx, row.sub, inner - 56, 1)[0] || '', left, ry + 30);
        ry += 38;
      }
      if (row.noteLines.length) {
        ry += 8;
        ctx.fillStyle = COLOURS.note[row.noteType] || COLOURS.note.neutral;
        ctx.font = FONTS.note;
        for (const line of row.noteLines) {
          ctx.fillText(line, left, ry + 29);
          ry += 38;
        }
      }
      y += row.height;
    });
  });

  // Footer: the site address, so every shared image leads back here.
  const footerTop = plan.height - FOOTER_HEIGHT;
  ctx.fillStyle = COLOURS.line;
  ctx.fillRect(PAD, footerTop + 20, inner, 2);
  ctx.fillStyle = COLOURS.text;
  ctx.font = FONTS.footer;
  ctx.fillText(SITE, PAD, footerTop + 76);
  ctx.fillStyle = COLOURS.muted;
  ctx.font = FONTS.footerRight;
  ctx.textAlign = 'right';
  ctx.fillText('Unofficial FPL analytics', WIDTH - PAD, footerTop + 76);
  ctx.textAlign = 'left';

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not create the image'))), 'image/png');
  });
}

// ---------------------------------------------------------------------
// Preview and sharing
// ---------------------------------------------------------------------

let overlay = null;
let lastFocus = null;

function closePreview() {
  if (!overlay) return;
  const img = overlay.querySelector('.share-preview-img');
  if (img && img.src) URL.revokeObjectURL(img.src);
  overlay.remove();
  overlay = null;
  document.removeEventListener('keydown', onKeydown);
  if (lastFocus) lastFocus.focus();
}

function onKeydown(event) {
  if (event.key === 'Escape') closePreview();
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The phone share menu is only offered on touch screens; on a computer it
// would open Windows' or macOS's share panel, where saving the image is
// what people actually want.
function canShareFile(file) {
  return window.matchMedia('(pointer: coarse)').matches
    && typeof navigator.canShare === 'function'
    && navigator.canShare({ files: [file] });
}

/**
 * Opens a preview of the card with Share (phones) and Save image buttons.
 * card: { kicker, title, subtitle?, groups: [{ heading?, headingRight?,
 *   rows: [{ name, sub?, pill?, pillStyle?, note?, noteType?, noteLines? }] }],
 *   filename }
 */
export async function openSharePreview(card, trigger) {
  closePreview();
  lastFocus = trigger || null;

  overlay = document.createElement('div');
  overlay.className = 'share-overlay';
  overlay.innerHTML = `
    <div class="share-dialog" role="dialog" aria-modal="true" aria-label="Share ${card.title} as an image">
      <button class="share-close" type="button" aria-label="Close">×</button>
      <div class="share-preview"><p class="loading-text">Making your image…</p></div>
      <div class="share-actions"></div>
    </div>
  `;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closePreview();
  });
  overlay.querySelector('.share-close').addEventListener('click', closePreview);
  overlay.querySelector('.share-close').focus();
  document.addEventListener('keydown', onKeydown);

  const thisOverlay = overlay;
  let blob;
  try {
    blob = await renderCard(card);
  } catch (err) {
    thisOverlay.querySelector('.share-preview').innerHTML = '<p class="empty-text">Sorry, the image couldn\'t be made on this browser.</p>';
    return;
  }
  if (overlay !== thisOverlay) return; // closed while drawing

  const img = document.createElement('img');
  img.className = 'share-preview-img';
  img.alt = `${card.title} image`;
  img.src = URL.createObjectURL(blob);
  const preview = overlay.querySelector('.share-preview');
  preview.innerHTML = '';
  preview.appendChild(img);

  const file = new File([blob], card.filename, { type: 'image/png' });
  const actions = overlay.querySelector('.share-actions');

  if (canShareFile(file)) {
    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'lookup-button';
    shareBtn.textContent = 'Share';
    shareBtn.addEventListener('click', async () => {
      try {
        await navigator.share({ files: [file], text: `${card.title} · https://${SITE}` });
        closePreview();
      } catch (err) {
        if (err.name !== 'AbortError') downloadBlob(blob, card.filename);
      }
    });
    actions.appendChild(shareBtn);
  }

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = actions.children.length ? 'share-secondary' : 'lookup-button';
  saveBtn.textContent = 'Save image';
  saveBtn.addEventListener('click', () => {
    downloadBlob(blob, card.filename);
    saveBtn.textContent = 'Saved';
  });
  actions.appendChild(saveBtn);
}
