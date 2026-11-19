import {
  Client,
  Events,
  GatewayIntentBits,
  GuildMember,
  MessageFlags,
  PermissionFlagsBits,
  Routes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Message,
} from "discord.js";
import type { BotSettings } from "./config.ts";
import type { Logger } from "./logger.ts";
import type { IncomingMessage, MessagePort, WhitelistProcessor } from "./processor.ts";
import type { AdminCommands, AdminContext, AdminTarget } from "./adminCommands.ts";
import { CATCH_UP_SWEEP_MS, needsCatchUp } from "./catchUp.ts";
import { createRestAgent, startRestKeepWarm } from "./restAgent.ts";

// discord.js glue: turns gateway messages into IncomingMessage + MessagePort for the processor, and the /닉네임
// slash command into AdminCommands calls.
// Intents: Guilds, GuildMessages, MessageContent (privileged — enable "Message Content Intent" in the developer portal).
// Every message the bot sends allows no mentions except the reply ping to the author / the target member.

const NEEDED = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AddReactions];

export const COMMAND_NAME = "닉네임";

/** /닉네임 추가 · /닉네임 삭제 (admin checks happen in AdminCommands; a member subcommand may join later) */
export function nicknameCommand() {
  return new SlashCommandBuilder()
    .setName(COMMAND_NAME)
    .setDescription("마인크래프트 닉네임(화이트리스트) 관리")
    .setDMPermission(false)
    .addSubcommand((s) =>
      s
        .setName("추가")
        .setDescription("[관리자] 사용자에게 마인크래프트 닉네임을 등록합니다 (1인 1닉네임 제한 없음)")
        .addUserOption((o) => o.setName("사용자").setDescription("닉네임을 받을 사용자").setRequired(true))
        .addStringOption((o) => o.setName("닉네임").setDescription("마인크래프트 닉네임 (영문·숫자·_ 3~16자)").setRequired(true).setMinLength(3).setMaxLength(16)),
    )
    .addSubcommand((s) =>
      s
        .setName("삭제")
        .setDescription("[관리자] 사용자의 마인크래프트 닉네임을 화이트리스트에서 삭제합니다")
        .addUserOption((o) => o.setName("사용자").setDescription("닉네임을 가진 사용자").setRequired(true))
        .addStringOption((o) => o.setName("닉네임").setDescription("삭제할 마인크래프트 닉네임").setRequired(true).setMinLength(3).setMaxLength(16)),
    );
}

export function createClient(): Client {
  return new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [], repliedUser: true },
    rest: { agent: createRestAgent() },
  });
}

export async function toIncoming(message: Message, adminRoleIds: readonly string[] = []): Promise<IncomingMessage> {
  let roleIds: string[] | null = null;
  let authorIsAdmin = false;
  let displayName: string | null = message.author.globalName ?? null;
  if (message.guild) {
    const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
    roleIds = member ? [...member.roles.cache.keys()] : null;
    if (member) {
      displayName = member.displayName;
      authorIsAdmin = member.permissions.has(PermissionFlagsBits.Administrator) || adminRoleIds.some((r) => member.roles.cache.has(r));
    }
  }
  return {
    id: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    authorId: message.author.id,
    automated: message.author.bot || message.webhookId !== null || message.system,
    content: message.content,
    authorName: message.author.username,
    authorDisplayName: displayName,
    roleIds,
    authorIsAdmin,
    url: message.url,
  };
}

/** Discord's answer when the message to reply to no longer exists (the member deleted it while it was processed). */
export function isDeletedMessageError(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | null;
  return err?.code === 10008 || (err?.code === 50035 && String(err.message).includes("MESSAGE_REFERENCE_UNKNOWN_MESSAGE"));
}

/**
 * Answers the member. Deleting a message does not cancel a request that is already running, so when the message is
 * gone the result is still delivered: as a normal channel message that mentions the member.
 */
export async function replyOrMention(message: Pick<Message, "reply" | "author" | "channel">, text: string): Promise<void> {
  try {
    await message.reply({ content: text, allowedMentions: { parse: [], repliedUser: true } });
  } catch (e) {
    if (!isDeletedMessageError(e) || !message.channel.isSendable()) throw e;
    await message.channel.send({ content: `<@${message.author.id}> ${text}`, allowedMentions: { parse: [], users: [message.author.id] } });
  }
}

export function portFor(message: Message, botUserId: () => string | null): MessagePort {
  return {
    reply: (text) => replyOrMention(message, text),
    react: async (marker) => {
      await message.react(marker);
    },
    unreact: async (marker) => {
      const me = botUserId();
      if (me) await message.reactions.resolve(marker)?.users.remove(me);
    },
  };
}

/** Wires the bot to the client. Returns a function that stops its background work (call it before client.destroy()). */
export function attach(client: Client, settings: BotSettings, processor: WhitelistProcessor, admin: AdminCommands, logger: Logger): () => void {
  const botUserId = () => client.user?.id ?? null;
  let stopKeepWarm: () => void = () => {};
  let sweepTimer: NodeJS.Timeout | null = null;
  let sweeping = false;
  const sweep = async () => {
    if (sweeping || settings.catchUpMinutes <= 0) return;
    sweeping = true;
    try {
      await catchUp(client, settings, processor, logger, run);
    } catch (e) {
      logger.warn("catch-up failed", { error: String((e as Error)?.message ?? e) });
    } finally {
      sweeping = false;
    }
  };
  const run = async (message: Message, via: string) => {
    if (!processor.isWatched({ guildId: message.guildId, channelId: message.channelId, automated: message.author.bot || message.webhookId !== null || message.system })) return;
    try {
      await processor.handle(await toIncoming(message, settings.adminRoleIds), portFor(message, botUserId));
    } catch (e) {
      logger.error("whitelist: handling failed", { messageId: message.id, via, error: String((e as Error)?.message ?? e) });
    }
  };

  client.on(Events.MessageCreate, (message) => void run(message, "gateway"));
  client.on(Events.InteractionCreate, (interaction) => {
    if (interaction.isChatInputCommand() && interaction.commandName === COMMAND_NAME) void onNicknameCommand(interaction, admin, logger);
  });
  client.on(Events.Error, (e) => logger.error("discord client error", { error: e.message }));
  client.on(Events.ShardDisconnect, () => logger.warn("discord gateway disconnected"));
  client.on(Events.ShardResume, () => {
    logger.info("discord gateway resumed");
    void sweep();
  });

  client.once(Events.ClientReady, async (c) => {
    logger.info("discord ready", { botUserId: c.user.id });
    stopKeepWarm = startRestKeepWarm(
      () => client.rest.get(Routes.gateway()),
      (error, ms) => logger.warn("discord REST keep-warm failed", { error, ms: String(ms) }),
    );
    await checkSetup(client, settings, logger);
    if (settings.registerCommands) await registerCommands(client, settings, logger);
    else logger.info("slash command registration skipped (registerCommands=false)");
    await sweep();
    if (settings.catchUpMinutes > 0) {
      sweepTimer = setInterval(() => void sweep(), CATCH_UP_SWEEP_MS);
      sweepTimer.unref();
    }
  });
  return () => {
    stopKeepWarm();
    if (sweepTimer) clearInterval(sweepTimer);
  };
}

/**
 * Sends the result of a command that already ran. A failed delivery is tried again (the interaction token stays valid
 * for 15 minutes); the command itself is never run again here.
 */
export async function deliverResult(send: () => Promise<unknown>, attempts = 3, delayMs = 1_000): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await send();
      return;
    } catch (e) {
      if (attempt >= attempts) throw e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export async function onNicknameCommand(i: ChatInputCommandInteraction, admin: AdminCommands, logger: Logger, retryDelayMs = 1_000): Promise<void> {
  try {
    const sub = i.options.getSubcommand(true);
    const user = i.options.getUser("사용자", true);
    const targetMember = i.options.getMember("사용자");
    const nickname = i.options.getString("닉네임", true);
    const invoker = i.member;
    const roleIds = invoker instanceof GuildMember ? [...invoker.roles.cache.keys()] : invoker && Array.isArray(invoker.roles) ? invoker.roles : null;
    const ctx: AdminContext = {
      interactionId: i.id,
      guildId: i.guildId,
      channelId: i.channelId,
      adminId: i.user.id,
      isAdministrator: i.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false,
      roleIds,
    };
    if (!admin.isAdmin(ctx)) {
      await i.reply({ content: "🚫 관리자만 사용할 수 있는 명령입니다.", flags: MessageFlags.Ephemeral });
      logger.info("admin command refused: not an admin", { interactionId: i.id, subcommand: sub, userId: i.user.id });
      return;
    }
    const target: AdminTarget = {
      id: user.id,
      username: user.username,
      displayName: targetMember instanceof GuildMember ? targetMember.displayName : (user.globalName ?? null),
      bot: user.bot,
    };
    await i.deferReply();
    const reply = sub === "추가" ? await admin.add(ctx, target, nickname) : sub === "삭제" ? await admin.remove(ctx, target, nickname) : null;
    if (!reply) {
      await i.editReply({ content: "알 수 없는 명령입니다." });
      return;
    }
    logger.info("admin command answered", { interactionId: i.id, subcommand: sub, userId: i.user.id, targetId: target.id, success: String(reply.success), refused: String(reply.ephemeral) });
    try {
      if (reply.ephemeral) {
        // refusal before anything was done: replace the public "thinking…" with a private answer
        await i.deleteReply().catch(() => {});
        await deliverResult(() => i.followUp({ content: reply.text, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }), 3, retryDelayMs);
      } else {
        await deliverResult(() => i.editReply({ content: reply.text, allowedMentions: { parse: [], users: reply.mentions } }), 3, retryDelayMs);
      }
    } catch (e) {
      // the command ran; only telling the admin failed — never reported as "command failed"
      logger.error("admin command result could not be delivered", { interactionId: i.id, subcommand: sub, success: String(reply.success), error: String((e as Error)?.message ?? e) });
    }
  } catch (e) {
    logger.error("nickname command failed", { interactionId: i.id, subcommand: i.options.getSubcommand(false) ?? "-", userId: i.user.id, error: String((e as Error)?.message ?? e) });
    const content = "⚠️ 명령 처리 중 오류가 발생했습니다.";
    if (i.deferred || i.replied) await i.editReply({ content }).catch(() => {});
    else await i.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

/** Creates or updates ONLY the /닉네임 command of this bot in the guild (other commands are left alone). */
async function registerCommands(client: Client, settings: BotSettings, logger: Logger): Promise<void> {
  try {
    const guild = await client.guilds.fetch(settings.guildId);
    const existing = (await guild.commands.fetch()).find((c) => c.name === COMMAND_NAME);
    // Discord: creating a command with the name of an existing one of this application overwrites it (an upsert)
    await guild.commands.create(nicknameCommand().toJSON());
    logger.info("slash command registered", { name: COMMAND_NAME, guildId: settings.guildId, updated: String(Boolean(existing)) });
  } catch (e) {
    logger.error("slash command registration failed (needs the applications.commands scope)", { error: String((e as Error)?.message ?? e) });
  }
}

/** Startup checks: the guild, the channels and the bot's permissions there. Problems are logged, not fatal. */
async function checkSetup(client: Client, settings: BotSettings, logger: Logger): Promise<void> {
  const guild = await client.guilds.fetch(settings.guildId).catch(() => null);
  if (!guild) {
    logger.error("setup: the bot is not in the configured guild", { guildId: settings.guildId });
    return;
  }
  const me = await guild.members.fetchMe().catch(() => null);
  for (const id of [...settings.channelIds, ...(settings.alertChannelId ? [settings.alertChannelId] : [])]) {
    const channel = await guild.channels.fetch(id).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      logger.error("setup: channel not found or not a text channel", { channelId: id });
      continue;
    }
    const perms = me ? channel.permissionsFor(me) : null;
    const missing = perms ? NEEDED.filter((p) => !perms.has(p)).map(String) : ["unknown"];
    if (missing.length > 0) logger.error("setup: missing permissions in channel", { channelId: id, missing: missing.join(",") });
  }
  for (const id of [...settings.allowedRoleIds, ...settings.adminRoleIds]) {
    if (!(await guild.roles.fetch(id).catch(() => null))) logger.error("setup: configured role not found", { roleId: id });
  }
}

/**
 * Messages posted while the bot was down (not older than catchUpMinutes) without a result reaction of the bot (see
 * needsCatchUp). Re-handling is safe: the API answers a known requestId from its ledger and never runs it twice.
 */
async function catchUp(client: Client, settings: BotSettings, processor: WhitelistProcessor, logger: Logger, run: (m: Message, via: string) => Promise<void>): Promise<void> {
  const since = Date.now() - settings.catchUpMinutes * 60_000;
  for (const id of settings.channelIds) {
    const channel = await client.channels.fetch(id).catch(() => null);
    if (!channel || !channel.isTextBased()) continue;
    const batch = await channel.messages.fetch({ limit: 50 }).catch(() => null);
    if (!batch) {
      logger.warn("catch-up: could not read the channel history", { channelId: id });
      continue;
    }
    const todo = [...batch.values()]
      .filter((m) => !processor.hasSeen(m.id))
      .filter((m) => needsCatchUp({ createdTimestamp: m.createdTimestamp, authorIsBot: m.author.bot, myReactions: m.reactions.cache.filter((r) => r.me).map((r) => r.emoji.name ?? "") }, since))
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    if (todo.length > 0) logger.info("catch-up: unanswered messages", { channelId: id, count: String(todo.length) });
    for (const m of todo) await run(m, "catch-up");
  }
}

export async function sendAlert(client: Client, channelId: string, line: string): Promise<void> {
  const channel = await client.channels.fetch(channelId);
  if (channel && channel.isSendable()) await channel.send({ content: line, allowedMentions: { parse: [] } });
}
