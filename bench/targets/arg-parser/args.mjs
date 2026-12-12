// Small command-line argument parser driven by a schema.

const DECIMAL = /^-?\d+(\.\d+)?/;

function fail(message) {
  const error = new Error(message);
  error.name = "UsageError";
  throw error;
}

function coerce(name, spec, raw) {
  if (spec.type === "number") {
    if (!DECIMAL.test(raw)) {
      fail(`--${name} expects a number, got "${raw}"`);
    }
    return Number(raw);
  }
  return raw;
}

function store(values, name, spec, value) {
  if (spec.multiple) {
    values[name].push(value);
  } else {
    values[name] = value;
  }
}

export function parseArgs(argv, schema) {
  const values = {};
  for (const [name, spec] of Object.entries(schema)) {
    if (spec.type === "boolean") {
      values[name] = spec.default ?? false;
    } else if (spec.multiple) {
      values[name] = spec.default ?? [];
    } else {
      values[name] = spec.default;
    }
  }
  const given = new Set();
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 2));
      break;
    }
    if (token.startsWith("--")) {
      let [name, inline] = token.slice(2).split(/=(.*)/s, 2);
      let negate = false;
      if (!Object.hasOwn(schema, name) && name.startsWith("no-") && schema[name.slice(3)]?.type === "boolean") {
        name = name.slice(3);
        negate = true;
      }
      const spec = Object.hasOwn(schema, name) ? schema[name] : undefined;
      if (!spec) {
        fail(`unknown option --${name}`);
      }
      given.add(name);
      if (spec.type === "boolean") {
        if (inline !== undefined) {
          fail(`--${name} takes no value`);
        }
        values[name] = !negate;
        continue;
      }
      let raw = inline;
      if (raw === undefined) {
        i += 1;
        if (i >= argv.length) {
          fail(`--${name} needs a value`);
        }
        raw = argv[i];
      }
      store(values, name, spec, coerce(name, spec, raw));
    } else if (/^-[a-zA-Z]+$/.test(token)) {
      for (const letter of token.slice(1)) {
        const entry = Object.entries(schema).find(([, s]) => s.short === letter);
        if (!entry || entry[1].type !== "boolean") {
          fail(`unknown flag -${letter}`);
        }
        values[entry[0]] = true;
        given.add(entry[0]);
      }
    } else {
      positionals.push(token);
    }
  }

  for (const [name, spec] of Object.entries(schema)) {
    if (spec.required && !given.has(name)) {
      fail(`missing required option --${name}`);
    }
  }
  return { values, positionals };
}

export function usage(program, schema) {
  const lines = [`usage: ${program} [options] [--] [files...]`];
  for (const [name, spec] of Object.entries(schema)) {
    const short = spec.short ? `-${spec.short}, ` : "";
    const type = spec.type === "boolean" ? "" : ` <${spec.type}>`;
    lines.push(`  ${short}--${name}${type}${spec.required ? " (required)" : ""}`);
  }
  return lines.join("\n");
}
