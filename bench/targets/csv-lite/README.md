# csv-lite

Minimal CSV reader and writer (`csvlite.py`, Python 3, standard library only).

Spec:
- `parse(text, delimiter)` returns a list of rows (lists of strings). Rows end with `\n`, `\r\n` or `\r`. A final row does not need a line ending (a final row of just `""` is one empty field), and a trailing line ending does not create an extra empty row.
- Fields may be quoted with `"`. Inside quotes the delimiter and line breaks are plain data and `""` is one quote character. A quote that is never closed raises `ValueError`.
- A leading byte order mark is ignored.
- `read_records(text, delimiter)` treats the first row as the header and returns one dict per later row. Header names must be unique, otherwise `ValueError`. Any row whose field count differs from the header raises `ValueError` naming the record number (the header is record 1; a quoted field that spans several physical lines counts as one record, so this is not the physical line number).
- `write(rows, delimiter)` returns text with `\r\n` after every row. A field is quoted when it contains the delimiter, a quote, `\n` or `\r`; quotes inside are doubled. `write([])` returns an empty string. `parse(write(rows))` gives back the original rows (each row has at least one field), except that a byte order mark at the very start of the first field is lost, because `parse` ignores a leading one.
- `write_records(records, columns, delimiter)` writes a header row followed by the records; missing keys become empty strings.
