// Corporate suffixes that make subdomains needlessly long — the deployed URL
// doesn't need to carry "Private Limited" etc. Longest-first so "pvt. ltd."
// doesn't leave a stray "ltd." behind after a shorter match strips early.
const SUFFIXES = [
  "private limited",
  "pvt\\.? ltd\\.?",
  "public limited",
  "limited",
  "llp",
  "incorporated",
  "corporation",
  "enterprises",
  "industries",
  "trading company",
  "trading co\\.?",
  "company",
  "corp\\.?",
  "co\\.?",
  "inc\\.?",
  "ltd\\.?",
].sort((a, b) => b.length - a.length);

const MAX_LENGTH = 24;

function slugify(name) {
  let base = name.trim().toLowerCase();
  for (const suffix of SUFFIXES) {
    base = base.replace(new RegExp(`\\s+${suffix}\\s*$`, "i"), "");
  }

  let slug = base.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

  if (slug.length > MAX_LENGTH) {
    const words = slug.split("-");
    let truncated = "";
    for (const word of words) {
      const next = truncated ? `${truncated}-${word}` : word;
      if (next.length > MAX_LENGTH && truncated) break;
      truncated = next;
    }
    slug = truncated || slug.slice(0, MAX_LENGTH);
  }

  return slug;
}

module.exports = { slugify };
