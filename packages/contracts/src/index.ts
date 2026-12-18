export * from "./types";
export * from "./elo";
import skillTreeJson from "./skill_tree.json";
import badgesJson from "./badges.json";
import type { BadgeDef, SkillTreeFile } from "./types";

export const SKILL_TREE: SkillTreeFile = skillTreeJson as SkillTreeFile;
export const BADGE_DEFS: BadgeDef[] = badgesJson.badges as BadgeDef[];
