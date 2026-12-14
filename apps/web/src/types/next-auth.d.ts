import "next-auth";

declare module "next-auth" {
  interface Session {
    /** the person's Discord token: set only for server code (auth() in pages and actions), never sent to the browser */
    accessToken?: string;
    user: {
      id: string;
      name?: string | null;
      email?: string | null;
      image?: string | null;
    };
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    accessToken?: string;
    /** when Discord's token stops working, in seconds since 1970 (missing on sessions from before it was kept) */
    accessTokenExpiresAt?: number;
  }
}
