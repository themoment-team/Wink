import { LabelBuilder, StringSelectMenuBuilder, type ModalSubmitInteraction } from "discord.js";
import { teamNames } from "../notion/notion.client.js";

/** 생성·수정 모달에 넣는 필요 전공 선택 메뉴 */
export function teamLabel(selected: readonly string[] = []): LabelBuilder {
  const menu = new StringSelectMenuBuilder().setCustomId("teams").setPlaceholder("필요 전공 선택")
    .setRequired(false).setMinValues(0).setMaxValues(teamNames.length)
    .addOptions(teamNames.map((name) => ({ label: name, value: name, default: selected.includes(name) })));
  return new LabelBuilder().setLabel("필요 전공").setDescription("여러 개 고를 수 있고, 비워 둬도 돼요.")
    .setStringSelectMenuComponent(menu);
}

export function selectedTeamNames(interaction: ModalSubmitInteraction): string[] {
  return interaction.fields.getStringSelectValues("teams").filter((name) => teamNames.includes(name));
}

/** 바뀐 게 없으면 undefined. 노션에서 직접 추가한 전공은 메뉴에 없으므로 지우지 않고 유지한다. */
export function changedTeams(current: readonly string[], selected: readonly string[]): string[] | undefined {
  const next = [...current.filter((name) => !teamNames.includes(name)), ...selected];
  const same = next.length === current.length && next.every((name) => current.includes(name));
  return same ? undefined : next;
}
