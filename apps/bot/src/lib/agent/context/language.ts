// What code can tell for sure about the language of a request, said to Claude as one trusted line in <zaru_context>.
// The prompt has the rule (answer in the asker's language and script); this states the fact it needs: Hindi typed in
// Latin letters is answered in Latin letters, and a line of two or three words goes on in the language of the talk.

/** Hindi words in the spellings people type, none of which is an English word */
const HINDI = new Set(
  (
    "hai hain nahi nahin nhi kya kyu kyun kyon kaise kaisa kaisi kaun kaunsa konsa konsi kab kaha kahan kidhar mujhe mujhse mujhko mera meri mere tera teri tere tum tumhe tumhara tumhari tumhare tujhe aap aapka aapke aapko hum humko humara hamara apna apni apne " +
    "woh yeh aur bhi bhai yaar yaara karo karna karu karun karke karta karti karte kiya krna krdo kardo karde karwa dena dedo dijiye dikha dikhao bata batao batao bolo bola bolna raha rha rahe rhe rahi rhi gaya gya gaye gayi hua hui hue hota hoti hote hoga hogi tha thi " +
    "chahiye chaiye chahie liye wala wali wale abhi aaj phir fir matlab samjha samjhao samajh samjh accha acha achha achhi acchi achi thik theek sab sabko sabse kuch kuchh koi kis kisi kisko kisne isko isse iska iske iski usko usse uska uske uski usne inko unko unka " +
    "itna itni kitna kitne kitni bahut bhot bohot thoda thodi zyada jyada hata hatao hatado lagao lagado khol kholo chalu chup bhej bhejo likh likho dekh dekho dekhna suno haan arre abe lekin magar kyuki kyunki agar jaise waise yaha yahan waha wahan idhar udhar andar bahar pehle saath sath " +
    "dono baje baad wapas roz raat subah shaam jaldi banao banado bana milega milta milti sakta sakti sakte lagta lagti lga laga padha padhna khelna khelu khelo chahta chahti pata maine tune usme isme jisko jo ka kar"
  ).split(" "),
);
/** short words that other languages share with Hindi: they only count next to a real one */
const SHARED = new Set("ki ke ko se pe mein me na h kal ek do de lo ye wo toh ho mat ji".split(" "));
const ENGLISH = new Set(
  (
    "the a an is are am was were be been i i'm im you your my we they he she it its this that these those what what's when where who whose which why how can could should would will do does did have has had of in on at for from with about and or but not don't dont can't cant to me please there any all if as by " +
    "make made instead then now also just more much many again after before only first last next give show tell set put get got use change remind need want like know think let's lets good right wrong really very other another same because so up out off no yes"
  ).split(" "),
);
export type Told = "hinglish" | "latin" | "other" | "none";

/** without code, links, what stands in quotes, and what Discord itself writes in Latin letters (mentions, emoji, times) */
const plain = (text: string) =>
  text
    .replace(/```[\s\S]*?```|`[^`]*`|<(?:[@#:/]|a:|t:|id:)[^>]*>|https?:\/\/\S+/gi, " ")
    .replace(/"[^"]*"|“[^”]*”|(?<!\p{L})'[^']*'(?!\p{L})/gu, " ");

function count(text: string) {
  const words = plain(text).toLowerCase().match(/[\p{L}\p{M}'’]+/gu) ?? [];
  const of = (set: ReadonlySet<string>) => words.filter((word) => set.has(word.replace(/’/g, "'"))).length;
  return { words: words.length, hindi: of(HINDI), shared: of(SHARED), english: of(ENGLISH) };
}

/** hinglish: Hindi in Latin letters; latin: Latin letters, language unknown; other: another script; none: no letters */
export function tellLanguage(text: string): Told {
  const words = plain(text);
  if (!/\p{L}/u.test(words)) return "none";
  if (/[^\p{Script=Latin}\P{L}]/u.test(words)) return "other";
  const { words: all, hindi, shared, english } = count(text);
  // "do", "me" and "to" are in both lists: next to a Hindi word they are Hindi
  const enough = hindi >= 2 || (hindi === 1 && (shared >= 1 || all <= 4));
  return enough && hindi + shared > english - Math.min(english, shared) ? "hinglish" : "latin";
}

const HINGLISH =
  "language: the asker writes Hinglish (Hindi in Latin letters). Write the whole answer in Hinglish, in Latin letters only, also when this request is short or a tool's result is in English. Only a text they ask you to translate or write in another language is in that language and its usual script";
const LATIN =
  "letters: the request is written in Latin letters only, so write the whole answer in Latin letters too. If it isn't English (romanized Hindi, Bengali, Kannada, Tamil or any other), answer in that same language, also when a tool's result is in English. Only a text they ask you to translate or write in another language is in that language's usual script";
const SHORT =
  "language: this request is too short to show its language, and the asker's earlier lines are not in English. Write the whole answer in the language and letters of those earlier lines, also when a tool's result is in English";

/** Claude likes the formal "aap", which is not how people here talk; whoever writes it gets it */
const hinglish = (words: string) => (/\baap/i.test(words) ? HINGLISH : `${HINGLISH}. Say tum and tumhara, never aap or aapka`);

/** the line for <zaru_context>; earlier: the asker's own earlier lines in this talk, oldest first */
export function languageLine(text: string, earlier: readonly string[] = []): string | null {
  const now = tellLanguage(text);
  if (now === "hinglish") return hinglish(text);
  if (now === "other") return null;
  const before = [...earlier].reverse().find((line) => tellLanguage(line) !== "none");
  const { words, english } = count(text);
  // a sentence of its own shows its language; "x = 2 and 5?" and "10 min" don't
  const unclear = words <= 4 && english <= 1;
  if (unclear && before !== undefined) {
    const was = tellLanguage(before);
    if (was === "hinglish") return hinglish(`${before} ${text}`);
    if (was === "other" || (count(before).words >= 3 && count(before).english === 0)) return SHORT;
  }
  return now === "latin" ? LATIN : null;
}
