// The languages someone can choose for ZARU's answers. A list in Discord holds 25 entries, and this is all of them;
// "automatic" (the language of each message) is not one of them. Only the codes are stored.

export type AiLanguage = {
  code: string;
  /** its English name: how people and Claude say it */
  name: string;
  /** what Claude is told, where the name alone could be taken two ways */
  words?: string;
};

export const AI_LANGUAGES: readonly AiLanguage[] = [
  { code: "en", name: "English" },
  { code: "hi", name: "Hindi", words: "Hindi in Devanagari" },
  { code: "hi-Latn", name: "Hinglish", words: "Hinglish (Hindi in Latin letters)" },
  { code: "ur", name: "Urdu" },
  { code: "bn", name: "Bengali" },
  { code: "pa", name: "Punjabi" },
  { code: "mr", name: "Marathi" },
  { code: "gu", name: "Gujarati" },
  { code: "ta", name: "Tamil" },
  { code: "te", name: "Telugu" },
  { code: "kn", name: "Kannada" },
  { code: "ml", name: "Malayalam" },
  { code: "ar", name: "Arabic" },
  { code: "es", name: "Spanish" },
  { code: "pt", name: "Portuguese" },
  { code: "fr", name: "French" },
  { code: "de", name: "German" },
  { code: "ru", name: "Russian" },
  { code: "tr", name: "Turkish" },
  { code: "id", name: "Indonesian" },
  { code: "vi", name: "Vietnamese" },
  { code: "fil", name: "Filipino" },
  { code: "ja", name: "Japanese" },
  { code: "ko", name: "Korean" },
  { code: "zh", name: "Chinese" },
];

/** by its code or its English name; null for anything else */
export function languageOf(value: string | null | undefined): AiLanguage | null {
  const said = value?.trim().toLowerCase();
  if (!said) return null;
  return AI_LANGUAGES.find(({ code, name }) => code.toLowerCase() === said || name.toLowerCase() === said) ?? null;
}
