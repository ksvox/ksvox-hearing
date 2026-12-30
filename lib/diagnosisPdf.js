// 音声診断結果(保存済みHTML)をサーバー側でPDFに変換する。
// 画面から大きなデータを送らないため(約16KB超のPOSTは前段で403になる)、
// PDF生成はすべてサーバー側で行う。外部ライブラリは使わず、
// 日本語フォントのサブセット(lib/diagnosisFont.js)を埋め込む。
// グラフ画像(波形・響きの地図)と母音の地図(SVG)もPDF内に入れる。
import zlib from 'zlib';
import {
  DIAGNOSIS_FONT_B64,
  DIAGNOSIS_FONT_CHAR_GID,
  DIAGNOSIS_FONT_WIDTHS,
} from './diagnosisFont.js';

const PAGE_W = 595.28; // A4
const PAGE_H = 841.89;
const MARGIN = 40;
const CONTENT_W = PAGE_W - MARGIN * 2;
const CARD_PAD = 18;
const INNER_W = CONTENT_W - CARD_PAD * 2;

const COLORS = {
  page: '#f7f5ef',
  card: '#ffffff',
  border: '#dddddd',
  text: '#222222',
  muted: '#666666',
  green: '#2e7d5b',
  red: '#c8553d',
  barBg: '#e8ece5',
  readingBg: '#f4f7f2',
  note: '#777777',
};

function hexRgb(hex) {
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(String(hex || '').trim());
  if (rgba) return [Number(rgba[1]) / 255, Number(rgba[2]) / 255, Number(rgba[3]) / 255];
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return [0.13, 0.13, 0.13];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
const fmt = (n) => {
  const s = Number(n).toFixed(2);
  return s.replace(/\.?0+$/, '') || '0';
};
const rgbOp = (hex, stroke) => hexRgb(hex).map(fmt).join(' ') + (stroke ? ' RG' : ' rg');

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}
function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ''))
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

// ---- フォント ----
const FALLBACK_GID = DIAGNOSIS_FONT_CHAR_GID['・'] || 0;
function gidOf(ch) {
  const g = DIAGNOSIS_FONT_CHAR_GID[ch];
  return g === undefined ? FALLBACK_GID : g;
}
function textWidth(text, size) {
  let w = 0;
  for (const ch of String(text)) w += (DIAGNOSIS_FONT_WIDTHS[gidOf(ch)] || 1000) / 1000;
  return w * size;
}
function textHex(text) {
  let hex = '';
  for (const ch of String(text)) hex += gidOf(ch).toString(16).padStart(4, '0');
  return hex;
}

// 日本語の折り返し。英数字の単語は途中で切らない。
const NO_LINE_START = '、。・：；？！）」』】〉》…ーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ';
function wrapText(text, size, maxWidth) {
  const lines = [];
  for (const paragraph of String(text).split('\n')) {
    if (!paragraph) { lines.push(''); continue; }
    const units = paragraph.match(/[A-Za-z0-9][A-Za-z0-9'’._%/-]*|\s+|./gsu) || [];
    let line = '';
    for (const unit of units) {
      if (line && textWidth(line + unit, size) > maxWidth
        && !(unit.length === 1 && NO_LINE_START.includes(unit))) {
        lines.push(line.replace(/\s+$/, ''));
        line = unit.replace(/^\s+/, '');
      } else {
        line += unit;
      }
      // 1単位だけで幅を超える場合(長い英単語)は文字単位で切る
      while (textWidth(line, size) > maxWidth && line.length > 1) {
        let cut = line.length - 1;
        while (cut > 1 && textWidth(line.slice(0, cut), size) > maxWidth) cut -= 1;
        // 行頭に来てはいけない文字は、前の行にくっつける
        if (cut < line.length && NO_LINE_START.includes(line[cut])) cut += 1;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    lines.push(line.replace(/\s+$/, ''));
  }
  return lines;
}

// ---- HTMLの読み取り ----
function balancedInner(html, fromIndex, tag) {
  const open = new RegExp(`<${tag}(\\s|>)`, 'gi');
  const close = new RegExp(`</${tag}>`, 'gi');
  let depth = 1;
  let pos = fromIndex;
  while (pos < html.length) {
    open.lastIndex = pos;
    close.lastIndex = pos;
    const o = open.exec(html);
    const c = close.exec(html);
    if (!c) return { inner: html.slice(fromIndex), end: html.length };
    if (o && o.index < c.index) {
      depth += 1;
      pos = o.index + o[0].length;
    } else {
      depth -= 1;
      if (depth === 0) return { inner: html.slice(fromIndex, c.index), end: c.index + c[0].length };
      pos = c.index + c[0].length;
    }
  }
  return { inner: html.slice(fromIndex), end: html.length };
}

function attr(tagText, name) {
  const m = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tagText)
    || new RegExp(`${name}\\s*=\\s*'([^']*)'`, 'i').exec(tagText);
  return m ? decodeEntities(m[1]) : '';
}

// 診断結果HTMLを、カードごとの部品列に分解する
function parseDiagnosisHtml(html) {
  const body = String(html || '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '');
  const cards = [];
  const cardRe = /<div[^>]*class="[^"]*gCard[^"]*"[^>]*>/gi;
  let m;
  const starts = [];
  while ((m = cardRe.exec(body)) !== null) starts.push({ index: m.index, end: cardRe.lastIndex });
  if (!starts.length) {
    // カード形式でない場合は、文字だけを1枚にまとめる
    const text = stripTags(body);
    return text ? [[{ kind: 'p', text }]] : [];
  }
  starts.forEach((s, i) => {
    const segEnd = i + 1 < starts.length ? starts[i + 1].index : body.length;
    const { inner } = balancedInner(body, s.end, 'div');
    cards.push(parseCard(inner.slice(0, Math.max(0, segEnd - s.end))));
  });
  // カード外の注記(gNote)は最後のカードへ
  const note = /<p[^>]*class="[^"]*gNote[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(body);
  if (note && cards.length) cards[cards.length - 1].push({ kind: 'note', text: stripTags(note[1]) });
  return cards.filter((c) => c.length);
}

function parseCard(html) {
  const items = [];
  let pos = 0;
  const patterns = [
    { kind: 'eyebrow', re: /<div[^>]*class="[^"]*gEyebrow[^"]*"[^>]*>/i, tag: 'div' },
    { kind: 'genre', re: /<div[^>]*class="[^"]*gGenre[^"]*"[^>]*>/i, tag: 'div' },
    { kind: 'axis', re: /<div[^>]*class="[^"]*gAxis[^"]*"[^>]*>/i, tag: 'div' },
    { kind: 'reading', re: /<div[^>]*class="[^"]*gReading[^"]*"[^>]*>/i, tag: 'div' },
    { kind: 'contour', re: /<div[^>]*class="[^"]*gContour[^"]*"[^>]*>/i, tag: 'div' },
    { kind: 'sub', re: /<div[^>]*class="[^"]*gSub[^"]*"[^>]*>/i, tag: 'div' },
    { kind: 'h1', re: /<h1[^>]*>/i, tag: 'h1' },
    { kind: 'h2', re: /<h2[^>]*>/i, tag: 'h2' },
    { kind: 'img', re: /<img[^>]*>/i, tag: null },
    { kind: 'svg', re: /<svg[^>]*>/i, tag: 'svg' },
    { kind: 'p', re: /<p[^>]*>/i, tag: 'p' },
  ];
  while (pos < html.length) {
    let best = null;
    for (const p of patterns) {
      const mm = p.re.exec(html.slice(pos));
      if (mm && (!best || pos + mm.index < best.index)) {
        best = { ...p, index: pos + mm.index, tagText: mm[0], contentStart: pos + mm.index + mm[0].length };
      }
    }
    if (!best) break;
    if (best.kind === 'img') {
      const src = attr(best.tagText, 'src');
      const data = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(src || '');
      if (data) items.push({ kind: 'img', jpeg: Buffer.from(data[1], 'base64') });
      pos = best.contentStart;
      continue;
    }
    const { inner, end } = balancedInner(html, best.contentStart, best.tag);
    pos = end;
    if (best.kind === 'genre') {
      const small = /<small[^>]*>([\s\S]*?)<\/small>/i.exec(inner);
      items.push({
        kind: 'genre',
        text: stripTags(inner.replace(/<small[\s\S]*?<\/small>/i, '')),
        small: small ? stripTags(small[1]) : '',
      });
    } else if (best.kind === 'axis') {
      const spans = [...inner.matchAll(/<span[^>]*>([\s\S]*?)<\/span>/gi)].map((x) => stripTags(x[1]));
      const width = /width:\s*([\d.]+)%/.exec(inner);
      if (spans.length) {
        items.push({ kind: 'axis', label: spans[0], word: spans[1] || '', pct: width ? Number(width[1]) : 0 });
      }
    } else if (best.kind === 'reading') {
      const lis = [...inner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((x) => stripTags(x[1]));
      items.push({ kind: 'reading', lines: lis.length ? lis : [stripTags(inner)] });
    } else if (best.kind === 'h2') {
      const num = /<span[^>]*class="[^"]*secNum[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(inner);
      items.push({
        kind: 'h2',
        num: num ? stripTags(num[1]) : '',
        text: stripTags(inner.replace(/<span[^>]*class="[^"]*secNum[^"]*"[^>]*>[\s\S]*?<\/span>/i, '')),
      });
    } else if (best.kind === 'svg') {
      items.push({ kind: 'svg', svg: best.tagText + inner + '</svg>' });
    } else {
      const text = stripTags(inner);
      if (text) items.push({ kind: best.kind, text });
    }
  }
  return items;
}

// ---- 母音の地図(SVG)の読み取り ----
function parseSvg(svg) {
  const vb = /viewBox="([\d.\s-]+)"/.exec(svg);
  const parts = vb ? vb[1].trim().split(/\s+/).map(Number) : [0, 0, 680, 560];
  const gradients = {};
  for (const g of svg.matchAll(/<radialGradient[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/radialGradient>/gi)) {
    const stop = /<stop[^>]*stop-color="([^"]+)"[^>]*stop-opacity="([\d.]+)"/i.exec(g[2])
      || /<stop[^>]*stop-opacity="([\d.]+)"[^>]*stop-color="([^"]+)"/i.exec(g[2]);
    if (stop) {
      const isColorFirst = stop[1].startsWith('#');
      gradients[g[1]] = {
        color: isColorFirst ? stop[1] : stop[2],
        opacity: Number(isColorFirst ? stop[2] : stop[1]),
      };
    }
  }
  const shapes = [];
  const svgBody = svg.replace(/<defs>[\s\S]*?<\/defs>/gi, '');
  const tagRe = /<(rect|line|ellipse|path|text)\b([^>]*?)\/?>/gi;
  let m;
  while ((m = tagRe.exec(svgBody)) !== null) {
    const [, tag, attrs] = m;
    let textInner = '';
    if (tag === 'text') {
      const close = svgBody.indexOf('</text>', tagRe.lastIndex);
      textInner = close >= 0 ? svgBody.slice(tagRe.lastIndex, close) : '';
      if (close >= 0) tagRe.lastIndex = close + 7;
    }
    const a = (name) => attr(`<x ${attrs}>`, name);
    if (tag === 'text') {
      const text = stripTags(textInner || '');
      if (text) {
        shapes.push({
          tag, x: Number(a('x')), y: Number(a('y')), text,
          size: Number(a('font-size')) || 14, fill: a('fill') || '#222222',
          anchor: a('text-anchor'), bold: Number(a('font-weight')) >= 700,
        });
      }
    } else if (tag === 'rect') {
      shapes.push({
        tag, x: Number(a('x')), y: Number(a('y')),
        w: Number(a('width')), h: Number(a('height')),
        fill: a('fill'), stroke: a('stroke'),
      });
    } else if (tag === 'line') {
      shapes.push({
        tag, x1: Number(a('x1')), y1: Number(a('y1')),
        x2: Number(a('x2')), y2: Number(a('y2')),
        stroke: a('stroke') || '#173f35', width: Number(a('stroke-width')) || 1,
      });
    } else if (tag === 'ellipse') {
      const fill = a('fill') || '';
      const grad = /url\(#([^)]+)\)/.exec(fill);
      const g = grad ? gradients[grad[1]] : null;
      shapes.push({
        tag, cx: Number(a('cx')), cy: Number(a('cy')),
        rx: Number(a('rx')), ry: Number(a('ry')),
        fill: g ? g.color : fill,
        opacity: g ? Math.min(0.45, g.opacity * 0.55) : 1,
        stroke: a('stroke'),
      });
    } else if (tag === 'path') {
      const d = a('d') || '';
      const pts = [...d.matchAll(/([ML])\s*([\d.-]+)[ ,]([\d.-]+)/g)]
        .map((x) => ({ cmd: x[1], x: Number(x[2]), y: Number(x[3]) }));
      if (pts.length) {
        shapes.push({ tag, pts, fill: a('fill'), stroke: a('stroke'), width: Number(a('stroke-width')) || 1 });
      }
    }
  }
  return { viewBox: parts, shapes };
}

function jpegSize(buf) {
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) { i += 1; continue; }
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return { width: 900, height: 420 };
}

// ---- PDF組み立て ----
class PdfBuilder {
  constructor() {
    this.pages = []; // {ops:[], images:[]}
    this.images = [];
    this.alphas = new Map();
  }

  newPage() {
    const page = { ops: [], images: [] };
    page.ops.push(`${rgbOp(COLORS.page)} 0 0 ${fmt(PAGE_W)} ${fmt(PAGE_H)} re f`);
    this.pages.push(page);
    return page;
  }

  alphaName(opacity) {
    const key = Math.round(opacity * 100) / 100;
    if (!this.alphas.has(key)) this.alphas.set(key, `GS${this.alphas.size + 1}`);
    return this.alphas.get(key);
  }

  addImage(page, jpeg) {
    const name = `Im${this.images.length + 1}`;
    const size = jpegSize(jpeg);
    this.images.push({ name, jpeg, ...size });
    page.images.push(name);
    return name;
  }

  build(title) {
    const objects = []; // Buffer or string, index+1 = object number
    const add = (content) => { objects.push(content); return objects.length; };
    const streamObj = (dict, data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
      return Buffer.concat([
        Buffer.from(`<< ${dict} /Length ${buf.length} >>\nstream\n`, 'utf8'),
        buf,
        Buffer.from('\nendstream', 'utf8'),
      ]);
    };

    // 予約: 1=Catalog 2=Pages 3=Type0 4=CIDFont 5=FontDescriptor 6=FontFile 7=ToUnicode
    for (let i = 0; i < 7; i += 1) objects.push('');
    const font = Buffer.from(DIAGNOSIS_FONT_B64, 'base64');
    objects[5] = streamObj('/Subtype /OpenType', font);
    const widths = [];
    DIAGNOSIS_FONT_WIDTHS.forEach((w, gid) => { widths.push(`${gid} [${w}]`); });
    const toUnicodeEntries = Object.entries(DIAGNOSIS_FONT_CHAR_GID)
      .map(([ch, gid]) => `<${gid.toString(16).padStart(4, '0')}> <${ch.codePointAt(0).toString(16).padStart(4, '0')}>`);
    const chunks = [];
    for (let i = 0; i < toUnicodeEntries.length; i += 100) {
      const part = toUnicodeEntries.slice(i, i + 100);
      chunks.push(`${part.length} beginbfchar\n${part.join('\n')}\nendbfchar`);
    }
    const toUnicode = [
      '/CIDInit /ProcSet findresource begin',
      '12 dict begin',
      'begincmap',
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
      '/CMapName /Adobe-Identity-UCS def',
      '/CMapType 2 def',
      '1 begincodespacerange',
      '<0000> <FFFF>',
      'endcodespacerange',
      ...chunks,
      'endcmap',
      'CMapName currentdict /CMap defineresource pop',
      'end',
      'end',
    ].join('\n');
    objects[6] = streamObj('/Filter /FlateDecode', zlib.deflateSync(Buffer.from(toUnicode, 'utf8')));
    objects[4] = '<< /Type /FontDescriptor /FontName /NotoSansCJKjp-Regular /Flags 4'
      + ' /FontBBox [-1000 -1000 2000 2000] /Ascent 880 /Descent -120 /CapHeight 700'
      + ' /StemV 80 /ItalicAngle 0 /FontFile3 6 0 R >>';
    objects[3] = '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /NotoSansCJKjp-Regular'
      + ' /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>'
      + ` /FontDescriptor 5 0 R /DW 1000 /W [${widths.join(' ')}] >>`;
    objects[2] = '<< /Type /Font /Subtype /Type0 /BaseFont /NotoSansCJKjp-Regular'
      + ' /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 7 0 R >>';

    const alphaObjs = new Map();
    for (const [opacity, name] of this.alphas) {
      alphaObjs.set(name, add(`<< /Type /ExtGState /ca ${fmt(opacity)} /CA ${fmt(opacity)} >>`));
    }
    const imageObjs = new Map();
    for (const img of this.images) {
      imageObjs.set(img.name, add(streamObj(
        `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height}`
        + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode',
        img.jpeg,
      )));
    }

    const pageObjNums = [];
    for (const page of this.pages) {
      const content = zlib.deflateSync(Buffer.from(page.ops.join('\n'), 'utf8'));
      const contentNum = add(streamObj('/Filter /FlateDecode', content));
      const xobjects = page.images.map((n) => `/${n} ${imageObjs.get(n)} 0 R`).join(' ');
      const gstates = [...alphaObjs.entries()].map(([n, num]) => `/${n} ${num} 0 R`).join(' ');
      const pageNum = add('<< /Type /Page /Parent 2 0 R'
        + ` /MediaBox [0 0 ${fmt(PAGE_W)} ${fmt(PAGE_H)}]`
        + ' /Resources << /Font << /F1 3 0 R >>'
        + (xobjects ? ` /XObject << ${xobjects} >>` : '')
        + (gstates ? ` /ExtGState << ${gstates} >>` : '')
        + ` >> /Contents ${contentNum} 0 R >>`);
      pageObjNums.push(pageNum);
    }

    const infoNum = add(`<< /Title <${Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(title || '音声診断の結果', 'utf16le').swap16()]).toString('hex').toUpperCase()}>`
      + ' /Producer (K\'s VOX) >>');
    objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`;
    objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';

    const parts = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
    const offsets = [0];
    let length = parts[0].length;
    objects.forEach((obj, i) => {
      offsets.push(length);
      const head = Buffer.from(`${i + 1} 0 obj\n`, 'utf8');
      const body = Buffer.isBuffer(obj) ? obj : Buffer.from(obj, 'utf8');
      const tail = Buffer.from('\nendobj\n', 'utf8');
      parts.push(head, body, tail);
      length += head.length + body.length + tail.length;
    });
    const xrefPos = length;
    let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i += 1) {
      xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoNum} 0 R >>\n`
      + `startxref\n${xrefPos}\n%%EOF\n`;
    parts.push(Buffer.from(xref, 'utf8'));
    return Buffer.concat(parts);
  }
}

// ---- 配置 ----
function diagnosisHtmlToPdf(html) {
  const cards = parseDiagnosisHtml(html);
  if (!cards.length) throw new Error('診断結果の内容を読み取れませんでした');
  const pdf = new PdfBuilder();
  let page = pdf.newPage();
  let y = PAGE_H - MARGIN; // 上端からの現在位置(PDF座標)
  const bottom = MARGIN;

  const ensure = (height) => {
    if (y - height < bottom) {
      page = pdf.newPage();
      y = PAGE_H - MARGIN;
      return true;
    }
    return false;
  };
  const text = (str, x, yy, size, color, bold) => {
    if (!str) return;
    page.ops.push(
      `BT /F1 ${fmt(size)} Tf ${rgbOp(color)}`
      + (bold ? ` ${rgbOp(color, true)} ${fmt(size * 0.035)} w 2 Tr` : ' 0 Tr')
      + ` 1 0 0 1 ${fmt(x)} ${fmt(yy)} Tm <${textHex(str)}> Tj ET`,
    );
  };
  const rect = (x, yy, w, h, fill, stroke, lineWidth) => {
    let op = '';
    if (fill) op += `${rgbOp(fill)} `;
    if (stroke) op += `${rgbOp(stroke, true)} ${fmt(lineWidth || 1)} w `;
    op += `${fmt(x)} ${fmt(yy)} ${fmt(w)} ${fmt(h)} re ${fill && stroke ? 'B' : fill ? 'f' : 'S'}`;
    page.ops.push(op);
  };
  const circle = (cx, cy, r, fill) => {
    const k = 0.5523 * r;
    page.ops.push(
      `${rgbOp(fill)} ${fmt(cx + r)} ${fmt(cy)} m `
      + `${fmt(cx + r)} ${fmt(cy + k)} ${fmt(cx + k)} ${fmt(cy + r)} ${fmt(cx)} ${fmt(cy + r)} c `
      + `${fmt(cx - k)} ${fmt(cy + r)} ${fmt(cx - r)} ${fmt(cy + k)} ${fmt(cx - r)} ${fmt(cy)} c `
      + `${fmt(cx - r)} ${fmt(cy - k)} ${fmt(cx - k)} ${fmt(cy - r)} ${fmt(cx)} ${fmt(cy - r)} c `
      + `${fmt(cx + k)} ${fmt(cy - r)} ${fmt(cx + r)} ${fmt(cy - k)} ${fmt(cx + r)} ${fmt(cy)} c f`,
    );
  };

  // 段落(折り返し)。戻り値は消費した高さ
  const paragraph = (str, { size = 11.5, color = COLORS.text, bold = false, leading = 1.75, x = MARGIN + CARD_PAD, width = INNER_W, spaceAfter = 8 } = {}) => {
    const lines = wrapText(str, size, width);
    const lineH = size * leading;
    lines.forEach((line, i) => {
      if (i > 0 || y - lineH < bottom) ensure(lineH);
      y -= lineH;
      text(line, x, y + (lineH - size) / 2, size, color, bold);
    });
    y -= spaceAfter;
    return lines.length * lineH + spaceAfter;
  };

  cards.forEach((items, cardIndex) => {
    // カード背景は、配置後にページごとに差し込むため位置を記録する
    let cardPage = page;
    let cardTop = y;
    let cardOpIndex = page.ops.length;
    const closeCardSegment = (segmentBottom) => {
      const h = cardTop - segmentBottom;
      // 中身がまだ無い区間(見出しが次ページへ送られた等)は枠を描かない
      if (h > 4 && cardPage.ops.length > cardOpIndex) {
        cardPage.ops.splice(cardOpIndex, 0,
          `${rgbOp(COLORS.card)} ${rgbOp(COLORS.border, true)} 1 w `
          + `${fmt(MARGIN)} ${fmt(segmentBottom)} ${fmt(CONTENT_W)} ${fmt(h)} re B`);
      }
    };
    const origEnsure = ensure;
    // ページが替わったらカード背景を閉じて新しいページで開き直す
    const ensureInCard = (height) => {
      if (y - height < bottom) {
        closeCardSegment(bottom - 6);
        page = pdf.newPage();
        y = PAGE_H - MARGIN;
        cardPage = page;
        cardTop = y;
        cardOpIndex = page.ops.length;
        y -= CARD_PAD;
        return true;
      }
      return false;
    };
    // paragraph内のensureをカード用に差し替えるため、yの監視は各描画側で行う
    void origEnsure;

    if (cardIndex > 0) {
      if (y - 90 < bottom) {
        page = pdf.newPage();
        y = PAGE_H - MARGIN;
        cardPage = page;
        cardTop = y;
        cardOpIndex = page.ops.length;
      } else {
        y -= 14;
        cardTop = y;
        cardPage = page;
        cardOpIndex = page.ops.length;
      }
    }
    y -= CARD_PAD;

    const para = (str, opts = {}) => {
      const size = opts.size || 11.5;
      const leading = opts.leading || 1.75;
      const lines = wrapText(str, size, opts.width || INNER_W);
      const lineH = size * leading;
      lines.forEach((line) => {
        ensureInCard(lineH);
        y -= lineH;
        text(line, opts.x || MARGIN + CARD_PAD, y + (lineH - size) / 2,
          size, opts.color || COLORS.text, opts.bold);
      });
      y -= opts.spaceAfter === undefined ? 8 : opts.spaceAfter;
    };
    void paragraph;

    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
      const item = items[itemIndex];
      if (item.kind === 'eyebrow') {
        para(item.text, { size: 11, color: COLORS.green, bold: true, spaceAfter: 2 });
      } else if (item.kind === 'h1') {
        para(item.text, { size: 24, bold: true, leading: 1.3, spaceAfter: 4 });
      } else if (item.kind === 'sub') {
        para(item.text, { size: 11, color: COLORS.muted, leading: 1.6, spaceAfter: 10 });
      } else if (item.kind === 'genre') {
        para(item.text, { size: 30, color: COLORS.green, bold: true, leading: 1.25, spaceAfter: 2 });
        if (item.small) para(item.small, { size: 12, color: '#555555', spaceAfter: 10 });
      } else if (item.kind === 'axis') {
        ensureInCard(24);
        const labelW = 92;
        const wordW = 64;
        const barX = MARGIN + CARD_PAD + labelW;
        const barW = INNER_W - labelW - wordW;
        y -= 22;
        text(item.label, MARGIN + CARD_PAD, y + 4, 11.5, COLORS.text, false);
        rect(barX, y + 3, barW, 11, COLORS.barBg, null);
        const fillW = Math.max(0, Math.min(100, item.pct)) / 100 * barW;
        if (fillW > 0) rect(barX, y + 3, fillW, 11, COLORS.green, null);
        text(item.word, barX + barW + 10, y + 4, 11.5, COLORS.text, false);
      } else if (item.kind === 'h2') {
        // 見出しだけがページ末に残らないよう、次の図表まで含めて場所を確保する
        const next = items[itemIndex + 1];
        let need = 90;
        if (next && next.kind === 'img') {
          const sz = jpegSize(next.jpeg);
          need = 60 + INNER_W * sz.height / sz.width;
        } else if (next && next.kind === 'svg') {
          need = 60 + INNER_W * 560 / 680;
        } else if (next && next.kind === 'contour') {
          need = 60 + INNER_W * 560 / 680;
        }
        ensureInCard(Math.min(need, PAGE_H - MARGIN * 2 - CARD_PAD * 2));
        y -= 10;
        const titleY = y - 24;
        if (item.num) {
          circle(MARGIN + CARD_PAD + 13, titleY + 8, 13, COLORS.red);
          const numW = textWidth(item.num, 14);
          text(item.num, MARGIN + CARD_PAD + 13 - numW / 2, titleY + 3, 14, '#ffffff', true);
        }
        text(item.text, MARGIN + CARD_PAD + (item.num ? 36 : 0), titleY, 17, COLORS.text, true);
        y = titleY - 10;
        rect(MARGIN + CARD_PAD, y, INNER_W, 3, COLORS.green, null);
        y -= 12;
      } else if (item.kind === 'img') {
        const size = jpegSize(item.jpeg);
        const w = INNER_W;
        const h = w * size.height / size.width;
        ensureInCard(h + 10);
        y -= h;
        const name = pdf.addImage(page, item.jpeg);
        page.ops.push(`q ${fmt(w)} 0 0 ${fmt(h)} ${fmt(MARGIN + CARD_PAD)} ${fmt(y)} cm /${name} Do Q`);
        rect(MARGIN + CARD_PAD, y, w, h, null, '#d8ddd2', 1);
        y -= 10;
      } else if (item.kind === 'reading') {
        // 読み解き枠。行ごとに描き、枠はページごとに閉じる
        let boxPage = page;
        let boxTop = y;
        let boxOpIndex = page.ops.length;
        const closeBox = (boxBottom) => {
          const h = boxTop - boxBottom;
          if (h > 4) {
            boxPage.ops.splice(boxOpIndex, 0,
              `${rgbOp(COLORS.readingBg)} ${fmt(MARGIN + CARD_PAD)} ${fmt(boxBottom)} `
              + `${fmt(INNER_W)} ${fmt(h)} re f`);
          }
        };
        y -= 8;
        para('読み解き', { size: 11.5, bold: true, x: MARGIN + CARD_PAD + 14, width: INNER_W - 28, spaceAfter: 2 });
        for (const line of item.lines) {
          const lines = wrapText(line, 11.5, INNER_W - 28 - 16);
          lines.forEach((ln, li) => {
            if (y - 20 < bottom) {
              closeBox(bottom - 2);
              ensureInCard(20);
              boxPage = page;
              boxTop = y + CARD_PAD;
              boxOpIndex = page.ops.length;
            }
            y -= 20;
            if (li === 0) text('・', MARGIN + CARD_PAD + 14, y + 4, 11.5, COLORS.text, false);
            text(ln, MARGIN + CARD_PAD + 30, y + 4, 11.5, COLORS.text, false);
          });
        }
        y -= 10;
        closeBox(y);
        y -= 6;
      } else if (item.kind === 'contour') {
        para(item.text, { size: 13.5, leading: 1.6, spaceAfter: 6 });
      } else if (item.kind === 'svg') {
        const { viewBox, shapes } = parseSvg(item.svg);
        const [, , vbW, vbH] = viewBox;
        const scale = INNER_W / vbW;
        const h = vbH * scale;
        ensureInCard(h + 8);
        const top = y;
        y -= h;
        const X = (vx) => MARGIN + CARD_PAD + vx * scale;
        const Y = (vy) => top - vy * scale;
        for (const s of shapes) {
          if (s.tag === 'rect') {
            rect(X(s.x), Y(s.y + s.h), s.w * scale, s.h * scale,
              s.fill && s.fill !== 'none' ? s.fill : null,
              s.stroke && s.stroke !== 'none' ? s.stroke : null, 1);
          } else if (s.tag === 'line') {
            page.ops.push(`${rgbOp(s.stroke, true)} ${fmt(s.width * scale)} w `
              + `${fmt(X(s.x1))} ${fmt(Y(s.y1))} m ${fmt(X(s.x2))} ${fmt(Y(s.y2))} l S`);
          } else if (s.tag === 'ellipse') {
            const cx = X(s.cx); const cy = Y(s.cy);
            const rx = s.rx * scale; const ry = s.ry * scale;
            const k = 0.5523;
            const path = `${fmt(cx + rx)} ${fmt(cy)} m `
              + `${fmt(cx + rx)} ${fmt(cy + k * ry)} ${fmt(cx + k * rx)} ${fmt(cy + ry)} ${fmt(cx)} ${fmt(cy + ry)} c `
              + `${fmt(cx - k * rx)} ${fmt(cy + ry)} ${fmt(cx - rx)} ${fmt(cy + k * ry)} ${fmt(cx - rx)} ${fmt(cy)} c `
              + `${fmt(cx - rx)} ${fmt(cy - k * ry)} ${fmt(cx - k * rx)} ${fmt(cy - ry)} ${fmt(cx)} ${fmt(cy - ry)} c `
              + `${fmt(cx + k * rx)} ${fmt(cy - ry)} ${fmt(cx + rx)} ${fmt(cy - k * ry)} ${fmt(cx + rx)} ${fmt(cy)} c`;
            const gs = pdf.alphaName(s.opacity === undefined ? 1 : s.opacity);
            page.ops.push(`q /${gs} gs ${rgbOp(s.fill || '#cccccc')} ${path} f Q`);
            if (s.stroke) {
              page.ops.push(`q ${rgbOp(s.stroke, true)} 1 w [2 3] 0 d ${path} S Q`);
            }
          } else if (s.tag === 'path') {
            const d = s.pts.map((p, i) => `${fmt(X(p.x))} ${fmt(Y(p.y))} ${i === 0 ? 'm' : 'l'}`).join(' ');
            let op = 'q ';
            if (s.fill && s.fill !== 'none') op += `${rgbOp(s.fill)} `;
            if (s.stroke && s.stroke !== 'none') op += `${rgbOp(s.stroke, true)} ${fmt(s.width * scale)} w `;
            op += `${d} h ${s.fill && s.stroke ? 'B' : s.fill ? 'f' : 'S'} Q`;
            page.ops.push(op);
          } else if (s.tag === 'text') {
            const size = s.size * scale;
            let x = X(s.x);
            if (s.anchor === 'middle') x -= textWidth(s.text, size) / 2;
            else if (s.anchor === 'end') x -= textWidth(s.text, size);
            text(s.text, x, Y(s.y), size, s.fill, s.bold);
          }
        }
        y -= 8;
      } else if (item.kind === 'note') {
        para(item.text, { size: 9.5, color: COLORS.note, spaceAfter: 0 });
      } else {
        para(item.text, {});
      }
    }
    y -= CARD_PAD - 6;
    closeCardSegment(y);
    y -= 6;
  });

  return pdf.build('音声診断の結果');
}

export { diagnosisHtmlToPdf };
