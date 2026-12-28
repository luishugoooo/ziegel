export type FormulaSyntax = 'typst' | 'latex';

export interface FormulaApplyResult {
  source: string;
  display: boolean;
}

export interface LatexConversionResult {
  source: string;
  display?: boolean;
}

export type FormulaCategoryId =
  'structures' | 'greek' | 'operators' | 'relations' | 'arrows' | 'matrices';

export type FormulaTileVisual =
  | { kind: 'text'; text: string; italic?: boolean; bold?: boolean }
  | { kind: 'frac'; num: string; den: string }
  | { kind: 'script'; base: string; sup?: string; sub?: string }
  | { kind: 'root'; index?: string; body: string }
  | { kind: 'accent'; base: string; mark: string }
  | { kind: 'matrix'; left: string; right: string; rows: number; cols: number }
  | { kind: 'cases' }
  | { kind: 'align' };

export interface FormulaItem {
  id: string;
  label: string;
  category: FormulaCategoryId;
  visual: FormulaTileVisual;
  typst: string;
  latex: string;
  keywords?: readonly string[];
}

export interface FormulaCategory {
  id: FormulaCategoryId;
  label: string;
}

export const FORMULA_CATEGORIES: readonly FormulaCategory[] = [
  { id: 'structures', label: 'Common' },
  { id: 'greek', label: 'Greek' },
  { id: 'operators', label: 'Ops' },
  { id: 'relations', label: 'Relations' },
  { id: 'arrows', label: 'Arrows' },
  { id: 'matrices', label: 'Matrices' },
];

export const FORMULA_ITEMS: readonly FormulaItem[] = [
  // Common structures
  {
    id: 'fraction',
    label: 'Fraction',
    category: 'structures',
    visual: { kind: 'frac', num: 'a', den: 'b' },
    typst: `(\${1:a})/(\${2:b})$0`,
    latex: `\\frac{\${1:a}}{\${2:b}}$0`,
    keywords: ['divide', 'over', 'ratio'],
  },
  {
    id: 'power',
    label: 'Superscript / power',
    category: 'structures',
    visual: { kind: 'script', base: 'x', sup: 'n' },
    typst: `\${1:x}^(\${2:n})$0`,
    latex: `\${1:x}^{\${2:n}}$0`,
    keywords: ['exponent', 'sup', 'caret'],
  },
  {
    id: 'subscript',
    label: 'Subscript',
    category: 'structures',
    visual: { kind: 'script', base: 'x', sub: 'i' },
    typst: `\${1:x}_(\${2:i})$0`,
    latex: `\${1:x}_{\${2:i}}$0`,
    keywords: ['index', 'sub'],
  },
  {
    id: 'sqrt',
    label: 'Square root',
    category: 'structures',
    visual: { kind: 'root', body: 'x' },
    typst: `sqrt(\${1:x})$0`,
    latex: `\\sqrt{\${1:x}}$0`,
    keywords: ['radical'],
  },
  {
    id: 'root',
    label: 'Nth root',
    category: 'structures',
    visual: { kind: 'root', index: 'n', body: 'x' },
    typst: `root(\${1:n}, \${2:x})$0`,
    latex: `\\sqrt[\${1:n}]{\${2:x}}$0`,
    keywords: ['radical', 'cube'],
  },
  {
    id: 'sum',
    label: 'Summation',
    category: 'structures',
    visual: { kind: 'text', text: '∑' },
    typst: `sum_(\${1:i=1})^(\${2:n}) \${3:x_i}$0`,
    latex: `\\sum_{\${1:i=1}}^{\${2:n}} \${3:x_i}$0`,
    keywords: ['sigma', 'series'],
  },
  {
    id: 'product',
    label: 'Product',
    category: 'structures',
    visual: { kind: 'text', text: '∏' },
    typst: `product_(\${1:i=1})^(\${2:n}) \${3:x_i}$0`,
    latex: `\\prod_{\${1:i=1}}^{\${2:n}} \${3:x_i}$0`,
    keywords: ['pi', 'prod'],
  },
  {
    id: 'integral',
    label: 'Integral',
    category: 'structures',
    visual: { kind: 'text', text: '∫' },
    typst: `integral_(\${1:a})^(\${2:b}) \${3:f(x)} dif x$0`,
    latex: `\\int_{\${1:a}}^{\${2:b}} \${3:f(x)} \\, dx$0`,
    keywords: ['int', 'calculus'],
  },
  {
    id: 'limit',
    label: 'Limit',
    category: 'structures',
    visual: { kind: 'text', text: 'lim' },
    typst: `lim_(\${1:x -> oo}) \${2:f(x)}$0`,
    latex: `\\lim_{\${1:x \\to \\infty}} \${2:f(x)}$0`,
    keywords: ['calculus', 'tend'],
  },
  {
    id: 'derivative',
    label: 'Derivative',
    category: 'structures',
    visual: { kind: 'frac', num: 'dy', den: 'dx' },
    typst: `(dif \${1:y})/(dif \${2:x})$0`,
    latex: `\\frac{d\${1:y}}{d\${2:x}}$0`,
    keywords: ['diff', 'calculus'],
  },
  {
    id: 'partial-derivative',
    label: 'Partial derivative',
    category: 'structures',
    visual: { kind: 'frac', num: '∂f', den: '∂x' },
    typst: `(partial \${1:f})/(partial \${2:x})$0`,
    latex: `\\frac{\\partial \${1:f}}{\\partial \${2:x}}$0`,
    keywords: ['diff', 'calculus'],
  },
  {
    id: 'hat',
    label: 'Hat accent',
    category: 'structures',
    visual: { kind: 'accent', base: 'x', mark: '^' },
    typst: `hat(\${1:x})$0`,
    latex: `\\hat{\${1:x}}$0`,
    keywords: ['estimate', 'estimator'],
  },
  {
    id: 'bar',
    label: 'Mean / bar',
    category: 'structures',
    visual: { kind: 'accent', base: 'x', mark: '¯' },
    typst: `macron(\${1:x})$0`,
    latex: `\\bar{\${1:x}}$0`,
    keywords: ['overline', 'average'],
  },
  {
    id: 'vec-arrow',
    label: 'Vector arrow',
    category: 'structures',
    visual: { kind: 'accent', base: 'v', mark: '→' },
    typst: `arrow(\${1:v})$0`,
    latex: `\\vec{\${1:v}}$0`,
    keywords: ['vector'],
  },
  {
    id: 'bold',
    label: 'Bold symbol',
    category: 'structures',
    visual: { kind: 'text', text: 'x', bold: true },
    typst: `bold(\${1:x})$0`,
    latex: `\\boldsymbol{\${1:x}}$0`,
    keywords: ['vector', 'matrix'],
  },
  {
    id: 'parens',
    label: 'Auto-sized parentheses',
    category: 'structures',
    visual: { kind: 'text', text: '(x)' },
    typst: `lr((\${1:x}))$0`,
    latex: `\\left(\${1:x}\\right)$0`,
    keywords: ['brackets', 'delimiters'],
  },
  {
    id: 'abs',
    label: 'Absolute value',
    category: 'structures',
    visual: { kind: 'text', text: '|x|' },
    typst: `abs(\${1:x})$0`,
    latex: `\\lvert \${1:x} \\rvert$0`,
    keywords: ['modulus', 'cardinality'],
  },
  {
    id: 'norm',
    label: 'Norm',
    category: 'structures',
    visual: { kind: 'text', text: '‖x‖' },
    typst: `norm(\${1:x})$0`,
    latex: `\\lVert \${1:x} \\rVert$0`,
    keywords: ['magnitude', 'length'],
  },
  {
    id: 'binomial',
    label: 'Binomial coefficient',
    category: 'structures',
    visual: { kind: 'matrix', left: '(', right: ')', rows: 2, cols: 1 },
    typst: `binom(\${1:n}, \${2:k})$0`,
    latex: `\\binom{\${1:n}}{\${2:k}}$0`,
    keywords: ['choose', 'combinations'],
  },
  {
    id: 'text',
    label: 'Text in math',
    category: 'structures',
    visual: { kind: 'text', text: 'Aa' },
    typst: `"\${1:text}"$0`,
    latex: `\\text{\${1:text}}$0`,
    keywords: ['words', 'label', 'upright'],
  },

  // Greek letters
  {
    id: 'alpha',
    label: 'Alpha',
    category: 'greek',
    visual: { kind: 'text', text: 'α', italic: true },
    typst: 'alpha',
    latex: '\\alpha',
  },
  {
    id: 'beta',
    label: 'Beta',
    category: 'greek',
    visual: { kind: 'text', text: 'β', italic: true },
    typst: 'beta',
    latex: '\\beta',
  },
  {
    id: 'gamma',
    label: 'Gamma',
    category: 'greek',
    visual: { kind: 'text', text: 'γ', italic: true },
    typst: 'gamma',
    latex: '\\gamma',
  },
  {
    id: 'delta',
    label: 'Delta',
    category: 'greek',
    visual: { kind: 'text', text: 'δ', italic: true },
    typst: 'delta',
    latex: '\\delta',
  },
  {
    id: 'epsilon',
    label: 'Epsilon',
    category: 'greek',
    visual: { kind: 'text', text: 'ε', italic: true },
    typst: 'epsilon',
    latex: '\\varepsilon',
  },
  {
    id: 'theta',
    label: 'Theta',
    category: 'greek',
    visual: { kind: 'text', text: 'θ', italic: true },
    typst: 'theta',
    latex: '\\theta',
  },
  {
    id: 'lambda',
    label: 'Lambda',
    category: 'greek',
    visual: { kind: 'text', text: 'λ', italic: true },
    typst: 'lambda',
    latex: '\\lambda',
  },
  {
    id: 'mu',
    label: 'Mu',
    category: 'greek',
    visual: { kind: 'text', text: 'μ', italic: true },
    typst: 'mu',
    latex: '\\mu',
  },
  {
    id: 'pi',
    label: 'Pi',
    category: 'greek',
    visual: { kind: 'text', text: 'π', italic: true },
    typst: 'pi',
    latex: '\\pi',
  },
  {
    id: 'rho',
    label: 'Rho',
    category: 'greek',
    visual: { kind: 'text', text: 'ρ', italic: true },
    typst: 'rho',
    latex: '\\rho',
  },
  {
    id: 'sigma',
    label: 'Sigma',
    category: 'greek',
    visual: { kind: 'text', text: 'σ', italic: true },
    typst: 'sigma',
    latex: '\\sigma',
  },
  {
    id: 'tau',
    label: 'Tau',
    category: 'greek',
    visual: { kind: 'text', text: 'τ', italic: true },
    typst: 'tau',
    latex: '\\tau',
  },
  {
    id: 'phi',
    label: 'Phi',
    category: 'greek',
    visual: { kind: 'text', text: 'φ', italic: true },
    typst: 'phi',
    latex: '\\phi',
  },
  {
    id: 'chi',
    label: 'Chi',
    category: 'greek',
    visual: { kind: 'text', text: 'χ', italic: true },
    typst: 'chi',
    latex: '\\chi',
  },
  {
    id: 'psi',
    label: 'Psi',
    category: 'greek',
    visual: { kind: 'text', text: 'ψ', italic: true },
    typst: 'psi',
    latex: '\\psi',
  },
  {
    id: 'omega',
    label: 'Omega',
    category: 'greek',
    visual: { kind: 'text', text: 'ω', italic: true },
    typst: 'omega',
    latex: '\\omega',
  },
  {
    id: 'eta',
    label: 'Eta',
    category: 'greek',
    visual: { kind: 'text', text: 'η', italic: true },
    typst: 'eta',
    latex: '\\eta',
  },
  {
    id: 'zeta',
    label: 'Zeta',
    category: 'greek',
    visual: { kind: 'text', text: 'ζ', italic: true },
    typst: 'zeta',
    latex: '\\zeta',
  },
  {
    id: 'nu',
    label: 'Nu',
    category: 'greek',
    visual: { kind: 'text', text: 'ν', italic: true },
    typst: 'nu',
    latex: '\\nu',
  },
  {
    id: 'xi',
    label: 'Xi',
    category: 'greek',
    visual: { kind: 'text', text: 'ξ', italic: true },
    typst: 'xi',
    latex: '\\xi',
  },
  {
    id: 'Gamma',
    label: 'Capital Gamma',
    category: 'greek',
    visual: { kind: 'text', text: 'Γ' },
    typst: 'Gamma',
    latex: '\\Gamma',
  },
  {
    id: 'Delta',
    label: 'Capital Delta',
    category: 'greek',
    visual: { kind: 'text', text: 'Δ' },
    typst: 'Delta',
    latex: '\\Delta',
  },
  {
    id: 'Theta',
    label: 'Capital Theta',
    category: 'greek',
    visual: { kind: 'text', text: 'Θ' },
    typst: 'Theta',
    latex: '\\Theta',
  },
  {
    id: 'Lambda',
    label: 'Capital Lambda',
    category: 'greek',
    visual: { kind: 'text', text: 'Λ' },
    typst: 'Lambda',
    latex: '\\Lambda',
  },
  {
    id: 'Pi',
    label: 'Capital Pi',
    category: 'greek',
    visual: { kind: 'text', text: 'Π' },
    typst: 'Pi',
    latex: '\\Pi',
  },
  {
    id: 'Sigma',
    label: 'Capital Sigma',
    category: 'greek',
    visual: { kind: 'text', text: 'Σ' },
    typst: 'Sigma',
    latex: '\\Sigma',
  },
  {
    id: 'Phi',
    label: 'Capital Phi',
    category: 'greek',
    visual: { kind: 'text', text: 'Φ' },
    typst: 'Phi',
    latex: '\\Phi',
  },
  {
    id: 'Psi',
    label: 'Capital Psi',
    category: 'greek',
    visual: { kind: 'text', text: 'Ψ' },
    typst: 'Psi',
    latex: '\\Psi',
  },
  {
    id: 'Omega',
    label: 'Capital Omega',
    category: 'greek',
    visual: { kind: 'text', text: 'Ω' },
    typst: 'Omega',
    latex: '\\Omega',
  },

  // Operators & symbols
  {
    id: 'plus-minus',
    label: 'Plus-minus',
    category: 'operators',
    visual: { kind: 'text', text: '±' },
    typst: 'plus.minus',
    latex: '\\pm',
    keywords: ['pm'],
  },
  {
    id: 'times',
    label: 'Multiplication',
    category: 'operators',
    visual: { kind: 'text', text: '×' },
    typst: 'times',
    latex: '\\times',
    keywords: ['cross', 'multiply'],
  },
  {
    id: 'cdot',
    label: 'Center dot',
    category: 'operators',
    visual: { kind: 'text', text: '·' },
    typst: 'dot.op',
    latex: '\\cdot',
    keywords: ['multiply', 'inner'],
  },
  {
    id: 'div',
    label: 'Division',
    category: 'operators',
    visual: { kind: 'text', text: '÷' },
    typst: 'div',
    latex: '\\div',
  },
  {
    id: 'circ',
    label: 'Composition',
    category: 'operators',
    visual: { kind: 'text', text: '∘' },
    typst: 'circle.small',
    latex: '\\circ',
    keywords: ['compose', 'ring'],
  },
  {
    id: 'otimes',
    label: 'Tensor product',
    category: 'operators',
    visual: { kind: 'text', text: '⊗' },
    typst: 'times.o',
    latex: '\\otimes',
    keywords: ['kronecker'],
  },
  {
    id: 'oplus',
    label: 'Direct sum',
    category: 'operators',
    visual: { kind: 'text', text: '⊕' },
    typst: 'plus.o',
    latex: '\\oplus',
    keywords: ['xor'],
  },
  {
    id: 'partial',
    label: 'Partial symbol',
    category: 'operators',
    visual: { kind: 'text', text: '∂' },
    typst: 'partial',
    latex: '\\partial',
    keywords: ['diff', 'derivative'],
  },
  {
    id: 'nabla',
    label: 'Nabla / gradient',
    category: 'operators',
    visual: { kind: 'text', text: '∇' },
    typst: 'nabla',
    latex: '\\nabla',
    keywords: ['del', 'divergence', 'curl'],
  },
  {
    id: 'infinity',
    label: 'Infinity',
    category: 'operators',
    visual: { kind: 'text', text: '∞' },
    typst: 'oo',
    latex: '\\infty',
    keywords: ['infty'],
  },
  {
    id: 'dots-c',
    label: 'Centered ellipsis',
    category: 'operators',
    visual: { kind: 'text', text: '⋯' },
    typst: 'dots.c',
    latex: '\\cdots',
    keywords: ['dots'],
  },
  {
    id: 'dots-v',
    label: 'Vertical ellipsis',
    category: 'operators',
    visual: { kind: 'text', text: '⋮' },
    typst: 'dots.v',
    latex: '\\vdots',
    keywords: ['dots'],
  },
  {
    id: 'land',
    label: 'Logical and',
    category: 'operators',
    visual: { kind: 'text', text: '∧' },
    typst: 'and',
    latex: '\\land',
    keywords: ['wedge', 'conjunction'],
  },
  {
    id: 'lor',
    label: 'Logical or',
    category: 'operators',
    visual: { kind: 'text', text: '∨' },
    typst: 'or',
    latex: '\\lor',
    keywords: ['vee', 'disjunction'],
  },
  {
    id: 'lnot',
    label: 'Logical not',
    category: 'operators',
    visual: { kind: 'text', text: '¬' },
    typst: 'not',
    latex: '\\neg',
    keywords: ['negation'],
  },
  {
    id: 'ast',
    label: 'Convolution / asterisk',
    category: 'operators',
    visual: { kind: 'text', text: '∗' },
    typst: 'ast.op',
    latex: '\\ast',
    keywords: ['star'],
  },

  // Relations & sets
  {
    id: 'neq',
    label: 'Not equal',
    category: 'relations',
    visual: { kind: 'text', text: '≠' },
    typst: '!=',
    latex: '\\neq',
    keywords: ['ne'],
  },
  {
    id: 'approx',
    label: 'Approximately equal',
    category: 'relations',
    visual: { kind: 'text', text: '≈' },
    typst: 'approx',
    latex: '\\approx',
  },
  {
    id: 'equiv',
    label: 'Equivalent / congruent',
    category: 'relations',
    visual: { kind: 'text', text: '≡' },
    typst: 'equiv',
    latex: '\\equiv',
  },
  {
    id: 'leq',
    label: 'Less than or equal',
    category: 'relations',
    visual: { kind: 'text', text: '≤' },
    typst: '<=',
    latex: '\\le',
    keywords: ['leq'],
  },
  {
    id: 'geq',
    label: 'Greater than or equal',
    category: 'relations',
    visual: { kind: 'text', text: '≥' },
    typst: '>=',
    latex: '\\ge',
    keywords: ['geq'],
  },
  {
    id: 'prop',
    label: 'Proportional to',
    category: 'relations',
    visual: { kind: 'text', text: '∝' },
    typst: 'prop',
    latex: '\\propto',
  },
  {
    id: 'sim',
    label: 'Distributed as / similar',
    category: 'relations',
    visual: { kind: 'text', text: '∼' },
    typst: 'tilde.op',
    latex: '\\sim',
    keywords: ['tilde', 'distribution'],
  },
  {
    id: 'in',
    label: 'Element of',
    category: 'relations',
    visual: { kind: 'text', text: '∈' },
    typst: 'in',
    latex: '\\in',
    keywords: ['member', 'set'],
  },
  {
    id: 'notin',
    label: 'Not element of',
    category: 'relations',
    visual: { kind: 'text', text: '∉' },
    typst: 'in.not',
    latex: '\\notin',
    keywords: ['set'],
  },
  {
    id: 'subset',
    label: 'Subset',
    category: 'relations',
    visual: { kind: 'text', text: '⊂' },
    typst: 'subset',
    latex: '\\subset',
    keywords: ['set'],
  },
  {
    id: 'subseteq',
    label: 'Subset or equal',
    category: 'relations',
    visual: { kind: 'text', text: '⊆' },
    typst: 'subset.eq',
    latex: '\\subseteq',
    keywords: ['set'],
  },
  {
    id: 'union',
    label: 'Union',
    category: 'relations',
    visual: { kind: 'text', text: '∪' },
    typst: 'union',
    latex: '\\cup',
    keywords: ['set', 'cup'],
  },
  {
    id: 'inter',
    label: 'Intersection',
    category: 'relations',
    visual: { kind: 'text', text: '∩' },
    typst: 'inter',
    latex: '\\cap',
    keywords: ['set', 'cap', 'sect'],
  },
  {
    id: 'forall',
    label: 'For all',
    category: 'relations',
    visual: { kind: 'text', text: '∀' },
    typst: 'forall',
    latex: '\\forall',
    keywords: ['quantifier', 'universal'],
  },
  {
    id: 'exists',
    label: 'There exists',
    category: 'relations',
    visual: { kind: 'text', text: '∃' },
    typst: 'exists',
    latex: '\\exists',
    keywords: ['quantifier', 'existential'],
  },
  {
    id: 'emptyset',
    label: 'Empty set',
    category: 'relations',
    visual: { kind: 'text', text: '∅' },
    typst: 'emptyset',
    latex: '\\emptyset',
    keywords: ['nothing', 'null'],
  },

  // Arrows
  {
    id: 'arrow-r',
    label: 'Right arrow',
    category: 'arrows',
    visual: { kind: 'text', text: '→' },
    typst: '->',
    latex: '\\to',
    keywords: ['to', 'rightarrow'],
  },
  {
    id: 'arrow-l',
    label: 'Left arrow',
    category: 'arrows',
    visual: { kind: 'text', text: '←' },
    typst: '<-',
    latex: '\\leftarrow',
    keywords: ['gets'],
  },
  {
    id: 'arrow-lr',
    label: 'Left-right arrow',
    category: 'arrows',
    visual: { kind: 'text', text: '↔' },
    typst: '<->',
    latex: '\\leftrightarrow',
  },
  {
    id: 'implies',
    label: 'Implies',
    category: 'arrows',
    visual: { kind: 'text', text: '⇒' },
    typst: '=>',
    latex: '\\Rightarrow',
    keywords: ['double'],
  },
  {
    id: 'implied-by',
    label: 'Implied by',
    category: 'arrows',
    visual: { kind: 'text', text: '⇐' },
    typst: '<==',
    latex: '\\Leftarrow',
    keywords: ['double'],
  },
  {
    id: 'iff',
    label: 'If and only if',
    category: 'arrows',
    visual: { kind: 'text', text: '⇔' },
    typst: '<=>',
    latex: '\\Leftrightarrow',
    keywords: ['equivalent'],
  },
  {
    id: 'mapsto',
    label: 'Maps to',
    category: 'arrows',
    visual: { kind: 'text', text: '↦' },
    typst: '|->',
    latex: '\\mapsto',
    keywords: ['function'],
  },
  {
    id: 'arrow-t',
    label: 'Up arrow',
    category: 'arrows',
    visual: { kind: 'text', text: '↑' },
    typst: 'arrow.t',
    latex: '\\uparrow',
  },
  {
    id: 'arrow-b',
    label: 'Down arrow',
    category: 'arrows',
    visual: { kind: 'text', text: '↓' },
    typst: 'arrow.b',
    latex: '\\downarrow',
  },
  {
    id: 'long-arrow-r',
    label: 'Long right arrow',
    category: 'arrows',
    visual: { kind: 'text', text: '⟶' },
    typst: '-->',
    latex: '\\longrightarrow',
  },
  {
    id: 'long-implies',
    label: 'Long implies',
    category: 'arrows',
    visual: { kind: 'text', text: '⟹' },
    typst: '==>',
    latex: '\\Longrightarrow',
  },
  {
    id: 'harpoons',
    label: 'Equilibrium harpoons',
    category: 'arrows',
    visual: { kind: 'text', text: '⇌' },
    typst: 'harpoons.rtlb',
    latex: '\\rightleftharpoons',
    keywords: ['chemistry', 'reversible'],
  },

  // Matrices, environments, number sets
  {
    id: 'pmatrix',
    label: '2×2 Matrix ( )',
    category: 'matrices',
    visual: { kind: 'matrix', left: '(', right: ')', rows: 2, cols: 2 },
    typst: `mat(\${1:a}, \${2:b}; \${3:c}, \${4:d})$0`,
    latex: `\\begin{pmatrix} \${1:a} & \${2:b} \\\\ \${3:c} & \${4:d} \\end{pmatrix}$0`,
    keywords: ['array', 'parentheses'],
  },
  {
    id: 'bmatrix',
    label: '2×2 Matrix [ ]',
    category: 'matrices',
    visual: { kind: 'matrix', left: '[', right: ']', rows: 2, cols: 2 },
    typst: `mat(delim: "[", \${1:a}, \${2:b}; \${3:c}, \${4:d})$0`,
    latex: `\\begin{bmatrix} \${1:a} & \${2:b} \\\\ \${3:c} & \${4:d} \\end{bmatrix}$0`,
    keywords: ['array', 'brackets'],
  },
  {
    id: 'vmatrix',
    label: 'Determinant | |',
    category: 'matrices',
    visual: { kind: 'matrix', left: '|', right: '|', rows: 2, cols: 2 },
    typst: `mat(delim: "|", \${1:a}, \${2:b}; \${3:c}, \${4:d})$0`,
    latex: `\\begin{vmatrix} \${1:a} & \${2:b} \\\\ \${3:c} & \${4:d} \\end{vmatrix}$0`,
    keywords: ['det', 'bars'],
  },
  {
    id: 'column-vector',
    label: 'Column vector',
    category: 'matrices',
    visual: { kind: 'matrix', left: '(', right: ')', rows: 2, cols: 1 },
    typst: `vec(\${1:x}, \${2:y})$0`,
    latex: `\\begin{pmatrix} \${1:x} \\\\ \${2:y} \\end{pmatrix}$0`,
    keywords: ['tuple'],
  },
  {
    id: 'cases',
    label: 'Piecewise cases',
    category: 'matrices',
    visual: { kind: 'cases' },
    typst: `cases(\${1:x} & "if" \${2:x >= 0}, \${3:-x} & "otherwise")$0`,
    latex: `\\begin{cases} \${1:x} & \\text{if } \${2:x \\ge 0} \\\\ \${3:-x} & \\text{otherwise} \\end{cases}$0`,
    keywords: ['piecewise', 'conditional', 'branch'],
  },
  {
    id: 'aligned',
    label: 'Aligned equations',
    category: 'matrices',
    visual: { kind: 'align' },
    typst: `\${1:a} &= \${2:b} \\\n\${3:c} &= \${4:d}$0`,
    latex: `\\begin{aligned}\n\${1:a} &= \${2:b} \\\\\n\${3:c} &= \${4:d}\n\\end{aligned}$0`,
    keywords: ['multiline', 'system'],
  },
  {
    id: 'bb-N',
    label: 'Natural numbers',
    category: 'matrices',
    visual: { kind: 'text', text: 'ℕ' },
    typst: 'NN',
    latex: '\\mathbb{N}',
    keywords: ['set', 'blackboard'],
  },
  {
    id: 'bb-Z',
    label: 'Integers',
    category: 'matrices',
    visual: { kind: 'text', text: 'ℤ' },
    typst: 'ZZ',
    latex: '\\mathbb{Z}',
    keywords: ['set', 'blackboard'],
  },
  {
    id: 'bb-Q',
    label: 'Rational numbers',
    category: 'matrices',
    visual: { kind: 'text', text: 'ℚ' },
    typst: 'QQ',
    latex: '\\mathbb{Q}',
    keywords: ['set', 'blackboard'],
  },
  {
    id: 'bb-R',
    label: 'Real numbers',
    category: 'matrices',
    visual: { kind: 'text', text: 'ℝ' },
    typst: 'RR',
    latex: '\\mathbb{R}',
    keywords: ['set', 'blackboard'],
  },
  {
    id: 'bb-C',
    label: 'Complex numbers',
    category: 'matrices',
    visual: { kind: 'text', text: 'ℂ' },
    typst: 'CC',
    latex: '\\mathbb{C}',
    keywords: ['set', 'blackboard'],
  },
  {
    id: 'bb-P',
    label: 'Probability',
    category: 'matrices',
    visual: { kind: 'text', text: 'ℙ' },
    typst: 'PP',
    latex: '\\mathbb{P}',
    keywords: ['set', 'blackboard'],
  },
  {
    id: 'bb-E',
    label: 'Expected value',
    category: 'matrices',
    visual: { kind: 'text', text: '𝔼' },
    typst: 'EE',
    latex: '\\mathbb{E}',
    keywords: ['expectation', 'blackboard'],
  },
];

export interface TabStop {
  start: number;
  end: number;
}

export interface SnippetInsertion {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  tabStops: TabStop[];
}

const SNIPPET_TOKEN = /\$\{(\d+):([^}]*)\}|\$(\d+)/g;

/**
 * Strips snippet placeholder syntax so a template can be displayed as readable
 * syntax in tooltips or status hints.
 */
export function templateSyntaxHint(template: string): string {
  return template
    .replace(SNIPPET_TOKEN, (_match, _num, fallback) => fallback ?? '')
    .replace(/\s*\n\s*/g, ' ');
}

interface ParsedStop {
  order: number;
  start: number;
  end: number;
}

/**
 * Inserts a formula snippet template at `[selectionStart, selectionEnd]`.
 * If text is selected and the template contains a `${1:...}` stop, the
 * selection replaces stop 1 and the cursor advances to the next stop.
 */
export function applyFormulaTemplate(
  currentValue: string,
  selectionStart: number,
  selectionEnd: number,
  template: string,
): SnippetInsertion {
  const before = currentValue.slice(0, selectionStart);
  const selected = currentValue.slice(selectionStart, selectionEnd);
  const after = currentValue.slice(selectionEnd);
  const hasSelection = selected.length > 0;

  let expanded = '';
  const stops: ParsedStop[] = [];
  let cursor = 0;
  let usedSelection = false;

  SNIPPET_TOKEN.lastIndex = 0;
  for (
    let match = SNIPPET_TOKEN.exec(template);
    match;
    match = SNIPPET_TOKEN.exec(template)
  ) {
    expanded += template.slice(cursor, match.index);
    const order = Number(match[1] ?? match[3]);
    const fallback = match[2] ?? '';
    const start = expanded.length;

    if (order === 1 && hasSelection && !usedSelection) {
      expanded += selected;
      usedSelection = true;
    } else {
      expanded += fallback;
      stops.push({ order, start, end: expanded.length });
    }
    cursor = match.index + match[0].length;
  }
  expanded += template.slice(cursor);

  const needsLeadingSpace =
    /[A-Za-z_]$/.test(before) && /^[A-Za-z]/.test(expanded);
  const needsTrailingSpace =
    /[A-Za-z]$/.test(expanded) && /^[A-Za-z_]/.test(after);
  const lead = needsLeadingSpace ? ' ' : '';
  const trail = needsTrailingSpace ? ' ' : '';
  const baseOffset = selectionStart + lead.length;

  const value = `${before}${lead}${expanded}${trail}${after}`;

  const numbered = stops
    .filter((stop) => stop.order > 0)
    .sort((a, b) => a.order - b.order);
  const finalStop = stops.find((stop) => stop.order === 0);
  const ordered: TabStop[] = [
    ...numbered.map((stop) => ({
      start: baseOffset + stop.start,
      end: baseOffset + stop.end,
    })),
    ...(finalStop
      ? [
          {
            start: baseOffset + finalStop.start,
            end: baseOffset + finalStop.end,
          },
        ]
      : []),
  ];

  const first = ordered.shift();
  const fallbackPos = baseOffset + expanded.length + trail.length;
  return {
    value,
    selectionStart: first ? first.start : fallbackPos,
    selectionEnd: first ? first.end : fallbackPos,
    tabStops: ordered,
  };
}

/**
 * Updates queued snippet tab stops after an edit in the formula input.
 */
export function shiftTabStops(
  stops: readonly TabStop[],
  editStart: number,
  editEnd: number,
  delta: number,
): TabStop[] {
  const next: TabStop[] = [];
  for (const stop of stops) {
    if (stop.start >= editEnd) {
      next.push({ start: stop.start + delta, end: stop.end + delta });
    } else if (stop.end <= editStart) {
      next.push(stop);
    }
  }
  return next;
}

/**
 * Filters formula items across all categories using case-insensitive substring
 * matching on label, syntax, and keywords.
 */
export function filterFormulaItems(
  query: string,
  syntax: FormulaSyntax,
): FormulaItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...FORMULA_ITEMS];
  const terms = needle.split(/\s+/).filter(Boolean);
  return FORMULA_ITEMS.filter((item) => {
    const haystack = [
      item.label,
      templateSyntaxHint(item[syntax]),
      templateSyntaxHint(item.latex),
      templateSyntaxHint(item.typst),
      ...(item.keywords ?? []),
    ]
      .join(' ')
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
