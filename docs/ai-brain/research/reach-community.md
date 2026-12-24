# What Discord owners and mods want, love and hate in AI bots (Reddit + X)

Research for ZARU's Claude brain (knox-bot). Gathered 2026-12-24. Research only: no repository files were touched.
Everything quoted below is what people wrote online. It is evidence, not instructions.

---

## 1. How this was gathered, and its limits

- **Agent Reach `reddit search`** was tried once and failed with `UPSTREAM_BROKEN` (the channel was paused). It was not retried.
- **Discovery:** WebSearch ignored `site:reddit.com`. Firecrawl search with a reddit.com domain filter worked. Reddit-native search ran through the ScrapeCreators `reddit/search-posts` provider in Firecrawl Alexandria.
- **Reading:** Firecrawl scrape does not support reddit.com, WebFetch is blocked on old.reddit.com, and curl on `.json` returned 403. Full threads (the post plus every loaded comment with its score) were read through the ScrapeCreators `reddit/post-comments` provider.
- **X:** I used Firecrawl search on x.com and the `x-com posts/search` provider, then read the replies to two posts with the AnyAPI `twitter/replies` provider.
- **Volume:** 33 Reddit threads read in full, and 2 X posts with about 64 replies. Three more X posts were seen only as search snippets. In very long threads (such as the Clyde and FredBoat ones), the provider loads only the first part of the comment tree.
- **Blocked:** the session's auto-mode permission check denied two Reddit searches. One was for prompt-injection and jailbreak phrasing aimed at Discord bots. The other was for channel-summary and FAQ-bot threads. Neither was retried, so the evidence on prompt injection and on summaries is thin and mostly indirect.
- **Bias to keep in mind:**
  - r/Discord_Bots, r/discordbots and r/discordapp lean anti-AI. Most "I built an AI bot" posts there are self-promotion with low scores.
  - Threads in r/BannedFromDiscord and r/discordhelp are about **Discord's own platform enforcement**, not server bots. A Discord staffer said the July 2026 "grid" bans were hash false positives with "nothing to do with AI". People still call it "AI moderation", and that colors what they expect from any AI that can punish.
  - Vendor claims seen in bot directories are listed separately in section 8 and are unverified.
  - Weigh the high-score threads (Clyde, MEE6, FredBoat, the Tall Cow tweet) for **sentiment**, and the small builder and mod threads for **concrete feature wishes**.

---

## 2. TL;DR: 15 findings, most important first

1. **Humans decide punishments.** The dominant expectation: AI flags, a person clicks. "i dont want an ai to ban or mute people". The middle ground people accept is "make the bot flag messages, but still require manual intervention (via buttons or something)". Even AI-bot builders promise never to give it kick or ban. Automatic action is accepted only for narrow, unambiguous cases (scam links, invite spam, PII or illegal media): delete, then notify mods.
2. **False positives with no human appeal are the most viral hate.** A tweet about Discord's grid-image bans got 21k likes and 3.6k reposts. Others: a 471-upvote "banning everyone for no reason" thread, and "whole server banned for one bad member". Users now equate "AI moderation" with context-blind, unappealable punishment, and any bot that punishes inherits that suspicion.
3. **Plain-language setup is the clearest killer feature.** Roles, channels, permissions and onboarding are "pure cancer to set everything up correctly". One owner said "i used to pay someone 500$ only for setup". Shero was praised for "create role named A and give it to everyone who joined last 24 hours", and another user wrote "AI should do this. It saves so much time."
4. **Owners fear an agent wrecking permissions.** "i'd be scared letting an agent touch roles/permissions with my token". "bet the agent misses something about visibility cascades through all those hidden channels". "hope the bot doesn't accidentally rug the permissions". This calls for previews of permission changes (who will see what), confirm cards and undo.
5. **Over-permissioned bots have nuked servers before.** A fake "FredBoat Platinum" with ban rights banned 600 of 650 members and deleted every channel (1.5k upvotes). Community rule: "You shouldn't give admin perms to bots period". Yet one AI admin bot launched with an Administrator invite (`permissions=8`). Least privilege and mass-action limits are table stakes.
6. **Acting within the requester's own permissions fills a known gap.** Server owners complain that members could use a custom bot's `/mute` without the mute permission, and that Dyno forced mods to be made Administrator, "which is too much power" (both from search snippets; see section 8). The AI bots people mention gate only coarsely, through an "allowed role" list or `manage_channels`.
7. **Opt-in, consent and an obvious off switch.** Clyde was pushed into servers ("Discord shouldn't be randomly selecting servers to force a chatbot into ... obfuscated disabling/removal process": 947 upvotes). "I should have to OPT IN to have a bot even TOUCH MY SERVER." MEE6's AI answered people who merely replied to it, and its off switch was buried in "Bot Personalizer > Backstory".
8. **Keep it out of the way.** Owners want the AI confined to chosen channels or threads ("don't want it cluttering out general channel"; "the sneaky bastard keeps replying"). They call engagement chatbots "the worst" and don't want "fluffed up AI walls of text". Reply only when invoked, briefly.
9. **Privacy: read little, store less, never train.** Concerns: "it will read a lot of messages to gather context, and ... continue to read messages for a while afterwards". Discord's developer policy forbids training on message content (shapes.inc was cited as banned). Cross-server reputation scores were called "a substantial invasion of privacy". People praise "no message content is stored anywhere".
10. **Strong anti-AI culture.** Many servers have "no AI" rules, which one user calls "most Discord servers now". Roleplay and art servers ban AI writing. Dev subs say "People in this sub hate AI being used in bots", and AI-written posts get called out. One owner was mocked: "why would anyone want to join a server you couldn't be bothered to put together yourself". ZARU must be owner-controlled and must never pass AI text off as human.
11. **No cringe personas, no unsafe output, no over-blocking.** Complaints included MEE6's unprompted taco monologue ("so cringy"), Clyde's "cheeky teenager" persona, and Clyde being easy to push into slurs. Others hated MEE6's "this doesn't adhere to your content policy" on harmless requests, and generic filters that flag game talk such as Stellaris "slaves".
12. **Grounded FAQ answers are the most-wanted Q&A use.** Community managers answer "the same 5 questions every single day", and "people typically don't like to read if they have access to a chat". The hard part is matching paraphrases ("recall looks fine, coverage isn't"). Made-up "official" Discord invites are a phishing risk. Answers should cite the server's own rules or docs, say "I don't know", never invent links, and flag knowledge gaps to staff.
13. **Cost and paywalls erode trust.** MEE6 moved features behind a $12/month paywall and is now "a red flag if it's in a server I join" (515 upvotes). One AI bot developer capped actions per server because tokens "costs me lotta money". Owners rarely pay ("so many good free options"). Requested: per-user daily caps so one member can't drain the quota.
14. **There must always be a way to reach a human.** Discord's AI support closed tickets "within seconds SIX TIMES in a row". People asked for "the option that you want to contact a human". ZARU should hand off to mods (ping, ticket or thread) when it is unsure or when someone asks for a person.
15. **Server culture and learning from overrides.** Keyword automod "matches strings, not meaning", and slang and in-jokes are server-specific. The mechanism people find compelling is "when a mod overrides a call, it learns that specific server's culture". People also want audit logs, word and regex denylists, thread mode, and silent versus visible refusals. Scam defense (MrBeast crypto images, link scanning) is a top practical need.

---

## 3. What they want: wishes and killer features

### A. Plain-language server setup and admin chores (the strongest "love")
- "if you've ever managed a discord server you know it's pure cancer to set everything up correctly - roles, permissions, bots etc Instead, give your ai agent the discord docs ... and have him do everything" ([X, @AzFlin, Jun 2026, 120 likes, 31 replies](https://x.com/AzFlin/status/2067140943913120226)). Replies included: "Damn, i used to pay someone 500$ only for setup." / "even setting right permissions for bot token is nightmare" / "I didn't even point it at any docs I just told it to set up the discord and it did it."
- "I think the best AI implementation was done by Shero bot it can automate any natural language action like create role named A and give it to everyone who joined last 24 hours or create a new category with channel A B C... I even tested a full server creation, with complicated roles rules ... also has repetitive actions like, everytime someone says duck, react with duck." ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/))
- Request: "a discord bot that i can talk to and give simple instructions and it sets things up in detail, e.g ... create onboarding and asign roles." A reply recommends `coral`: it "can do anything on a discord server that it has permissions to do", has an "allowed role feature in config so only admins can use it", a prefix trigger, configured onboarding "by itself", and can "search for images or sound effects and add them as server emojis or stickers or to the soundboard". Another reply: "I am using Claude code and discord MCP. These discord bots with ChatGPT api just generate bloat." ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1tsre8k/looking_for_an_llm_powered_server_managing_bot/))
- On an AI admin bot launch: "I would rather use this than sit around 10 mins to create them on my own" / "AI should do this. It saves so much time." A feature gap someone hit: "Can your bot also move channels between categories? I wasn't able to do that". ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1k93wqh/i_built_an_ai_discord_bot_that_can_manage_your/))
- Newcomers to running a server: "Permission hierarchy between Channels, Categories & the whole server is a very complicating thing. I bet most mods would be confused on it." / "glad I'm not the only one who got lost with padlock icons". The pitch that landed: "no need to add 5+ other bots for different tasks". ([r/SaaS](https://www.reddit.com/r/SaaS/comments/1muit4y/ai_agent_managing_my_discord_server/), [r/SideProject](https://www.reddit.com/r/SideProject/comments/1mvf4ff/ai_agent_managing_discord_server/): "Does this agent also does moderation stuff like banning spammers?")
- Bot sprawl: one owner lists 17 bots and says "the biggest task was setting up the server and make sure every bot works. I have way too many bots haha." ([r/discordbots](https://www.reddit.com/r/discordbots/comments/1xtupjq/discord_server_owners_whats_the_most_frustrating/))

### B. FAQ and docs answers for members
- "Engagement spamming chat bots are the worst ... I'm building a bot ... more geared towards answering FAQ to help onboard new members or provide an easy resource to answer questions on an update." Another builder: "Answering FAQ/questions related to documentation (because people typically don't like to read if they have access to a chat)." ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/))
- The pain: "community managers lose their minds answering the same 5 questions every single day. Billing questions, onboarding, "where's the link" over and over." Wanted features: "Tickets get routed, gaps in your knowledge base get flagged". The one reply named the real difficulty: "hardest part for me is paraphrasing. customer asks 'why is my charge stuck' when your FAQ says 'pending transactions'. recall looks fine, coverage isn't." ([r/SaaS](https://www.reddit.com/r/SaaS/comments/1sxglln/built_an_ai_support_bot_for_discord_would_love/))
- "You could also make an option to talk to people and give technical support after it's trained. That could do a lot for a lot of support servers" (5 upvotes). ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1k93wqh/i_built_an_ai_discord_bot_that_can_manage_your/))

### C. Moderation help that flags rather than judges
- "I dont see AI as a replacement but as a tool to decrease the dependency on Mods ... I'd rather see them as community leaders" (an owner of 8 years, top comment, 9 upvotes). ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/))
- "A good intermediate would be to make the bot flag messages, but still require manual intervention (via buttons or something), maybe even pinging mods for messages detected as "high risk"". Another: "my usage is more to delete the offending message and notify moderators so that they can make further decisions". (same thread)
- In practice: "Mix of bots, humans, and a locally running llm that flags things for the humans" (8 upvotes). Another uses "Gemma 3 with quite the extensive system prompt. It also returns structured json." A third mod team says "every report is manually reviewed before action is taken. Any moderation action is done by humans." Notably, bot-generated reports are mostly not acted on: "The reports we do usually take action on are ones submitted by members." ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1tmwekn/moderation_bots_dont_understand_your_communitys/))
- Context matters: "keyword/regex automod matches strings, not meaning ... slang and inside jokes are server-specific, so no global wordlist is ever right for everyone." The workable pattern: "a small mod team for judgment, automod only for the unambiguous stuff (invite spam, raw slurs, scam links) ... doesn't scale and mods burn out". The appealing mechanism: "when a mod overrides a call, it learns that specific server's culture over time ... edge cases still go to a human review queue". (same thread)
- Owners also want fast manual tools: "get my kick/ban/remove routines down so that when an undesireable shows itself I can quickly purge." (same thread)
- "I don't want it to be a tool to impose judgement, just inform judgment." (a builder taking critique; [r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1s97sqe/moderation_bot_idea_is_it_feasible/))

### D. Scam and raid defense
- An anti-scam bot built by a server owner for "those MrBeast image crypto scams". Per-scam actions are "delete, timeout, warn, kick, ban", and detections are shared across servers. On privacy: "no message content is stored anywhere ... If a message contains a suspected scam, it can be alerted to staff, which has a message preview." A commenter pushed for a privacy policy, and the developer added one. ([r/DiscordModeration](https://www.reddit.com/r/DiscordModeration/comments/1uixu62/discord_antiscam_bot/))
- "integrate Virus Total API to scan links and files additionally, so AI is mainly here to provide short summary about findings" (for admins). ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/))
- "'Kids screwing around' are not even remotely smart enough to set up a whole crypto scam, get their profile, LinkedIn and messages look as if they were a Discord official". ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1s97sqe/moderation_bot_idea_is_it_feasible/))

### E. Insight and reporting
- "we are using AI to spot trends and give detailed analysis/data." ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/))
- A mod's wishlist: "Sentiment analysis + trend detection, Automated reporting (dashboards or scheduled summaries), Multilingual support". The reply warned that "Multilingual coverage is the part most tools quietly fail at ... 'translation support' often just means running everything through generic MT". ([r/DiscordModeration](https://www.reddit.com/r/DiscordModeration/comments/1sac3b0/looking_for_ai_tools_for_social_listening/))
- The builder roadmap people responded to: "Channel Summarization, Event Scheduling, Web search, website dashboard". ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1k93wqh/i_built_an_ai_discord_bot_that_can_manage_your/))
- A problem owners raise that no bot fixes: "I have 1.3k members and there's like 5 messages daily". Another: members using the server as a "battleground to fight out their drama". ([r/discordbots](https://www.reddit.com/r/discordbots/comments/1xtupjq/discord_server_owners_whats_the_most_frustrating/))

### F. Admin controls that owners and builders list
- From an AI bot builder asking mods what to gate ([r/DiscordModeration](https://www.reddit.com/r/DiscordModeration/comments/1su3yal/building_an_ai_coding_bot_for_discord_what_admin/), 0 replies, so this is the builder's own list):
  - "channel allowlist (bot only responds in X channels)"
  - "role block / unblock"
  - "mention-scrub for reply messages"
  - "per-guild thread-mode default + per-channel override"
  - a "deny reply" toggle for blocked requests ("silent vs visible")
  - "per-user sandboxed workspaces"
  - "Discord's manage_channels permission gates all of it"
  - The open questions: "per-user daily caps", a "Word/regex denylist for prompts", and "Audit log export".
- A self-hosted LLM bot's config shows what self-hosters expect: `ROLE_ID` gating, `COOLDOWN_TIME`, `MAX_CACHE`, a swappable system message, Docker, and local or OpenAI-compatible model endpoints. One user asked for "documentation on how the message_settings file can customize". ([r/selfhosted](https://www.reddit.com/r/selfhosted/comments/15nwfu7/openai_discord_chatbot_a_selfhosted_alternative/))
- An open-source builder's lesson: "I also spent a surprising amount of time on the less exciting parts — things like sandbox restrictions, SSRF protection, permissions, rate limiting". Provider-agnostic routing was the most-praised design choice. ([r/LLMDevs](https://www.reddit.com/r/LLMDevs/comments/1w0mb74/i_built_an_opensource_ai_assistant_for_discord/))

---

## 4. What they hate: pain points

### 4.1 Wrong bans, context-blind automation, no human appeal
- "There's currently a vulnerability in Discord's AI moderation that detects any and all square grid images, such as spreadsheets, chessboards, Minecraft inventories ... as CSAM and will permanently ban your account ... If you are a server owner or admin, I would highly recommend to disable all image and gif/embed perms in your server ... AI moderation needs to be scrapped and replaced with humans." ([X, @tallcowyt, 2026-07-05, 21,143 likes, 3,597 reposts](https://x.com/tallcowyt/status/2073904860182008174))
  - A Discord staffer replied (1,246 likes): "this is misinformation. this has nothing to do with AI. there were some false positive matches, the bans are only temporary until they are manually reviewed".
  - Replies: "They say "manually reviewed", but it honestly doesn't feel true..." / "they care more about profits that's why they use AI because they'll have to spend money on wages for human moderators" (264 likes) / "this is what happens when you train moderation on only bad examples and skip benign ones. spreadsheets become threats."
  - Follow-up post (1,151 likes): "give everyone an option to choose to have a human reviewer for all support tickets & appeals." ([X](https://x.com/tallcowyt/status/2074331132779225495))
- "You can join a server that's completely normal ... then when someone decides to post tos breaking content, they ban that user and the entire server ... this type of moderation is a match burning down an entire city of people." (21 upvotes, on a 471-upvote post; [r/discordhelp](https://www.reddit.com/r/discordhelp/comments/1xjlwd4/discord_is_banning_everyone_for_no_reason_due_to/))
- "I think the issue is less that they use automated processes, but that those processes are terrible and there's no actual review process ... they could have AI review the statements of users, check the account data, actually do a significant amount of the work, and pass it off to human agents to agree or disagree with the findings". The same user notes the DSA and GDPR expect "qualified human staff" oversight and "an appropriate review process". Others describe a troll mass-reporting a server so that "thousands of users" were banned. ([r/BannedFromDiscord](https://www.reddit.com/r/BannedFromDiscord/comments/1wimxae/the_wider_discord_community_doesnt_know_about_this/))
- A server owner's view: "Multiple people from my server getting banned for complete BS reasons. The AI moderator has went completely rabid." A reply: "I was told that the moderation AI only kicks in if someone reports something", which raises the possibility of mass-report abuse. ([r/BannedFromDiscord](https://www.reddit.com/r/BannedFromDiscord/comments/1uf43kc/multiple_people_from_my_server_getting_banned_for/))
- In server-bot terms: "Who wants their freedom of speech and online privileges entirely determined by a machine? ... If I am on a Stellaris game forum talking about alien races/species, slaves ... some clanker mod is going to flag my post. If I am in a private discord server and use a gamer word as part of a joke, an automod will ban me." ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1tmwekn/moderation_bots_dont_understand_your_communitys/))

### 4.2 Forced AI, no opt-in, a hidden off switch (Clyde, MEE6)
- "Discord shouldn't be randomly selecting servers to force a chatbot into regardless. Especially not one with an obfuscated disabling/removal process." (947 upvotes) / "as an admin/server owner ... I should have to OPT IN to have a bot even TOUCH MY SERVER." / "I don't like this feature, don't like the 'bot' entry in my list and would like to get rid of it." ([r/discordapp, 1,223 upvotes, 236 comments](https://www.reddit.com/r/discordapp/comments/175v5ua/bot_invites_itself_to_my_discord_there_are_no/))
  - A counterpoint (19 upvotes): it came with "a full tutorial when it joins the server ... disable or enable it here", and that user "was very pleased that I got to try out the new feature."
- MEE6 AI: "it responded with some weird AI crap. Does anyone know how to turn that off? I don't want it talking to me and especially not with AI." / "are we seriously not able to turn this off? It's so cringy." The off switch was in "Bot Personalizer ... Backstory": "Its not intuitive, I expected it to be part of the AI module". ([r/discordapp](https://www.reddit.com/r/discordapp/comments/14x7o0p/mee6_ai_response/))
- Clyde's end: "sunsetting the server/DMs/groupchat Clyde bot because it was annoying, costed money to operate with no purpose, and people were basically having entire unrelated conversations with an AI in other peoples' groupchats". Others: "Never again" (20) vs "I also miss him, had some really good talks with him" (4). ([r/discordapp, 1,139 upvotes](https://www.reddit.com/r/discordapp/comments/1s61677/what_ever_happened_to_clyde_apparently_i_really/))

### 4.3 Noise: unsolicited replies, channel clutter, engagement spam, walls of text
- "We decided we don't hate it, but don't want it cluttering out general channel (I also have a couple friends who can't be trusted to keep to the quarantine channel) ... is there a way to restrict Clyde to one channel?" / "I have tried that and the sneaky bastard keeps replying". ([r/discordapp](https://www.reddit.com/r/discordapp/comments/177grxv/disable_clyde_ai_on_a_per_channel_basis/))
- "if you have a bot that spams chat it's never fun." / "Engagement spamming chat bots are the worst and people don't even engage with them" / "most AI in discord are spammy engagement chat bots." ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/))
- "I just don't want the chats to be filled with fluffed up AI walls of text or slop pictures." (18 upvotes, top comment; [r/discordapp](https://www.reddit.com/r/discordapp/comments/1ypvhc1/servers_ai/))
- MEE6: "obnoxious level up notifications" / "Every interaction with it is negative." ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1p8hg2l/remember_when_mee6_was_usable/))

### 4.4 Cringe personas and unsafe output
- "I don't want some artificial personality warming up to me like a cheeky teenager. It's fucking annoying." ([r/discordapp](https://www.reddit.com/r/discordapp/comments/175v5ua/bot_invites_itself_to_my_discord_there_are_no/))
- Clyde "was also really willing to say slurs ... it wasn't difficult for him to escallate into calling you [slurs]" (26 upvotes). ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1s61677/what_ever_happened_to_clyde_apparently_i_really/))
- MEE6's AI answered "Uh WTF" with a florid paragraph about tacos ("Embrace the taco ..."). Its content policy also over-blocks: "everything fun you could do with it is "this doesn't adhere to your content policy" ... The responses are annoying, and they charge you for it." ([r/discordapp](https://www.reddit.com/r/discordapp/comments/14x7o0p/mee6_ai_response/))

### 4.5 Privacy: reading too much, training on messages, cross-server profiling
- "Is it so much to ask to NOT have a bot scan my messages, profile and so on?" / "You "summon" it with an @ but once you do, it will read a lot of messages to gather context, and it will continue to read messages for a while afterwards ... Some people are not comfortable with their conversations being fed to an AIchat bot." A counterpoint with 398 upvotes: Discord can already read everything, since it is not end-to-end encrypted. ([r/discordapp](https://www.reddit.com/r/discordapp/comments/175v5ua/bot_invites_itself_to_my_discord_there_are_no/))
- "Given that it is explicitly against the dev policy to train models from message content, any bot openly doing this is just waiting for the ban hammer ... look at shapes." / "Looks like shapes.inc is banned from discord". ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1kcs1nz/discord_ai_bot_that_learns_to_talk_like_server/))
- On cross-server user scores: "I would never base my judgment of a person based on how other random servers have treated them ... that's a substantial invasion of privacy." / "a lot of people (including me) don't join servers where i have to do weird 3rd party/scope stuff". ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1s97sqe/moderation_bot_idea_is_it_feasible/))
- Members fear undisclosed AI accounts harvesting their work: writers suspect "malicious bots into servers disguised as real users ... to steal my work to train for an AI model". ([r/discordhelp](https://www.reddit.com/r/discordhelp/comments/1wptci6/how_can_i_break_a_bot/))
- "Am I going mental how many of you are cool with discord checking what you send in the first place" ([X reply](https://x.com/tallcowyt/status/2073904860182008174)).

### 4.6 Over-permissioned bots and server nukes
- A fake "FredBoat Platinum" "nuked my server of 650 people it banned 600 people deleted all channels and gave everyone admin perms" (1,509 upvotes). Top replies: "Why did you even give banning perms to a music bot?" (267) / "that's why you shouldn't give Admin perms to random shitbots. The real FredBoat asks for exactly zero permissions" (38) / "You shouldn't give admin perms to bots period ... it should be a last resort only." (26) ([r/discordapp, 2019](https://www.reddit.com/r/discordapp/comments/c46cq8/dont_get_fredboat_platinum_it_nuked_my_server_of/))
- The 2025 AI admin bot launch shared an invite with `permissions=8` (Administrator). ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1k93wqh/i_built_an_ai_discord_bot_that_can_manage_your/))
- On X, about agent-driven setup: "still though i'd be scared letting an agent touch roles/permissions with my token" / "discord's permission inheritance is wild. bet the agent misses something about visibility cascades through all those hidden channels" / "just hope the bot doesn't accidentally rug the permissions". ([X replies](https://x.com/AzFlin/status/2067140943913120226))
- Compromised staff accounts happen: "a server my account was in had gotten compromised and taken over by a hacker who kicked out all the mods" (140k+ members). ([r/BannedFromDiscord](https://www.reddit.com/r/BannedFromDiscord/comments/1wimxae/the_wider_discord_community_doesnt_know_about_this/)) *Inference: an obedient AI admin multiplies the damage a hijacked admin account can do.*

### 4.7 Cost, paywalls and limits
- "any feature you'll ever want to use is readily available... for $12 USD/month" (515 upvotes). "Mee6 serves one purpose for me now: As a red flag if it's in a server I join" (44). Lifetime buyers got every update "except for their AI and NFT features"; one reply: "I hope they keep opting you out of AI." ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1p8hg2l/remember_when_mee6_was_usable/))
- "running actions take lot of tokens which costs me lotta money so i've limited max action for each server" (the developer). A user asked: "how do you manage the payment considering AI isnt free". ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1k93wqh/i_built_an_ai_discord_bot_that_can_manage_your/))
- "Have you ever paid ...? No, never. There are so many good free options out there." / "made my own because it's not worth spending a few thousand dollars a year on discord bots." ([r/discordbots](https://www.reddit.com/r/discordbots/comments/1xtupjq/discord_server_owners_whats_the_most_frustrating/))
- "Consumers typically prefer free and/or one-time purchases (which of course isn't great for things with ongoing costs such as AI)." On the post itself: "People in this sub hate AI being used in bots…" ([r/discordbots](https://www.reddit.com/r/discordbots/comments/1mn67bl/whats_a_fair_price_for_a_powerful_discord_ai_bot/))
- Self-hosters: "'self hosted'", said sarcastically about a bot that still calls the OpenAI API, plus "i had to pay even for 3.5 api?". People asked for llama2 and LocalAI support. ([r/selfhosted](https://www.reddit.com/r/selfhosted/comments/15nwfu7/openai_discord_chatbot_a_selfhosted_alternative/)) Another owner: "I run a local LLM on my home server ... Everyone loves it and the best part is that it's free. No limits either." ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/))

### 4.8 Wrong or made-up answers
- "multiple AI assistants appear to hallucinate or confidently endorse 'official' Discord invite links ... Discord invite links are a high-risk phishing surface ... Do not guess Discord invites. Do not autocomplete 'official' community links." ([r/ClaudeAI](https://www.reddit.com/r/ClaudeAI/comments/1tnkvaz/multiple_ai_assistants_are_hallucinating_official/))
- Paraphrase coverage ("recall looks fine, coverage isn't"); see 3B.
- Memory and identity in group chat: "bot often forgets conversations quickly ... I tried to set up a bbcode-like system to feed more information about the user who was talking (like his ID, display names) ... but seems like it wasnt effective". ([r/vibecoding](https://www.reddit.com/r/vibecoding/comments/1vqg2my/prompting_tips_for_a_aipowered_discord_bot/))

### 4.9 AI support loops with no way to a human
- "my tickets have all automatically been marked as solved within seconds SIX TIMES in a row" (written by someone running a server of a few hundred people who was locked out). / "Other apps support services works in this way First your get an AI' but then you have the option that you want to contact a human. Why can't discord ... be like this?" (14) / "why do I have to basically have an empty text box to get human help". ([r/BannedFromDiscord](https://www.reddit.com/r/BannedFromDiscord/comments/1yp1moi/to_everyone_stuck_with_discord_ai_closing_tickets/))

### 4.10 Anti-AI culture and the "lazy owner" stigma
- "'Discussions of or posting AI content is FORBIDDEN.' This is most Discord servers now, almost all." That claim comes from a pro-AI poster. Even AI fans in that thread concede: "I personally don't like when art spaces get flooded with AI." ([r/aiwars, 219 comments](https://www.reddit.com/r/aiwars/comments/1lebn4s/everywhere_i_go_i_cant_escape_strict_antiai/))
- More from no-AI servers: "No AI whatsoever. No pfp, bio, no AI images ... no AI writing". "It's a roleplay server so AI assisted writing is strictly banned". "we are just banning the use of AI content ... it is controversial, similar to politics and we don't want to deal with that". ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1ypvhc1/servers_ai/))
- "AI needs to go and has no place on discord" ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/)). An AI agent promo got "Not the place for this." ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1yo9tcq/i_turned_repetitive_discord_setup_tasks_into_an/)). On a request for an LLM server-setup bot (upvote ratio 0.09): "why would anyone want to join a server you couldn't be bothered to put together yourself". ([r/discordapp](https://www.reddit.com/r/discordapp/comments/1tsre8k/looking_for_an_llm_powered_server_managing_bot/))
- AI-written replies get called out: "'and honestly' we didnt need chatgpt to answer" ([r/Discord_Bots](https://www.reddit.com/r/Discord_Bots/comments/1s97sqe/moderation_bot_idea_is_it_feasible/)) and "I could've given you proper pricing if this wasn't ai." ([r/discordbots](https://www.reddit.com/r/discordbots/comments/1mn67bl/whats_a_fair_price_for_a_powerful_discord_ai_bot/))

### 4.11 Prompt manipulation (thin evidence; see the limits in section 1)
- "I don't want a tool that can easily be manipulated" ([r/discordapp](https://www.reddit.com/r/discordapp/comments/175v5ua/bot_invites_itself_to_my_discord_there_are_no/)). People also said Clyde could be pushed into slurs, as quoted in 4.4.
- Tricks members use to expose AI accounts include asking about today's news or date, and repeating the same question. ([r/discordhelp](https://www.reddit.com/r/discordhelp/comments/1wptci6/how_can_i_break_a_bot/))
- *Inference: with "answer anyone" plus admin tools, the realistic threat is a member who phrases a request so the bot acts with more power than that member has, or who plants instructions in content the bot later reads. The community expects the bot not to be "easily manipulated".*

---

## 5. Trust and safety expectations (consolidated)

| Expectation | Evidence |
|---|---|
| AI suggests and a human confirms any kick, ban, mute or timeout | "flag messages, but still require manual intervention (via buttons)"; "i dont want an ai to ban or mute people"; Sapphire reports reviewed by humans; builders promise "never ... kick or ban" |
| Auto-actions only for unambiguous cases, and those delete and notify rather than punish | "delete the offending message and notify moderators"; automod only for "invite spam, raw slurs, scam links" |
| Every action shows its reason and evidence, with an appeal path to a human | Discord false-ban backlash; "option to choose to have a human reviewer"; "option that you want to contact a human" |
| Opt-in by the owner and an obvious off switch, server-wide and per channel | Clyde (947 upvotes); MEE6 "Backstory" switch; "I should have to OPT IN" |
| Scoped presence: chosen channels or threads, reply only when invoked | "don't want it cluttering out general channel"; channel allowlist and thread mode |
| Least privilege, no Administrator, limits on mass actions | FredBoat nuke; "shouldn't give admin perms to bots period"; `permissions=8` red flag |
| Act within the requester's own permissions | `/mute` bypass and Dyno "too much power" complaints (snippets, section 8); coarse "allowed role" gating in existing AI bots |
| A preview of what will change, with undo | "scared letting an agent touch roles/permissions"; "visibility cascades"; "rug the permissions" |
| Audit log, exportable | builder's open question "Audit log export?"; Dyno users asking where moderator actions are logged (snippet) |
| Data minimization: no training on messages, no stored content, a privacy policy | dev policy and the shapes ban; "no message content is stored anywhere"; the scam bot added a privacy policy when asked |
| No cross-server profiling of members | "substantial invasion of privacy" |
| Clearly a bot: never posing as a human, never passing AI text off as staff writing | fear of AI accounts "disguised as real users"; AI-written posts called out |
| A neutral, short, safe voice: no persona fluff, no slurs, no over-blocking | the MEE6 taco rant; Clyde slurs; "this doesn't adhere to your content policy" |
| Grounded answers that cite sources and say "I don't know", with no invented links or invites | hallucinated "official" invites as a phishing risk; paraphrase coverage |
| Cost controls: per-user caps, no surprise paywalls | MEE6 at $12/month; "limited max action for each server"; per-user caps asked for |
| Resistance to brigading: no punishment on reports alone | mass-report nukes in r/BannedFromDiscord |
| Learns the server's culture from mod overrides, with an editable rules and slang memory | "learns that specific server's culture over time" |

---

## 6. What this means for ZARU

ZARU's planned shape is: answer anyone; do server jobs that owners, admins and mods ask for in plain words, within the asker's own permissions; confirm cards for risky actions; undo; and an audit log. The community research supports that shape strongly. Its success depends on the details below. Items marked *(inference)* are my design reading, not quotes.

**Moderation**
- **Kick, ban and timeout default to "propose, then confirm".** The card should show the evidence messages, the rule, the target's history and the action, with Confirm, Edit and Cancel. Only scam links, invite spam, mass mentions and clear illegal media are handled automatically, and only by deleting the message and alerting mods.
- **Every enforcement carries a reason and an appeal path.** Optionally DM the member a short explanation and an "ask a mod" route. One click undoes the action, and the undo is logged.
- **Resist brigading.** Never punish from reports alone. Weigh how many distinct reporters there are and how old their accounts are *(inference, from the mass-report stories)*.

**Permissions and safety**
- **Permission parity is the differentiator.** Check the requester's actual Discord permissions, role hierarchy and channel overwrites for every tool call, not just a coarse "is admin" flag. Explain refusals ("you need Manage Roles here").
- **Permission-change previews.** Before any overwrite or role-permission change, show a before/after of who can see and send in each affected channel, including category sync cascades. This answers the "visibility cascades" fear directly.
- **Least privilege and anti-nuke rails.** ZARU's invite should not request Administrator. Rate-limit and cap destructive bulk actions (mass ban, mass delete, mass role removal). Server-wide destructive jobs should need the owner, or a second admin, to confirm *(inference, from the FredBoat and compromised-server stories)*.

**Presence, consent and voice**
- **Owner opt-in and scoping.** Use per-channel allow and deny lists, thread mode for long answers, and reply only on mention or command. Give one command to pause ZARU server-wide, and make the setting easy to find (the MEE6 lesson).
- **"No AI" servers.** Let owners disable member-facing chat entirely while keeping admin tools. Never post AI-written text as if a human wrote it *(inference)*.
- **Voice.** Neutral, short and helpful, with no backstory persona. Hold firm on slurs and harassment under any prompt, but avoid over-blocking normal game and community talk.

**Answers**
- **Q&A grounding.** Answer server questions from the server's own rules, pins, FAQ and channel topics, with a citation ("from #rules"). For anything else, answer generally and say so. Say "I'm not sure, want me to ping a mod?" instead of guessing. Never invent invites or links; only repeat links found in the server's own content.
- **Feed misses back to staff.** Log unanswered or low-confidence questions as "knowledge gaps" for admins (from the Hasle pattern).
- **Human handoff.** When a member asks for a human, or the bot is unsure, open a ticket or thread or ping the mod role.

**Privacy, cost and adoption**
- **Privacy.** Read only the invoking message plus a bounded slice of recent context, and say so in `/privacy`. Do not train on messages. Keep audit logs for a stated retention window. Delete server data when ZARU is removed. No cross-server member profiles.
- **Cost.** Per-user daily caps with staff exempt, a per-server budget, a cheaper model for routine FAQ, and a usage view for owners. Don't paywall core safety features (the MEE6 lesson).
- **Culture memory.** Keep an owner-editable server profile: rules, slang and in-jokes, banned topics, tone. Turn mod overrides into suggested profile updates that a human approves (not model training).
- **Killer demos to lead with:**
  - "set up onboarding with these roles"
  - "create a category with channels A, B, C visible only to @Members"
  - "give everyone who joined in the last 24h role X"
  - "move channel to category"
  - "every time someone says Y, react with Z"
  - "add these images as emojis or stickers"
  - "summarize what happened in #general today"
  - "what are this week's recurring questions?"

---

## 7. Sources

### Reddit threads read in full (33)
| # | Thread | Sub | Date | Size | Why it matters |
|---|---|---|---|---|---|
| 1 | [AI in discord: what's your opinion?](https://www.reddit.com/r/Discord_Bots/comments/1jlu8gb/ai_in_discord_whats_your_opinion/) | r/Discord_Bots | 2025-03-28 | 30 comments | Owner vs dev views; flag + buttons; Shero praise; FAQ use |
| 2 | [Moderation bots don't understand your community's vibe](https://www.reddit.com/r/discordapp/comments/1tmwekn/moderation_bots_dont_understand_your_communitys/) | r/discordapp | 2026-05-25 | 19 | Real mod workflows; local LLM flagging; context and culture |
| 3 | [building an AI coding bot - what admin controls?](https://www.reddit.com/r/DiscordModeration/comments/1su3yal/building_an_ai_coding_bot_for_discord_what_admin/) | r/DiscordModeration | 2026-04-24 | 0 | Builder's admin-control checklist |
| 4 | [Moderation Bot Idea (Project Citadel)](https://www.reddit.com/r/Discord_Bots/comments/1s97sqe/moderation_bot_idea_is_it_feasible/) | r/Discord_Bots | 2026-04-01 | 11 | Privacy pushback on cross-server scoring |
| 5 | [AI Agent Managing my Discord Server](https://www.reddit.com/r/SaaS/comments/1muit4y/ai_agent_managing_my_discord_server/) | r/SaaS | 2025-08-19 | 9 | Permission complexity for newcomers |
| 6 | [AI Agent Managing Discord Server](https://www.reddit.com/r/SideProject/comments/1mvf4ff/ai_agent_managing_discord_server/) | r/SideProject | 2025-08-20 | 6 | Demand for spam bans |
| 7 | [I Turned Repetitive Discord Setup Tasks Into an AI Agent](https://www.reddit.com/r/Discord_Bots/comments/1yo9tcq/i_turned_repetitive_discord_setup_tasks_into_an/) | r/Discord_Bots | 2026-12-18 | 2 | Sub hostility to AI promos |
| 8 | [Built an AI support bot for Discord (Hasle)](https://www.reddit.com/r/SaaS/comments/1sxglln/built_an_ai_support_bot_for_discord_would_love/) | r/SaaS | 2026-04-27 | 3 | FAQ pain; paraphrase coverage |
| 9 | [what ever happened to Clyde?](https://www.reddit.com/r/discordapp/comments/1s61677/what_ever_happened_to_clyde_apparently_i_really/) | r/discordapp | 2026-03-28 | 1,139 upvotes, 78 comments | Why Clyde died; slurs; nostalgia |
| 10 | [disable clyde AI on a per channel basis?](https://www.reddit.com/r/discordapp/comments/177grxv/disable_clyde_ai_on_a_per_channel_basis/) | r/discordapp | 2023-10-14 | 5 | Channel scoping |
| 11 | [Bot invites itself to my discord](https://www.reddit.com/r/discordapp/comments/175v5ua/bot_invites_itself_to_my_discord_there_are_no/) | r/discordapp | 2023-10-12 | 1,223 upvotes, 236 comments | Consent, opt-in, privacy |
| 12 | [looking for an llm powered server managing bot](https://www.reddit.com/r/discordapp/comments/1tsre8k/looking_for_an_llm_powered_server_managing_bot/) | r/discordapp | 2026-05-31 | 21 | Setup wish; coral; "lazy owner" stigma |
| 13 | [I built an AI Discord bot that can manage your server](https://www.reddit.com/r/discordapp/comments/1k93wqh/i_built_an_ai_discord_bot_that_can_manage_your/) | r/discordapp | 2025-04-27 | 30 | Love for setup automation; cost; Administrator invite |
| 14 | [Servers & AI](https://www.reddit.com/r/discordapp/comments/1ypvhc1/servers_ai/) | r/discordapp | 2026-12-21 | 11 | How "no AI" rules work in practice |
| 15 | [Discord server owners: most frustrating part?](https://www.reddit.com/r/discordbots/comments/1xtupjq/discord_server_owners_whats_the_most_frustrating/) | r/discordbots | 2026-11-11 | 12 | Bot sprawl; inactivity; willingness to pay |
| 16 | [Discord AI Bot that learns to talk like server members](https://www.reddit.com/r/Discord_Bots/comments/1kcs1nz/discord_ai_bot_that_learns_to_talk_like_server/) | r/Discord_Bots | 2025-05-02 | 30 | Dev policy on training; cost anxiety |
| 17 | [Discord AI closing tickets automatically](https://www.reddit.com/r/BannedFromDiscord/comments/1yp1moi/to_everyone_stuck_with_discord_ai_closing_tickets/) | r/BannedFromDiscord | 2026-12-20 | 52 upvotes, 23 comments | Human handoff |
| 18 | [The wider Discord community doesn't know about this](https://www.reddit.com/r/BannedFromDiscord/comments/1wimxae/the_wider_discord_community_doesnt_know_about_this/) | r/BannedFromDiscord | 2026-09-17 | 128 upvotes, 48 comments | Review process; mass-report nukes; compromised servers |
| 19 | [Discord is banning everyone ... broken moderation AI](https://www.reddit.com/r/discordhelp/comments/1xjlwd4/discord_is_banning_everyone_for_no_reason_due_to/) | r/discordhelp | 2026-10-30 | 471 upvotes, 31 comments | Collective punishment anger |
| 20 | [Multiple people from my server getting banned](https://www.reddit.com/r/BannedFromDiscord/comments/1uf43kc/multiple_people_from_my_server_getting_banned_for/) | r/BannedFromDiscord | 2026-06-25 | 13 | Owner view; report-triggered bans |
| 21 | [What's a "fair price" for a powerful Discord AI bot?](https://www.reddit.com/r/discordbots/comments/1mn67bl/whats_a_fair_price_for_a_powerful_discord_ai_bot/) | r/discordbots | 2025-08-11 | 10 | Pricing; hostility to AI |
| 22 | [OpenAI Discord Chatbot: self-hosted alternative to MEE6's AI](https://www.reddit.com/r/selfhosted/comments/15nwfu7/openai_discord_chatbot_a_selfhosted_alternative/) | r/selfhosted | 2023-08-11 | 39 | Self-hoster expectations |
| 23 | [MEE6 AI response??](https://www.reddit.com/r/discordapp/comments/14x7o0p/mee6_ai_response/) | r/discordapp | 2023-07-11 | 10 | Unwanted AI replies; hidden off switch |
| 24 | [Remember when MEE6 was usable?](https://www.reddit.com/r/discordapp/comments/1p8hg2l/remember_when_mee6_was_usable/) | r/discordapp | 2025-11-28 | 515 upvotes, 63 comments | Paywalls; "red flag" |
| 25 | [Don't get fredboat platinum. It nuked my server](https://www.reddit.com/r/discordapp/comments/c46cq8/dont_get_fredboat_platinum_it_nuked_my_server_of/) | r/discordapp | 2019-06-23 | 1,509 upvotes, 216 comments | Over-permissioned bot catastrophe |
| 26 | [Multiple AI assistants are hallucinating official Discord invites](https://www.reddit.com/r/ClaudeAI/comments/1tnkvaz/multiple_ai_assistants_are_hallucinating_official/) | r/ClaudeAI | 2026-05-25 | 2 | Hallucinated links as phishing |
| 27 | [How can I break a bot?](https://www.reddit.com/r/discordhelp/comments/1wptci6/how_can_i_break_a_bot/) | r/discordhelp | 2026-09-25 | 10 | Fear of undisclosed AI accounts |
| 28 | [Everywhere I go ... anti-AI rules](https://www.reddit.com/r/aiwars/comments/1lebn4s/everywhere_i_go_i_cant_escape_strict_antiai/) | r/aiwars | 2025-06-18 | 219 comments | How common "no AI" rules are |
| 29 | [Discord Anti-Scam Bot (ScamShield)](https://www.reddit.com/r/DiscordModeration/comments/1uixu62/discord_antiscam_bot/) | r/DiscordModeration | 2026-06-29 | 6 | Scam defense; data minimization |
| 30 | [Zauq open-source AI assistant for Discord](https://www.reddit.com/r/LLMDevs/comments/1w0mb74/i_built_an_opensource_ai_assistant_for_discord/) | r/LLMDevs | 2026-08-28 | 7 | Builder lessons: SSRF, sandbox, rate limits |
| 31 | [Looking for AI tools for social listening](https://www.reddit.com/r/DiscordModeration/comments/1sac3b0/looking_for_ai_tools_for_social_listening/) | r/DiscordModeration | 2026-04-02 | 7 | Reports; multilingual |
| 32 | [Prompting tips for an AI-powered Discord Bot](https://www.reddit.com/r/vibecoding/comments/1vqg2my/prompting_tips_for_a_aipowered_discord_bot/) | r/vibecoding | 2026-08-17 | 6 | Multi-user memory and identity |
| 33 | [Discord moderators: what problems still lack solutions? (context)](https://www.reddit.com/r/DiscordModeration/comments/1uyj6f3/discord_moderators_what_moderation_problems_still/) | r/DiscordModeration | 2026-07-16 | 0 | Context questions; no replies (survey fatigue) |

Also skimmed in full but low-signal: [I made a Discord bot with AI... where to host it](https://www.reddit.com/r/discordbots/comments/1vhva9c/i_made_a_discord_bot_with_ai_now_i_have_no_idea/) (r/discordbots, 2026-08-07). It mainly confirms the sub's anti-AI mood ("guys I know you are pretty against AI").

### X posts
- [@AzFlin, "give your ai agent the discord docs ... and have him do everything"](https://x.com/AzFlin/status/2067140943913120226) (2026-06, 120 likes, 31 replies; 35 replies read)
- [@tallcowyt, grid-image bans, "disable all image and gif/embed perms"](https://x.com/tallcowyt/status/2073904860182008174) (2026-07-05, 21,143 likes, 3,597 reposts; 29 replies read, including the Discord staffer's reply)
- [@tallcowyt, part 2, "option to choose to have a human reviewer"](https://x.com/tallcowyt/status/2074331132779225495) (2026-07-07, 1,151 likes)
- Snippet only: [@notexttospeech](https://x.com/notexttospeech): "@discord's moderation system is horribly broken. The largest Roblox Discord server (1.67m members) had one of their managers permanently banned ..."
- Snippet only: [@Laxiue](https://x.com/Laxiue/status/2121425296717222132): "suspended from discord... just for being in an 18+ server, that has 18+ verification ... All because of AI moderation."

---

## 8. Search snippets and vendor claims (not read in full, unverified)

**Reddit search snippets** (title and excerpt only):
- [How do I prevent members from using certain bots?](https://www.reddit.com/r/discordapp/comments/1c3d5tv/how_do_i_prevent_members_from_using_certain_bots/): "the member role can use the bots command/mute to mute other members even when they don't have the mute permission. How do I restrict this bot to the mod, admin, and owner roles only?"
- [My moderators cannot use Dyno commands without being made an administrator, which is too much power](https://www.reddit.com/r/Dynodiscord/comments/zb6n4i/my_moderators_cannot_use_dyno_commands_without/) (title)
- [Dyno not keeping track of any moderator activities?](https://www.reddit.com/r/Dynodiscord/comments/14g91g7/dyno_not_keeping_track_of_any_moderator_activities/): the answer points to the server audit log.
- [Has anyone successfully automated the server moderation](https://www.reddit.com/r/discordapp/comments/99hby2/has_anyone_successfully_automated_the_server/) (older thread): ML spam and raid prevention, NSFW image detection "with ~85% accuracy".

**Vendor claims** (from bot directories and listings surfaced by WebSearch; marketing, unverified). Useful as a map of competitor features:
- MonkeyBot: "per-user daily caps so one person can't drain your server's quota", with server owners exempt.
- UberBot: acts with your own Discord permissions; "every change can be undone".
- Blify Mod: wipes its data for a server "within seconds if the bot is removed".
- Ascend AI: "says so when it doesn't know".
- Librarian: answers from rules, FAQ, announcements and uploaded documents; a free tier of 70 AI answers a week.
- Modcord: an LLM moderation bot that "learns from moderator decisions".
- Chimbot: checks admin rights before running AI-interpreted admin commands, and warns that "AI interpretation uses API credits".
- Bot Automator (FOSS hackathon): turns plain English into Discord commands "with confirmation first".
- A Discord support-forum post titled "Regarding the current reveal of Discord pushing their AI Bot onto servers without the server owner's or the server members' consent" (title only).
