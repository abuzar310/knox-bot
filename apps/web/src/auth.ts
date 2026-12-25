import NextAuth from "next-auth";
import Discord from "next-auth/providers/discord";

const discordId =
  process.env.AUTH_DISCORD_ID ?? process.env.DISCORD_CLIENT_ID ?? "";
const discordSecret =
  process.env.AUTH_DISCORD_SECRET ?? process.env.DISCORD_CLIENT_SECRET ?? "";

/** the session ends this long before Discord's token does, so a page never starts with a token about to die */
const TOKEN_MARGIN_S = 5 * 60;
/** Discord's tokens last a week; used if a sign-in somehow carries no expiry */
const DISCORD_TOKEN_LIFETIME_S = 7 * 24 * 60 * 60;

// The config is built per call (lazy form): `request` is set when the browser calls /api/auth/* and unset when a
// server page or action calls auth(). That tells the session callback whether the Discord token may go in.
export const { handlers, auth, signIn, signOut } = NextAuth((request) => ({
  secret: process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET,
  trustHost: true,
  providers: [
    Discord({
      clientId: discordId,
      clientSecret: discordSecret,
      // Discord adds iss=https://discord.com on the callback (RFC 9207).
      // Without this, Auth.js compares it to https://authjs.dev and login fails.
      issuer: "https://discord.com",
      // Must include url — passing only `params` replaces the whole authorization
      // object and Auth.js throws Invalid URL → error=Configuration.
      // guilds.members.read: the dashboard reads the person's roles in a server to check they are a ZARU admin
      // before they change rank roles.
      authorization: {
        url: "https://discord.com/api/oauth2/authorize",
        params: { scope: "identify guilds guilds.members.read" },
      },
    }),
  ],
  callbacks: {
    async jwt({ token, account }) {
      if (account?.access_token) {
        token.accessToken = account.access_token;
        // the person's Discord id, for the pages where the bot has to know who asks; session.user.id is Auth.js's own
        token.discordId = account.providerAccountId;
        token.accessTokenExpiresAt =
          account.expires_at ??
          Math.floor(Date.now() / 1000) + (account.expires_in ?? DISCORD_TOKEN_LIFETIME_S);
        return token;
      }
      // Discord's token dies after about a week while the session cookie lasts 30 days; past that point every
      // Discord call failed and every dashboard page crashed. The session now ends with the token (no session:
      // pages send the person to log in again).
      const expiresAt = token.accessTokenExpiresAt;
      if (typeof expiresAt === "number" && Date.now() / 1000 > expiresAt - TOKEN_MARGIN_S) return null;
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.sub ?? "";
      }
      // The Discord token goes only to server code. Anything the browser can fetch (/api/auth/session, read by
      // any script on the page) gets the session without it; it stays in the encrypted, HttpOnly cookie.
      if (!request) {
        session.accessToken = token.accessToken as string | undefined;
        session.discordId = token.discordId as string | undefined;
      }
      return session;
    },
  },
  pages: {
    signIn: "/login",
    error: "/login",
  },
}));
