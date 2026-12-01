import { constants, copyFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CodexConfig } from "./config";

export function prepareHome(cfg: CodexConfig, data: string): string {
  const home = join(data, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (cfg.reuseExistingConfig) {
    const source = cfg.env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), ".codex");
    const config = resolve(tmpdir(), source, "config.toml");
    try {
      copyFileSync(config, join(home, "config.toml"), constants.COPYFILE_EXCL);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EEXIST") throw error;
    }
  }
  return home;
}
