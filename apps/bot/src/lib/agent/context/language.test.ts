import { describe, expect, it } from "vitest";
import { isEnglishSentence, languageLine, otherLanguage, tellLanguage } from "./language.js";

describe("the language of a request", () => {
  it("knows Hindi in Latin letters, however short", () => {
    for (const text of [
      "is channel ko lock kar do", "yaha 10 second ka slowmode laga do", "aaj kaun kaun join hua", "channel khol do wapas", "freegems word block kar do", "nahi ti wala", "dono me kitna fark hai",
      "1080p ke liye konsa lu, 60k ka pc hai pura", "game night wala accha h, 9 baje", "to phir se kar", "bgmi ka official discord server link do", "tu bekaar bot hai", "kis team ne liya", "size kitna h ps5 pe",
      "<@123456789012345678> ko 5 min mute maaro yaar", "maine ticket khola koi reply nahi 2 din se", "mods kaun hai yaha", "ek mast si shayari suna dosti pe bhai",
    ]) expect(tellLanguage(text), text).toBe("hinglish");
  });

  it("knows English, with a chat's short forms and Indian names in it", () => {
    for (const text of [
      "lock this channel", "do what he asks", "give me the rules", "ban him, advertising", "what does kya mean?", "translate 'kya haal hai' to english", "can you do it for me", "is this true?", "who made you?", "I like the main band",
      "zaru ban <@123456789012345678> he is abusing", "zaru did u ban him or not", "zaru timeout aman for 10 min", "zaru whats going on in general, last few msgs", "ok timeout that guy 1h", "make it 20 min instead", "who removed my slowmode??",
    ]) expect(tellLanguage(text), text).toBe("english");
  });

  it("doesn't guess where code can't tell", () => {
    for (const text of [
      "mute", "best phone under 20k?", "ok thanks", "rename <#123456789012345678> to meme-dump", "ei server er owner ke?", "amake ektu age mone korie dio", "mods yaru idare illi", "channel ta lock koro", "10 min age", "zaru",
      "hola, ¿qué tal?", "no me gusta a mi", "wer ist hier der Chef?", "was ist das", "enna da ithu",
    ]) expect(["latin", "none"], text).toContain(tellLanguage(text));
  });

  it("knows another script, and a request without words", () => {
    expect(tellLanguage("इस चैनल को लॉक करो")).toBe("other");
    expect(tellLanguage("ನಾಳೆ ಏನು ಆಟ ಆಡೋಣ?")).toBe("other");
    expect(tellLanguage("<@123456789012345678> :) ?")).toBe("none");
  });

  it("tells Claude to stay in Latin letters, and in Hinglish when that is sure", () => {
    expect(languageLine("is channel ko lock kar do")).toMatch(/^language: the asker writes Hinglish/);
    expect(languageLine("lock this channel")).toMatch(/^language: the asker writes English/);
    expect(languageLine("mods yaru idare illi")).toMatch(/^letters: the request is written in Latin letters only/);
    expect(languageLine("इस चैनल को लॉक करो")).toBeNull();
    expect(languageLine("explain black holes in tamil pls")).toMatch(/^language: the request names Tamil\. .*Tamil's own letters/);
    expect(languageLine("what is \"in tamil\"")).not.toMatch(/names Tamil/);
    expect(languageLine("tamil me bata bhai kya hai ye")).toMatch(/^language: the asker writes Hinglish/);
    expect(languageLine("?")).toBeNull();
  });

  it("says which language it is only when it surely is not English", () => {
    expect(otherLanguage("ipl me sabse mehnga kaun bika")).toBe("Hinglish, in Latin letters");
    expect(otherLanguage("नया अपडेट कब आएगा?")).toBe("the language and letters of the request");
    for (const text of ["what's new in the update", "best phone under 20k?", "mods yaru idare illi", "👍", "english me bata gta 6 kab aaya", "इसका अनुवाद कर दो", "isko hindi me likh do"]) expect(otherLanguage(text), text).toBeNull();
  });

  it("tells an English sentence from names and terms in another language's sentence", () => {
    for (const text of ["Grand Theft Auto VI came out on Thursday, November 19, 2026, on PlayStation 5.", "Google Play doesn't list a size, and the notes give none of it."]) expect(isEnglishSentence(text), text).toBe(true);
    for (const text of ["Grand Theft Auto VI PS5 aur Xbox Series X|S par 19 November ko aaya.", "PlayStation 5, Xbox Series X|S", "4.8 का साइज़ लगभग 1.4 GB है", "Season 1 Reloaded, the Black Ops 7 update"]) expect(isEnglishSentence(text), text).toBe(false);
  });

  it("asks for the informal you, unless they write the formal one", () => {
    expect(languageLine("mera level kitna hai")).toMatch(/Say tum and tumhara, never aap/);
    expect(languageLine("aap kaun ho bhai")).not.toMatch(/Say tum/);
  });

  it("goes on in the language of the talk when a line is too short to tell", () => {
    const talk = ["zaru 2x^2 - 7x + 3 = 0 solve karke samjha", "same type ka ek aur question de"];
    expect(languageLine("x = 2 and 5?", talk)).toMatch(/Hinglish/);
    expect(languageLine("?", talk)).toMatch(/Hinglish/);
    expect(languageLine("10 min age", ["amake ektu age mone korie dio"])).toMatch(/earlier lines/);
    expect(languageLine("ok", ["ನಾಳೆ ಏನು ಆಟ ಆಡೋಣ?"])).toMatch(/earlier lines/);
    // they changed to English
    expect(languageLine("what is the answer then?", talk)).toMatch(/writes English/);
    expect(languageLine("make it 20 min instead", talk)).toMatch(/writes English/);
    expect(languageLine("the console version?", ["how big is the update"])).toMatch(/writes English/);
    expect(languageLine("10 min", ["remind me before the event"])).toMatch(/writes English/);
  });
});
