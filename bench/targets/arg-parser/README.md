# arg-parser

Schema-driven command-line parser (`args.mjs`).

Schema: `{ name: { type: "string" | "number" | "boolean", short?: "v", default?, multiple?, required? } }`.

Spec:
- `parseArgs(argv, schema)` returns `{ values, positionals }`. It never changes `schema` and every call is independent of earlier calls.
- Long options: `--name value` and `--name=value`. Booleans take no value (`--name=x` throws a `UsageError`); `--no-name` sets a boolean to false. Unknown options throw a `UsageError`.
- Short boolean flags may be bundled: `-vq` sets two flags. A short letter with no boolean option throws.
- `number` values must be plain decimals (`12`, `-3`, `0.5`). Any other text (hex, exponent, empty, extra characters) throws a `UsageError`.
- `multiple` options may repeat; values are collected in order into an array. Without a default they start as an empty array; with an array default, given values are appended after the default values (they do not replace them).
- `multiple` has no effect on a `boolean` option: it holds a single `true` or `false`, never an array.
- Option names must not be `__proto__`.
- Defaults: an option not given on the command line takes its `default`; without one, booleans are `false` and other options undefined.
- Unknown means not own keys of the schema: `--toString` is an unknown option.
- `required` options must be given on the command line (a default does not count, and `0` or `false` count as given); otherwise throw `UsageError`.
- `--` ends option parsing; every later token, including ones that start with `-`, is a positional. Positionals keep their order.
- `usage(program, schema)` prints one line per option.
