// Rough syllable splitter for Italian and Spanish lyrics ("amore" → "a-mo-re").
// It's a helper, not an oracle: sung syllables depend on the music (e.g. "mi-o" vs "mio"),
// so always check against the score. Existing hyphens are kept.

const VOWELS = "aeiouáéíóúàèìòùâêîôûäëïöüy";
const STRONG = "aeoáéóàèòâêôíúìù"; // strong + accented weak vowels form their own nucleus

const ONSETS = {
  it: new Set(["bl", "br", "cl", "cr", "dr", "fl", "fr", "gl", "gr", "pl", "pr", "tr", "vr", "ch", "gh", "gn", "sc", "qu", "gu"]),
  es: new Set(["bl", "br", "cl", "cr", "dr", "fl", "fr", "gl", "gr", "pl", "pr", "tr", "ch", "ll", "rr", "qu", "gu"]),
};

function validOnset(c, lang) {
  if (c.length <= 1) return true;
  const set = ONSETS[lang];
  if (set.has(c)) return true;
  if (lang === "it" && c[0] === "s" && c.length >= 2 && c[1] !== "s") return validOnset(c.slice(1), lang); // s impura: "ca-sta", "ma-stro"
  return false;
}

const isV = (ch) => VOWELS.includes(ch);

function splitWord(word, lang) {
  const lower = word.toLowerCase();
  // classify each char: vowel nucleus or consonant; "u" in qu/gu+e/i acts as consonant, "i" in Italian ci/gi/sci + vowel too
  const kind = [...lower].map((ch, i) => {
    if (!isV(ch)) return "C";
    const prev = lower[i - 1], next = lower[i + 1];
    if (ch === "u" && (prev === "q" || (prev === "g" && "eiéí".includes(next || ""))) && next && isV(next)) return "C";
    if (lang === "it" && ch === "i" && (prev === "c" || prev === "g" || (prev === "l" && lower[i - 2] === "g")) && next && isV(next) && !"íì".includes(ch)) return "C";
    if (ch === "y" && (!next || !isV(next)) && i === lower.length - 1) return "V";
    if (ch === "y") return "C";
    return "V";
  });
  // find nuclei (runs of vowels, split where two strong vowels meet)
  const nuclei = [];
  for (let i = 0; i < kind.length; i++) {
    if (kind[i] !== "V") continue;
    if (nuclei.length && nuclei.at(-1).end === i - 1 && !(STRONG.includes(lower[i - 1]) && STRONG.includes(lower[i]))
        && !"íú".includes(lower[i]) && !"íú".includes(lower[i - 1])) {
      nuclei.at(-1).end = i;
    } else nuclei.push({ start: i, end: i });
  }
  if (nuclei.length < 2) return [word];
  const cuts = [];
  for (let k = 0; k < nuclei.length - 1; k++) {
    const a = nuclei[k].end + 1, b = nuclei[k + 1].start; // consonant cluster [a, b)
    const cluster = lower.slice(a, b).replace(/[^a-zñçß]/g, "");
    if (b === a) { cuts.push(a); continue; } // hiatus
    let cut = b - 1; // default: last consonant starts next syllable
    for (let s = a; s < b; s++) {
      const suffix = lower.slice(s, b).replace(/[^a-zñçß]/g, "");
      if (validOnset(suffix, lang) && (s > a || lang === "it" || cluster.length === 1 || ONSETS[lang].has(cluster))) { cut = s; break; }
    }
    cuts.push(cut);
  }
  const out = []; let prev = 0;
  for (const c of cuts) { out.push(word.slice(prev, c)); prev = c; }
  out.push(word.slice(prev));
  return out.filter(Boolean);
}

export function syllabify(text, lang = "it") {
  if (!ONSETS[lang]) return text;
  return text.split(/(\s+)/).map((tok) => {
    if (!tok.trim() || tok === "_") return tok;
    return tok.split("-").map((chunk) => {
      const m = chunk.match(/^([^\p{L}']*)([\p{L}']+)([^\p{L}']*)$/u);
      if (!m) return chunk;
      return m[1] + splitWord(m[2], lang).join("-") + m[3];
    }).join("-");
  }).join("");
}

export function countTokens(text) {
  let n = 0;
  for (const w of text.split(/\s+/)) { if (!w) continue; if (w === "_") { n++; continue; } n += w.split("-").filter(Boolean).length; }
  return n;
}
