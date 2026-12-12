# pager

Pagination arithmetic (`pager.mjs`). Pages count from 1. Every numeric input must be a safe integer (`Number.isSafeInteger`); larger or non-integer numbers raise `RangeError`.

Spec:
- `paginate(totalItems, page, perPage)` returns `{ page, totalPages, offset, count, hasPrev, hasNext }`. There is always at least one page, even with zero items. A `page` beyond the last page is clamped to the last page. `offset` is the index of the page's first item and `count` the number of items on it (0 for an empty list). `totalItems` must be a non-negative integer and `page` and `perPage` positive integers, otherwise `RangeError`.
- `pageWindow(page, totalPages, maxLinks)` returns the page numbers to show as links: all pages when they fit in `maxLinks` (default 7), otherwise exactly `maxLinks` consecutive numbers with the current page in the middle (for an even `maxLinks`, one more link before the current page than after it), shifted to stay inside `1..totalPages`. `page` must be an integer (otherwise `RangeError`); one outside the range is clamped. `totalPages` and `maxLinks` must be positive integers, otherwise `RangeError`.
- `pageSlice(items, page, perPage)` returns the `paginate` fields plus the `items` on that page.
- `describeRange(info, totalItems)` returns text like `11-20 of 42`, or `no items` for an empty list.
- `pageLinks(info, urlFor, maxLinks)` builds `{ prev, next, links }` from a `paginate` result: `prev` and `next` are URLs (`null` when there is no such page) and `links` lists `{ page, url, current }` for the `pageWindow` pages.
- `pageSizes(totalItems, perPage)` lists how many items each page holds (`[0]` for an empty list). `totalItems` and `perPage` follow the same `RangeError` rules as `paginate`.
