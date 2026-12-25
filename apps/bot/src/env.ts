import { z } from "zod";

const envSchema = z.object({
  DISCORD_TOKEN: z.string().min(1),
  DISCORD_CLIENT_ID: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  KNOX_WEB_URL: z.string().url().optional(),
  YOUTUBE_COOKIE: z.string().optional(),
  YOUTUBE_COOKIES_JSON: z.string().optional(),
  /** optional: a free Twitch developer app lets /feed add twitch announce live streams */
  TWITCH_CLIENT_ID: z.string().optional(),
  TWITCH_CLIENT_SECRET: z.string().optional(),
  /** optional: a free Kick developer app lets /feed add kick announce live streams */
  KICK_CLIENT_ID: z.string().optional(),
  KICK_CLIENT_SECRET: z.string().optional(),
  /** optional AI keys: Claude is used first whenever its key is set (lib/claude.ts); OpenAI's moderation endpoint is free to call */
  OPENAI_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  /** Render injects PORT; local/dev uses BOT_HEALTH_PORT or 3080 */
  PORT: z.coerce.number().optional(),
  BOT_HEALTH_PORT: z.coerce.number().default(3080),
  /**
   * where the health check listens. On a PC only the PC itself needs it (the launcher and keep-alive ask 127.0.0.1),
   * and listening on every network makes Windows Firewall ask for permission. Render (PORT) and Docker need 0.0.0.0.
   */
  BOT_HEALTH_HOST: z.string().optional(),
});

export type BotEnv = z.infer<typeof envSchema> & { healthPort: number; healthHost: string };

export function healthHostFor(env: { PORT?: number; BOT_HEALTH_HOST?: string; RENDER?: string }): string {
  if (env.BOT_HEALTH_HOST?.trim()) return env.BOT_HEALTH_HOST.trim();
  return env.PORT !== undefined || env.RENDER ? "0.0.0.0" : "127.0.0.1";
}

export function loadEnv(): BotEnv {
  const parsed = envSchema.parse(process.env);
  return {
    ...parsed,
    healthPort: parsed.PORT ?? parsed.BOT_HEALTH_PORT,
    healthHost: healthHostFor({ ...parsed, RENDER: process.env.RENDER }),
  };
}
