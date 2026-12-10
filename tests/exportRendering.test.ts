import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { buildStandaloneHtml } from '../src/lib/export/htmlExporter';
import { buildPrintableHtml } from '../src/lib/export/pdfExporter';
import { exportMarkdownToDocx } from '../src/lib/export/docxExporter';
import { buildRichTextHtml } from '../src/lib/export/richText';
import { exportMarkdownToXmd } from '../src/lib/export/xmdExporter';
import { importXmd } from '../src/lib/xmd';
import {
  decodeImageDataUrl,
  fitDimensionsToBox,
  probeImageDimensions,
  sanitizeDataImageUrl,
  sanitizeSvgMarkup,
} from '../src/lib/export/exportMedia';
import { prepareSvgForInlineExport } from '../src/lib/export/exportMermaid';
import { convertLatexToDocxMath, renderMathToMathMl } from '../src/lib/export/exportMath';

/** Minimal valid 1x1 PNG (67 bytes) */
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_BASE64), (c) => c.charCodeAt(0));

/** Builds a synthetic PNG header with arbitrary width/height for dimension probing. */
function makePngHeaderBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(TINY_PNG_BYTES.length);
  bytes.set(TINY_PNG_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

describe('Export Media Utilities (exportMedia.ts)', () => {
  it('probes PNG dimensions from raw binary bytes and scales proportionally within bounds', () => {
    const png1440 = makePngHeaderBytes(1440, 1520);
    expect(probeImageDimensions(png1440, 'image/png')).toEqual({ width: 1440, height: 1520 });

    const fitted = fitDimensionsToBox(1440, 1520, 560, 680);
    expect(fitted.width).toBeLessThanOrEqual(560);
    expect(fitted.height).toBeLessThanOrEqual(680);
    expect(fitted).toEqual({ width: 560, height: 591 });

    // Small images must never be upscaled
    expect(fitDimensionsToBox(120, 80, 560, 680)).toEqual({ width: 120, height: 80 });
  });

  it('validates safe raster/SVG data URLs while rejecting malicious data URLs and scripts', () => {
    expect(sanitizeDataImageUrl(TINY_PNG_DATA_URL)).toBe(TINY_PNG_DATA_URL);
    expect(sanitizeDataImageUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeDataImageUrl('data:text/javascript;base64,YWxlcnQoMSk=')).toBeNull();

    const dirtySvg =
      '<svg viewBox="0 0 100 50" onload="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)"><rect width="100" height="50"/></a></svg>';
    const cleanSvg = sanitizeSvgMarkup(dirtySvg);
    expect(cleanSvg).toContain('<rect');
    expect(cleanSvg).not.toContain('<script');
    expect(cleanSvg).not.toContain('onload=');
    expect(cleanSvg).not.toContain('javascript:');

    const svgDataUrl = `data:image/svg+xml;base64,${btoa(dirtySvg)}`;
    const sanitizedUrl = sanitizeDataImageUrl(svgDataUrl);
    expect(sanitizedUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    const decoded = decodeImageDataUrl(sanitizedUrl!);
    const decodedText = new TextDecoder().decode(decoded!.bytes);
    expect(decodedText).not.toContain('<script');
    expect(decodedText).not.toContain('onload=');
    expect(decodedText).toContain('<rect');
  });
});

describe('HTML & PDF Export Rendering (images, Mermaid, MathML, CJK emphasis, tables)', () => {
  it('preserves XMD data:image URLs and HTML <img> tags while stripping unsafe data: URLs', async () => {
    const md = [
      '# 效果图测试',
      '',
      `![列表页实现基准图](${TINY_PNG_DATA_URL})`,
      '',
      `<img src="${TINY_PNG_DATA_URL}" alt="HTML图" width="300" onerror="alert(1)">`,
      '',
      '![恶意载荷](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    ].join('\n');

    const html = await buildPrintableHtml(md, '图片测试');
    expect(html).toContain(`src="${TINY_PNG_DATA_URL}"`);
    expect(html).toContain('alt="列表页实现基准图"');
    expect(html).toContain('alt="HTML图"');
    expect(html).toContain('width="300"');
    expect(html).not.toContain('onerror=');
    expect(html).not.toContain('data:text/html');
  });

  it('renders Mermaid diagrams as sanitized inline SVG figures and falls back gracefully on null', async () => {
    const md = [
      '## 架构图',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[入口] --> B[后端]',
      '```',
      '',
      '```mermaid',
      'invalid syntax %%%%',
      '```',
    ].join('\n');

    const html = await buildStandaloneHtml(md, '流程图测试', {
      renderMermaid: async (code) => {
        if (code.includes('invalid')) return null;
        return prepareSvgForInlineExport(
          '<svg viewBox="0 0 320 120"><script>alert(1)</script><rect width="100" height="40"/><text>入口</text></svg>'
        );
      },
    });

    expect(html).toContain('<figure class="export-mermaid">');
    expect(html).toContain('<svg ');
    expect(html).toContain('入口');
    expect(html).not.toContain('<script>alert(1)</script>');
    // The failed second diagram falls back to a literal code block without aborting export
    expect(html).toContain('invalid syntax %%%%');
  });

  it('renders inline math, display math, and fenced ```math blocks as standard MathML', async () => {
    const md = [
      '行内公式 $E = mc^2$ 与正文衔接。',
      '',
      '$$',
      'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
      '$$',
      '',
      '```math',
      '\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}',
      '```',
    ].join('\n');

    const html = await buildStandaloneHtml(md, '公式测试');
    expect(html).toContain('class="export-math-inline"');
    expect(html).toContain('class="export-math-display"');
    expect(html).toContain('<math ');
    expect(html).toContain('<mfrac>');
    expect(html).toContain('<msqrt>');
    expect(renderMathToMathMl('a^2 + b^2 = c^2', false)).toContain('<math');
  });

  it('handles CJK punctuation adjacent to bold/italic markers and print-safe table rules', async () => {
    const md = '确定采用 **「独立移动 H5」** 架构，工作内容含**“试验”**。\n\n| 序号 | 说明 |\n| --- | --- |\n| 1 | 详细内容 |';
    const html = await buildStandaloneHtml(md, '中文加粗与表格');

    expect(html).toContain('<strong>「独立移动 H5」</strong>');
    expect(html).toContain('<strong>“试验”</strong>');
    expect(html).not.toContain('**「');
    expect(html).toContain('display: table-header-group;');
    expect(html).toContain('break-inside: avoid;');
  });

  it('renders rich text with preserved data images, MathML, CJK emphasis, and Mermaid', async () => {
    const md = [
      '采用 **「新架构」** 与 $a^2+b^2=c^2$。',
      '',
      `![原型](${TINY_PNG_DATA_URL})`,
      '',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
    ].join('\n');

    const rich = await buildRichTextHtml(md, 'zh-CN', {
      renderMermaid: async () =>
        prepareSvgForInlineExport('<svg viewBox="0 0 200 80"><rect width="200" height="80"/></svg>'),
    });

    expect(rich).toContain('<strong>「新架构」</strong>');
    expect(rich).toContain(`src="${TINY_PNG_DATA_URL}"`);
    expect(rich).toContain('<math ');
    expect(rich).toContain('<svg ');
  });
});

describe('Word .docx Export Rendering (embedded images, Mermaid, Math OMML, Callouts, Code, Tables)', () => {
  it('embeds data: images, reference images, HTML <img>, and Mermaid PNGs into word/media instead of raw Base64 text', async () => {
    const md = [
      '# 技术设计文档',
      '',
      `![列表页实现基准图](${TINY_PNG_DATA_URL})`,
      '',
      '![引用图][arch]',
      '',
      `<img src="${TINY_PNG_DATA_URL}" alt="内嵌HTML图" width="240" />`,
      '',
      '```mermaid',
      'flowchart LR',
      '  A[前端] --> B[后端]',
      '```',
      '',
      `[arch]: ${TINY_PNG_DATA_URL}`,
    ].join('\n');

    const bytes = await exportMarkdownToDocx(md, '技术设计文档', 'zh-CN', undefined, {
      renderMermaid: async () => ({
        svg: '<svg viewBox="0 0 400 200"><rect width="400" height="200"/></svg>',
        width: 400,
        height: 200,
      }),
      rasterizeMermaid: async () => ({
        bytes: makePngHeaderBytes(800, 400),
        width: 400,
        height: 200,
      }),
    });

    const zip = await JSZip.loadAsync(bytes);
    const docXml = await zip.file('word/document.xml')!.async('string');
    const mediaFiles = Object.keys(zip.files).filter((f) => f.startsWith('word/media/') && !f.endsWith('/'));

    // At least 2 distinct embedded PNG assets (the shared PNG + the Mermaid PNG)
    expect(mediaFiles.length).toBeGreaterThanOrEqual(2);
    // 4 embedded drawings: Markdown image + reference image + HTML <img> + Mermaid diagram
    const drawingCount = (docXml.match(/<a:blip\b/g) || []).length;
    expect(drawingCount).toBe(4);
    // Caption text rendered cleanly beneath standalone image
    expect(docXml).toContain('列表页实现基准图');
    // Raw Base64 string and raw Mermaid source must NEVER leak into document body
    expect(docXml).not.toContain('data:image/png;base64');
    expect(docXml).not.toContain(TINY_PNG_BASE64);
    expect(docXml).not.toContain('flowchart LR');
  });

  it('never leaks Base64 text into DOCX even when a data: image is corrupt/unreadable', async () => {
    const corruptDataUrl = 'data:image/png;base64,NOT_VALID_PNG_BYTES_AAAA';
    const bytes = await exportMarkdownToDocx(`![损坏图](${corruptDataUrl})`, '容错测试');
    const zip = await JSZip.loadAsync(bytes);
    const docXml = await zip.file('word/document.xml')!.async('string');

    expect(docXml).toContain('[损坏图]');
    expect(docXml).not.toContain('data:image/png');
    expect(docXml).not.toContain('NOT_VALID_PNG_BYTES');
  });

  it('renders semantic callouts, highlighted multi-chunk code blocks, smart table widths, OMML math, CJK bold, and footnotes', async () => {
    const longSql = Array.from({ length: 40 }, (_, i) => `SELECT ${i + 1} AS col_${i + 1} FROM demo_table;`).join('\n');
    const md = [
      '# 综合测试',
      '',
      '确定采用 **「独立移动 H5」** 架构，参见说明[^1]与公式 $E = mc^2$ 和 H<sub>2</sub>O / x<sup>2</sup> / <u>下划线</u>。',
      '',
      '$$',
      'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
      '$$',
      '',
      '> [!WARNING]',
      '> 注意跨模块联调风险。',
      '',
      '| 序号 | 匹配口径与详细边界说明 |',
      '| --- | --- |',
      '| 1 | 这里是一段非常详细的匹配口径说明文本，应当比序号列分配明显更宽的列宽以确保排版合理美观。 |',
      '',
      '```sql',
      longSql,
      '```',
      '',
      '[^1]: 这是脚注详细说明。',
    ].join('\n');

    const bytes = await exportMarkdownToDocx(md, '综合测试', 'zh-CN');
    const zip = await JSZip.loadAsync(bytes);
    const docXml = await zip.file('word/document.xml')!.async('string');

    // CJK bold parsed cleanly without raw **
    expect(docXml).toContain('「独立移动 H5」');
    expect(docXml).not.toContain('**「');

    // Word native OMML equations (<m:oMath>, fraction <m:f>, radical <m:rad>)
    expect(docXml).toContain('<m:oMath');
    expect(docXml).toContain('<m:f>');
    expect(docXml).toContain('<m:rad>');
    expect(convertLatexToDocxMath('\\sum_{i=1}^{n} x_i')).toBeTruthy();

    // Callout warning amber border & fill
    expect(docXml).toContain('9A6700');
    expect(docXml).toContain('FFFBEB');
    expect(docXml).toContain('警告');
    expect(docXml).toContain('注意跨模块联调风险。');

    // Syntax-highlighted SQL code block with language header and chunked rows
    expect(docXml).toContain('SQL');
    expect(docXml).toContain('D73A49'); // keyword highlight color for SELECT / FROM
    expect(docXml).toContain('col_40');

    // Smart table widths: narrow "序号" column must be much smaller than descriptive column
    const gridCols = Array.from(docXml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g), (m) => Number(m[1]));
    const tablePairIdx = gridCols.findIndex((w, i) => w < 3000 && gridCols[i + 1] > 5500);
    expect(tablePairIdx).toBeGreaterThanOrEqual(0);
    expect(docXml).toContain('<w:cantSplit/>');

    // Footnote reference and section
    expect(docXml).toContain('[1]');
    expect(docXml).toContain('脚注');
    expect(docXml).toContain('这是脚注详细说明。');
  });

  it('round-trips an XMD bundle and exports both HTML and DOCX with all bundled images intact', async () => {
    const sourceMd = `# XMD 导出链路测试\n\n![嵌入式原型](${TINY_PNG_DATA_URL})\n`;
    const xmdBytes = await exportMarkdownToXmd(sourceMd, 'XMD 导出链路测试');
    const reopenedMd = await importXmd(xmdBytes);

    const html = await buildPrintableHtml(reopenedMd, 'XMD 导出链路测试');
    expect(html).toContain('src="data:image/png;base64,');

    const docxBytes = await exportMarkdownToDocx(reopenedMd, 'XMD 导出链路测试', 'zh-CN');
    const zip = await JSZip.loadAsync(docxBytes);
    const media = Object.keys(zip.files).filter((f) => f.startsWith('word/media/') && !f.endsWith('/'));
    expect(media).toHaveLength(1);
    const docXml = await zip.file('word/document.xml')!.async('string');
    expect(docXml).toContain('<a:blip ');
    expect(docXml).not.toContain('data:image/png;base64');
  });
});
