import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { IpcCommandName, IpcCommands } from "@elodev/contracts";

/** Typed wrapper over Tauri invoke for the frozen IPC surface. */
export function invoke<K extends IpcCommandName>(cmd: K, args: IpcCommands[K]["args"]): Promise<IpcCommands[K]["result"]> {
  return tauriInvoke<IpcCommands[K]["result"]>(cmd, args as Record<string, unknown>);
}
