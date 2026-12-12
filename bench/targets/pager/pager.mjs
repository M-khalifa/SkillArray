// Pagination arithmetic for list views.

function assertPositiveInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer`);
  }
}

export function paginate(totalItems, page, perPage) {
  if (!Number.isSafeInteger(totalItems) || totalItems < 0) {
    throw new RangeError("totalItems must be a non-negative integer");
  }
  assertPositiveInt(page, "page");
  assertPositiveInt(perPage, "perPage");
  const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
  const current = Math.min(page, totalPages);
  const offset = (current - 1) * perPage;
  const count = Math.max(0, Math.min(perPage, totalItems - offset));
  return {
    page: current,
    totalPages,
    offset,
    count,
    hasPrev: current > 1,
    hasNext: current < totalPages,
  };
}

export function pageWindow(page, totalPages, maxLinks = 7) {
  if (!Number.isSafeInteger(page)) {
    throw new RangeError("page must be an integer");
  }
  assertPositiveInt(totalPages, "totalPages");
  assertPositiveInt(maxLinks, "maxLinks");
  const current = Math.min(Math.max(page, 1), totalPages);
  if (totalPages <= maxLinks) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const half = Math.floor(maxLinks / 2);
  const first = Math.min(Math.max(current - half, 1), totalPages - maxLinks + 1);
  return Array.from({ length: maxLinks }, (_, i) => first + i);
}

export function pageSlice(items, page, perPage) {
  const info = paginate(items.length, page, perPage);
  return { ...info, items: items.slice(info.offset, info.offset + info.count) };
}

export function describeRange(info, totalItems) {
  if (totalItems === 0) {
    return "no items";
  }
  const from = info.offset + 1;
  const to = info.offset + info.count;
  return `${from}-${to} of ${totalItems}`;
}

export function pageLinks(info, urlFor, maxLinks = 7) {
  const links = pageWindow(info.page, info.totalPages, maxLinks).map((n) => ({
    page: n,
    url: urlFor(n),
    current: n === info.page,
  }));
  return {
    prev: info.hasPrev ? urlFor(info.page - 1) : null,
    next: info.hasNext ? urlFor(info.page + 1) : null,
    links,
  };
}

export function pageSizes(totalItems, perPage) {
  if (!Number.isSafeInteger(totalItems) || totalItems < 0) {
    throw new RangeError("totalItems must be a non-negative integer");
  }
  assertPositiveInt(perPage, "perPage");
  const full = Math.floor(totalItems / perPage);
  const sizes = Array.from({ length: full }, () => perPage);
  if (totalItems % perPage !== 0) {
    sizes.push(totalItems % perPage);
  }
  return sizes.length === 0 ? [0] : sizes;
}
