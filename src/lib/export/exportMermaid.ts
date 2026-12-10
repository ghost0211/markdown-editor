import type { ExportColorScheme } from '@/lib/exportStyle';
import { sanitizeSvgMarkup } from '@/lib/export/exportMedia';
import {
  normalizeSvgForExport,
  parseSvgDimensions,
  renderSvgToPngBytes,
} from '@/lib/export/mermaidExporter';

function cleanupMermaidTempElements(id: string): void {
  if (typeof document === 'undefined') return;
  document.getElementById(id)?.remove();
  document.getElementById(`d${id}`)?.remove();
}

export interface MermaidExportOptions {
  colorScheme?: ExportColorScheme;
}

export interface RenderedMermaid {
  svg: string;
  width: number;
  height: number;
}

export type MermaidExportRenderer = (
  code: string,
  options?: MermaidExportOptions
) => Promise<RenderedMermaid | null>;

const MERMAID_EXPORT_FONT_FAMILY =
  '"Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Segoe UI", Arial, sans-serif';

let exportMermaidCounter = 0;
let mermaidRenderQueue: Promise<unknown> = Promise.resolve();

function nextExportMermaidId(): string {
  exportMermaidCounter += 1;
  return `export-mermaid-${Date.now().toString(36)}-${exportMermaidCounter}`;
}

export function getMermaidBackgroundForScheme(scheme: ExportColorScheme = 'light'): string {
  if (scheme === 'dark') return '#111827';
  if (scheme === 'sepia') return '#f4ecd8';
  return '#ffffff';
}

function getMermaidThemeForScheme(scheme: ExportColorScheme = 'light'): 'default' | 'dark' | 'neutral' {
  if (scheme === 'dark') return 'dark';
  if (scheme === 'sepia') return 'neutral';
  return 'default';
}

/**
 * Ensures the SVG carries an explicit `viewBox` and responsive inline sizing
 * so it never clips or overflows an A4 page in HTML/PDF output.
 */
export function prepareSvgForInlineExport(svgMarkup: string): RenderedMermaid {
  const safeSvg = normalizeSvgForExport(sanitizeSvgMarkup(svgMarkup));
  const { width, height } = parseSvgDimensions(safeSvg);
  const openTagMatch = /^<svg\b[^>]*>/i.exec(safeSvg);
  if (!openTagMatch) {
    return { svg: safeSvg, width, height };
  }

  let openTag = openTagMatch[0];
  if (!/\bviewBox=/i.test(openTag)) {
    openTag = openTag.replace(/>$/, ` viewBox="0 0 ${width} ${height}">`);
  }

  // Strip Mermaid's fixed width/height/style attributes that fight print scaling,
  // then set explicit viewBox-matched intrinsic width/height with responsive CSS.
  openTag = openTag
    .replace(/\s+width=["'][^"']*["']/gi, '')
    .replace(/\s+height=["'][^"']*["']/gi, '')
    .replace(/\s+style=["'][^"']*["']/gi, '')
    .replace(/>$/, ` width="${width}" height="${height}" style="max-width:100%;height:auto;display:block;margin:0 auto;">`);

  return {
    svg: openTag + safeSvg.slice(openTagMatch[0].length),
    width,
    height,
  };
}

/**
 * Renders a Mermaid diagram source to clean, self-contained SVG markup.
 *
 * Uses pure-SVG text labels (`htmlLabels: false`) so:
 * - HTML & PDF exports contain crisp, font-safe vector graphics without
 *   `<foreignObject>` clipping;
 * - Canvas rasterization to PNG (for DOCX & RichText) never hits cross-origin
 *   canvas taint or missing CSS font sizing.
 *
 * Returns `null` cleanly in non-DOM environments (SSR / Node tests) or when a
 * diagram has syntax errors so callers can fall back to rendering the source code.
 */
export async function renderMermaidForExport(
  code: string,
  options: MermaidExportOptions = {}
): Promise<RenderedMermaid | null> {
  const trimmed = code.trim();
  if (!trimmed) return null;
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return null;
  }

  const scheme = options.colorScheme ?? 'light';
  const task = mermaidRenderQueue.then(async (): Promise<RenderedMermaid | null> => {
    const id = nextExportMermaidId();
    // Create an off-screen visible container so SVG getBBox() returns accurate
    // metrics for CJK text labels.
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'position:fixed;left:-10000px;top:0;width:1200px;visibility:hidden;pointer-events:none;font-family:' +
      MERMAID_EXPORT_FONT_FAMILY +
      ';';
    document.body.appendChild(host);

    try {
      const mermaid = (await import('mermaid')).default;
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        theme: getMermaidThemeForScheme(scheme),
        fontFamily: MERMAID_EXPORT_FONT_FAMILY,
        htmlLabels: false,
        flowchart: {
          htmlLabels: false,
          useMaxWidth: true,
          padding: 16,
          wrappingWidth: 280,
        },
        sequence: {
          useMaxWidth: true,
        },
        class: {
          htmlLabels: false,
        },
        themeVariables: {
          fontFamily: MERMAID_EXPORT_FONT_FAMILY,
          fontSize: '14px',
        },
      });

      const { svg } = await mermaid.render(id, trimmed, host);
      if (!svg || !/<svg\b/i.test(svg)) {
        return null;
      }
      return prepareSvgForInlineExport(svg);
    } catch {
      return null;
    } finally {
      host.remove();
      cleanupMermaidTempElements(id);
    }
  });

  mermaidRenderQueue = task.catch(() => null);
  return task;
}

/**
 * Rasterizes a rendered Mermaid diagram into high-DPI PNG bytes suitable for
 * DOCX / RichText embedding. Caps canvas dimensions to avoid browser memory
 * limits on very wide or tall diagrams.
 */
export async function rasterizeMermaidToPng(
  rendered: RenderedMermaid,
  options: MermaidExportOptions = {}
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return null;
  }
  const maxDim = Math.max(rendered.width, rendered.height, 1);
  const scale = Math.min(2.5, Math.max(1, Math.floor((3600 / maxDim) * 10) / 10));
  const backgroundColor = getMermaidBackgroundForScheme(options.colorScheme);
  try {
    const bytes = await renderSvgToPngBytes(rendered.svg, { scale, backgroundColor });
    return {
      bytes,
      width: rendered.width,
      height: rendered.height,
    };
  } catch {
    return null;
  }
}
