import { registerCommands } from "./bot/commands.js";
const {
  DISCORD_TOKEN: token,
  DISCORD_APPLICATION_ID: app,
  DEV_GUILD_ID: guild,
} = process.env;
if (!token || !app)
  throw Error("Set DISCORD_TOKEN and DISCORD_APPLICATION_ID.");
await registerCommands(token, app, guild || undefined);
console.log(
  guild
    ? "Registered commands in the development guild."
    : "Registered global commands.",
);
