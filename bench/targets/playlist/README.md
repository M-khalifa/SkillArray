# playlist

Playlist queue (`playlist.mjs`). Tracks are `{ title, seconds }`.

Spec:
- `formatDuration(totalSeconds)` gives `m:ss` under one hour (`3:05`) and `h:mm:ss` from one hour up (`1:02:05`). Seconds and minutes are always zero-padded in the long form.
- `shuffle(items, random)` returns a new array in uniformly random order; the input is not changed.
- `Playlist` keeps a current position. `add` appends; `remove(position)` deletes a track (an out-of-range or non-integer position throws `RangeError`) and keeps the same track current when an earlier track is removed.
- `setRepeat` accepts `off`, `all`, `one`.
- `next()` moves to the next track and returns it. With `one` it stays on the current track. At the end of the list `all` wraps to the first track and `off` returns `null` without moving. An empty playlist returns `null`.
- `totalSeconds()` is the sum of all track lengths.
