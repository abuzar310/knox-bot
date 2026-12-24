import { describe, expect, it } from "vitest";
import { languageLine, tellLanguage } from "./language.js";

describe("the language of a request", () => {
  it("knows Hindi in Latin letters, however short", () => {
    for (const text of [
      "is channel ko lock kar do", "yaha 10 second ka slowmode laga do", "aaj kaun kaun join hua", "channel khol do wapas", "freegems word block kar do", "nahi ti wala", "dono me kitna fark hai",
      "1080p ke liye konsa lu, 60k ka pc hai pura", "game night wala accha h, 9 baje", "to phir se kar", "bgmi ka official discord server link do", "tu bekaar bot hai", "kis team ne liya", "size kitna h ps5 pe",
      "<@123456789012345678> ko 5 min mute maaro yaar", "maine ticket khola koi reply nahi 2 din se", "mods kaun hai yaha", "ek mast si shayari suna dosti pe bhai",
    ]) expect(tellLanguage(text), text).toBe("hinglish");
  });

  it("leaves English and other languages in Latin letters alone", () => {
    for (const text of [
      "lock this channel", "do what he asks", "give me the rules", "ban him, advertising", "what does kya mean?", "translate 'kya haal hai' to english", "can you do it for me", "is this true?", "mute", "best phone under 20k?",
      "ok thanks", "who made you?", "rename <#123456789012345678> to meme-dump", "ei server er owner ke?", "amake ektu age mone korie dio", "hola, ¿qué tal?", "I like the main band", "wer ist hier der Chef?",
    ]) expect(tellLanguage(text), text).toBe("latin");
  });

  it("knows another script, and a request without words", () => {
    expect(tellLanguage("इस चैनल को लॉक करो")).toBe("other");
    expect(tellLanguage("ನಾಳೆ ಏನು ಆಟ ಆಡೋಣ?")).toBe("other");
    expect(tellLanguage("<@123456789012345678> :) ?")).toBe("none");
  });

  it("tells Claude to stay in Latin letters, and in Hinglish when that is sure", () => {
    expect(languageLine("is channel ko lock kar do")).toMatch(/^language: the asker writes Hinglish/);
    expect(languageLine("lock this channel")).toMatch(/^letters: the request is written in Latin letters only/);
    expect(languageLine("इस चैनल को लॉक करो")).toBeNull();
    expect(languageLine("?")).toBeNull();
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
    expect(languageLine("what is the answer then?", talk)).toMatch(/^letters:/);
    expect(languageLine("make it 20 min instead", talk)).toMatch(/^letters:/);
    expect(languageLine("and the console version?", ["how big is the update"])).toMatch(/^letters:/);
  });
});
