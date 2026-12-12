# slugify

URL slug helpers (`slug.mjs`).

Spec:
- `slugify(text, { maxLength, separator })` lowercases the text, removes accents (`Crème` becomes `creme`), turns every run of characters other than `a-z` and `0-9` into one separator (letters with no ASCII decomposition, such as `ß`, `ø` or `æ`, are dropped like any other character), and strips separators from both ends. `separator` is `-` (default) or `_`, otherwise `RangeError`; `maxLength` defaults to 60.
- The slug is cut at a word boundary so that it never exceeds `maxLength` and never ends with a separator. If the very first word is already longer than `maxLength`, it is cut to `maxLength` characters. Text with no letters or digits gives `""`.
- `uniqueSlug(base, taken)` returns `base` when it is not in the set `taken`, otherwise `base-2`, `base-3`, and so on, using the first free number. With a `maxLength` limit (`uniqueSlug`'s optional third argument), the base is shortened so that base and suffix together fit, and `RangeError` is thrown when no suffix fits.
- `slugForTitle(title, taken, options)` slugifies, falls back to `untitled` (cut to `maxLength`) for an empty slug, makes it unique within `maxLength` (the `-N` suffix counts toward it), records it in `taken` and returns it.
- `slugifyAll(titles, options)` returns one slug per title, unique within the call, in order.
- `isValidSlug(value)` is true for non-empty strings made of lowercase letters and digits joined by single `-` or `_` characters.
- `titleFromSlug(slug)` splits on `-` and `_` and capitalises each word (`my-first-post` gives `My First Post`).
