// Turn titles into URL slugs.

export function slugify(text, { maxLength = 60, separator = "-" } = {}) {
  if (!Number.isInteger(maxLength) || maxLength < 1) {
    throw new RangeError("maxLength must be a positive integer");
  }
  if (separator !== "-" && separator !== "_") {
    throw new RangeError("separator must be - or _");
  }
  const words = String(text)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean);

  let slug = "";
  for (const word of words) {
    const candidate = slug === "" ? word : `${slug}${separator}${word}`;
    if (candidate.length > maxLength) {
      break;
    }
    slug = candidate;
  }
  if (slug === "" && words.length > 0) {
    slug = words[0].slice(0, maxLength);
  }
  return slug;
}

export function uniqueSlug(base, taken, maxLength = Infinity) {
  if (!taken.has(base)) {
    return base;
  }
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const room = maxLength - suffix.length;
    if (room < 1) {
      throw new RangeError("maxLength is too small for a unique slug");
    }
    const candidate = `${base.slice(0, room).replace(/[-_]+$/, "")}${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

export function slugForTitle(title, taken, options) {
  const maxLength = options?.maxLength ?? 60;
  const base = slugify(title, options) || "untitled".slice(0, maxLength);
  const slug = uniqueSlug(base, taken, maxLength);
  taken.add(slug);
  return slug;
}

export function slugifyAll(titles, options) {
  const taken = new Set();
  return titles.map((title) => slugForTitle(title, taken, options));
}

export function isValidSlug(value) {
  return typeof value === "string" && /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(value);
}

export function titleFromSlug(slug) {
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}
