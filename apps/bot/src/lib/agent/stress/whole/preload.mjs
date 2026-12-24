// Loaded before the bot: every request goes to this PC. discord.com is answered by the rig's server, and any other name
// is refused, so a run by hand can never reach Discord, Claude or anything else. Tests only.
import net from "node:net";
import { Agent, setGlobalDispatcher } from "undici";
const port = Number(process.env.RIG_PORT);
setGlobalDispatcher(
  new Agent({
    connect: (options, callback) => {
      if (!["discord.com", "127.0.0.1"].includes(options.hostname)) return callback(new Error(`the rig refuses ${options.hostname}`), null);
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => callback(null, socket));
      socket.once("error", (err) => callback(err, null));
    },
  }),
);
