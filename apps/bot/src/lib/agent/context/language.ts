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
/** English words that no other language here has: one or two of them make a sentence English */
const SURELY_ENGLISH = new Set(
  (
    "the are were i'm im your you they he she him his her its it's this that these those what what's whats when where who who's whos whose which why how how's could should would did didn't didnt doesn't doesnt does have haven't had for from with about and but not don't dont can't cant isn't isnt won't wont there any " +
    "make made instead then now just more much many again after before only give gave show tell told get got need want like know think let's lets good right wrong really very another other because out off anyone everyone someone everybody somebody guy guys going been being translate english"
  ).split(" "),
);
/** English words that also stand in other languages, or that people take over into theirs */
const ALSO_ENGLISH = new Set("a an is am was be i we it in on at or to me all if as by of can will do has please also first last next set put use change remind another same so up no yes u ur r my some new than".split(" "));

export type Told = "hinglish" | "english" | "latin" | "other" | "none";

/** without code, links, what stands in quotes, and what Discord itself writes in Latin letters (mentions, emoji, times) */
const plain = (text: string) =>
  text
    .replace(/```[\s\S]*?```|`[^`]*`|<(?:[@#:/]|a:|t:|id:)[^>]*>|https?:\/\/\S+/gi, " ")
    .replace(/"[^"]*"|“[^”]*”|(?<!\p{L})'[^']*'(?!\p{L})/gu, " ");

function count(text: string) {
  const words = (plain(text).toLowerCase().match(/[\p{L}\p{M}'’]+/gu) ?? []).filter((word) => word !== "zaru");
  const of = (set: ReadonlySet<string>) => words.filter((word) => set.has(word.replace(/’/g, "'"))).length;
  const sure = of(SURELY_ENGLISH);
  return { words: words.length, hindi: of(HINDI), shared: of(SHARED), sure, english: sure + of(ALSO_ENGLISH) };
}

/** hinglish: Hindi in Latin letters; latin: Latin letters, but code can't tell the language; other: another script; none: no letters */
export function tellLanguage(text: string): Told {
  const words = plain(text);
  if (!/\p{L}/u.test(words)) return "none";
  if (/[^\p{Script=Latin}\P{L}]/u.test(words)) return "other";
  const { words: all, hindi, shared, sure, english } = count(text);
  // "do", "me" and "to" are in both lists: next to a Hindi word they are Hindi
  const enough = hindi >= 2 || (hindi === 1 && (shared >= 1 || all <= 4));
  if (enough && hindi + shared > english - Math.min(english, shared)) return "hinglish";
  return sure >= 1 && (english >= 2 || all <= 4) && english / all >= 0.25 ? "english" : "latin";
}

/** how the line begins that says which language somebody chose for good (tools/read/style.ts) */
export const SET_LANGUAGE = "the asker set: answer in ";
const NAMES_A_LANGUAGE = /\b(?:english|angre[jz]i|hindi|hinglish|translate|bengali|bangla|tamil|telugu|kannada|marathi|gujarati|punjabi|urdu|malayalam)\b|अंग्रेज|अँग्रेज|इंग्लिश|हिंदी|हिन्दी|अनुवाद/i;

/** the language of a request that is surely not English, in the words Claude is told it with; null when code can't tell, or when it names a language itself */
export function otherLanguage(text: string): string | null {
  if (NAMES_A_LANGUAGE.test(text)) return null;
  const told = tellLanguage(text);
  return told === "hinglish" ? "Hinglish, in Latin letters" : told === "other" ? "the language and letters of the request" : null;
}

const LINKING = new Set("the of is are was were for and with has have it its that from by at as be an after will this which on in to not".split(" "));

/** a whole English sentence, or most of one: names and terms alone are not */
export function isEnglishSentence(text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{M}'’]+/gu) ?? [];
  const linking = words.filter((word) => LINKING.has(word)).length;
  return words.length >= 7 && linking >= 2 && linking / words.length >= 0.18 && count(text).hindi <= 1;
}

const HINGLISH =
  "language: the asker writes Hinglish (Hindi in Latin letters). Write the whole answer in Hinglish, in Latin letters only, also when this request is short or a tool's result is in English: what a web page says goes into your own Hinglish sentence, its English sentence is never copied into the answer. Only a text they ask you to translate or write in another language is in that language and its usual script";
const ENGLISH =
  "language: the asker writes English. Write the whole answer in plain English, without Hindi or Hinglish words, whatever language names, notes, the chat or earlier messages are in. Only a text they ask you to translate or write in another language is in that language and its usual script";
const LATIN =
  "letters: the request is written in Latin letters only, so write the whole answer in Latin letters too: in English when it is English, and in that same language when it is another one (romanized Bengali, Kannada, Tamil, Hindi or any other), also when a tool's result is in English. Only a text they ask you to translate or write in another language is in that language's usual script";
const SHORT =
  "language: this request is too short to show its language, and the asker's earlier lines are not in English. Write the whole answer in the language and letters of those earlier lines, also when a tool's result is in English";

/** Claude likes the formal "aap", which is not how people here talk; whoever writes it gets it */
const hinglish = (words: string) => (/\baap/i.test(words) ? HINGLISH : `${HINGLISH}. Say tum and tumhara, never aap or aapka`);

const IN_A_LANGUAGE = /\bin (?:pure |proper )?(hindi|bengali|bangla|tamil|telugu|kannada|marathi|gujarati|punjabi|urdu|malayalam)\b(?! (?:letters|script|songs?|movies?|dub))/i;
/** "explain it in tamil" */
const named = (language: string) => {
  const name = language[0]!.toUpperCase() + language.slice(1).toLowerCase();
  return `language: the request names ${name}. When the answer itself, or a part of it, is wanted in ${name}, write that in ${name}'s own letters, not in Latin ones. Everything else is in the language of the request`;
};

/** the line for <zaru_context>; earlier: the asker's own earlier lines in this talk, oldest first */
export function languageLine(text: string, earlier: readonly string[] = []): string | null {
  const now = tellLanguage(text);
  if (now === "hinglish") return hinglish(text);
  const wanted = now === "other" ? null : IN_A_LANGUAGE.exec(plain(text));
  if (wanted) return named(wanted[1]!);
  if (now === "other") return null;
  const before = [...earlier].reverse().find((line) => tellLanguage(line) !== "none");
  const { words, english } = count(text);
  // a sentence of its own shows its language; "x = 2 and 5?" and "10 min" don't
  const unclear = words <= 4 && english <= 1;
  if (unclear && before !== undefined) {
    const was = tellLanguage(before);
    if (was === "hinglish") return hinglish(`${before} ${text}`);
    if (was === "english") return ENGLISH;
    if (was === "other" || (count(before).words >= 3 && count(before).english === 0)) return SHORT;
  }
  return now === "english" ? ENGLISH : now === "latin" ? LATIN : null;
}
