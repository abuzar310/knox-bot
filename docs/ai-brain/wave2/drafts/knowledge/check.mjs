import { readFileSync } from "node:fs";
import { coverage, indexed, fold } from "./fold.mjs";
const set = JSON.parse(readFileSync(new URL("./paraphrases.json", import.meta.url)));
for (const withPh of [false, true]) {
  const idx = set.entries.map((e) => ({ id: e.id, ...indexed(e, withPh) }));
  const rank = (q) => idx.map((e) => ({ id: e.id, s: coverage(q, e) })).filter((r) => r.s > 0).sort((a, b) => b.s - a.s || a.id - b.id);
  let top1 = 0, top5 = 0; const miss = [];
  const strong = { right: 0, wrong: 0 };
  for (const [q, id] of set.ask) {
    const r = rank(q); const at = r.findIndex((x) => x.id === id);
    if (at === 0) top1++; if (at >= 0 && at < 5) top5++; else miss.push(q);
    const clear = r[0] && r[0].s >= 0.7 && (!r[1] || r[0].s - r[1].s >= 0.2);
    if (clear) strong[r[0].id === id ? "right" : "wrong"]++;
    if (clear && r[0].id !== id) console.log("   wrong quote:", q, "->", r[0].id, r[0].s.toFixed(2), "want", id);
  }
  const loud = set.quiet.filter((q) => { const r = rank(q); return r[0] && r[0].s >= 0.7 && (!r[1] || r[0].s - r[1].s >= 0.2); });
  console.log(withPh ? "with phrasings" : "without", { n: set.ask.length, top1, top5, strong, quietStrong: loud, miss });
}
