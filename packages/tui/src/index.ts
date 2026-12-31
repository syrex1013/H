import { HarnessContext, loadConfig } from "@h/core";
import { runTuiApp } from "./app.ts";

const cwd = process.cwd();
const config = loadConfig(cwd);
const ctx = new HarnessContext({ config, cwd, dataDir: process.env.H_DATA_DIR ?? `${process.env.HOME}/.h`, interactive: true });
await runTuiApp(ctx);
