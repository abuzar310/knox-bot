import { describe, expect, it } from "vitest";
import { aliasRewrite } from "./command-aliases.js";
import { leafOptions, matchPrefix, parsePrefixArgs, snowflakeTime, tokenize, userOptionIds, zaruInvocation } from "./prefix.js";

describe("aliasRewrite", () => {
  it("keeps ?remove 2 as the music command and leaves a sentence alone", () => {
    expect(aliasRewrite("remove", ["2"])?.name).toBe("music");
    expect(aliasRewrite("remove", ["scam", "posts"])).toBeNull();
    expect(aliasRewrite("bal", [])?.name).toBe("eco");
  });

  it("only treats 'give' as a payment when a recipient or amount is there, so 'give me a tip' stays a sentence", () => {
    expect(aliasRewrite("give", ["<@123456789012345678>", "100"])).toEqual({ name: "eco", argTokens: ["pay", "<@123456789012345678>", "100"] });
    expect(aliasRewrite("give", ["@Abuzar", "50"])?.name).toBe("eco");
    expect(aliasRewrite("give", ["100", "coins", "to", "Abuzar"])?.name).toBe("eco");
    expect(aliasRewrite("give", ["me", "a", "quick", "tip"])).toBeNull();
    expect(aliasRewrite("give", ["me", "an", "idea", "for", "the", "server"])).toBeNull();
    expect(aliasRewrite("givemoney", ["some", "advice"])).toBeNull();
  });
});

describe("matchPrefix", () => {
  it("strips z!", () => {
    expect(matchPrefix("z!play never", "z!", [])).toEqual({ rest: "play never" });
  });

  it("always accepts ?", () => {
    expect(matchPrefix("?play kalyani", "z!", [])).toEqual({ rest: "play kalyani" });
    expect(matchPrefix("?play kalyani", "?", [])).toEqual({ rest: "play kalyani" });
  });

  it("strips a mention", () => {
    expect(matchPrefix("<@123> ping", "z!", ["123"])).toEqual({ rest: "ping" });
  });

  it("ignores other text", () => {
    expect(matchPrefix("hello", "z!", [])).toBeNull();
  });
});

describe("snowflakeTime", () => {
  it("reads the time baked into a discord id", () => {
    expect(snowflakeTime("1562893898001420420")).toBe(Date.parse("2026-10-22T18:22:22.448Z"));
  });
});

describe("zaruInvocation", () => {
  it("treats the name as a prefix and leaves sentences that only contain the word", () => {
    expect(zaruInvocation("zaru play gabru")).toEqual({ rest: "play gabru" });
    expect(zaruInvocation("ZARU, hey")).toEqual({ rest: "hey" });
    expect(zaruInvocation("zaru")).toEqual({ rest: "" });
    expect(zaruInvocation("zarus are cool")).toBeNull();
  });
});

describe("parsePrefixArgs", () => {
  it("a trailing attachment option doesn't stop the string swallowing the line (?zaru bug)", () => {
    const parsed = parsePrefixArgs(
      [
        { name: "do", type: 3, required: true },
        { name: "file", type: 11, required: false },
      ],
      tokenize("how many members do we have"),
    );
    expect(parsed.values.get("do")).toBe("how many members do we have");
    expect(parsed.missing).toBeNull();
  });

  it("reads named arguments (name:value) and sets only those", () => {
    const opts = [
      {
        name: "config",
        type: 1,
        options: [
          { name: "currency_symbol", type: 3 },
          { name: "chat_money_min", type: 4 },
          { name: "chat_money_max", type: 4 },
          { name: "chat_money_cooldown", type: 4 },
        ],
      },
    ];
    const parsed = parsePrefixArgs(opts, tokenize("config chat_money_min:5 chat_money_max:15 chat_money_cooldown:60"));
    expect(parsed.subcommand).toBe("config");
    expect(parsed.values.get("chat_money_min")).toBe("5");
    expect(parsed.values.get("chat_money_max")).toBe("15");
    expect(parsed.values.get("chat_money_cooldown")).toBe("60");
    expect(parsed.values.get("currency_symbol")).toBeUndefined();
    expect(parsed.missing).toBeNull();
  });

  it("mixes name=value with positional and still fills required options", () => {
    const opts = [
      { name: "bet", type: 4, required: true },
      { name: "side", type: 3, required: true },
    ];
    const parsed = parsePrefixArgs(opts, tokenize("side=heads 100"));
    expect(parsed.values.get("side")).toBe("heads");
    expect(parsed.values.get("bet")).toBe("100");
    expect(parsed.missing).toBeNull();
  });

  it("reports a missing required option (e.g. !cf with no bet)", () => {
    const opts = [
      { name: "bet", type: 4, required: true },
      { name: "side", type: 3, required: true },
    ];
    expect(parsePrefixArgs(opts, tokenize("")).missing).toBe("bet");
  });

  it("takes the rest as the last string option", () => {
    const parsed = parsePrefixArgs(
      [{ name: "query", type: 3, required: true }],
      tokenize("never gonna give you up"),
    );
    expect(parsed.values.get("query")).toBe("never gonna give you up");
    expect(parsed.missing).toBeNull();
  });

  it("reads a user mention then the reason", () => {
    const parsed = parsePrefixArgs(
      [
        { name: "user", type: 6, required: true },
        { name: "reason", type: 3, required: false },
      ],
      tokenize("<@99> being loud"),
    );
    expect(parsed.values.get("user")).toBe("99");
    expect(parsed.values.get("reason")).toBe("being loud");
  });

  it("reads a subcommand", () => {
    const parsed = parsePrefixArgs(
      [
        {
          name: "start",
          type: 1,
          options: [{ name: "welcome", type: 7, required: false }],
        },
      ],
      tokenize("start"),
    );
    expect(parsed.subcommand).toBe("start");
  });

  it("reads an integer", () => {
    const parsed = parsePrefixArgs(
      [{ name: "percent", type: 4, required: true }],
      tokenize("80"),
    );
    expect(parsed.values.get("percent")).toBe("80");
  });
});

describe("parsePrefixArgs keeps the slash command's limits (ai-chat-15)", () => {
  const purge = [{ name: "amount", type: 4, required: true, min_value: 1, max_value: 100 }];
  const gamble = [
    { name: "slots", type: 1, options: [{ name: "bet", type: 4, required: true, min_value: 10, max_value: 50_000 }] },
    {
      name: "roulette",
      type: 1,
      options: [
        { name: "bet", type: 4, required: true, min_value: 10, max_value: 50_000 },
        { name: "on", type: 3, required: true, choices: [{ name: "Red", value: "red" }, { name: "Green (0)", value: "green" }] },
        { name: "number", type: 4, min_value: 0, max_value: 36 },
      ],
    },
  ];

  it("refuses ?purge 1000 and a negative bet", () => {
    expect(parsePrefixArgs(purge, tokenize("1000")).invalid).toBe("**amount** must be from 1 to 100.");
    expect(parsePrefixArgs(purge, tokenize("50")).invalid).toBeNull();
    expect(parsePrefixArgs(gamble, tokenize("slots -500")).invalid).toBe("**bet** must be from 10 to 50000.");
    expect(parsePrefixArgs(gamble, tokenize("slots 99999999")).invalid).toBe("**bet** must be from 10 to 50000.");
  });

  it("an integer option takes whole numbers only, and no number past what Discord allows", () => {
    expect(parsePrefixArgs(purge, tokenize("2.5")).missing).toBe("amount");
    const free = [{ name: "amount", type: 4, required: true }];
    expect(parsePrefixArgs(free, tokenize("99999999999999999999")).invalid).toBe("**amount** is too big a number.");
  });

  it("a fixed-choice option takes one of its choices (value or label, any case) and nothing else", () => {
    const red = parsePrefixArgs(gamble, tokenize("roulette 100 RED"));
    expect(red.values.get("on")).toBe("red");
    expect(red.missing).toBeNull();
    expect(parsePrefixArgs(gamble, tokenize("roulette 100 purple")).missing).toBe("on");
    const number = parsePrefixArgs(gamble, tokenize("roulette 100 green 7"));
    expect(number.values.get("number")).toBe("7");
    expect(parsePrefixArgs(gamble, tokenize("roulette 100 green 99")).invalid).toBe("**number** must be from 0 to 36.");
  });

  it("checks string lengths", () => {
    const opts = [{ name: "description", type: 3, required: true, max_length: 10 }];
    expect(parsePrefixArgs(opts, tokenize("far too long for this")).invalid).toBe("**description** must be at most 10 characters.");
  });

  it("reports a subcommand word that is none of them, also beside subcommand groups", () => {
    expect(parsePrefixArgs(gamble, tokenize("poker 100")).missing).toBe("slots|roulette");
    const music = [
      { name: "play", type: 1, options: [{ name: "query", type: 3, required: true }] },
      { name: "queue", type: 2, options: [{ name: "clear", type: 1 }, { name: "shuffle", type: 1 }] },
    ];
    expect(parsePrefixArgs(music, tokenize("dance")).missing).toBe("play|queue");
    const grouped = parsePrefixArgs(music, tokenize("queue"));
    expect(grouped.group).toBe("queue");
    expect(grouped.missing).toBeNull(); // nothing typed after the group: the command says the usage itself
    expect(parsePrefixArgs(music, tokenize("queue nope")).missing).toBe("clear|shuffle");
  });

  it("leaves a bare command with subcommands to the command (?mix shows the mix)", () => {
    const parsed = parsePrefixArgs(gamble, []);
    expect(parsed.subcommand).toBeNull();
    expect(parsed.missing).toBeNull();
  });
});

describe("userOptionIds (ai-chat-14)", () => {
  it("lists the user ids typed for the chosen subcommand, so they can be fetched before the command runs", () => {
    const opts = [
      {
        name: "ban",
        type: 1,
        options: [
          { name: "user", type: 6, required: true },
          { name: "reason", type: 3 },
        ],
      },
      { name: "list", type: 1 },
    ];
    const parsed = parsePrefixArgs(opts, tokenize("ban 123456789012345678 spamming"));
    expect(userOptionIds(opts, parsed)).toEqual([{ name: "user", id: "123456789012345678", mentionable: false }]);
    expect(leafOptions(opts, parsed).map((o) => o.name)).toEqual(["user", "reason"]);
  });
});
