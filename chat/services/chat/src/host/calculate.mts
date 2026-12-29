import { defineTool } from '../../../../packages/runtime/tools.mjs';

// Exact rational arithmetic keeps thresholds such as ceil(0.07 * 100) independent
// of binary floating-point rounding. No source text is executed.

const MAX_INPUT_LENGTH = 512;
const MAX_TOKENS = 512;
const MAX_NESTING = 64;
const MAX_BITS = 1024;
const MAX_LITERAL_EXPONENT = 1000;
const MAX_PRECISION = 12;
const DEFAULT_SIGNIFICANT_DIGITS = 12;
const MAX_UNIT_LENGTH = 24;

type Rational = { n: bigint; d: bigint };
type CalculateOptions = { precision?: number; unit?: string };
type Token =
  | { kind: 'number'; value: Rational }
  | { kind: 'operator'; operator: '+' | '-' | '*' | '/' | '^' }
  | { kind: 'open' }
  | { kind: 'close' }
  | { kind: 'function'; name: 'ceil' | 'floor' };

const ZERO: Rational = { n: 0n, d: 1n };
const ONE: Rational = { n: 1n, d: 1n };

function magnitude(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function bitLength(value: bigint): number {
  return value === 0n ? 0 : value.toString(2).length;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

function rational(n: bigint, d: bigint): Rational {
  if (d === 0n) throw new Error('Division by zero.');
  if (d < 0n) { n = -n; d = -d; }
  if (n === 0n) return ZERO;
  const divisor = gcd(magnitude(n), d);
  n /= divisor;
  d /= divisor;
  if (bitLength(magnitude(n)) > MAX_BITS || bitLength(d) > MAX_BITS) {
    throw new Error('The number or result is too large.');
  }
  return { n, d };
}

function add(a: Rational, b: Rational): Rational {
  return rational(a.n * b.d + b.n * a.d, a.d * b.d);
}

function subtract(a: Rational, b: Rational): Rational {
  return rational(a.n * b.d - b.n * a.d, a.d * b.d);
}

function multiply(a: Rational, b: Rational): Rational {
  return rational(a.n * b.n, a.d * b.d);
}

function divide(a: Rational, b: Rational): Rational {
  if (b.n === 0n) throw new Error('Division by zero.');
  return rational(a.n * b.d, a.d * b.n);
}

function bigPower(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let factor = base;
  let remaining = exponent;
  while (remaining > 0n) {
    if ((remaining & 1n) === 1n) result *= factor;
    remaining >>= 1n;
    if (remaining > 0n) factor *= factor;
  }
  return result;
}

function integerPower(base: Rational, exponent: bigint): Rational {
  if (exponent === 0n) return ONE;
  if (base.n === 0n) {
    if (exponent < 0n) throw new Error('Division by zero.');
    return ZERO;
  }
  if (base.n === 1n && base.d === 1n) return ONE;
  if (base.n === -1n && base.d === 1n) {
    return magnitude(exponent) % 2n === 0n ? ONE : { n: -1n, d: 1n };
  }
  const negativeExponent = exponent < 0n;
  const power = magnitude(exponent);
  // Reject a known-oversized component before multiplying big integers. The
  // numerator and denominator are already reduced, so each must stay in bounds.
  const bitLimit = BigInt(MAX_BITS);
  if (BigInt(bitLength(magnitude(base.n)) - 1) * power >= bitLimit
    || BigInt(bitLength(base.d) - 1) * power >= bitLimit) {
    throw new Error('The result is too large.');
  }
  const numerator = bigPower(magnitude(base.n), power);
  const denominator = bigPower(base.d, power);
  const sign = base.n < 0n && (power & 1n) === 1n ? -1n : 1n;
  return negativeExponent
    ? rational(sign * denominator, numerator)
    : rational(sign * numerator, denominator);
}

function integerRoot(value: bigint, degree: bigint): bigint | undefined {
  if (value === 0n || value === 1n) return value;
  if (degree === 1n) return value;
  if (degree >= BigInt(bitLength(value))) return undefined;
  const highExponent = (BigInt(bitLength(value)) + degree - 1n) / degree;
  let low = 1n;
  let high = 1n << highExponent;
  while (low <= high) {
    const middle = (low + high) >> 1n;
    const powered = bigPower(middle, degree);
    if (powered === value) return middle;
    if (powered < value) low = middle + 1n;
    else high = middle - 1n;
  }
  return undefined;
}

function exactRoot(base: Rational, degree: bigint): Rational | undefined {
  const numerator = integerRoot(base.n, degree);
  if (numerator === undefined) return undefined;
  const denominator = integerRoot(base.d, degree);
  if (denominator === undefined) return undefined;
  return { n: numerator, d: denominator };
}

function parseDecimal(raw: string): Rational {
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match || (!match[1] && !match[2])) throw new Error('Malformed number.');
  const whole = match[1] ?? '';
  const fraction = match[2] ?? '';
  const digits = whole + fraction;
  const value = BigInt(digits === '' ? '0' : digits);
  if (value === 0n) return ZERO;
  let exponent = 0;
  if (match[3] !== undefined) {
    const parsed = Number(match[3]);
    if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_LITERAL_EXPONENT) {
      throw new Error('The number is too large.');
    }
    exponent = parsed;
  }
  const shift = exponent - fraction.length;
  if (shift >= 0) return rational(value * bigPower(10n, BigInt(shift)), 1n);
  return rational(value, bigPower(10n, BigInt(-shift)));
}

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  const numberPattern = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
  let index = 0;
  while (index < expression.length) {
    const character = expression[index]!;
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    numberPattern.lastIndex = index;
    const number = numberPattern.exec(expression);
    if (number) {
      tokens.push({ kind: 'number', value: parseDecimal(number[0]) });
      index = numberPattern.lastIndex;
    } else if (character === '*' && expression[index + 1] === '*') {
      tokens.push({ kind: 'operator', operator: '^' });
      index += 2;
    } else if (character === '+' || character === '-' || character === '*' || character === '/' || character === '^') {
      tokens.push({ kind: 'operator', operator: character });
      index += 1;
    } else if (character === '(') {
      tokens.push({ kind: 'open' });
      index += 1;
    } else if (character === ')') {
      tokens.push({ kind: 'close' });
      index += 1;
    } else if (/[A-Za-z]/.test(character)) {
      let end = index + 1;
      while (end < expression.length && /[A-Za-z]/.test(expression[end]!)) end += 1;
      const name = expression.slice(index, end).toLowerCase();
      if (name !== 'ceil' && name !== 'floor') {
        throw new Error('Unknown function. Use only ceil(...) and floor(...).');
      }
      tokens.push({ kind: 'function', name });
      index = end;
    } else {
      throw new Error('Use only numbers, parentheses, + - * / ^ **, ceil(...), and floor(...).');
    }
    if (tokens.length > MAX_TOKENS) throw new Error('The expression is too complex.');
  }
  return tokens;
}

function floorOf(value: Rational): bigint {
  let quotient = value.n / value.d;
  if (value.n % value.d !== 0n && value.n < 0n) quotient -= 1n;
  return quotient;
}

function ceilOf(value: Rational): bigint {
  let quotient = value.n / value.d;
  if (value.n % value.d !== 0n && value.n > 0n) quotient += 1n;
  return quotient;
}

function approximatePower(base: Rational, exponent: Rational): Rational {
  const baseNumber = Number(base.n) / Number(base.d);
  const exponentNumber = Number(exponent.n) / Number(exponent.d);
  if (!Number.isFinite(baseNumber) || baseNumber <= 0 || !Number.isFinite(exponentNumber)) {
    throw new Error('The result cannot be represented safely.');
  }
  const result = Math.pow(baseNumber, exponentNumber);
  if (!Number.isFinite(result)) throw new Error('The result is not a finite real number.');
  if (result === 0) throw new Error('The result is too small to represent.');
  return parseDecimal(result.toPrecision(15));
}

function rationalPower(base: Rational, exponent: Rational): Rational {
  if (exponent.n === 0n) return ONE;
  if (exponent.d === 1n) return integerPower(base, exponent.n);
  const power = exponent.n;
  const degree = exponent.d;
  if (base.n === 0n) {
    if (power < 0n) throw new Error('Division by zero.');
    return ZERO;
  }
  if (base.n < 0n && (degree & 1n) === 0n) {
    throw new Error('A negative number has no real result for an even fractional root.');
  }
  const positiveBase: Rational = base.n < 0n ? { n: -base.n, d: base.d } : base;
  const root = exactRoot(positiveBase, degree);
  const result = root === undefined
    ? approximatePower(positiveBase, exponent)
    : integerPower(root, power);
  return base.n < 0n && (power & 1n) === 1n ? { n: -result.n, d: result.d } : result;
}

class Parser {
  private index = 0;
  private nesting = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  parse(): Rational {
    if (this.tokens.length === 0) throw new Error('Enter an arithmetic expression.');
    const value = this.additive();
    if (this.index !== this.tokens.length) throw new Error('Unexpected token after the expression.');
    return value;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private additive(): Rational {
    let value = this.multiplicative();
    for (;;) {
      const token = this.peek();
      if (token?.kind !== 'operator' || (token.operator !== '+' && token.operator !== '-')) break;
      this.index += 1;
      const right = this.multiplicative();
      value = token.operator === '+' ? add(value, right) : subtract(value, right);
    }
    return value;
  }

  private multiplicative(): Rational {
    let value = this.unary();
    for (;;) {
      const token = this.peek();
      if (token?.kind !== 'operator' || (token.operator !== '*' && token.operator !== '/')) break;
      this.index += 1;
      const right = this.unary();
      value = token.operator === '*' ? multiply(value, right) : divide(value, right);
    }
    return value;
  }

  private unary(): Rational {
    const token = this.peek();
    if (token?.kind === 'operator' && (token.operator === '+' || token.operator === '-')) {
      this.index += 1;
      const value = this.unary();
      return token.operator === '-' ? { n: -value.n, d: value.d } : value;
    }
    return this.power();
  }

  private power(): Rational {
    const base = this.primary();
    const token = this.peek();
    if (token?.kind === 'operator' && token.operator === '^') {
      this.index += 1;
      return rationalPower(base, this.unary());
    }
    return base;
  }

  private grouped(): Rational {
    this.nesting += 1;
    if (this.nesting > MAX_NESTING) throw new Error('The expression is nested too deeply.');
    try {
      const value = this.additive();
      const close = this.peek();
      if (close?.kind !== 'close') throw new Error('Close each opening parenthesis.');
      this.index += 1;
      return value;
    } finally {
      this.nesting -= 1;
    }
  }

  private primary(): Rational {
    const token = this.peek();
    if (!token) throw new Error('The expression ends before a value.');
    if (token.kind === 'number') {
      this.index += 1;
      return token.value;
    }
    if (token.kind === 'open') {
      this.index += 1;
      return this.grouped();
    }
    if (token.kind === 'function') {
      this.index += 1;
      const open = this.peek();
      if (open?.kind !== 'open') throw new Error('A function needs parentheses.');
      this.index += 1;
      const argument = this.grouped();
      return { n: token.name === 'ceil' ? ceilOf(argument) : floorOf(argument), d: 1n };
    }
    throw new Error('Expected a number, function, or opening parenthesis.');
  }
}

function evaluate(expression: string): Rational {
  if (typeof expression !== 'string') throw new Error('The expression must be text.');
  if (expression.length > MAX_INPUT_LENGTH) {
    throw new Error('Use an expression of at most 512 characters.');
  }
  const normalized = expression
    .replaceAll('×', '*')
    .replaceAll('÷', '/')
    .replaceAll('−', '-')
    .replaceAll('（', '(')
    .replaceAll('）', ')');
  return new Parser(tokenize(normalized)).parse();
}

function formatFixed(value: Rational, places: number): string {
  const negative = value.n < 0n;
  const absolute = magnitude(value.n);
  const factor = 10n ** BigInt(places);
  const scaled = absolute * factor;
  let quotient = scaled / value.d;
  if ((scaled % value.d) * 2n >= value.d) quotient += 1n;
  if (quotient === 0n) return '0';
  const sign = negative ? '-' : '';
  if (places === 0) return sign + quotient.toString();
  const digits = quotient.toString().padStart(places + 1, '0');
  const whole = digits.slice(0, digits.length - places);
  const fraction = digits.slice(-places).replace(/0+$/, '');
  return sign + whole + (fraction ? '.' + fraction : '');
}

function decimalMagnitude(absolute: bigint, denominator: bigint): number {
  const whole = absolute / denominator;
  if (whole !== 0n) return whole.toString().length - 1;
  let scaled = absolute;
  let exponent = 0;
  while (scaled < denominator) {
    scaled *= 10n;
    exponent -= 1;
  }
  return exponent;
}

function formatDefault(value: Rational): string {
  if (value.n === 0n) return '0';
  const negative = value.n < 0n;
  const absolute = magnitude(value.n);
  if (absolute % value.d === 0n) {
    return (negative ? '-' : '') + (absolute / value.d).toString();
  }
  const exponent = decimalMagnitude(absolute, value.d);
  const places = DEFAULT_SIGNIFICANT_DIGITS - 1 - exponent;
  if (places >= 0) return formatFixed(value, places);
  const factor = 10n ** BigInt(-places);
  const denominator = value.d * factor;
  let quotient = absolute / denominator;
  if ((absolute % denominator) * 2n >= denominator) quotient += 1n;
  if (quotient === 0n) return '0';
  return (negative ? '-' : '') + (quotient * factor).toString();
}

function validatePrecision(precision: number | undefined): number | undefined {
  if (precision === undefined) return undefined;
  if (typeof precision !== 'number' || !Number.isInteger(precision) || precision < 0 || precision > MAX_PRECISION) {
    throw new Error('Use a whole-number precision from 0 to 12.');
  }
  return precision;
}

function validateUnit(unit: string | undefined): string | undefined {
  if (unit === undefined) return undefined;
  if (typeof unit !== 'string') throw new Error('Use a unit label as text.');
  const label = unit.trim();
  if (!label || label.length > MAX_UNIT_LENGTH || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(label)) {
    throw new Error('Use a nonempty unit label of at most 24 characters without control characters.');
  }
  return label;
}

export function calculate(expression: string, options: CalculateOptions = {}): string {
  if (options === null || typeof options !== 'object') throw new Error('Options must be an object.');
  const value = evaluate(expression);
  const precision = validatePrecision(options.precision);
  const unit = validateUnit(options.unit);
  const result = precision === undefined ? formatDefault(value) : formatFixed(value, precision);
  return unit === undefined ? result : `${result} ${unit}`;
}

export const calculateTool = defineTool({
  name: 'calculate',
  description: 'Evaluate an arithmetic expression exactly without executing code. Supports decimals and scientific notation, + - * /, unary signs, parentheses, ^ or ** powers, and ceil(...) or floor(...). Pass only the expression, without an equals sign or prose. Use this instead of mental arithmetic. Check assumptions first. For a minimum whole count meeting a threshold, use ceil(required/gain) only for positive gain. Omit precision for 12 significant digits (exact integers are shown in full); non-integer powers without a rational root are approximated to 15 significant digits. The optional unit is only appended as an output label and performs no conversion.',
  parameters: {
    expression: { type: 'string', required: true, description: 'Arithmetic expression of at most 512 characters, such as (1200*1.05^8 - 500)/3 or ceil(0.07*100).' },
    precision: { type: 'number', description: 'Optional number of decimal places to round to, from 0 through 12.' },
    unit: { type: 'string', description: 'Optional unit label to append, such as kg, km, or 元. This is a label only, not a conversion.' },
  },
  output: {
    schema: { type: 'object', properties: { text: { type: 'string', required: true } }, additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  },
  async execute({ expression, precision, unit }) {
    return { text: calculate(expression, { precision, unit }) };
  },
});
