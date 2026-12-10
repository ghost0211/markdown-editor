import type { Element, Root as HastRoot } from 'hast';
import type { Code, Parent, Root as MdastRoot, RootContent } from 'mdast';
import { sanitizeDataImageUrl } from '@/lib/export/exportMedia';
import {
  renderMermaidForExport,
  type MermaidExportOptions,
  type MermaidExportRenderer,
  type RenderedMermaid,
} from '@/lib/export/exportMermaid';
import { renderMathToMathMl } from '@/lib/export/exportMath';

export interface ExportSlotStore {
  nonce: string;
  blockSlots: Map<string, string>;
  inlineSlots: Map<string, string>;
  dataImages: Map<string, string>;
}

export function createExportSlotStore(): ExportSlotStore {
  let randomPart = '';
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      randomPart = crypto.randomUUID().replace(/-/g, '');
    }
  } catch {
    // fallback below
  }
  if (!randomPart) {
    randomPart =
      Date.now().toString(36) +
      Math.random().toString(36).slice(2) +
      Math.random().toString(36).slice(2);
  }
  return {
    nonce: randomPart,
    blockSlots: new Map(),
    inlineSlots: new Map(),
    dataImages: new Map(),
  };
}

interface MathMdastNode {
  type: 'math' | 'inlineMath';
  value: string;
}

export interface RemarkExportEnhancementsOptions {
  store: ExportSlotStore;
  mermaid?: MermaidExportOptions & {
    renderer?: MermaidExportRenderer;
    /** Custom formatter to wrap a rendered Mermaid diagram into HTML. */
    formatDiagram?: (rendered: RenderedMermaid) => Promise<string | null> | string | null;
  };
  enableMath?: boolean;
}

function isMermaidCode(node: RootContent): node is Code {
  return node.type === 'code' && typeof node.lang === 'string' && node.lang.trim().toLowerCase() === 'mermaid';
}

function isMathCode(node: RootContent): node is Code {
  return node.type === 'code' && typeof node.lang === 'string' && node.lang.trim().toLowerCase() === 'math';
}

/**
 * Remark plugin that pre-renders Mermaid diagrams and LaTeX math nodes into
 * nonce-protected slot tokens. The actual safe SVG/MathML markup is substituted
 * only after `rehype-sanitize` finishes, guaranteeing both zero XSS bypass and
 * zero corruption of valid SVG/MathML tags.
 */
export function remarkExportRichBlocks(options: RemarkExportEnhancementsOptions) {
  const { store, mermaid: mermaidOpts, enableMath = true } = options;
  const mermaidRenderer = mermaidOpts?.renderer ?? renderMermaidForExport;

  return async (tree: MdastRoot) => {
    const mermaidJobs: Array<{ parent: Parent; index: number; code: string }> = [];

    const walk = (parent: Parent): void => {
      for (let i = 0; i < parent.children.length; i++) {
        const child = parent.children[i] as RootContent | MathMdastNode;

        if (isMermaidCode(child as RootContent)) {
          mermaidJobs.push({ parent, index: i, code: (child as Code).value });
          continue;
        }

        if (enableMath && isMathCode(child as RootContent)) {
          const token = `EXPORT_BLOCK_SLOT_${store.nonce}_${store.blockSlots.size}`;
          store.blockSlots.set(token, renderMathToMathMl((child as Code).value, true));
          parent.children[i] = {
            type: 'paragraph',
            children: [{ type: 'text', value: token }],
          };
          continue;
        }

        if (enableMath && child.type === 'math') {
          const token = `EXPORT_BLOCK_SLOT_${store.nonce}_${store.blockSlots.size}`;
          store.blockSlots.set(token, renderMathToMathMl((child as MathMdastNode).value, true));
          parent.children[i] = {
            type: 'paragraph',
            children: [{ type: 'text', value: token }],
          };
          continue;
        }

        if (enableMath && child.type === 'inlineMath') {
          const token = `EXPORT_INLINE_SLOT_${store.nonce}_${store.inlineSlots.size}`;
          store.inlineSlots.set(token, renderMathToMathMl((child as MathMdastNode).value, false));
          parent.children[i] = {
            type: 'text',
            value: token,
          } as RootContent;
          continue;
        }

        if ('children' in child && Array.isArray(child.children)) {
          walk(child as Parent);
        }
      }
    };

    walk(tree);

    for (const job of mermaidJobs) {
      const rendered = await mermaidRenderer(job.code, mermaidOpts);
      if (!rendered) continue;
      const html = mermaidOpts?.formatDiagram
        ? await mermaidOpts.formatDiagram(rendered)
        : `<figure class="export-mermaid">${rendered.svg}</figure>`;
      if (!html) continue;

      const token = `EXPORT_BLOCK_SLOT_${store.nonce}_${store.blockSlots.size}`;
      store.blockSlots.set(token, html);
      job.parent.children[job.index] = {
        type: 'paragraph',
        children: [{ type: 'text', value: token }],
      };
    }
  };
}

function walkHast(node: HastRoot | Element, visit: (el: Element, parent: HastRoot | Element) => void): void {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    visit(child, node);
    walkHast(child, visit);
  }
}

/**
 * Runs BEFORE `rehype-sanitize`: validates and stashes safe `data:image/...`
 * URLs behind a temporary `https://` sentinel so the sanitizer never strips
 * `.xmd` embedded images while still rejecting `data:text/html` and event attrs.
 */
export function rehypePreserveSafeDataImages(store: ExportSlotStore) {
  return (tree: HastRoot) => {
    walkHast(tree, (el) => {
      if (el.tagName !== 'img') return;
      const rawSrc = el.properties?.src;
      if (typeof rawSrc !== 'string' || !/^data:/i.test(rawSrc.trim())) return;

      const safeUrl = sanitizeDataImageUrl(rawSrc);
      if (!safeUrl) {
        // Leave untrusted data: URLs untouched so rehypeSanitize removes them.
        return;
      }

      const sentinel = `https://export-data-image.invalid/${store.nonce}/${store.dataImages.size}`;
      store.dataImages.set(sentinel, safeUrl);
      el.properties = { ...el.properties, src: sentinel };
    });
  };
}

/**
 * Runs AFTER `rehype-sanitize`: restores validated `data:image/...` URLs.
 */
export function rehypeRestoreSafeDataImages(store: ExportSlotStore) {
  return (tree: HastRoot) => {
    if (store.dataImages.size === 0) return;
    walkHast(tree, (el) => {
      if (el.tagName !== 'img') return;
      const src = el.properties?.src;
      if (typeof src !== 'string') return;
      const original = store.dataImages.get(src);
      if (original) {
        el.properties = { ...el.properties, src: original };
      }
    });
  };
}

/**
 * Annotates `<pre>` wrappers with `data-language` derived from the inner
 * `<code class="language-...">` so CSS can display a clean language badge
 * without changing the `<pre><code>` DOM structure.
 */
export function rehypeAnnotateCodeLanguage() {
  return (tree: HastRoot) => {
    walkHast(tree, (el) => {
      if (el.tagName !== 'pre') return;
      const codeEl = el.children.find(
        (child): child is Element => child.type === 'element' && child.tagName === 'code'
      );
      if (!codeEl) return;
      const rawClass: unknown = codeEl.properties?.className;
      const classes = Array.isArray(rawClass)
        ? rawClass.map(String)
        : typeof rawClass === 'string'
        ? rawClass.split(/\s+/)
        : [];
      for (const cls of classes) {
        const m = /^language-([a-z0-9_#+.-]+)$/i.exec(cls);
        if (m && m[1].toLowerCase() !== 'text' && m[1].toLowerCase() !== 'plaintext') {
          el.properties = { ...el.properties, dataLanguage: m[1].toUpperCase() };
          break;
        }
      }
    });
  };
}

/**
 * Substitutes all nonce-protected block and inline slots back into the final
 * HTML string produced by `rehype-stringify`.
 */
export function hydrateExportSlots(html: string, store: ExportSlotStore): string {
  let result = html;
  for (const [token, markup] of store.blockSlots) {
    const wrapped = `<p>${token}</p>`;
    if (result.includes(wrapped)) {
      result = result.replace(wrapped, () => markup);
    } else if (result.includes(token)) {
      result = result.replace(token, () => markup);
    }
  }
  for (const [token, markup] of store.inlineSlots) {
    if (result.includes(token)) {
      result = result.replace(token, () => markup);
    }
  }
  return result;
}
