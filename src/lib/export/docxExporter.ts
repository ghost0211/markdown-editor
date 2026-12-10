import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkFrontmatter from 'remark-frontmatter';
import remarkMath from 'remark-math';
import hljs from 'highlight.js';
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import { remarkCjkFriendlyEmphasis } from '@/lib/remarkCjkFriendlyEmphasis';
import { transformExportHtmlBreaks } from '@/lib/export/remarkHtmlBreaks';
import { transformXmdTypography } from '@/lib/remarkXmdTypography';
import { isXmdDocumentThemeMarker, isXmdPageBreak, readXmdDocumentTheme } from '@/lib/xmdLayout';
import { getXmdBlockAlignment, transformXmdAlignment } from '@/lib/xmdAlignment';
import { transformXmdParagraph, type XmdParagraphStyle } from '@/lib/xmdParagraph';
import { tableWidthPercentages, tableWidthWeights, transformXmdTable } from '@/lib/xmdTable';
import { isXmdReviewMarker } from '@/lib/xmdReview';
import { transformCallouts, type CalloutType } from '@/lib/remarkCallouts';
import { hasPotentialMathSyntax } from '@/lib/largeDocument';
import { convertLatexToDocxMath } from '@/lib/export/exportMath';
import {
  fitDimensionsToBox,
  loadImageForExport,
  prepareImageForDocx,
  type DocxPreparedImage,
  type LoadedExportImage,
} from '@/lib/export/exportMedia';
import {
  rasterizeMermaidToPng,
  renderMermaidForExport,
  type MermaidExportOptions,
  type MermaidExportRenderer,
  type RenderedMermaid,
} from '@/lib/export/exportMermaid';
import { isTauri } from '@/lib/native';
import {
  Document,
  Paragraph,
  TextRun,
  ImageRun,
  HeadingLevel,
  Table,
  TableRow,
  TableCell,
  WidthType,
  TableLayoutType,
  VerticalAlignTable,
  ShadingType,
  BorderStyle,
  AlignmentType,
  LevelFormat,
  ExternalHyperlink,
  Footer,
  Header,
  PageBreak,
  PageNumber,
  TableOfContents,
  Packer,
  type FileChild,
  type ParagraphChild,
} from 'docx';
import {
  getExportColorPalette,
  validateExportStyle,
  type ExportColorScheme,
  type ExportStyle,
} from '@/lib/exportStyle';
import type {
  Root,
  RootContent,
  PhrasingContent,
  Heading,
  Paragraph as MdastParagraph,
  List as MdastList,
  ListItem as MdastListItem,
  Blockquote as MdastBlockquote,
  Code as MdastCode,
  Table as MdastTable,
  Definition,
  FootnoteDefinition,
  FootnoteReference,
  ImageReference,
  LinkReference,
  Text,
  Strong,
  Emphasis,
  Delete,
  InlineCode,
  Link,
  Image,
  Html,
  Parent,
} from 'mdast';

export interface InlineRunStyle {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  superScript?: boolean;
  subScript?: boolean;
  color?: string;
  size?: number;
  font?: string;
  shading?: {
    type: (typeof ShadingType)[keyof typeof ShadingType];
    fill: string;
  };
  underline?: object;
}

export interface DocxExportOptions {
  /** Path to the source `.md`/`.xmd` file used to resolve relative local images. */
  sourceFilePath?: string | null;
  /** Whether to fetch remote http(s) images (defaults to desktop/browser runtime). */
  allowRemoteImages?: boolean;
  /** Optional custom image loader (primarily for tests or custom asset backends). */
  loadImage?: (src: string) => Promise<LoadedExportImage | null>;
  /** Optional custom Mermaid renderer override. */
  renderMermaid?: MermaidExportRenderer;
  /** Optional custom Mermaid SVG->PNG rasterizer override. */
  rasterizeMermaid?: (
    rendered: RenderedMermaid,
    options?: MermaidExportOptions
  ) => Promise<{ bytes: Uint8Array; width: number; height: number } | null>;
}

interface MathMdastNode {
  type: 'math' | 'inlineMath';
  value: string;
}

interface ParsedHtmlImage {
  src: string;
  alt: string;
  width?: number;
}

interface DocxRenderContext {
  theme: DocxTheme;
  colorScheme: ExportColorScheme;
  lang?: string;
  definitions: Map<string, { url: string; title?: string | null }>;
  footnoteDefinitions: Map<string, FootnoteDefinition>;
  footnoteOrder: string[];
  images: Map<string, DocxPreparedImage>;
  mermaidImages: Map<MdastCode, DocxPreparedImage>;
}

const TOTAL_TABLE_WIDTH_DXA = 9000;
const MAX_BLOCK_IMAGE_WIDTH = 560;
const MAX_BLOCK_IMAGE_HEIGHT = 680;
const MAX_INLINE_IMAGE_WIDTH = 440;
const MAX_INLINE_IMAGE_HEIGHT = 220;
const CODE_BLOCK_CHUNK_LINES = 25;

export const ALLOWED_DOCX_HYPERLINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * Validates if a URL is safe for Word external hyperlinks (only http, https, mailto).
 * Case-insensitive, rejects dangerous protocols (javascript, file, data, vbscript, etc.),
 * empty, or malformed URLs.
 */
export function isValidDocxHyperlink(urlStr?: string | null): boolean {
  if (!urlStr || typeof urlStr !== 'string') {
    return false;
  }
  const trimmed = urlStr.trim();
  if (!trimmed) {
    return false;
  }

  // Reject ASCII control characters
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return false;
  }

  try {
    const parsed = new URL(trimmed);
    return ALLOWED_DOCX_HYPERLINK_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

const LEGACY_HEADING_COLORS = [
  '0F172A',
  '1E293B',
  '334155',
  '475569',
  '475569',
  '64748B',
] as const;

interface DocxTheme {
  font: string;
  /** Body font size in half-points. */
  size: number;
  textColor: string;
  headingColors: readonly string[];
  mutedColor: string;
  linkColor: string;
  quoteColor: string;
  quoteBorderColor: string;
  borderColor: string;
  borderLightColor: string;
  panelColor: string;
  panelAltColor: string;
  codeColor: string;
  monoFont: string;
  colorScheme: ExportColorScheme;
}

/** Exact current Word appearance, used whenever no style is supplied. */
const LEGACY_DOCX_THEME: DocxTheme = {
  font: 'Microsoft YaHei',
  size: 22,
  textColor: '1E293B',
  headingColors: LEGACY_HEADING_COLORS,
  mutedColor: '64748B',
  linkColor: '2563EB',
  quoteColor: '475569',
  quoteBorderColor: '3B82F6',
  borderColor: 'CBD5E1',
  borderLightColor: 'E2E8F0',
  panelColor: 'F1F5F9',
  panelAltColor: 'F8FAFC',
  codeColor: '334155',
  monoFont: 'Consolas',
  colorScheme: 'light',
};

const DOCX_FONT_BY_FAMILY: Record<ExportStyle['fontFamily'], string> = {
  system: 'Microsoft YaHei',
  serif: 'SimSun',
  mono: 'Consolas',
};

interface CalloutDocxPalette {
  border: string;
  fill: string;
  title: string;
}

const CALLOUT_DOCX_PALETTE_LIGHT: Record<CalloutType, CalloutDocxPalette> = {
  note: { border: '0969DA', fill: 'EFF6FF', title: '0969DA' },
  tip: { border: '1A7F37', fill: 'F0FDF4', title: '1A7F37' },
  important: { border: '8250DF', fill: 'FAF5FF', title: '8250DF' },
  warning: { border: '9A6700', fill: 'FFFBEB', title: '9A6700' },
  caution: { border: 'CF222E', fill: 'FEF2F2', title: 'CF222E' },
};

const CALLOUT_DOCX_PALETTE_DARK: Record<CalloutType, CalloutDocxPalette> = {
  note: { border: '58A6FF', fill: '172554', title: '58A6FF' },
  tip: { border: '3FB950', fill: '14532D', title: '3FB950' },
  important: { border: 'A371F7', fill: '3B0764', title: 'A371F7' },
  warning: { border: 'D29922', fill: '451A03', title: 'FBBF24' },
  caution: { border: 'F85149', fill: '450A0A', title: 'F87171' },
};

function getCalloutDocxPalette(type: CalloutType, scheme: ExportColorScheme): CalloutDocxPalette {
  return scheme === 'dark' ? CALLOUT_DOCX_PALETTE_DARK[type] : CALLOUT_DOCX_PALETTE_LIGHT[type];
}

function toDocxHex(color: string): string {
  return color.replace(/^#/, '').toUpperCase();
}

/**
 * Maps the closed export style onto Word's half-point/font/color model.
 * Light keeps the historical Word palette so saving the default theme does not
 * reshuffle existing documents; sepia/dark use the fixed palette values.
 */
function createDocxTheme(style: ExportStyle): DocxTheme {
  const palette = getExportColorPalette(style.colorScheme);
  const isLight = style.colorScheme === 'light';
  const heading = toDocxHex(palette.heading);
  const muted = toDocxHex(palette.muted);

  return {
    font: DOCX_FONT_BY_FAMILY[style.fontFamily],
    size: Math.max(2, Math.floor(style.fontSize * 1.5)),
    textColor: isLight ? '1E293B' : toDocxHex(palette.text),
    headingColors: isLight
      ? LEGACY_HEADING_COLORS
      : [heading, heading, heading, heading, heading, muted],
    mutedColor: isLight ? '64748B' : muted,
    linkColor: isLight ? '2563EB' : toDocxHex(palette.link),
    quoteColor: isLight ? '475569' : muted,
    quoteBorderColor: isLight ? '3B82F6' : toDocxHex(palette.link),
    borderColor: isLight ? 'CBD5E1' : toDocxHex(palette.border),
    borderLightColor: isLight ? 'E2E8F0' : toDocxHex(palette.border),
    panelColor: isLight ? 'F1F5F9' : toDocxHex(palette.panel),
    panelAltColor: isLight ? 'F8FAFC' : toDocxHex(palette.background),
    codeColor: isLight ? '334155' : toDocxHex(palette.text),
    monoFont: 'Consolas',
    colorScheme: style.colorScheme,
  };
}

function getDocxTocLabel(lang?: string): string {
  return lang && lang.toLowerCase().startsWith('en') ? 'Contents' : '目录';
}

function getDocxFootnotesLabel(lang?: string): string {
  return lang && lang.toLowerCase().startsWith('en') ? 'Footnotes' : '脚注';
}

const NUMBERING_CONFIG = [
  {
    reference: 'bullet-points',
    levels: [
      {
        level: 0,
        format: LevelFormat.BULLET,
        text: '\u2022',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 720, hanging: 360 } } },
      },
      {
        level: 1,
        format: LevelFormat.BULLET,
        text: 'o',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 1440, hanging: 360 } } },
      },
      {
        level: 2,
        format: LevelFormat.BULLET,
        text: '\u25AA',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 2160, hanging: 360 } } },
      },
      {
        level: 3,
        format: LevelFormat.BULLET,
        text: '\u2022',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 2880, hanging: 360 } } },
      },
      {
        level: 4,
        format: LevelFormat.BULLET,
        text: 'o',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 3600, hanging: 360 } } },
      },
      {
        level: 5,
        format: LevelFormat.BULLET,
        text: '\u25AA',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 4320, hanging: 360 } } },
      },
    ],
  },
  {
    reference: 'numbered-points',
    levels: [
      {
        level: 0,
        format: LevelFormat.DECIMAL,
        text: '%1.',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 720, hanging: 360 } } },
      },
      {
        level: 1,
        format: LevelFormat.LOWER_LETTER,
        text: '%2.',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 1440, hanging: 360 } } },
      },
      {
        level: 2,
        format: LevelFormat.LOWER_ROMAN,
        text: '%3.',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 2160, hanging: 360 } } },
      },
      {
        level: 3,
        format: LevelFormat.DECIMAL,
        text: '%4.',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 2880, hanging: 360 } } },
      },
      {
        level: 4,
        format: LevelFormat.LOWER_LETTER,
        text: '%5.',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 3600, hanging: 360 } } },
      },
      {
        level: 5,
        format: LevelFormat.LOWER_ROMAN,
        text: '%6.',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 4320, hanging: 360 } } },
      },
    ],
  },
];

function getHeadingConfig(
  depth: number,
  theme: DocxTheme = LEGACY_DOCX_THEME
): {
  level: (typeof HeadingLevel)[keyof typeof HeadingLevel];
  size: number;
  color: string;
  spacingBefore: number;
  spacingAfter: number;
} {
  const color = theme.headingColors[Math.min(Math.max(depth - 1, 0), 5)];
  switch (depth) {
    case 1:
      return {
        level: HeadingLevel.HEADING_1,
        size: 36, // 18pt
        color,
        spacingBefore: 360,
        spacingAfter: 160,
      };
    case 2:
      return {
        level: HeadingLevel.HEADING_2,
        size: 30, // 15pt
        color,
        spacingBefore: 280,
        spacingAfter: 120,
      };
    case 3:
      return {
        level: HeadingLevel.HEADING_3,
        size: 26, // 13pt
        color,
        spacingBefore: 240,
        spacingAfter: 100,
      };
    case 4:
      return {
        level: HeadingLevel.HEADING_4,
        size: 22, // 11pt
        color,
        spacingBefore: 200,
        spacingAfter: 80,
      };
    case 5:
      return {
        level: HeadingLevel.HEADING_5,
        size: 20, // 10pt
        color,
        spacingBefore: 160,
        spacingAfter: 60,
      };
    case 6:
    default:
      return {
        level: HeadingLevel.HEADING_6,
        size: 18, // 9pt
        color,
        spacingBefore: 120,
        spacingAfter: 40,
      };
  }
}

// ---------------------------------------------------------------------------
// HTML helpers for inline/block HTML tags (<img>, <sup>, <sub>, <u>, <mark>, etc.)
// ---------------------------------------------------------------------------

function extractHtmlImages(rawHtml: string): ParsedHtmlImage[] {
  const found: ParsedHtmlImage[] = [];
  if (!/<img\b/i.test(rawHtml)) return found;
  const fragment = parseFragment(rawHtml);
  const visit = (node: DefaultTreeAdapterMap['node']): void => {
    if ('tagName' in node && node.tagName === 'img' && 'attrs' in node) {
      const src = node.attrs.find((a) => a.name === 'src')?.value?.trim();
      if (src) {
        const alt = node.attrs.find((a) => a.name === 'alt')?.value?.trim() || '';
        const widthRaw = node.attrs.find((a) => a.name === 'width')?.value?.trim();
        const widthParsed = widthRaw ? Number.parseInt(widthRaw, 10) : NaN;
        found.push({
          src,
          alt,
          width: Number.isFinite(widthParsed) && widthParsed > 0 ? widthParsed : undefined,
        });
      }
    }
    if ('childNodes' in node) {
      for (const child of node.childNodes) visit(child);
    }
  };
  visit(fragment);
  return found;
}

function makeImageFallbackRun(
  alt: string,
  url: string,
  currentStyle: InlineRunStyle,
  theme: DocxTheme
): TextRun {
  const label = alt.trim() || '图片';
  const isData = /^data:/i.test(url.trim());
  const shortUrl = !isData && url.trim() && url.trim().length <= 120 ? `: ${url.trim()}` : '';
  return new TextRun({
    text: `[${label}${shortUrl}]`,
    italics: true,
    color: theme.mutedColor,
    size: currentStyle.size ? Math.max(16, currentStyle.size - 2) : 20,
  });
}

function buildImageRun(
  prepared: DocxPreparedImage,
  alt: string,
  maxWidth: number,
  maxHeight: number,
  requestedWidth?: number
): ImageRun {
  const dims = fitDimensionsToBox(
    prepared.width,
    prepared.height,
    maxWidth,
    maxHeight,
    requestedWidth
  );
  const safeAlt = (alt || 'Image').slice(0, 200);
  return new ImageRun({
    type: prepared.type,
    data: prepared.bytes,
    transformation: {
      width: dims.width,
      height: dims.height,
    },
    altText: {
      title: safeAlt,
      description: safeAlt,
      name: safeAlt,
    },
  });
}

function shouldShowImageCaption(alt: string): boolean {
  const trimmed = alt.trim();
  if (!trimmed || trimmed.length > 140) return false;
  if (/^(?:image|img|图片)$/i.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) return false;
  return true;
}

function buildStandaloneImageParagraphs(
  url: string,
  alt: string,
  ctx: DocxRenderContext,
  options: {
    alignment?: (typeof AlignmentType)[keyof typeof AlignmentType];
    requestedWidth?: number;
  } = {}
): Paragraph[] {
  const prepared = ctx.images.get(url);
  const align = options.alignment ?? AlignmentType.CENTER;
  if (!prepared) {
    return [
      new Paragraph({
        alignment: align,
        spacing: { before: 100, after: 100 },
        children: [makeImageFallbackRun(alt, url, {}, ctx.theme)],
      }),
    ];
  }

  const showCaption = shouldShowImageCaption(alt);
  const paragraphs: Paragraph[] = [
    new Paragraph({
      alignment: align,
      keepNext: showCaption,
      spacing: { before: 140, after: showCaption ? 60 : 140 },
      children: [
        buildImageRun(
          prepared,
          alt,
          MAX_BLOCK_IMAGE_WIDTH,
          MAX_BLOCK_IMAGE_HEIGHT,
          options.requestedWidth
        ),
      ],
    }),
  ];

  if (showCaption) {
    paragraphs.push(
      new Paragraph({
        alignment: align,
        spacing: { before: 0, after: 140 },
        children: [
          new TextRun({
            text: alt.trim(),
            size: 18,
            color: ctx.theme.mutedColor,
            font: ctx.theme.font,
          }),
        ],
      })
    );
  }

  return paragraphs;
}

function getFootnoteNumber(identifier: string, ctx: DocxRenderContext): number {
  const key = identifier.toLowerCase();
  const existing = ctx.footnoteOrder.indexOf(key);
  if (existing >= 0) return existing + 1;
  ctx.footnoteOrder.push(key);
  return ctx.footnoteOrder.length;
}

/**
 * Converts mdast phrasing children into docx runs / hyperlinks / images / math.
 */
export function convertPhrasingChildren(
  children: PhrasingContent[],
  currentStyle: InlineRunStyle = {},
  theme: DocxTheme = LEGACY_DOCX_THEME,
  ctx?: DocxRenderContext
): ParagraphChild[] {
  const result: ParagraphChild[] = [];
  const activeTheme = ctx?.theme ?? theme;
  let inlineHtmlStyle: InlineRunStyle = {};

  for (const node of children) {
    const mergedStyle: InlineRunStyle = { ...currentStyle, ...inlineHtmlStyle };

    switch (node.type as string) {
      case 'xmdTypography': {
        const typo = node as Extract<PhrasingContent, { type: 'xmdTypography' }>;
        const { font, size, color } = typo.style;
        result.push(
          ...convertPhrasingChildren(
            typo.children,
            {
              ...mergedStyle,
              ...(font && { font }),
              ...(size && { size: size * 2 }),
              ...(color && { color: color.slice(1) }),
            },
            activeTheme,
            ctx
          )
        );
        break;
      }
      case 'text': {
        const textNode = node as Text;
        result.push(
          new TextRun({
            text: textNode.value,
            bold: mergedStyle.bold,
            italics: mergedStyle.italics,
            strike: mergedStyle.strike,
            superScript: mergedStyle.superScript,
            subScript: mergedStyle.subScript,
            color: mergedStyle.color,
            size: mergedStyle.size,
            font: mergedStyle.font,
            shading: mergedStyle.shading,
            underline: mergedStyle.underline,
          })
        );
        break;
      }
      case 'strong': {
        const strongNode = node as Strong;
        result.push(
          ...convertPhrasingChildren(
            strongNode.children,
            { ...mergedStyle, bold: true },
            activeTheme,
            ctx
          )
        );
        break;
      }
      case 'emphasis': {
        const emphasisNode = node as Emphasis;
        result.push(
          ...convertPhrasingChildren(
            emphasisNode.children,
            { ...mergedStyle, italics: true },
            activeTheme,
            ctx
          )
        );
        break;
      }
      case 'delete': {
        const deleteNode = node as Delete;
        result.push(
          ...convertPhrasingChildren(
            deleteNode.children,
            { ...mergedStyle, strike: true },
            activeTheme,
            ctx
          )
        );
        break;
      }
      case 'inlineCode': {
        const codeNode = node as InlineCode;
        result.push(
          new TextRun({
            text: codeNode.value,
            font: activeTheme.monoFont,
            size: mergedStyle.size ? Math.max(16, mergedStyle.size - 2) : 20,
            color: activeTheme.headingColors[0],
            shading: {
              type: ShadingType.CLEAR,
              fill: activeTheme.panelColor,
            },
            bold: mergedStyle.bold,
            italics: mergedStyle.italics,
            noProof: true,
          })
        );
        break;
      }
      case 'inlineMath': {
        const mathNode = node as unknown as MathMdastNode;
        result.push(convertLatexToDocxMath(mathNode.value));
        break;
      }
      case 'link': {
        const linkNode = node as Link;
        const rawUrl = linkNode.url;
        if (isValidDocxHyperlink(rawUrl)) {
          const linkRuns = convertPhrasingChildren(
            linkNode.children,
            {
              ...mergedStyle,
              color: activeTheme.linkColor,
              underline: {},
            },
            activeTheme,
            ctx
          );
          result.push(
            new ExternalHyperlink({
              link: rawUrl.trim(),
              children: linkRuns,
            })
          );
        } else {
          result.push(...convertPhrasingChildren(linkNode.children, mergedStyle, activeTheme, ctx));
        }
        break;
      }
      case 'linkReference': {
        const refNode = node as LinkReference;
        const def = ctx?.definitions.get(refNode.identifier.toLowerCase());
        const rawUrl = def?.url;
        if (rawUrl && isValidDocxHyperlink(rawUrl)) {
          const linkRuns = convertPhrasingChildren(
            refNode.children,
            {
              ...mergedStyle,
              color: activeTheme.linkColor,
              underline: {},
            },
            activeTheme,
            ctx
          );
          result.push(
            new ExternalHyperlink({
              link: rawUrl.trim(),
              children: linkRuns,
            })
          );
        } else {
          result.push(...convertPhrasingChildren(refNode.children, mergedStyle, activeTheme, ctx));
        }
        break;
      }
      case 'image': {
        const imageNode = node as Image;
        const prepared = ctx?.images.get(imageNode.url);
        if (prepared) {
          result.push(
            buildImageRun(
              prepared,
              imageNode.alt || 'Image',
              MAX_INLINE_IMAGE_WIDTH,
              MAX_INLINE_IMAGE_HEIGHT
            )
          );
        } else {
          result.push(makeImageFallbackRun(imageNode.alt || '图片', imageNode.url, mergedStyle, activeTheme));
        }
        break;
      }
      case 'imageReference': {
        const refNode = node as ImageReference;
        const def = ctx?.definitions.get(refNode.identifier.toLowerCase());
        const url = def?.url ?? '';
        const prepared = url ? ctx?.images.get(url) : undefined;
        if (prepared) {
          result.push(
            buildImageRun(
              prepared,
              refNode.alt || 'Image',
              MAX_INLINE_IMAGE_WIDTH,
              MAX_INLINE_IMAGE_HEIGHT
            )
          );
        } else {
          result.push(makeImageFallbackRun(refNode.alt || '图片', url, mergedStyle, activeTheme));
        }
        break;
      }
      case 'footnoteReference': {
        const fnNode = node as FootnoteReference;
        const num = ctx ? getFootnoteNumber(fnNode.identifier, ctx) : fnNode.label || fnNode.identifier;
        result.push(
          new TextRun({
            text: `[${num}]`,
            superScript: true,
            color: activeTheme.linkColor,
            size: mergedStyle.size ? Math.max(14, mergedStyle.size - 4) : 18,
          })
        );
        break;
      }
      case 'break': {
        result.push(new TextRun({ break: 1 }));
        break;
      }
      case 'html': {
        const htmlNode = node as Html;
        const raw = htmlNode.value.trim();
        if (!raw) break;

        // Embedded inline <img> tags
        if (/<img\b/i.test(raw)) {
          for (const img of extractHtmlImages(raw)) {
            const prepared = ctx?.images.get(img.src);
            if (prepared) {
              result.push(
                buildImageRun(
                  prepared,
                  img.alt || 'Image',
                  MAX_INLINE_IMAGE_WIDTH,
                  MAX_INLINE_IMAGE_HEIGHT,
                  img.width
                )
              );
            } else {
              result.push(makeImageFallbackRun(img.alt || '图片', img.src, mergedStyle, activeTheme));
            }
          }
          break;
        }

        // Track simple paired inline HTML formatting tags across mdast siblings
        if (/^<sup\b[^>]*>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, superScript: true };
          break;
        }
        if (/^<\/sup>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, superScript: undefined };
          break;
        }
        if (/^<sub\b[^>]*>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, subScript: true };
          break;
        }
        if (/^<\/sub>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, subScript: undefined };
          break;
        }
        if (/^<u\b[^>]*>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, underline: {} };
          break;
        }
        if (/^<\/u>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, underline: undefined };
          break;
        }
        if (/^<mark\b[^>]*>$/i.test(raw)) {
          inlineHtmlStyle = {
            ...inlineHtmlStyle,
            shading: { type: ShadingType.CLEAR, fill: 'FEF08A' },
          };
          break;
        }
        if (/^<\/mark>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, shading: undefined };
          break;
        }
        if (/^<kbd\b[^>]*>$/i.test(raw)) {
          inlineHtmlStyle = {
            ...inlineHtmlStyle,
            font: activeTheme.monoFont,
            shading: { type: ShadingType.CLEAR, fill: activeTheme.panelColor },
          };
          break;
        }
        if (/^<\/kbd>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, font: undefined, shading: undefined };
          break;
        }
        if (/^<(?:b|strong)\b[^>]*>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, bold: true };
          break;
        }
        if (/^<\/(?:b|strong)>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, bold: undefined };
          break;
        }
        if (/^<(?:i|em)\b[^>]*>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, italics: true };
          break;
        }
        if (/^<\/(?:i|em)>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, italics: undefined };
          break;
        }
        if (/^<(?:s|del)\b[^>]*>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, strike: true };
          break;
        }
        if (/^<\/(?:s|del)>$/i.test(raw)) {
          inlineHtmlStyle = { ...inlineHtmlStyle, strike: undefined };
          break;
        }
        // Ignore HTML comments (e.g. XMD markers)
        if (/^<!--[\s\S]*-->$/.test(raw)) break;

        // Strip other raw HTML tags to plain text
        const plainText = raw.replace(/<[^>]*>/g, '');
        if (plainText) {
          result.push(
            new TextRun({
              text: plainText,
              bold: mergedStyle.bold,
              italics: mergedStyle.italics,
              strike: mergedStyle.strike,
              color: mergedStyle.color,
            })
          );
        }
        break;
      }
      default:
        break;
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Syntax highlighting -> DOCX TextRuns
// ---------------------------------------------------------------------------

interface HljsStyleDef {
  color?: string;
  bold?: boolean;
  italics?: boolean;
}

function getHljsRunStyle(classes: readonly string[], scheme: ExportColorScheme): HljsStyleDef {
  const isDark = scheme === 'dark';
  for (const cls of classes) {
    if (cls === 'hljs-keyword' || cls === 'hljs-selector-tag' || cls === 'hljs-subst') {
      return { color: isDark ? 'FF7B72' : 'D73A49', bold: true };
    }
    if (
      cls === 'hljs-string' ||
      cls === 'hljs-attr' ||
      cls === 'hljs-attribute' ||
      cls === 'hljs-template-tag' ||
      cls === 'hljs-template-variable' ||
      cls === 'hljs-addition'
    ) {
      return { color: isDark ? 'A5D6FF' : '032F62' };
    }
    if (cls === 'hljs-comment' || cls === 'hljs-quote' || cls === 'hljs-deletion' || cls === 'hljs-meta') {
      return { color: isDark ? '8B949E' : '6A737D', italics: true };
    }
    if (cls === 'hljs-number' || cls === 'hljs-literal') {
      return { color: isDark ? '79C0FF' : '005CC5' };
    }
    if (cls === 'hljs-title' || cls === 'hljs-section' || cls === 'hljs-built_in' || cls === 'hljs-type') {
      return { color: isDark ? 'D2A8FF' : '6F42C1' };
    }
    if (cls === 'hljs-variable' || cls === 'hljs-symbol') {
      return { color: isDark ? 'FFA657' : 'E36209' };
    }
  }
  return {};
}

interface HighlightedToken {
  text: string;
  color?: string;
  bold?: boolean;
  italics?: boolean;
}

function highlightCodeToLines(
  code: string,
  language: string | undefined,
  theme: DocxTheme
): HighlightedToken[][] {
  const rawLang = language?.trim().toLowerCase() || '';
  const canHighlight =
    Boolean(rawLang) &&
    rawLang !== 'text' &&
    rawLang !== 'plaintext' &&
    rawLang !== 'mermaid' &&
    Boolean(hljs.getLanguage(rawLang));

  if (!canHighlight) {
    return code.split(/\r?\n/).map((line) => [{ text: line }]);
  }

  let highlightedHtml: string;
  try {
    highlightedHtml = hljs.highlight(code, { language: rawLang, ignoreIllegals: true }).value;
  } catch {
    return code.split(/\r?\n/).map((line) => [{ text: line }]);
  }

  const lines: HighlightedToken[][] = [[]];
  const pushText = (text: string, style: HljsStyleDef): void => {
    const parts = text.split(/\r?\n/);
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) lines.push([]);
      if (parts[i].length > 0) {
        lines[lines.length - 1].push({
          text: parts[i],
          color: style.color,
          bold: style.bold,
          italics: style.italics,
        });
      }
    }
  };

  const fragment = parseFragment(highlightedHtml);
  const visit = (node: DefaultTreeAdapterMap['node'], inherited: HljsStyleDef): void => {
    if ('value' in node && typeof node.value === 'string') {
      pushText(node.value, inherited);
      return;
    }
    let nextStyle = inherited;
    if ('attrs' in node && Array.isArray(node.attrs)) {
      const clsAttr = node.attrs.find((a) => a.name === 'class')?.value || '';
      const classes = clsAttr.split(/\s+/).filter(Boolean);
      const tokenStyle = getHljsRunStyle(classes, theme.colorScheme);
      nextStyle = {
        color: tokenStyle.color ?? inherited.color,
        bold: tokenStyle.bold ?? inherited.bold,
        italics: tokenStyle.italics ?? inherited.italics,
      };
    }
    if ('childNodes' in node) {
      for (const child of node.childNodes) {
        visit(child, nextStyle);
      }
    }
  };
  visit(fragment, {});

  return lines;
}

/**
 * Converts a code block node into a framed, syntax-highlighted table container
 * (or a centered Mermaid diagram image if rendered).
 *
 * Long code blocks are chunked into borderless horizontal row groups so Word
 * can paginate smoothly across pages instead of clipping a single tall table cell.
 */
function convertCodeBlock(
  codeNode: MdastCode,
  ctx: DocxRenderContext
): (Paragraph | Table)[] {
  const lang = codeNode.lang?.trim().toLowerCase() || '';

  // 1. Rendered Mermaid diagram -> centered crisp image!
  if (lang === 'mermaid') {
    const prepared = ctx.mermaidImages.get(codeNode);
    if (prepared) {
      return [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 140, after: 140 },
          children: [
            buildImageRun(
              prepared,
              'Mermaid Diagram',
              MAX_BLOCK_IMAGE_WIDTH,
              MAX_BLOCK_IMAGE_HEIGHT
            ),
          ],
        }),
      ];
    }
  }

  // 2. Fenced ```math block -> centered Word native OMML equation!
  if (lang === 'math') {
    return [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 140, after: 140 },
        children: [convertLatexToDocxMath(codeNode.value || '')],
      }),
    ];
  }

  // 3. Regular code block -> framed syntax-highlighted box
  const { theme } = ctx;
  const codeText = codeNode.value || '';
  const tokenLines = highlightCodeToLines(codeText, codeNode.lang || undefined, theme);
  const rows: TableRow[] = [];

  if (lang && lang !== 'text' && lang !== 'plaintext') {
    rows.push(
      new TableRow({
        cantSplit: true,
        children: [
          new TableCell({
            width: { size: TOTAL_TABLE_WIDTH_DXA, type: WidthType.DXA },
            shading: { type: ShadingType.CLEAR, fill: theme.panelColor },
            margins: { top: 60, bottom: 60, left: 180, right: 180 },
            borders: {
              bottom: { style: BorderStyle.SINGLE, size: 4, color: theme.borderLightColor },
            },
            children: [
              new Paragraph({
                spacing: { before: 0, after: 0, line: 220 },
                children: [
                  new TextRun({
                    text: lang.toUpperCase(),
                    font: theme.monoFont,
                    size: 16,
                    bold: true,
                    color: theme.mutedColor,
                    noProof: true,
                  }),
                ],
              }),
            ],
          }),
        ],
      })
    );
  }

  for (let start = 0; start < tokenLines.length; start += CODE_BLOCK_CHUNK_LINES) {
    const chunk = tokenLines.slice(start, start + CODE_BLOCK_CHUNK_LINES);
    const isFirstChunk = start === 0;
    const isLastChunk = start + CODE_BLOCK_CHUNK_LINES >= tokenLines.length;

    const lineParagraphs = chunk.map((tokens) => {
      const runs =
        tokens.length > 0
          ? tokens.map(
              (tok) =>
                new TextRun({
                  text: tok.text,
                  font: theme.monoFont,
                  size: 18,
                  color: tok.color ?? theme.codeColor,
                  bold: tok.bold,
                  italics: tok.italics,
                  noProof: true,
                })
            )
          : [
              new TextRun({
                text: ' ',
                font: theme.monoFont,
                size: 18,
                color: theme.codeColor,
                noProof: true,
              }),
            ];
      return new Paragraph({
        spacing: { before: 0, after: 0, line: 230 },
        children: runs,
      });
    });

    rows.push(
      new TableRow({
        children: [
          new TableCell({
            width: { size: TOTAL_TABLE_WIDTH_DXA, type: WidthType.DXA },
            shading: { type: ShadingType.CLEAR, fill: theme.panelAltColor },
            margins: {
              top: isFirstChunk ? 100 : 20,
              bottom: isLastChunk ? 100 : 20,
              left: 180,
              right: 180,
            },
            children: lineParagraphs,
          }),
        ],
      })
    );
  }

  return [
    new Table({
      width: { size: TOTAL_TABLE_WIDTH_DXA, type: WidthType.DXA },
      columnWidths: [TOTAL_TABLE_WIDTH_DXA],
      layout: TableLayoutType.FIXED,
      borders: {
        top: { style: BorderStyle.SINGLE, size: 4, color: theme.borderLightColor },
        bottom: { style: BorderStyle.SINGLE, size: 4, color: theme.borderLightColor },
        left: { style: BorderStyle.SINGLE, size: 4, color: theme.borderLightColor },
        right: { style: BorderStyle.SINGLE, size: 4, color: theme.borderLightColor },
        insideHorizontal: { style: BorderStyle.NONE, size: 0, color: 'auto' },
        insideVertical: { style: BorderStyle.NONE, size: 0, color: 'auto' },
      },
      rows,
    }),
    new Paragraph({ spacing: { before: 0, after: 80 }, children: [] }),
  ];
}

// ---------------------------------------------------------------------------
// Lists & Tables (with smart CJK-aware auto column widths & cantSplit)
// ---------------------------------------------------------------------------

/**
 * Converts a list AST node (ordered / unordered / nested / task lists) into docx elements
 */
function convertList(
  listNode: MdastList,
  listLevel: number,
  ctx: DocxRenderContext
): (Paragraph | Table)[] {
  const result: (Paragraph | Table)[] = [];
  const isOrdered = Boolean(listNode.ordered);
  const refName = isOrdered ? 'numbered-points' : 'bullet-points';
  const { theme } = ctx;

  for (const item of listNode.children as MdastListItem[]) {
    const isTask = typeof item.checked === 'boolean';
    let isFirstParagraphInItem = true;

    for (const child of item.children) {
      if (child.type === 'paragraph') {
        const pNode = child as MdastParagraph;
        const runs = convertPhrasingChildren(pNode.children, {}, theme, ctx);

        if (isTask) {
          const checkSymbol = item.checked ? '\u2611 ' : '\u2610 ';
          const checkRun = new TextRun({
            text: checkSymbol,
            font: 'Segoe UI Symbol',
            bold: true,
            color: item.checked ? theme.linkColor : theme.mutedColor,
          });

          result.push(
            new Paragraph({
              indent: {
                left: (listLevel + 1) * 720,
                hanging: 360,
              },
              spacing: { line: 276, after: 80 },
              children: isFirstParagraphInItem ? [checkRun, ...runs] : runs,
            })
          );
        } else if (isFirstParagraphInItem) {
          result.push(
            new Paragraph({
              numbering: {
                reference: refName,
                level: Math.min(listLevel, 5),
              },
              spacing: { line: 276, after: 80 },
              children: runs.length > 0 ? runs : [new TextRun('')],
            })
          );
        } else {
          result.push(
            new Paragraph({
              indent: { left: (listLevel + 1) * 720 },
              spacing: { line: 276, after: 80 },
              children: runs,
            })
          );
        }
        isFirstParagraphInItem = false;
      } else if (child.type === 'list') {
        result.push(...convertList(child as MdastList, listLevel + 1, ctx));
      } else {
        result.push(...convertBlockNode(child, listLevel + 1, ctx));
      }
    }
  }

  return result;
}

function extractPlainTextFromPhrasing(nodes: readonly PhrasingContent[]): string {
  let out = '';
  for (const n of nodes) {
    if ('value' in n && typeof n.value === 'string') {
      out += n.value;
    } else if ('children' in n && Array.isArray(n.children)) {
      out += extractPlainTextFromPhrasing(n.children as PhrasingContent[]);
    }
  }
  return out;
}

/** Visual character width where CJK glyphs count as 2 units and ASCII as 1. */
function visualTextWidth(text: string): number {
  let width = 0;
  for (const ch of text.trim()) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0x2e7f ? 2 : 1;
  }
  return width;
}

/**
 * Estimates balanced DXA column widths for tables without explicit `xmd:table` widths.
 * Prevents narrow columns (e.g. "序号", "状态", "结论") from stealing width from
 * long descriptive columns.
 */
function estimateSmartTableColumnWidths(tableNode: MdastTable, colsCount: number): number[] {
  if (colsCount <= 1) return [TOTAL_TABLE_WIDTH_DXA];

  const colScores = new Array<number>(colsCount).fill(4);
  const rows = tableNode.children;

  for (let col = 0; col < colsCount; col++) {
    const headerCell = rows[0]?.children[col];
    const headerW = headerCell ? visualTextWidth(extractPlainTextFromPhrasing(headerCell.children)) : 4;
    const bodyWidths: number[] = [];
    for (let r = 1; r < rows.length; r++) {
      const cell = rows[r]?.children[col];
      if (!cell) continue;
      bodyWidths.push(visualTextWidth(extractPlainTextFromPhrasing(cell.children)));
    }
    bodyWidths.sort((a, b) => a - b);
    const p80 =
      bodyWidths.length > 0
        ? bodyWidths[Math.min(bodyWidths.length - 1, Math.floor(bodyWidths.length * 0.8))]
        : 0;
    const representative = Math.max(headerW + 2, p80, 4);
    // Sublinear curve keeps wide columns generous without crushing medium columns
    colScores[col] = Math.pow(Math.min(representative, 120), 0.72);
  }

  const totalScore = colScores.reduce((sum, s) => sum + s, 0) || colsCount;
  const minFraction = Math.min(0.09, 0.7 / colsCount);
  const rawFractions = colScores.map((s) => Math.max(minFraction, s / totalScore));
  const normTotal = rawFractions.reduce((sum, f) => sum + f, 0);

  const widths = rawFractions.map((f) => Math.max(400, Math.round((TOTAL_TABLE_WIDTH_DXA * f) / normTotal)));
  // Adjust last column to match TOTAL_TABLE_WIDTH_DXA exactly
  const assigned = widths.slice(0, -1).reduce((sum, w) => sum + w, 0);
  widths[widths.length - 1] = Math.max(400, TOTAL_TABLE_WIDTH_DXA - assigned);
  return widths;
}

/**
 * Converts a GFM Table node into a docx Table with smart/explicit widths,
 * borders, repeating header, and `cantSplit` row protection.
 */
function convertTable(
  tableNode: MdastTable,
  ctx: DocxRenderContext
): Table {
  const { theme } = ctx;
  const rows = tableNode.children;
  if (rows.length === 0) {
    return new Table({ rows: [] });
  }

  const colsCount = Math.max(...rows.map((r) => r.children.length), 1);
  const layout = tableNode.data?.xmdTable;
  const weights = tableWidthWeights(layout?.widths, colsCount);
  const columnWidths = weights
    ? tableWidthPercentages(weights).map((width) =>
        Math.max(1, Math.round((TOTAL_TABLE_WIDTH_DXA * width) / 100))
      )
    : estimateSmartTableColumnWidths(tableNode, colsCount);

  const aligns = tableNode.align || [];

  const tableRows = rows.map((rowNode, rowIndex) => {
    const isHeader = rowIndex === 0;
    const cells = rowNode.children.map((cellNode, colIndex) => {
      const colWidth = columnWidths[colIndex] || Math.floor(TOTAL_TABLE_WIDTH_DXA / colsCount);
      const alignType = aligns[colIndex];
      let alignment: (typeof AlignmentType)[keyof typeof AlignmentType] = AlignmentType.LEFT;
      if (alignType === 'center') alignment = AlignmentType.CENTER;
      if (alignType === 'right') alignment = AlignmentType.RIGHT;

      const phrasingRuns = convertPhrasingChildren(
        cellNode.children,
        { bold: isHeader },
        theme,
        ctx
      );

      return new TableCell({
        verticalAlign:
          layout?.vertical === 'middle'
            ? VerticalAlignTable.CENTER
            : layout?.vertical ?? VerticalAlignTable.TOP,
        width: {
          size: colWidth,
          type: WidthType.DXA,
        },
        shading: isHeader
          ? {
              type: ShadingType.CLEAR,
              fill: theme.panelColor,
            }
          : rowIndex % 2 === 0
          ? {
              type: ShadingType.CLEAR,
              fill: theme.panelAltColor,
            }
          : undefined,
        margins: {
          top: 100,
          bottom: 100,
          left: 140,
          right: 140,
        },
        children: [
          new Paragraph({
            alignment,
            spacing: { line: 240, after: 40 },
            children: phrasingRuns.length > 0 ? phrasingRuns : [new TextRun('')],
          }),
        ],
      });
    });

    return new TableRow({
      cantSplit: true,
      tableHeader: isHeader && layout?.repeatHeader !== false,
      children: cells,
    });
  });

  return new Table({
    width: {
      size: TOTAL_TABLE_WIDTH_DXA,
      type: WidthType.DXA,
    },
    columnWidths,
    layout: TableLayoutType.FIXED,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: theme.borderColor },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: theme.borderColor },
      left: { style: BorderStyle.SINGLE, size: 4, color: theme.borderColor },
      right: { style: BorderStyle.SINGLE, size: 4, color: theme.borderColor },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: theme.borderLightColor },
      insideVertical: { style: BorderStyle.SINGLE, size: 4, color: theme.borderLightColor },
    },
    rows: tableRows,
  });
}

// ---------------------------------------------------------------------------
// Callouts & Blockquotes
// ---------------------------------------------------------------------------

function extractCalloutType(bqNode: MdastBlockquote): CalloutType | null {
  const hProps = (bqNode.data as { hProperties?: { dataCallout?: unknown } } | undefined)?.hProperties;
  const raw = hProps?.dataCallout;
  if (
    raw === 'note' ||
    raw === 'tip' ||
    raw === 'important' ||
    raw === 'warning' ||
    raw === 'caution'
  ) {
    return raw;
  }
  return null;
}

function isCalloutTitleParagraph(node: RootContent): boolean {
  if (node.type !== 'paragraph') return false;
  const hProps = (node.data as { hProperties?: { className?: unknown } } | undefined)?.hProperties;
  const cls = hProps?.className;
  if (Array.isArray(cls)) return cls.includes('md-callout-title');
  return cls === 'md-callout-title';
}

function convertBlockquote(
  bqNode: MdastBlockquote,
  indentContext: number,
  ctx: DocxRenderContext
): (Paragraph | Table)[] {
  const { theme } = ctx;
  const calloutType = extractCalloutType(bqNode);

  if (calloutType) {
    const palette = getCalloutDocxPalette(calloutType, theme.colorScheme);
    const cellChildren: (Paragraph | Table)[] = [];

    for (const child of bqNode.children) {
      if (child.type === 'paragraph') {
        const isTitle = isCalloutTitleParagraph(child);
        const runs = convertPhrasingChildren(
          child.children,
          isTitle
            ? { bold: true, color: palette.title }
            : { color: theme.textColor },
          theme,
          ctx
        );
        cellChildren.push(
          new Paragraph({
            spacing: { before: isTitle ? 20 : 40, after: isTitle ? 60 : 80, line: 265 },
            children: runs.length > 0 ? runs : [new TextRun('')],
          })
        );
      } else {
        cellChildren.push(...convertBlockNode(child, indentContext + 1, ctx));
      }
    }

    if (cellChildren.length === 0) {
      cellChildren.push(new Paragraph({ children: [new TextRun('')] }));
    }

    return [
      new Table({
        width: { size: TOTAL_TABLE_WIDTH_DXA, type: WidthType.DXA },
        columnWidths: [TOTAL_TABLE_WIDTH_DXA],
        layout: TableLayoutType.FIXED,
        borders: {
          top: { style: BorderStyle.NONE, size: 0, color: 'auto' },
          bottom: { style: BorderStyle.NONE, size: 0, color: 'auto' },
          right: { style: BorderStyle.NONE, size: 0, color: 'auto' },
          left: { style: BorderStyle.SINGLE, size: 24, color: palette.border },
          insideHorizontal: { style: BorderStyle.NONE, size: 0, color: 'auto' },
          insideVertical: { style: BorderStyle.NONE, size: 0, color: 'auto' },
        },
        rows: [
          new TableRow({
            cantSplit: cellChildren.length <= 6,
            children: [
              new TableCell({
                width: { size: TOTAL_TABLE_WIDTH_DXA, type: WidthType.DXA },
                shading: { type: ShadingType.CLEAR, fill: palette.fill },
                margins: { top: 120, bottom: 120, left: 200, right: 180 },
                children: cellChildren,
              }),
            ],
          }),
        ],
      }),
      new Paragraph({ spacing: { before: 0, after: 80 }, children: [] }),
    ];
  }

  // Ordinary blockquote
  const result: (Paragraph | Table)[] = [];
  for (const child of bqNode.children) {
    if (child.type === 'paragraph') {
      const pNode = child as MdastParagraph;
      const runs = convertPhrasingChildren(
        pNode.children,
        { color: theme.quoteColor, italics: true },
        theme,
        ctx
      );
      result.push(
        new Paragraph({
          indent: { left: 720, right: 360 },
          border: {
            left: {
              style: BorderStyle.SINGLE,
              size: 24,
              color: theme.quoteBorderColor,
              space: 16,
            },
          },
          shading: {
            type: ShadingType.CLEAR,
            fill: theme.panelAltColor,
          },
          spacing: { before: 80, after: 80, line: 260 },
          children: runs,
        })
      );
    } else {
      result.push(...convertBlockNode(child, indentContext + 1, ctx));
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Block nodes
// ---------------------------------------------------------------------------

function wordBlockAlignment(node: Heading | MdastParagraph) {
  const alignment = getXmdBlockAlignment(node);
  return alignment === 'justify' ? AlignmentType.BOTH : alignment;
}

function wordParagraphSpacing(
  style: XmdParagraphStyle | undefined,
  fallback: { before?: number; after?: number; line?: number }
) {
  return {
    before: style?.before === undefined ? fallback.before : Math.round(style.before * 20),
    after: style?.after === undefined ? fallback.after : Math.round(style.after * 20),
    line: style?.lineHeight === undefined ? fallback.line : Math.round(style.lineHeight * 240),
  };
}

function wordParagraphRunStyle(style: XmdParagraphStyle | undefined): InlineRunStyle {
  return {
    ...(style?.font && { font: style.font }),
    ...(style?.color && { color: style.color.slice(1).toUpperCase() }),
    ...(style?.size && { size: Math.round(style.size * 2) }),
  };
}

/** Checks if a paragraph contains solely a single standalone image (Markdown, reference, or HTML). */
function extractStandaloneParagraphImage(
  pNode: MdastParagraph,
  ctx: DocxRenderContext
): { url: string; alt: string; width?: number } | null {
  const meaningful = pNode.children.filter(
    (child) => !(child.type === 'text' && child.value.trim() === '')
  );
  if (meaningful.length !== 1) return null;
  const only = meaningful[0];

  if (only.type === 'image') {
    return { url: only.url, alt: only.alt || '' };
  }
  if (only.type === 'imageReference') {
    const def = ctx.definitions.get(only.identifier.toLowerCase());
    if (def?.url) return { url: def.url, alt: only.alt || '' };
  }
  if (only.type === 'html') {
    const imgs = extractHtmlImages(only.value);
    if (imgs.length === 1 && only.value.replace(/<[^>]*>/g, '').trim() === '') {
      return { url: imgs[0].src, alt: imgs[0].alt, width: imgs[0].width };
    }
  }
  return null;
}

/** Converts a single mdast block node into docx elements. */
function convertBlockNode(
  node: RootContent,
  indentContext: number,
  ctx: DocxRenderContext
): (Paragraph | Table)[] {
  const { theme } = ctx;

  switch (node.type as string) {
    case 'heading': {
      const headingNode = node as Heading;
      const cfg = getHeadingConfig(headingNode.depth, theme);
      const style = headingNode.data?.xmdParagraph;
      const runs = convertPhrasingChildren(
        headingNode.children,
        {
          bold: true,
          color: cfg.color,
          size: cfg.size,
          ...wordParagraphRunStyle(style),
        },
        theme,
        ctx
      );
      return [
        new Paragraph({
          heading: cfg.level,
          keepNext: true,
          alignment: wordBlockAlignment(headingNode),
          indent:
            style?.indent === undefined
              ? undefined
              : { firstLine: Math.round(style.indent * 20) },
          spacing: wordParagraphSpacing(style, {
            before: cfg.spacingBefore,
            after: cfg.spacingAfter,
          }),
          children: runs.length > 0 ? runs : [new TextRun('')],
        }),
      ];
    }
    case 'paragraph': {
      const pNode = node as MdastParagraph;
      const standaloneImg = extractStandaloneParagraphImage(pNode, ctx);
      if (standaloneImg) {
        return buildStandaloneImageParagraphs(standaloneImg.url, standaloneImg.alt, ctx, {
          alignment: wordBlockAlignment(pNode) ?? AlignmentType.CENTER,
          requestedWidth: standaloneImg.width,
        });
      }

      const style = pNode.data?.xmdParagraph;
      const runs = convertPhrasingChildren(pNode.children, wordParagraphRunStyle(style), theme, ctx);
      return [
        new Paragraph({
          alignment: wordBlockAlignment(pNode),
          indent:
            style?.indent === undefined
              ? undefined
              : { firstLine: Math.round(style.indent * 20) },
          spacing: wordParagraphSpacing(style, { line: 276, after: 120 }),
          children: runs.length > 0 ? runs : [new TextRun('')],
        }),
      ];
    }
    case 'math': {
      const mathNode = node as unknown as MathMdastNode;
      return [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 140, after: 140 },
          children: [convertLatexToDocxMath(mathNode.value || '')],
        }),
      ];
    }
    case 'list': {
      return convertList(node as MdastList, indentContext, ctx);
    }
    case 'blockquote': {
      return convertBlockquote(node as MdastBlockquote, indentContext, ctx);
    }
    case 'code': {
      return convertCodeBlock(node as MdastCode, ctx);
    }
    case 'table': {
      return [convertTable(node as MdastTable, ctx)];
    }
    case 'thematicBreak': {
      return [
        new Paragraph({
          spacing: { before: 200, after: 200 },
          border: {
            bottom: {
              style: BorderStyle.SINGLE,
              size: 6,
              color: theme.borderColor,
              space: 1,
            },
          },
        }),
      ];
    }
    case 'html': {
      const htmlNode = node as Html;
      if (isXmdReviewMarker(htmlNode.value) || isXmdDocumentThemeMarker(htmlNode.value)) {
        return [];
      }
      // Block-level HTML <img> tags
      const htmlImgs = extractHtmlImages(htmlNode.value);
      if (htmlImgs.length > 0) {
        const imgBlocks: Paragraph[] = [];
        for (const img of htmlImgs) {
          imgBlocks.push(
            ...buildStandaloneImageParagraphs(img.src, img.alt, ctx, {
              requestedWidth: img.width,
            })
          );
        }
        return imgBlocks;
      }
      if (/^<!--[\s\S]*-->$/.test(htmlNode.value.trim())) {
        return [];
      }
      const plainText = htmlNode.value.replace(/<[^>]*>/g, '').trim();
      if (plainText) {
        return [
          new Paragraph({
            spacing: { line: 276, after: 120 },
            children: [new TextRun(plainText)],
          }),
        ];
      }
      return [];
    }
    case 'definition':
    case 'footnoteDefinition':
      return [];
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Preload AST resources (definitions, images, Mermaid diagrams)
// ---------------------------------------------------------------------------

async function prepareDocxContext(
  tree: Root,
  theme: DocxTheme,
  lang: string | undefined,
  options: DocxExportOptions
): Promise<DocxRenderContext> {
  const definitions = new Map<string, { url: string; title?: string | null }>();
  const footnoteDefinitions = new Map<string, FootnoteDefinition>();
  const imageUrls = new Set<string>();
  const mermaidNodes: MdastCode[] = [];

  const collect = (parent: Parent): void => {
    for (const node of parent.children) {
      if (node.type === 'definition') {
        const def = node as Definition;
        const key = def.identifier.toLowerCase();
        if (!definitions.has(key)) {
          definitions.set(key, { url: def.url, title: def.title });
        }
      } else if (node.type === 'footnoteDefinition') {
        const fn = node as FootnoteDefinition;
        footnoteDefinitions.set(fn.identifier.toLowerCase(), fn);
      } else if (node.type === 'image') {
        if (node.url) imageUrls.add(node.url);
      } else if (node.type === 'html') {
        for (const img of extractHtmlImages(node.value)) {
          imageUrls.add(img.src);
        }
      } else if (
        node.type === 'code' &&
        typeof node.lang === 'string' &&
        node.lang.trim().toLowerCase() === 'mermaid'
      ) {
        mermaidNodes.push(node as MdastCode);
      }

      if ('children' in node && Array.isArray(node.children)) {
        collect(node as Parent);
      }
    }
  };
  collect(tree);

  // Second pass: resolve imageReference URLs from collected definitions
  const collectImageRefs = (parent: Parent): void => {
    for (const node of parent.children) {
      if (node.type === 'imageReference') {
        const def = definitions.get((node as ImageReference).identifier.toLowerCase());
        if (def?.url) imageUrls.add(def.url);
      }
      if ('children' in node && Array.isArray(node.children)) {
        collectImageRefs(node as Parent);
      }
    }
  };
  collectImageRefs(tree);

  // Default remote image fetching on in real runtime (Tauri / Browser), off in headless Node unit tests
  // unless explicitly enabled or a custom loader is injected.
  const allowRemote =
    options.allowRemoteImages ?? (isTauri() || typeof window !== 'undefined');
  const imageLoader =
    options.loadImage ??
    ((src: string) =>
      loadImageForExport(src, {
        sourceFilePath: options.sourceFilePath,
        allowRemote,
      }));
  const diagramBg = theme.colorScheme === 'dark' ? '#111827' : theme.colorScheme === 'sepia' ? '#f4ecd8' : '#ffffff';

  const images = new Map<string, DocxPreparedImage>();
  await Promise.all(
    Array.from(imageUrls).map(async (url) => {
      try {
        const loaded = await imageLoader(url);
        if (!loaded) return;
        const prepared = await prepareImageForDocx(loaded, { backgroundColor: diagramBg });
        if (prepared) {
          images.set(url, prepared);
        }
      } catch {
        // Leave missing/corrupt image to graceful fallback
      }
    })
  );

  // Render Mermaid diagrams sequentially (mermaid.initialize is global)
  const mermaidImages = new Map<MdastCode, DocxPreparedImage>();
  const mermaidRenderer = options.renderMermaid ?? renderMermaidForExport;
  const mermaidRasterizer = options.rasterizeMermaid ?? rasterizeMermaidToPng;

  for (const codeNode of mermaidNodes) {
    try {
      const rendered = await mermaidRenderer(codeNode.value, {
        colorScheme: theme.colorScheme,
      });
      if (!rendered) continue;
      const png = await mermaidRasterizer(rendered, {
        colorScheme: theme.colorScheme,
      });
      if (png && png.bytes.length > 0) {
        mermaidImages.set(codeNode, {
          bytes: png.bytes,
          type: 'png',
          width: png.width,
          height: png.height,
        });
      }
    } catch {
      // Fallback to source code block on failure
    }
  }

  return {
    theme,
    colorScheme: theme.colorScheme,
    lang,
    definitions,
    footnoteDefinitions,
    footnoteOrder: [],
    images,
    mermaidImages,
  };
}

/**
 * Exports a markdown string to OOXML .docx binary format (Uint8Array).
 *
 * Passing no `style` preserves the legacy document appearance (Microsoft YaHei,
 * 11pt, page-number footer, no cover/TOC/header). An explicit style controls
 * the document font/size/colors and the optional cover, TOC, header, and
 * footer; `pageNumbers: false` removes the footer instead of leaving it on.
 */
export async function exportMarkdownToDocx(
  markdown: string,
  title: string,
  lang?: string,
  style?: ExportStyle,
  options: DocxExportOptions = {}
): Promise<Uint8Array> {
  const normalizedStyle = style ? validateExportStyle(style) : readXmdDocumentTheme(markdown);
  const theme = normalizedStyle ? createDocxTheme(normalizedStyle) : LEGACY_DOCX_THEME;
  const withMath = hasPotentialMathSyntax(markdown);

  // Front matter parses to a `yaml` node, which convertBlockNode ignores, so
  // the metadata block never reaches the document body.
  const parser = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkFrontmatter, ['yaml', 'toml']);

  if (withMath) {
    parser.use(remarkMath);
  }
  parser.use(remarkCjkFriendlyEmphasis);

  const tree = parser.parse(markdown) as Root;
  tree.children = tree.children.filter(
    (node) =>
      node.type !== 'html' ||
      (!isXmdReviewMarker(node.value) && !isXmdDocumentThemeMarker(node.value))
  );
  transformCallouts(tree, lang);
  transformExportHtmlBreaks(tree);
  transformXmdAlignment(tree);
  transformXmdParagraph(tree);
  transformXmdTable(tree);
  transformXmdTypography(tree);

  const ctx = await prepareDocxContext(tree, theme, lang, options);

  const content: FileChild[] = [];
  for (const node of tree.children) {
    if (node.type === 'html' && isXmdPageBreak(node.value)) {
      content.push(new Paragraph({ children: [new PageBreak()] }));
      continue;
    }
    const elements = convertBlockNode(node, 0, ctx);
    content.push(...elements);
  }

  // Append referenced GFM footnotes at the end of the document.
  if (ctx.footnoteOrder.length > 0) {
    const resolvedFootnotes = ctx.footnoteOrder
      .map((key, idx) => ({ num: idx + 1, def: ctx.footnoteDefinitions.get(key) }))
      .filter((item): item is { num: number; def: FootnoteDefinition } => Boolean(item.def));

    if (resolvedFootnotes.length > 0) {
      content.push(
        new Paragraph({
          spacing: { before: 240, after: 100 },
          border: {
            top: { style: BorderStyle.SINGLE, size: 6, color: theme.borderColor, space: 8 },
          },
          children: [
            new TextRun({
              text: getDocxFootnotesLabel(lang),
              bold: true,
              size: 20,
              color: theme.mutedColor,
            }),
          ],
        })
      );

      for (const { num, def } of resolvedFootnotes) {
        const firstChild = def.children[0];
        if (firstChild && firstChild.type === 'paragraph') {
          const runs = convertPhrasingChildren(
            firstChild.children,
            { size: 18, color: theme.mutedColor },
            theme,
            ctx
          );
          content.push(
            new Paragraph({
              spacing: { before: 40, after: 60, line: 240 },
              indent: { left: 360, hanging: 360 },
              children: [
                new TextRun({
                  text: `[${num}] `,
                  bold: true,
                  size: 18,
                  color: theme.linkColor,
                }),
                ...runs,
              ],
            })
          );
          for (const extra of def.children.slice(1)) {
            content.push(...convertBlockNode(extra, 1, ctx));
          }
        }
      }
    }
  }

  const bodyChildren: FileChild[] = [];
  const documentTitle = title || 'Markdown Document';

  if (normalizedStyle?.cover) {
    const coverDate = new Date().toISOString().slice(0, 10);
    bodyChildren.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 2400, after: 240 },
        children: [
          new TextRun({
            text: documentTitle,
            bold: true,
            font: theme.font,
            size: 56,
            color: theme.headingColors[0],
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [
          new TextRun({
            text: coverDate,
            font: theme.font,
            size: 22,
            color: theme.mutedColor,
          }),
        ],
      }),
      new Paragraph({ children: [new PageBreak()] })
    );
  }

  if (normalizedStyle?.toc) {
    const tocLabel = getDocxTocLabel(lang);
    bodyChildren.push(
      new Paragraph({
        spacing: { before: 120, after: 200 },
        children: [
          new TextRun({
            text: tocLabel,
            bold: true,
            font: theme.font,
            size: 30,
            color: theme.headingColors[0],
          }),
        ],
      }),
      new TableOfContents(tocLabel, {
        hyperlink: true,
        headingStyleRange: '1-3',
      }),
      new Paragraph({ children: [new PageBreak()] })
    );
  }

  bodyChildren.push(...content);

  // If document was completely empty, include at least one empty paragraph.
  if (bodyChildren.length === 0) {
    bodyChildren.push(new Paragraph({ children: [new TextRun('')] }));
  }

  const showPageNumbers = normalizedStyle ? normalizedStyle.pageNumbers : true;
  const header = normalizedStyle?.headerText
    ? {
        default: new Header({
          children: [
            new Paragraph({
              border: {
                bottom: {
                  style: BorderStyle.SINGLE,
                  size: 4,
                  color: theme.borderColor,
                  space: 4,
                },
              },
              children: [
                new TextRun({
                  text: normalizedStyle.headerText,
                  font: theme.font,
                  size: 18,
                  color: theme.mutedColor,
                }),
              ],
            }),
          ],
        }),
      }
    : undefined;
  const footer = showPageNumbers
    ? {
        default: new Footer({
          children: [
            new Paragraph({
              alignment: AlignmentType.RIGHT,
              children: [
                new TextRun({
                  children: [PageNumber.CURRENT, ' / ', PageNumber.TOTAL_PAGES],
                  size: 18,
                  color: '94A3B8',
                }),
              ],
            }),
          ],
        }),
      }
    : undefined;

  const doc = new Document({
    creator: 'Markdown Editor',
    title: documentTitle,
    ...(normalizedStyle?.toc ? { features: { updateFields: true } } : {}),
    numbering: {
      config: NUMBERING_CONFIG,
    },
    styles: {
      default: {
        document: {
          run: {
            font: theme.font,
            size: theme.size,
            color: theme.textColor,
          },
          paragraph: {
            spacing: {
              line: 276, // 1.15
              after: 120, // 6pt
            },
          },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: 11906, // A4 Width in DXA
              height: 16838, // A4 Height in DXA
            },
            margin: {
              top: 1440, // 1 inch (25.4mm)
              right: 1440,
              bottom: 1440,
              left: 1440,
            },
          },
        },
        ...(header ? { headers: header } : {}),
        ...(footer ? { footers: footer } : {}),
        children: bodyChildren,
      },
    ],
  });

  const blob = await Packer.toBlob(doc);
  const arrayBuffer = await blob.arrayBuffer();
  return new Uint8Array(arrayBuffer);
}
