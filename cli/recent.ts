import type { ChatEntry } from "../transcript/entries.ts";
import type { Engine } from "./engine.ts";
import { formatTranscript } from "./output.ts";

const RECENT = 10;

/**
 * What the user should see when a thread opens: the exchange since their last message, at most ten entries, clipped.
 * Setup entries are left out. When the user's last message is older than the ten, the window is simply the last ten.
 */
export async function recentEntries(engine: Engine): Promise<string[]> {
  const entries = (await engine.convo.readEntries())
    .flatMap((e) => (e.ok ? [e.value] : []))
    .filter((e): e is ChatEntry => e.$tag !== "agent_setup" && e.$tag !== "file_touch");
  let from = entries.length - RECENT;
  const lastUser = entries.map((e) => e.$tag).lastIndexOf("user");
  if (lastUser >= 0) from = Math.max(from, lastUser);
  return formatTranscript(engine.convo, entries.slice(Math.max(0, from)), {
    thinking: engine.state.thinking,
    tools: engine.state.tools,
    max: 600,
    style: engine.style,
    width: engine.width(),
  });
}
