/** Test helper: evaluates the FFmpeg expression subset the exporter writes (numbers, n, tw, + - * /, unary -, min, max, pow, parentheses). */
export function evalFf(src: string, vars: Record<string, number>): number {
  let i = 0;
  const peek = () => src[i], eat = (c: string) => { if (src[i] !== c) throw new Error(`expected ${c} at ${i} in ${src}`); i++; };
  const expr = (): number => { let v = term(); while (peek() === '+' || peek() === '-') { const op = src[i++]; const w = term(); v = op === '+' ? v + w : v - w; } return v; };
  const term = (): number => { let v = factor(); while (peek() === '*' || peek() === '/') { const op = src[i++]; const w = factor(); v = op === '*' ? v * w : v / w; } return v; };
  const factor = (): number => {
    if (peek() === '-') { i++; return -factor(); }
    if (peek() === '(') { i++; const v = expr(); eat(')'); return v; }
    const num = /^\d+(\.\d+)?(e[-+]?\d+)?/.exec(src.slice(i)); if (num) { i += num[0].length; return Number(num[0]); }
    const id = /^[a-z_]+/.exec(src.slice(i))![0]; i += id.length;
    if (id === 'min' || id === 'max' || id === 'pow') { eat('('); const a = expr(); eat(','); const b = expr(); eat(')'); return id === 'min' ? Math.min(a, b) : id === 'max' ? Math.max(a, b) : Math.pow(a, b); }
    if (!(id in vars)) throw new Error(`unknown ${id}`); return vars[id]!;
  };
  const v = expr(); if (i !== src.length) throw new Error(`trailing ${src.slice(i)}`); return v;
}
