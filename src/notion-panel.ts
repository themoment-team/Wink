import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, EmbedBuilder, MessageFlags,
} from "discord.js";
import type { Message } from "discord.js";

export const notionPanelButtons = {
  connect: "wink:notion:connect",
  disconnect: "wink:notion:disconnect",
} as const;

export function notionPanelStatus(connected: boolean) {
  return connected ? "🟢 노션: 연결됨" : "🟡 노션: 연결 안 됨";
}

function connectLabel(connected: boolean) {
  return connected ? "노션 연결 변경" : "노션 연결";
}

export function buildNotionPanelButtons(connected: boolean) {
  const buttons = [
    new ButtonBuilder().setCustomId(notionPanelButtons.connect)
      .setLabel(connectLabel(connected)).setStyle(ButtonStyle.Primary),
  ];
  if (connected) {
    buttons.push(new ButtonBuilder().setCustomId(notionPanelButtons.disconnect)
      .setLabel("노션 연결 해제").setStyle(ButtonStyle.Secondary));
  }
  return buttons;
}

const statusLine = /^(?:[🟢🟡][ \t]*)?(?:노션|Notion)[ \t]*:[ \t]*(?:연결됨|연결 안 됨)[ \t]*$/gimu;

// The shared panel can use the status and button builders above in its own renderer.
// This refresh only updates the Notion controls and status in an existing public panel.
export async function refreshNotionPanel(source: Message, connected: boolean) {
  if (!source.editable || source.flags.has(MessageFlags.Ephemeral)) return;
  const panel = await source.fetch(true);
  if (panel.id !== source.id || panel.author.id !== panel.client.user.id || !panel.editable ||
      panel.flags.has(MessageFlags.Ephemeral)) return;

  const isConnect = (customId: string | null) => customId === notionPanelButtons.connect;
  const isDisconnect = (customId: string | null) => customId === notionPanelButtons.disconnect;
  const connectRow = panel.components.find((row) =>
    row.type === ComponentType.ActionRow &&
    row.components.some((component) => component.type === ComponentType.Button && isConnect(component.customId)));
  if (!connectRow) return;

  const alreadyHasDisconnect = panel.components.some((row) =>
    row.type === ComponentType.ActionRow &&
    row.components.some((component) => component.type === ComponentType.Button && isDisconnect(component.customId)));
  const [, disconnect] = buildNotionPanelButtons(connected);
  let addedDisconnect = false;
  const components = panel.components.flatMap((row) => {
    if (row.type !== ComponentType.ActionRow ||
        !row.components.every((component) => component.type === ComponentType.Button)) return [row.toJSON()];
    const buttons = row.components.flatMap((button) => {
      if (isConnect(button.customId)) return [new ButtonBuilder(button.toJSON()).setLabel(connectLabel(connected))];
      if (isDisconnect(button.customId) && !connected) return [];
      return [new ButtonBuilder(button.toJSON())];
    });
    if (row === connectRow && disconnect && !alreadyHasDisconnect && buttons.length < 5) {
      buttons.push(disconnect);
      addedDisconnect = true;
    }
    if (buttons.length === 0) return [];
    return [new ActionRowBuilder<ButtonBuilder>(row.toJSON()).setComponents(buttons).toJSON()];
  });
  if (disconnect && !alreadyHasDisconnect && !addedDisconnect && components.length < 5) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(disconnect).toJSON());
  }

  const status = notionPanelStatus(connected);
  const content = panel.content.replace(statusLine, status);
  const embeds = panel.embeds.map((embed) => {
    const description = embed.description?.replace(statusLine, status);
    if (!description || description === embed.description) return embed.toJSON();
    return EmbedBuilder.from(embed).setDescription(description).toJSON();
  });
  await panel.edit({ content, components, embeds, allowedMentions: { parse: [] } });
}
