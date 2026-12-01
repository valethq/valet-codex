import type { PluginContext } from "@valethq/sdk";

declare module "@valethq/sdk" {
  interface ValetScopes {
    "session-workspace": { directory(sessionId: string): string };
    "chauffeur-workspace": { directory(sessionId: string): string };
  }
}

/** Use the runner's cwd unless this session requires a verified checkout binding. */
export function sessionDirectory(
  ctx: Pick<PluginContext, "store" | "scopes">,
  sessionId: string,
  cwd: string,
): string {
  const session = ctx.store.sessions.get(sessionId);
  if (!session) return cwd;
  const project = ctx.store.projects.get(session.projectId);
  if (session.settings?.chauffeurWorktree === true) {
    if (!project) throw new Error("The isolated Runner's project is unavailable");
    return ctx.scopes.get("chauffeur-workspace").directory(session.id);
  }
  if (project?.settings?.sessionWorkspaces) {
    return ctx.scopes.get("session-workspace").directory(session.id);
  }
  return cwd;
}
