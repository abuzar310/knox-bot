// Reference for apps/bot/src/lib/agent/kb/fold.ts (wave 2, knowledge). Pure: no Discord, no database, no Claude.
// Text → lexemes. The same function runs on saved text and on questions, so an odd spelling rule is harmless as long
// as both sides get it.

const CONSONANTS = { क:"k",ख:"kh",ग:"g",घ:"gh",ङ:"n",च:"ch",छ:"chh",ज:"j",झ:"jh",ञ:"n",ट:"t",ठ:"th",ड:"d",ढ:"dh",ण:"n",त:"t",थ:"th",द:"d",ध:"dh",न:"n",प:"p",फ:"ph",ब:"b",भ:"bh",म:"m",य:"y",र:"r",ल:"l",ळ:"l",व:"v",श:"sh",ष:"sh",स:"s",ह:"h" };
const NUKTA = { क:"q",ख:"kh",ग:"g",ज:"z",ड:"d",ढ:"dh",फ:"f" };
const VOWELS = { अ:"a",आ:"aa",इ:"i",ई:"ii",उ:"u",ऊ:"uu",ऋ:"ri",ए:"e",ऐ:"ai",ओ:"o",औ:"au",ऑ:"o",ऍ:"e" };
const SIGNS = { "ा":"aa","ि":"i","ी":"ii","ु":"u","ू":"uu","ृ":"ri","े":"e","ै":"ai","ो":"o","ौ":"au","ॉ":"o","ॅ":"e" };

/** "नियम कैसे" → "niyam kaise"; the unwritten "a" is dropped at the end of a word */
export function latin(text) {
  return text.normalize("NFD").replace(/[\u0900-\u097F]+/g, (word) => {
    const ch = [...word];
    let out = "";
    for (let i = 0; i < ch.length; i++) {
      const c = ch[i];
      if (CONSONANTS[c]) {
        const nukta = ch[i + 1] === "\u093C";
        out += nukta ? (NUKTA[c] ?? CONSONANTS[c]) : CONSONANTS[c];
        if (nukta) i++;
        const next = ch[i + 1];
        if (next === "\u094D") i++; // virama: no vowel
        else if (next && SIGNS[next]) { out += SIGNS[next]; i++; }
        else if (next !== undefined) out += "a";
      } else if (VOWELS[c]) out += VOWELS[c];
      else if (c === "\u0902" || c === "\u0901") out += "n";
      else if (c >= "\u0966" && c <= "\u096F") out += String(c.charCodeAt(0) - 0x0966);
    }
    return out;
  }).normalize("NFC");
}

const words = (s) => s.trim().split(/\s+/);
// English and Hinglish words that say nothing about the subject, question words included
const STOP = new Set(words(`
a an and any are as at be been but by can could did do does for from get gets getting got give had has have he her here him his how i if im in is it its just know let like
make me my need no not of on or our out please pls plz put say see she should so some someone tell than that the their them then there these they this to too up us use used using
want was way we what whats when where which who why will with work would you your about after all also am because before into only want wants able again
ka ki ke ko kaa kii ne se me mein main mai mera meri mere mujhe muje mujhko hum hame hamen tum tumhe aap aapka apna apni apne ye yeh wo woh vo jo to toh bhi hi na nahi nahin nai mat
hai hain he h hu hun hoon ho hoga hogi hoge hota hoti hote hona tha thi the raha rahi rahe rha rhi rhe gaya gayi gya gyi jata jati jaata jaati jaye jaaye
kya kyu kyun kyon kaise kese kaisa kaisi kaun kon kis kisko kisi koi kuch kuchh kaha kahan kidhar kab par pe per aur ya yaar bhai bro sir plzz batao bata btao bolo chahiye chaiye sakta sakte sakti skta skte skti
kar karo karna karne karu karun karun karen kare karta karte krna krne kro kru krte karke krke liye lie wala wali wale abhi ab phir fir
`));

/** spelling variants of the same sound: "kaisay", "kaisee"; "wapas", "vapas"; "madad", "maddad" */
export function sound(w) {
  let s = w.replace(/(.)\1{2,}/g, "$1$1");
  s = s.replace(/ph/g, "f").replace(/w/g, "v").replace(/ck/g, "k").replace(/q/g, "k").replace(/z/g, "j");
  s = s.replace(/ee|ii/g, "i").replace(/oo|uu/g, "u").replace(/aa/g, "a");
  s = s.replace(/(.)\1/g, "$1");
  s = s.replace(/([bdgjkpt])h/g, "$1");
  // "kamayen", "kamaye", "kamaen": one word with and without its glide and nasal
  s = s.replace(/([aeiou])[yv](?=[aeiou])/g, "$1");
  if (s.length >= 5) s = s.replace(/([aeou])n$/, "$1");
  return s.replace(/ey$|ay$/, "e").replace(/y$/, "i");
}

/** the wave-1 rough stem (tools/read/knowledge.ts) */
const stem = (w) => (w.length > 5 ? w.replace(/(?:ings?|ed|ies|es|s)$/, "") : w.length > 3 ? w.replace(/s$/, "") : w);

// one line per meaning; every word on it becomes the first one. Data only: grow it from the weekly gap list
const SAME = `
verify verification verified verifi verifai varify
rule rules niyam niyamon kanoon guideline
role roles rol rank
level lvl xp leveling
channel channels chanel chenal
server sarvar guild discord
member members sadasya
ban banned bans
unban unbanned
mute muted timeout chup
warn warning warnings chetavani
appeal apeal appeals
report shikayat complain complaint complaints
help madad sahayata support
join joining joined shamil judna jud judne judo
leave chhodna chodna chhod
invite invites invitation bulana bulao
friend friends dost doston dosto
event events tournament tourney tournaments match
time timing timings samay taim baje schedule
start shuru chalu begin starting
end khatam khtm finish
money paisa paise coins coin currency sikke
earn kamana kamaye kamau kamaun kamate
buy kharidna kharide kharid purchase
price cost kitne kitna kimat daam
free muft
prize inaam inam reward rewards
win jeet jitna jeetna jeete winner winners
giveaway giveaways
name naam username nickname nick
change badalna badlu badle badale badal badlo chenj edit
picture photo pic pfp avatar tasveer dp
color colour rang
music gaana gana song songs gaane gane sangeet
voice vc awaz awaaz call
play bajana baja bajao bajaye khelna khele khel khelo
game games
bot bots
message messages msg msgs sandesh
delete remove hatana hatao hata nikalo
language bhasha
moderator mod mods staff admin admins
owner malik
private niji secret
ticket tickets
apply application applications aavedan recruit recruitment
link links url
ip address
post posting share daalna dalna daal dal
promote promotion advertise advertising advert ads ad self-promo promo
image images meme memes
open khulta kholna khol khulega
password pasword
lost bhul bhool forgot
error problem issue dikkat samasya masla
create banana banaye banao bana made
birthday janamdin janmadin bday
suggest suggestion suggestions sujhav idea ideas
age umar umra
unlock access milega milta mil milegi milna
map maps
reset wipe
mod-app modapp
`;
const canon = new Map();
for (const line of SAME.trim().split("\n")) {
  const [first, ...rest] = line.trim().split(/\s+/).map((w) => sound(stem(w.replace(/-/g, ""))));
  for (const w of [first, ...rest]) if (!canon.has(w)) canon.set(w, first);
}
const stops = new Set([...STOP].map((w) => sound(w)));

/** the words as typed, in Latin letters and lower case */
const rawWords = (text) => latin(String(text).normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase()).replace(/['’`]/g, "").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** every word in its sound-and-meaning form, nothing left out: for the always-human topics, where "me" and "my" count */
export const spoken = (text) => rawWords(text).map((w) => {
  if (!/^[a-z0-9]+$/.test(w)) return w;
  const s = sound(stem(w));
  return canon.get(s) ?? s;
});

/** the meaning words of a text, in order, repeats kept; "all" when nothing but stop words is left */
export function fold(text) {
  const raw = rawWords(text);
  const out = [];
  for (const w of raw) {
    if (!/^[a-z0-9]+$/.test(w)) { out.push(w); continue; } // another script: as it is
    if (STOP.has(w)) continue;
    const s = sound(stem(w));
    if (s.length < 2 && !/\d/.test(s)) continue;
    if (stops.has(s) && !canon.has(s)) continue;
    out.push(canon.get(s) ?? s);
  }
  return out;
}
/** "verification" and "verifying" share it; the ~ keeps it apart from whole words */
export const trunk = (w) => (/^[a-z]{6,}$/.test(w) ? `~${w.slice(0, 5)}` : null);

/** share of the question an entry covers, 0-1: a word in its questions counts 1, only in its body 0.6, only its trunk 0.5 */
export function coverage(question, entry) {
  const q = [...new Set(fold(question))];
  if (!q.length) return 0;
  const head = new Set(entry.head), body = new Set(entry.body);
  const trunks = new Set([...entry.head, ...entry.body].map(trunk).filter(Boolean));
  let sum = 0;
  for (const w of q) sum += head.has(w) ? 1 : body.has(w) ? 0.6 : trunk(w) && trunks.has(trunk(w)) ? 0.5 : 0;
  // one shared word out of one or two is weak evidence
  return (sum / q.length) * Math.min(1, 0.55 + 0.15 * q.length);
}
export const indexed = (e, withPhrasings = true) => ({ head: fold([e.q, ...(withPhrasings ? (e.also ?? []) : [])].join(" \n ")), body: fold(e.a) });
