import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Skill {
  name: string;
  description: string;
  path: string;
  body: string;
}

function parseSkill(path: string): Skill | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  let name = path.split("/").slice(-2, -1)[0] ?? "skill";
  let description = "";
  let body = text;
  if (text.startsWith("---")) {
    const end = text.indexOf("\n---", 3);
    if (end > 0) {
      const fm = text.slice(3, end);
      body = text.slice(end + 4).trim();
      for (const line of fm.split("\n")) {
        const m = line.match(/^(name|description):\s*(.*)$/);
        if (m?.[1] === "name") name = m[2].trim().replace(/^["']|["']$/g, "");
        if (m?.[1] === "description") description = m[2].trim().replace(/^["']|["']$/g, "");
      }
    }
  }
  return { name, description, path, body };
}

function collectFrom(dir: string, out: Skill[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const skillMd = join(full, "SKILL.md");
      if (existsSync(skillMd)) {
        const skill = parseSkill(skillMd);
        if (skill) out.push(skill);
      } else {
        collectFrom(full, out);
      }
    } else if (entry === "SKILL.md") {
      const skill = parseSkill(full);
      if (skill) out.push(skill);
    }
  }
}

/** Layered SKILL.md discovery: extra paths, project .h/skills, ~/.h/skills, ~/.agents/skills. */
export function loadSkills(cwd: string, extraPaths: string[] = []): Skill[] {
  const dirs = [...extraPaths, join(cwd, ".h", "skills"), join(homedir(), ".h", "skills"), join(homedir(), ".agents", "skills")];
  const out: Skill[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const batch: Skill[] = [];
    collectFrom(dir, batch);
    for (const s of batch) {
      if (seen.has(s.name)) continue;
      seen.add(s.name);
      out.push(s);
    }
  }
  return out;
}

const SKILL_SECTION_CAP = 3500;

export function skillsPromptSection(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const lines: string[] = [];
  let used = 0;
  for (const s of skills) {
    const desc = (s.description || "").replace(/\s+/g, " ").slice(0, 80);
    const line = desc ? `- ${s.name}: ${desc}` : `- ${s.name}`;
    if (used + line.length + 1 > SKILL_SECTION_CAP) break;
    lines.push(line);
    used += line.length + 1;
  }
  const omitted = skills.length - lines.length;
  const tail = omitted > 0 ? `\n(${omitted} more skills omitted; read SKILL.md by name when relevant)` : "";
  return `Available skills (read the SKILL.md before using):\n${lines.join("\n")}${tail}`;
}
