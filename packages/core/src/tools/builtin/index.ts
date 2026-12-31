import type { HTool } from "../types.ts";
import { readTool } from "./read.ts";
import { writeTool } from "./write.ts";
import { editTool } from "./edit.ts";
import { bashTool } from "./bash.ts";
import { grepTool } from "./grep.ts";
import { globTool, lsTool } from "./glob.ts";
import { todoTool } from "./todo.ts";
import { taskTool } from "./task.ts";
import { forkTool } from "./fork.ts";
import { pageInTool } from "./pagein.ts";
import { bashOutputTool, killShellTool } from "./shell.ts";
import { webFetchTool, webSearchTool } from "./web.ts";
import { skillTool } from "./skill.ts";
import { askUserTool, enterPlanModeTool, exitPlanModeTool } from "./ask.ts";
import { notebookEditTool } from "./notebook.ts";

export const builtinTools: HTool[] = [
  readTool,
  writeTool,
  editTool,
  bashTool,
  bashOutputTool,
  killShellTool,
  grepTool,
  globTool,
  lsTool,
  todoTool,
  taskTool,
  forkTool,
  pageInTool,
  webFetchTool,
  webSearchTool,
  skillTool,
  askUserTool,
  enterPlanModeTool,
  exitPlanModeTool,
  notebookEditTool,
];

export const CLAUDE_TOOL_NAMES: Record<string, string> = {
  read: "Read",
  write: "Write",
  edit: "Edit",
  bash: "Bash",
  bashoutput: "BashOutput",
  killshell: "KillShell",
  grep: "Grep",
  glob: "Glob",
  ls: "LS",
  todo: "TodoWrite",
  task: "Agent",
  skill: "Skill",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  askuserquestion: "AskUserQuestion",
  enterplanmode: "EnterPlanMode",
  exitplanmode: "ExitPlanMode",
  notebookedit: "NotebookEdit",
};
