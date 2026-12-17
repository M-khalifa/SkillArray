# text-wrap

Word wrapping and trimming helpers (`wrap.mjs`).

Spec:
- `wrap(text, width)` returns the text with lines of at most `width` characters. Characters are Unicode code points (a surrogate pair counts as one; combining marks count separately). `width` must be a positive integer, otherwise `RangeError`.
- Paragraphs are separated by one or more blank lines; the output separates paragraphs with exactly one blank line and drops empty paragraphs. Inside a paragraph, any run of whitespace (including single line breaks) counts as one space.
- Words are never split unless a word is longer than `width`: such a word starts on a new line and is cut into pieces of `width` characters, the last piece possibly shorter and continuing the line with the following words.
- Lines have no trailing spaces. A line holds as many words as fit.
- `indent(text, prefix)` adds `prefix` to every non-empty line. Lines are split at `\n`; a line that is empty or holds only `\r` counts as empty and gets no prefix.
- `truncate(text, max)` returns the text unchanged when it fits in `max` characters. Otherwise it returns at most `max` characters ending in `...`, with trailing whitespace before the dots removed (every character JavaScript `trimEnd` strips, such as spaces, tabs, newlines and no-break spaces). `max` must be an integer of at least 3, otherwise `RangeError`.
- `countLines(text, width)` is the number of lines `wrap` would produce (0 for empty text).
