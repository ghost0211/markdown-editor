import katex from 'katex';
import {
  Math as DocxMath,
  MathCurlyBrackets,
  MathFraction,
  MathIntegral,
  MathRadical,
  MathRoundBrackets,
  MathRun,
  MathSquareBrackets,
  MathSubScript,
  MathSubSuperScript,
  MathSum,
  MathSuperScript,
  type MathComponent,
} from 'docx';

/**
 * Renders a LaTeX math expression to standalone MathML markup via KaTeX.
 *
 * Using standard MathML (`output: 'mathml'`) produces crisp vector typesetting
 * in Chromium/Edge PDF exports and all modern browsers with zero external webfont
 * dependencies and zero CSS bloat.
 */
export function renderMathToMathMl(latex: string, displayMode: boolean): string {
  const source = latex.trim();
  if (!source) return '';
  try {
    const rendered = katex.renderToString(source, {
      displayMode,
      output: 'mathml',
      throwOnError: false,
      strict: 'ignore',
    });
    return displayMode
      ? `<div class="export-math-display">${rendered}</div>`
      : `<span class="export-math-inline">${rendered}</span>`;
  } catch {
    const escaped = source
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return displayMode
      ? `<div class="export-math-display"><code>${escaped}</code></div>`
      : `<code class="export-math-inline">${escaped}</code>`;
  }
}

// ---------------------------------------------------------------------------
// LaTeX -> Word OMML (docx Math) converter
// ---------------------------------------------------------------------------

const LATEX_SYMBOL_MAP: Record<string, string> = {
  // Lowercase Greek
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  // Uppercase Greek
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Operators & relations
  pm: '±', mp: '∓', times: '×', div: '÷', cdot: '·', ast: '∗', star: '⋆',
  circ: '∘', bullet: '•', oplus: '⊕', otimes: '⊗',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
  ll: '≪', gg: '≫', prec: '≺', succ: '≻',
  // Set & logic
  forall: '∀', exists: '∃', neg: '¬', lnot: '¬', land: '∧', wedge: '∧',
  lor: '∨', vee: '∨', in: '∈', notin: '∉', ni: '∋',
  subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇',
  cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅',
  // Calculus & special
  infty: '∞', partial: '∂', nabla: '∇', aleph: 'ℵ', hbar: 'ℏ',
  ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', wp: '℘', angle: '∠', triangle: '△',
  perp: '⊥', parallel: '∥', mid: '∣', nmid: '∤',
  prod: '∏', coprod: '∐', iint: '∬', iiint: '∭', oint: '∮',
  // Arrows
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔',
  implies: '⇒', mapsto: '↦', uparrow: '↑', downarrow: '↓',
  // Dots & spaces
  cdots: '⋯', ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
  quad: '  ', qquad: '    ', ',': ' ', ';': ' ', ':': ' ', '!': '',
  ' ': ' ', '{': '{', '}': '}', '%': '%', '&': '&', '#': '#', '_': '_', '$': '$',
  '|': '‖', langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
  // Common functions
  sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc',
  arcsin: 'arcsin', arccos: 'arccos', arctan: 'arctan',
  sinh: 'sinh', cosh: 'cosh', tanh: 'tanh',
  log: 'log', ln: 'ln', exp: 'exp', lim: 'lim', sup: 'sup', inf: 'inf',
  max: 'max', min: 'min', det: 'det', dim: 'dim', ker: 'ker', arg: 'arg',
  gcd: 'gcd', mod: 'mod', pmod: 'mod',
};

const BLACKBOARD_BOLD: Record<string, string> = {
  R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', E: '𝔼', F: '𝔽', H: 'ℍ',
};

const TEXT_WRAPPER_COMMANDS = new Set([
  'text', 'textrm', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathit',
  'mathsf', 'mathtt', 'mathcal', 'mathfrak', 'boldsymbol', 'operatorname',
  'bm', 'rm', 'bf', 'it',
]);

const ACCENT_COMBINING: Record<string, string> = {
  hat: '\u0302',
  bar: '\u0304',
  overline: '\u0304',
  vec: '\u20d7',
  dot: '\u0307',
  ddot: '\u0308',
  tilde: '\u0303',
  widehat: '\u0302',
  widetilde: '\u0303',
};

class LatexParser {
  private pos = 0;

  constructor(private readonly src: string) {}

  parseAll(): MathComponent[] {
    return this.parseSequence(null);
  }

  private skipSpaces(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos])) {
      this.pos += 1;
    }
  }

  private peek(): string {
    return this.src[this.pos] ?? '';
  }

  private readCommand(): string {
    // Assumes current char is '\'
    this.pos += 1;
    if (this.pos >= this.src.length) return '';
    const ch = this.src[this.pos];
    if (!/[a-zA-Z]/.test(ch)) {
      this.pos += 1;
      return ch;
    }
    const start = this.pos;
    while (this.pos < this.src.length && /[a-zA-Z]/.test(this.src[this.pos])) {
      this.pos += 1;
    }
    return this.src.slice(start, this.pos);
  }

  private readGroupText(): string {
    this.skipSpaces();
    if (this.peek() !== '{') {
      if (this.peek() === '\\') return '\\' + this.readCommand();
      return this.src[this.pos++] ?? '';
    }
    this.pos += 1; // skip '{'
    let depth = 1;
    const start = this.pos;
    while (this.pos < this.src.length && depth > 0) {
      const ch = this.src[this.pos++];
      if (ch === '\\' && this.pos < this.src.length) {
        this.pos += 1;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
      }
    }
    return this.src.slice(start, Math.max(start, this.pos - 1));
  }

  private readOptionalBracket(): MathComponent[] | undefined {
    this.skipSpaces();
    if (this.peek() !== '[') return undefined;
    this.pos += 1;
    return this.parseSequence(']');
  }

  private parseArg(): MathComponent[] {
    this.skipSpaces();
    if (this.pos >= this.src.length) return [new MathRun('')];
    if (this.peek() === '{') {
      this.pos += 1;
      const inner = this.parseSequence('}');
      return inner.length > 0 ? inner : [new MathRun('')];
    }
    const atom = this.parseAtom();
    return atom ? [atom] : [new MathRun('')];
  }

  private readScripts(): { sub?: MathComponent[]; sup?: MathComponent[] } {
    let sub: MathComponent[] | undefined;
    let sup: MathComponent[] | undefined;
    for (let i = 0; i < 2; i++) {
      this.skipSpaces();
      const ch = this.peek();
      if (ch === '_' && !sub) {
        this.pos += 1;
        sub = this.parseArg();
      } else if (ch === '^' && !sup) {
        this.pos += 1;
        sup = this.parseArg();
      } else {
        break;
      }
    }
    return { sub, sup };
  }

  private parseSequence(stopChar: string | null): MathComponent[] {
    const out: MathComponent[] = [];
    while (this.pos < this.src.length) {
      const ch = this.peek();
      if (stopChar && ch === stopChar) {
        this.pos += 1;
        break;
      }
      if (stopChar === '\\right' && this.src.startsWith('\\right', this.pos)) {
        this.pos += 6;
        this.skipSpaces();
        // consume closing delimiter
        if (this.peek() === '\\') this.readCommand();
        else if (this.pos < this.src.length) this.pos += 1;
        break;
      }
      if (/\s/.test(ch)) {
        this.pos += 1;
        continue;
      }
      if (ch === '&') {
        this.pos += 1;
        out.push(new MathRun('  '));
        continue;
      }
      const atom = this.parseAtomWithScripts();
      if (atom) out.push(atom);
    }
    return out;
  }

  private parseAtomWithScripts(): MathComponent | null {
    const base = this.parseAtom();
    if (!base) return null;

    const { sub, sup } = this.readScripts();
    if (sub && sup) {
      return new MathSubSuperScript({ children: [base], subScript: sub, superScript: sup });
    }
    if (sup) {
      return new MathSuperScript({ children: [base], superScript: sup });
    }
    if (sub) {
      return new MathSubScript({ children: [base], subScript: sub });
    }
    return base;
  }

  private parseAtom(): MathComponent | null {
    this.skipSpaces();
    if (this.pos >= this.src.length) return null;
    const ch = this.peek();

    if (ch === '{') {
      this.pos += 1;
      const children = this.parseSequence('}');
      if (children.length === 0) return new MathRun('');
      if (children.length === 1) return children[0];
      return new MathRun(flattenToText(children));
    }

    if (ch === '\\') {
      const cmd = this.readCommand();
      return this.handleCommand(cmd);
    }

    // Consume plain token characters (single letter/digit or operator so x^2 attaches to 'x')
    this.pos += 1;
    if (ch === '-') return new MathRun('−');
    return new MathRun(ch);
  }

  private handleCommand(cmd: string): MathComponent | null {
    if (!cmd) return null;

    if (cmd === '\\') {
      // Line break inside aligned/cases/matrix
      return new MathRun('; ');
    }

    if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
      const numerator = this.parseArg();
      const denominator = this.parseArg();
      return new MathFraction({ numerator, denominator });
    }

    if (cmd === 'binom' || cmd === 'dbinom' || cmd === 'tbinom') {
      const top = this.parseArg();
      const bottom = this.parseArg();
      return new MathRoundBrackets({
        children: [new MathFraction({ numerator: top, denominator: bottom })],
      });
    }

    if (cmd === 'sqrt') {
      const degree = this.readOptionalBracket();
      const children = this.parseArg();
      return new MathRadical({ children, ...(degree ? { degree } : {}) });
    }

    if (cmd === 'sum') {
      const { sub, sup } = this.readScripts();
      return new MathSum({
        children: [new MathRun('')],
        ...(sub ? { subScript: sub } : {}),
        ...(sup ? { superScript: sup } : {}),
      });
    }

    if (cmd === 'int') {
      const { sub, sup } = this.readScripts();
      return new MathIntegral({
        children: [new MathRun('')],
        ...(sub ? { subScript: sub } : {}),
        ...(sup ? { superScript: sup } : {}),
      });
    }

    if (cmd === 'left') {
      this.skipSpaces();
      const open = this.peek() === '\\' ? this.readCommand() : (this.src[this.pos++] ?? '');
      const children = this.parseSequence('\\right');
      const safeChildren = children.length > 0 ? children : [new MathRun('')];
      if (open === '(') return new MathRoundBrackets({ children: safeChildren });
      if (open === '[') return new MathSquareBrackets({ children: safeChildren });
      if (open === '{') return new MathCurlyBrackets({ children: safeChildren });
      return new MathRoundBrackets({ children: safeChildren });
    }

    if (cmd === 'right') {
      // Stray \right delimiter
      this.skipSpaces();
      if (this.peek() === '\\') this.readCommand();
      else if (this.pos < this.src.length) this.pos += 1;
      return null;
    }

    if (cmd === 'begin') {
      const env = this.readGroupText().trim();
      const endToken = `\\end{${env}}`;
      const endIdx = this.src.indexOf(endToken, this.pos);
      const body = endIdx >= 0 ? this.src.slice(this.pos, endIdx) : this.src.slice(this.pos);
      this.pos = endIdx >= 0 ? endIdx + endToken.length : this.src.length;
      return this.handleEnvironment(env, body);
    }

    if (cmd === 'mathbb') {
      const raw = this.readGroupText().trim();
      const mapped = Array.from(raw, (c) => BLACKBOARD_BOLD[c] ?? c).join('');
      return new MathRun(mapped);
    }

    if (TEXT_WRAPPER_COMMANDS.has(cmd)) {
      const raw = this.readGroupText();
      return new MathRun(raw);
    }

    if (cmd === 'underbrace' || cmd === 'overbrace') {
      const inner = this.parseArg();
      return new MathCurlyBrackets({ children: inner });
    }

    if (cmd === 'xrightarrow' || cmd === 'xleftarrow') {
      this.readOptionalBracket();
      const label = this.readGroupText();
      const arrow = cmd === 'xrightarrow' ? '→' : '←';
      return new MathRun(label ? ` ${arrow}(${label}) ` : ` ${arrow} `);
    }

    if (cmd in ACCENT_COMBINING) {
      const raw = this.readGroupText().trim();
      const combining = ACCENT_COMBINING[cmd];
      const text = raw.length === 1 ? `${raw}${combining}` : raw;
      return new MathRun(text);
    }

    if (cmd in LATEX_SYMBOL_MAP) {
      return new MathRun(LATEX_SYMBOL_MAP[cmd]);
    }

    // Unknown command: preserve clean name without crashing.
    return new MathRun(cmd);
  }

  private handleEnvironment(env: string, body: string): MathComponent {
    const rows = body
      .split('\\\\')
      .map((row) => row.trim())
      .filter(Boolean);
    const formattedRows = rows.map((row) => {
      const cols = row.split('&').map((cell) => {
        const parsed = new LatexParser(cell.trim()).parseAll();
        return flattenToText(parsed);
      });
      return cols.join(env === 'cases' ? ', ' : '  ');
    });
    const text = formattedRows.join(' ; ');
    if (env === 'pmatrix') return new MathRoundBrackets({ children: [new MathRun(text)] });
    if (env === 'bmatrix') return new MathSquareBrackets({ children: [new MathRun(text)] });
    if (env === 'cases' || env === 'Bmatrix') return new MathCurlyBrackets({ children: [new MathRun(text)] });
    if (env === 'vmatrix') return new MathRun(`| ${text} |`);
    return new MathRun(text);
  }
}

/** Extracts a readable text fallback from already-built MathComponents when grouping. */
function flattenToText(components: MathComponent[]): string {
  // Best-effort extraction from docx MathRun/compound XML trees
  const parts: string[] = [];
  const visit = (obj: unknown): void => {
    if (!obj || typeof obj !== 'object') return;
    const record = obj as Record<string, unknown>;
    if (Array.isArray(record.root)) {
      for (const item of record.root) {
        if (typeof item === 'string') parts.push(item);
        else visit(item);
      }
    }
  };
  for (const comp of components) visit(comp);
  return parts.join('');
}

/**
 * Converts a LaTeX math string into a native Word OMML `<m:oMath>` component.
 * Falls back gracefully to a plain `MathRun` if parsing fails.
 */
export function convertLatexToDocxMath(latex: string): DocxMath {
  const source = latex.trim();
  if (!source) {
    return new DocxMath({ children: [new MathRun('')] });
  }
  try {
    const parser = new LatexParser(source);
    const children = parser.parseAll();
    if (children.length > 0) {
      return new DocxMath({ children });
    }
  } catch {
    // Fall back to literal source
  }
  return new DocxMath({ children: [new MathRun(source)] });
}
