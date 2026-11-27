import { readFile } from "node:fs/promises";
import type { APIMessageComponentEmoji, Client } from "discord.js";

/**
 * 패널 버튼 아이콘 (assets/emojis/<이름>.png)
 * 봇 시작 시 앱 이모지(Developer Portal → Emojis)에 없으면 자동으로 업로드한다.
 * 업로드에 실패해도 버튼은 이모지 없이 그대로 동작한다.
 */
const PANEL_EMOJIS = ["notion", "github"] as const;
export type PanelEmojiName = (typeof PANEL_EMOJIS)[number];

// src/domain/panel, dist/domain/panel 어디서 실행해도 프로젝트 루트의 assets를 가리킨다
const ASSET_DIR = new URL("../../../assets/emojis/", import.meta.url);

function appEmojiName(name: PanelEmojiName): string {
  return `wink_${name}`;
}

const loaded = new Map<PanelEmojiName, APIMessageComponentEmoji>();

export async function ensurePanelEmojis(client: Client<true>): Promise<void> {
  let existing;
  try {
    existing = await client.application.emojis.fetch();
  } catch (error) {
    console.error("[panel] 앱 이모지 조회 실패, 이모지 없이 진행:", error instanceof Error ? error.message : error);
    return;
  }

  for (const name of PANEL_EMOJIS) {
    try {
      const emojiName = appEmojiName(name);
      let emoji = existing.find((e) => e.name === emojiName);
      if (!emoji) {
        const attachment = await readFile(new URL(`${name}.png`, ASSET_DIR));
        emoji = await client.application.emojis.create({ attachment, name: emojiName });
        console.log(`[panel] 앱 이모지 업로드: ${emojiName}`);
      }
      loaded.set(name, { id: emoji.id, name: emojiName });
    } catch (error) {
      console.error(`[panel] 이모지 준비 실패 (${name}), 이모지 없이 진행:`, error instanceof Error ? error.message : error);
    }
  }
}

export function panelEmoji(name: PanelEmojiName): APIMessageComponentEmoji | undefined {
  return loaded.get(name);
}
