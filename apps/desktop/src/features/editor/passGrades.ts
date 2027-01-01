import type { Grade } from "@elodev/contracts";

/** A passing submission; `fail` is not a pass choice. */
export type PassGrade = Exclude<Grade, "fail">;

/** Next / Ctrl+Enter is the ordinary pass: no easy bonus. */
export const DEFAULT_PASS_GRADE: PassGrade = "hard";

/** "That was easy" is the only path that opts into the +50 bonus. */
export const EASY_PASS_GRADE: PassGrade = "easy";

export type PassShortcutAction = "next" | "easy" | "compare";

/** Alt+1 = Next, Alt+2 = That was easy, Alt+3 = Compare. */
export function passShortcutAction(digit: string): PassShortcutAction | null {
  if (digit === "1") return "next";
  if (digit === "2") return "easy";
  if (digit === "3") return "compare";
  return null;
}
