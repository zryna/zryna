const minimum = -2147483648n;
const maximum = 2147483647n;
const path = 'fixtures/contracts.zry';
const symbols = {
  add: '+', sub: '-', mul: '*', div: '/', lt: '<', le: '<=',
  gt: '>', ge: '>=', eq: '===', ne: '!==', and: '&&', or: '||',
};
const arity = {
  ...Object.fromEntries(Object.keys(symbols).map((operation) => [operation, 2])),
  ref: 1, bool: 1, int: 1, call: 1, bounds: 2, neg: 1, not: 1,
};
const booleanFailures = {
  requires: 'precondition',
  ensures: 'postcondition',
  invariant: 'invariant',
};
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const unitName = /^[a-z][a-z0-9-]{0,31}$/;
const opening = { bounds: 'inBounds(', neg: '(-', not: '(!' };

function isRecord(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function scalarType(type) {
  if (type === 'bool' || type === 'i32') return type;
  if (typeof type !== 'string' || !type.startsWith('i32@') || !unitName.test(type.slice(4))) {
    throw new TypeError('Invalid fixture binding type');
  }
  return type === 'i32@one' ? 'i32' : type;
}

export function normalizeFixtureBindings(bindings) {
  if (!isRecord(bindings)) throw new TypeError('Invalid fixture bindings');
  return Object.fromEntries(Object.entries(bindings).map(([name, type]) => {
    if (name.length > 255 || !identifier.test(name)) throw new TypeError('Invalid fixture binding name');
    return [name, scalarType(type)];
  }));
}

export function snapshotInput(bindings, input, captures) {
  const entries = Object.entries(bindings);
  if (!isRecord(input) || Reflect.ownKeys(input).length !== entries.length) {
    throw new TypeError('Fixture input must match the declared bindings');
  }
  const snapshot = Object.create(null);
  for (const [name, type] of entries) {
    const value = Object.getOwnPropertyDescriptor(input, name)?.value;
    const valid = type === 'bool' ? typeof value === 'boolean' :
      Number.isInteger(value) && value >= Number(minimum) && value <= Number(maximum) &&
      !Object.is(value, -0);
    if (!valid) throw new TypeError('Invalid fixture input for ' + name);
    if (captures.has(name)) snapshot[name] = value;
  }
  return snapshot;
}

function validateTuple(tuple) {
  // A malformed fixture encoding has no proposed source span.
  const op = Array.isArray(tuple) && tuple[0];
  if (typeof op !== 'string' || !Object.hasOwn(arity, op)) {
    throw new TypeError('Unknown fixture operation');
  }
  const [, value, unit] = tuple;
  const integerWithUnit = op === 'int' && tuple.length === 3 &&
    typeof unit === 'string' && unitName.test(unit);
  if (tuple.length !== arity[op] + 1 && !integerWithUnit) {
    throw new TypeError('Wrong fixture arity for ' + op);
  }
  if ((op === 'ref' || op === 'call') &&
      (typeof value !== 'string' || value.length > 255 || !identifier.test(value)) ||
      op === 'bool' && typeof value !== 'boolean' ||
      op === 'int' && !Number.isSafeInteger(value)) {
    throw new TypeError('Invalid fixture operand for ' + op);
  }
}

function render({ kind, expression }) {
  let source = '// café\n' + kind + ' ';
  const length = () => Buffer.byteLength(source);
  const ancestors = new Set();
  const references = [];
  let nodes = 0;

  function write(tuple, depth) {
    validateTuple(tuple);
    if (ancestors.has(tuple)) throw new TypeError('Cyclic fixture expression');
    const [op, ...args] = tuple;
    const start = length();
    const location = { kind: 'source', path, byte_start: start, byte_end: start };
    const operator = op === 'bounds' || op === 'neg' || op === 'not' || Object.hasOwn(symbols, op);
    if (op === 'ref' || op === 'bool') {
      source += String(args[0]);
    } else if (op === 'int') {
      source += String(args[0]);
      if (args[1]) source += '@' + args[1];
    } else if (op === 'call') {
      source += args[0] + '()';
    } else {
      source += Object.hasOwn(opening, op) ? opening[op] : '(';
    }
    nodes += 1;
    // Render only the opening of the excess occurrence, never its descendants.
    location.byte_end = length();
    if (nodes > 64 || depth > 16) diagnostic({ location }, 4);

    const children = [];
    if (operator) {
      ancestors.add(tuple);
      children.push(write(args[0], depth + 1));
      if (arity[op] === 2) {
        source += op === 'bounds' ? ', ' : ' ' + symbols[op] + ' ';
        children.push(write(args[1], depth + 1));
      }
      source += ')';
      location.byte_end = length();
      ancestors.delete(tuple);
    }
    if (op === 'ref') references.push({ name: args[0], location });
    return { op, args, children, location };
  }

  try {
    const root = write(expression, 1);
    return { source, root, references };
  } catch (error) {
    if (error.code !== 'ZRYNA-K1004') throw error;
    return { source, references, diagnostic: error };
  }
}

function diagnostic(node, number) {
  throw { code: 'ZRYNA-K100' + number, severity: 'error', location: node.location };
}

function trap(node, reason) {
  throw { outcome: 'zryna.trap.contract-' + reason + '-v1', location: node.location };
}

function validateType(node, { bindings, kind }) {
  const [left, right] = node.children;
  const [arg, unit] = node.args;
  switch (node.op) {
    case 'ref':
      if (!Object.hasOwn(bindings, arg) || (kind !== 'ensures' && arg === 'result')) {
        diagnostic(node, 1);
      }
      return bindings[arg];
    case 'int':
      if (!Number.isInteger(arg) || arg < Number(minimum) || arg > Number(maximum)) {
        diagnostic(node, 2);
      }
      return unit ? scalarType('i32@' + unit) : 'i32';
    case 'bool':
      return 'bool';
    case 'call':
      diagnostic(node, 1);
  }
  const leftType = validateType(left, { bindings, kind });
  const require = (operand, actual, expected) => {
    if ((expected === 'bool') !== (actual === 'bool')) diagnostic(operand, 2);
  };
  const requireUnit = (operand, actual, expected) => {
    if (actual !== expected) diagnostic(operand, 3);
  };
  switch (node.op) {
    case 'not':
      require(left, leftType, 'bool');
      return 'bool';
    case 'neg':
      require(left, leftType, 'i32');
      return leftType;
    case 'bounds':
      require(left, leftType, 'i32');
      requireUnit(left, leftType, 'i32');
      if (right.op !== 'int' || right.args[0] < 0) diagnostic(right, 2);
      requireUnit(right, validateType(right, { bindings, kind }), 'i32');
      return 'bool';
    case 'and':
    case 'or':
      require(left, leftType, 'bool');
      require(right, validateType(right, { bindings, kind }), 'bool');
      return 'bool';
  }
  if (node.op !== 'eq' && node.op !== 'ne') require(left, leftType, 'i32');
  const rightType = validateType(right, { bindings, kind });
  require(right, rightType, leftType);
  if (node.op === 'div') {
    requireUnit(right, rightType, 'i32');
    return leftType;
  }
  if (node.op === 'mul') {
    if (leftType !== 'i32') requireUnit(right, rightType, 'i32');
    return leftType === 'i32' ? rightType : leftType;
  }
  requireUnit(right, rightType, leftType);
  return node.op === 'add' || node.op === 'sub' ? leftType : 'bool';
}

function execute(node, state) {
  state.visits += 1;
  const [lhs, rhs] = node.children;
  const [arg] = node.args;
  if (node.op === 'ref') {
    const value = state.read(arg);
    return typeof value === 'boolean' ? value : BigInt(value);
  }
  if (node.op === 'int') return BigInt(arg);
  if (node.op === 'bool') return arg;
  const left = execute(lhs, state);
  if (node.op === 'not') return !left;
  if (node.op === 'and') return left && execute(rhs, state);
  if (node.op === 'or') return left || execute(rhs, state);
  if (node.op === 'neg') return checked(-left);
  const right = execute(rhs, state);

  function checked(value) {
    if (value < minimum || value > maximum) trap(node, 'overflow');
    return value;
  }

  switch (node.op) {
    case 'add': return checked(left + right);
    case 'sub': return checked(left - right);
    case 'mul': return checked(left * right);
    case 'div':
      if (right === 0n) trap(rhs, 'divide-by-zero');
      return checked(left / right);
    case 'lt': return left < right;
    case 'le': return left <= right;
    case 'gt': return left > right;
    case 'ge': return left >= right;
    case 'eq': return left === right;
    case 'ne': return left !== right;
    case 'bounds': return left >= 0n && left < right;
    default: throw new Error('Unexpected fixture operation ' + node.op);
  }
}

export function checkFixture({ kind, expression, bindings }) {
  if (typeof kind !== 'string' || !Object.hasOwn(booleanFailures, kind)) {
    throw new TypeError('Invalid fixture checkpoint');
  }
  const checkedBindings = normalizeFixtureBindings(bindings);
  const rendered = render({ kind, expression });
  if (rendered.diagnostic) return rendered;
  const { source, root, references } = rendered;
  try {
    if (validateType(root, { bindings: checkedBindings, kind }) !== 'bool') diagnostic(root, 2);
  } catch (error) {
    if (!error.code) throw error;
    return { source, references, diagnostic: error };
  }

  function evaluateCaptured(read) {
    const state = { read, visits: 0 };
    try {
      if (!execute(root, state)) trap(root, booleanFailures[kind]);
      return { pass: true, visits: state.visits };
    } catch (error) {
      if (!error.outcome) throw error;
      return { ...error, visits: state.visits };
    }
  }

  const captures = new Set(references.map(({ name }) => name));
  return {
    source,
    references,
    evaluateCaptured,
    evaluate(input) {
      const snapshot = snapshotInput(checkedBindings, input, captures);
      return evaluateCaptured(name => snapshot[name]);
    },
  };
}
