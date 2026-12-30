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

// スマホで拡大せずに読める縦長の紙面。高さは章の中身に合わせるので、
// 途中で切れたり、大きな余白ができたりしない。
const PAGE_W = 390;
const MARGIN = 22;
const CONTENT_W = PAGE_W - MARGIN * 2;
const INNER_W = CONTENT_W;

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
    const page = { ops: [], images: [], h: 600 };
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
        + ` /MediaBox [0 0 ${fmt(PAGE_W)} ${fmt(page.h)}]`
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
// 章の並び順。番号はこの順に振り直す。
const SECTION_ORDER = ['現在地', '波形', '響きの地図', '母音', 'レッスン'];

function sectionRank(items) {
  const h2 = items.find((i) => i.kind === 'h2');
  if (!h2) return -1; // 表紙(声のタイプと特徴)
  const n = SECTION_ORDER.findIndex((k) => h2.text.includes(k));
  return n < 0 ? SECTION_ORDER.length : n;
}

// 1ページ目=表紙+「今の声の現在地」、以降は1章1ページ
function arrangePages(cards) {
  const sorted = cards
    .map((items) => ({ items, rank: sectionRank(items) }))
    .sort((a, b) => a.rank - b.rank);
  const pages = [];
  let num = 0;
  sorted.forEach(({ items, rank }) => {
    const numbered = items.map((i) => {
      if (i.kind !== 'h2') return i;
      num += 1;
      return { ...i, num: String(num) };
    });
    if (rank === 0 && pages.length) pages[pages.length - 1].push(...numbered);
    else pages.push(numbered);
  });
  return pages;
}

function diagnosisHtmlToPdf(html) {
  const cards = parseDiagnosisHtml(html);
  if (!cards.length) throw new Error('診断結果の内容を読み取れませんでした');
  const pdf = new PdfBuilder();
  let page;
  let y; // ページ上端を0として下へ進む(マイナス方向)

  const text = (str, x, yy, size, color, bold) => {
    if (!str) return;
    page.ops.push(
      `BT /F1 ${fmt(size)} Tf ${rgbOp(color)}`
      + (bold ? ` ${rgbOp(color, true)} ${fmt(size * 0.035)} w 2 Tr` : ' 0 Tr')
      + ` 1 0 0 1 ${fmt(x)} ${fmt(yy)} Tm <${textHex(str)}> Tj ET`,
    );
  };
  const rect = (x, yy, w, h, fill, stroke, lineWidth) => {
    let op = 'q ';
    if (fill) op += `${rgbOp(fill)} `;
    if (stroke) op += `${rgbOp(stroke, true)} ${fmt(lineWidth || 1)} w `;
    op += `${fmt(x)} ${fmt(yy)} ${fmt(w)} ${fmt(h)} re ${fill && stroke ? 'B' : fill ? 'f' : 'S'} Q`;
    page.ops.push(op);
  };
  const ellipsePath = (cx, cy, rx, ry) => {
    const k = 0.5523;
    return `${fmt(cx + rx)} ${fmt(cy)} m `
      + `${fmt(cx + rx)} ${fmt(cy + k * ry)} ${fmt(cx + k * rx)} ${fmt(cy + ry)} ${fmt(cx)} ${fmt(cy + ry)} c `
      + `${fmt(cx - k * rx)} ${fmt(cy + ry)} ${fmt(cx - rx)} ${fmt(cy + k * ry)} ${fmt(cx - rx)} ${fmt(cy)} c `
      + `${fmt(cx - rx)} ${fmt(cy - k * ry)} ${fmt(cx - k * rx)} ${fmt(cy - ry)} ${fmt(cx)} ${fmt(cy - ry)} c `
      + `${fmt(cx + k * rx)} ${fmt(cy - ry)} ${fmt(cx + rx)} ${fmt(cy - k * ry)} ${fmt(cx + rx)} ${fmt(cy)} c`;
  };
  const para = (str, {
    size = 14, color = COLORS.text, bold = false, leading = 1.7,
    x = MARGIN, width = INNER_W, spaceAfter = 10,
  } = {}) => {
    const lineH = size * leading;
    wrapText(str, size, width).forEach((line) => {
      y -= lineH;
      text(line, x, y + (lineH - size) / 2 + size * 0.12, size, color, bold);
    });
    y -= spaceAfter;
  };

  const reading = (item) => {
    const lines = item.lines.filter((l) => l && l.trim());
    if (!lines.length) return;
    const top = y;
    const opIndex = page.ops.length;
    y -= 12;
    para('読み解き', { size: 14, bold: true, color: COLORS.green, x: MARGIN + 12, width: INNER_W - 24, spaceAfter: 4 });
    lines.forEach((line) => {
      text('・', MARGIN + 10, y - 17, 14, COLORS.green, true);
      para(line, { size: 14, leading: 1.65, x: MARGIN + 26, width: INNER_W - 36, spaceAfter: 6 });
    });
    y -= 6;
    page.ops.splice(opIndex, 0, `q ${rgbOp(COLORS.readingBg)} ${fmt(MARGIN)} ${fmt(y)} ${fmt(INNER_W)} ${fmt(top - y)} re f Q`);
    y -= 10;
  };

  const heading = (item) => {
    y -= 6;
    const size = 17;
    const x = MARGIN + (item.num ? 34 : 0);
    const lines = wrapText(item.text, size, INNER_W - (x - MARGIN));
    if (item.num) {
      page.ops.push(`q ${rgbOp(COLORS.red)} ${ellipsePath(MARGIN + 12, y - 13, 12, 12)} f Q`);
      text(item.num, MARGIN + 12 - textWidth(item.num, 14) / 2, y - 18, 14, '#ffffff', true);
    }
    lines.forEach((line) => {
      y -= 26;
      text(line, x, y + 7, size, COLORS.text, true);
    });
    y -= 6;
    rect(MARGIN, y, INNER_W, 2.5, COLORS.green, null);
    y -= 14;
  };

  const vowelMap = (item) => {
    const { viewBox, shapes } = parseSvg(item.svg);
    const [, , vbW, vbH] = viewBox;
    const scale = INNER_W / vbW;
    const top = y;
    y -= vbH * scale;
    const X = (vx) => MARGIN + vx * scale;
    const Y = (vy) => top - vy * scale;
    for (const s of shapes) {
      if (s.tag === 'rect') {
        rect(X(s.x), Y(s.y + s.h), s.w * scale, s.h * scale,
          s.fill && s.fill !== 'none' ? s.fill : null,
          s.stroke && s.stroke !== 'none' ? s.stroke : null, 1);
      } else if (s.tag === 'line') {
        page.ops.push(`q ${rgbOp(s.stroke, true)} ${fmt(s.width * scale)} w `
          + `${fmt(X(s.x1))} ${fmt(Y(s.y1))} m ${fmt(X(s.x2))} ${fmt(Y(s.y2))} l S Q`);
      } else if (s.tag === 'ellipse') {
        const path = ellipsePath(X(s.cx), Y(s.cy), s.rx * scale, s.ry * scale);
        const gs = pdf.alphaName(s.opacity === undefined ? 1 : s.opacity);
        page.ops.push(`q /${gs} gs ${rgbOp(s.fill || '#cccccc')} ${path} f Q`);
        if (s.stroke) page.ops.push(`q ${rgbOp(s.stroke, true)} 1 w [2 3] 0 d ${path} S Q`);
      } else if (s.tag === 'path') {
        const d = s.pts.map((p, i) => `${fmt(X(p.x))} ${fmt(Y(p.y))} ${i === 0 ? 'm' : 'l'}`).join(' ');
        let op = 'q ';
        if (s.fill && s.fill !== 'none') op += `${rgbOp(s.fill)} `;
        if (s.stroke && s.stroke !== 'none') op += `${rgbOp(s.stroke, true)} ${fmt(s.width * scale)} w `;
        op += `${d} h ${s.fill && s.stroke ? 'B' : s.fill ? 'f' : 'S'} Q`;
        page.ops.push(op);
      } else if (s.tag === 'text') {
        // スマホで読めるよう、地図の中の文字は小さくしすぎない
        const size = Math.max(s.size * scale, 11.5);
        const w = textWidth(s.text, size);
        let x = X(s.x);
        if (s.anchor === 'middle') x -= w / 2;
        else if (s.anchor === 'end') x -= w;
        x = Math.max(MARGIN, Math.min(x, MARGIN + INNER_W - w));
        text(s.text, x, Y(s.y), size, s.fill, s.bold);
      }
    }
    y -= 12;
  };

  arrangePages(cards).forEach((items) => {
    page = pdf.newPage();
    y = -MARGIN;
    items.forEach((item) => {
      if (item.kind === 'eyebrow') {
        para(item.text, { size: 13, color: COLORS.green, bold: true, spaceAfter: 2 });
      } else if (item.kind === 'h1') {
        para(item.text, { size: 24, bold: true, leading: 1.35, spaceAfter: 4 });
      } else if (item.kind === 'sub') {
        para(item.text, { size: 12, color: COLORS.muted, leading: 1.6, spaceAfter: 12 });
      } else if (item.kind === 'genre') {
        para(item.text, { size: 28, color: COLORS.green, bold: true, leading: 1.3, spaceAfter: 2 });
        if (item.small) para(item.small, { size: 13, color: '#555555', spaceAfter: 12 });
      } else if (item.kind === 'axis') {
        const labelW = 100;
        const wordW = 54;
        const barX = MARGIN + labelW;
        const barW = INNER_W - labelW - wordW;
        y -= 26;
        text(item.label, MARGIN, y + 8, 13, COLORS.text, false);
        rect(barX, y + 8, barW, 11, COLORS.barBg, null);
        const fillW = Math.max(0, Math.min(100, item.pct)) / 100 * barW;
        if (fillW > 0) rect(barX, y + 8, fillW, 11, COLORS.green, null);
        text(item.word, barX + barW + 8, y + 8, 13, COLORS.text, false);
      } else if (item.kind === 'h2') {
        heading(item);
      } else if (item.kind === 'img') {
        const size = jpegSize(item.jpeg);
        const h = INNER_W * size.height / size.width;
        y -= h;
        const name = pdf.addImage(page, item.jpeg);
        page.ops.push(`q ${fmt(INNER_W)} 0 0 ${fmt(h)} ${fmt(MARGIN)} ${fmt(y)} cm /${name} Do Q`);
        rect(MARGIN, y, INNER_W, h, null, '#d8ddd2', 1);
        y -= 12;
      } else if (item.kind === 'reading') {
        reading(item);
      } else if (item.kind === 'contour') {
        para(item.text, { size: 14, leading: 1.6 });
      } else if (item.kind === 'svg') {
        vowelMap(item);
      } else if (item.kind === 'note') {
        y -= 8;
        para(item.text, { size: 11, color: COLORS.note, spaceAfter: 0 });
      } else {
        para(item.text);
      }
    });
    page.h = -y + MARGIN;
    page.ops = [
      `q ${rgbOp('#ffffff')} 0 0 ${fmt(PAGE_W)} ${fmt(page.h)} re f Q`,
      `q 1 0 0 1 0 ${fmt(page.h)} cm`,
      ...page.ops,
      'Q',
    ];
  });

  return pdf.build('音声診断の結果');
}

export { diagnosisHtmlToPdf };
