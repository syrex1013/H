import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionEvent } from "../session/events.ts";

export interface SkillProposal {
  name: string;
  sequence: string[];
  count: number;
  draft: string;
}

/** Find repeated tool-name sequences across a transcript and draft a SKILL.md. */
export function proposeSkills(events: SessionEvent[], minCount = 2): SkillProposal[] {
  const seqs: string[][] = [];
  let current: string[] = [];
  for (const ev of events) {
    if (ev.type === "message" && ev.role === "tool") {
      for (const part of ev.content) current.push(part.toolName);
    } else if (ev.type === "message" && ev.role === "user" && current.length) {
      seqs.push(current);
      current = [];
    }
  }
  if (current.length) seqs.push(current);

  const counts = new Map<string, { sequence: string[]; count: number }>();
  for (const seq of seqs) {
    if (seq.length < 2) continue;
    const key = seq.join(">");
    const prev = counts.get(key);
    counts.set(key, { sequence: seq, count: (prev?.count ?? 0) + 1 });
  }
  const out: SkillProposal[] = [];
  for (const { sequence, count } of counts.values()) {
    if (count < minCount) continue;
    const name = `auto-${sequence.slice(0, 3).join("-")}`;
    const draft = `---\nname: ${name}\ndescription: Repeated workflow: ${sequence.join(" → ")}\n---\n\nWhen this pattern appears, run:\n${sequence.map((t, i) => `${i + 1}. ${t}`).join("\n")}\n`;
    out.push({ name, sequence, count, draft });
  }
  return out;
}

export async function writeSkillProposal(cwd: string, proposal: SkillProposal): Promise<string> {
  const dir = join(cwd, ".h", "skills", proposal.name);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  await writeFile(path, proposal.draft, "utf8");
  return path;
}
