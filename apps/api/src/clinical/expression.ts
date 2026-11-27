/**
 * Safe arithmetic for calculated parameters (spec CAT-005), e.g.
 *   LDL = CHOL - HDL - TG / 5        valid when TG <= 400
 * Numbers, parameter codes, + - * / ^, parentheses, unary minus, comparisons
 * (< <= > >= == !=) and `and` / `or`. Nothing is ever passed to eval or Function.
 */
export type Expr =
  | { k: 'num'; v: number }
  | { k: 'ref'; name: string }
  | { k: 'neg'; e: Expr }
  | { k: 'bin'; op: string; l: Expr; r: Expr };

export class ExpressionError extends Error {}

const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|([A-Za-z][A-Za-z0-9_]*)|(<=|>=|==|!=|[-+*/^()<>]))/y;

function tokenize(src: string): string[] {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(src);
    if (!m) throw new ExpressionError(`Unexpected character at ${pos} in "${src}"`);
    out.push(m[1] ?? m[2] ?? m[3]);
    pos = TOKEN.lastIndex;
  }
  return out;
}

/** Precedence climbing. Lowest first: or, and, comparison, + -, * /, ^ (right-assoc). */
const LEVELS: string[][] = [['or'], ['and'], ['<', '<=', '>', '>=', '==', '!='], ['+', '-'], ['*', '/'], ['^']];

export function parseExpression(src: string): Expr {
  if (src.length > 500) throw new ExpressionError('Expression is too long');
  const t = tokenize(src);
  let i = 0;
  const peek = () => t[i];
  const take = () => t[i++];

  const level = (n: number): Expr => {
    if (n === LEVELS.length) return unary();
    let left = level(n + 1);
    while (LEVELS[n].includes(peek())) {
      const op = take();
      // ^ is right-associative: 2^3^2 = 2^(3^2)
      const right = op === '^' ? level(n) : level(n + 1);
      left = { k: 'bin', op, l: left, r: right };
      if (op === '^') break;
    }
    return left;
  };
  const unary = (): Expr => {
    if (peek() === '-') {
      take();
      return { k: 'neg', e: unary() };
    }
    if (peek() === '+') {
      take();
      return unary();
    }
    return primary();
  };
  const primary = (): Expr => {
    const tok = take();
    if (tok === undefined) throw new ExpressionError(`Unexpected end of "${src}"`);
    if (tok === '(') {
      const e = level(0);
      if (take() !== ')') throw new ExpressionError(`Missing ) in "${src}"`);
      return e;
    }
    if (/^\d/.test(tok)) return { k: 'num', v: Number(tok) };
    if (/^[A-Za-z]/.test(tok) && tok !== 'and' && tok !== 'or') return { k: 'ref', name: tok.toUpperCase() };
    throw new ExpressionError(`Unexpected "${tok}" in "${src}"`);
  };

  const e = level(0);
  if (i !== t.length) throw new ExpressionError(`Unexpected "${t[i]}" in "${src}"`);
  return e;
}

export function referencedNames(e: Expr, out = new Set<string>()): Set<string> {
  if (e.k === 'ref') out.add(e.name);
  if (e.k === 'neg') referencedNames(e.e, out);
  if (e.k === 'bin') {
    referencedNames(e.l, out);
    referencedNames(e.r, out);
  }
  return out;
}

/**
 * Evaluates with the given values. Returns null when an input is missing or the
 * result is not a finite number (e.g. division by zero): a calculated result is
 * then left empty instead of showing a wrong number.
 */
export function evaluate(e: Expr, values: Record<string, number | undefined>): number | null {
  switch (e.k) {
    case 'num':
      return e.v;
    case 'ref': {
      const v = values[e.name];
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    }
    case 'neg': {
      const v = evaluate(e.e, values);
      return v === null ? null : -v;
    }
    case 'bin': {
      const l = evaluate(e.l, values);
      const r = evaluate(e.r, values);
      if (l === null || r === null) return null;
      let v: number;
      switch (e.op) {
        case '+': v = l + r; break;
        case '-': v = l - r; break;
        case '*': v = l * r; break;
        case '/': v = r === 0 ? NaN : l / r; break;
        case '^': v = l ** r; break;
        case '<': v = l < r ? 1 : 0; break;
        case '<=': v = l <= r ? 1 : 0; break;
        case '>': v = l > r ? 1 : 0; break;
        case '>=': v = l >= r ? 1 : 0; break;
        case '==': v = l === r ? 1 : 0; break;
        case '!=': v = l !== r ? 1 : 0; break;
        case 'and': v = l !== 0 && r !== 0 ? 1 : 0; break;
        case 'or': v = l !== 0 || r !== 0 ? 1 : 0; break;
        default: throw new ExpressionError(`Unknown operator ${e.op}`);
      }
      return Number.isFinite(v) ? v : null;
    }
  }
}
