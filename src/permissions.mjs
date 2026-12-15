import { z } from "zod";

export const toolName = z.enum([
  "remote_list", "remote_read", "remote_find",
  "browser_open", "browser_snapshot", "browser_screenshot", "browser_scroll",
  "browser_click", "browser_fill", "browser_close",
  "window_snapshot", "window_fill", "window_invoke",
  "vm_start", "vm_stop",
  "computer_screenshot", "computer_move", "computer_click", "computer_scroll",
  "computer_drag", "computer_type", "computer_key",
  "opencode_open", "opencode_send", "opencode_status", "opencode_interrupt", "opencode_changes",
]);
const effect = z.enum(["allow", "ask", "deny"]);
const rule = z.strictObject({
  tool: toolName, effect,
  path: z.string().max(1024).refine(p => !p || p.split("/").every(part =>
    !!part && !/^[.]|[. ]$|[\\:*?"<>|\x00-\x1f~]/.test(part))).optional(),
  id: z.string().regex(/^[A-Za-z0-9_.-]{1,96}$/).optional(),
}).refine(r => (r.path === undefined || ["remote_list", "remote_read"].includes(r.tool)) &&
  (r.id === undefined || ["window_fill", "window_invoke", "browser_click", "browser_fill"].includes(r.tool)));

export const permissions = z.strictObject({
  enabledTools: z.array(toolName).max(toolName.options.length).refine(a => new Set(a).size === a.length).optional(),
  default: effect.default("deny"),
  rules: z.array(rule).max(256).default([]),
});

export function decision(policy, name, args) {
  if (!policy) return "allow";
  if (policy.enabledTools && !policy.enabledTools.includes(name)) return "deny";
  let result;
  for (const rule of policy.rules) {
    if (rule.tool !== name || (rule.id !== undefined && rule.id !== args.id)) continue;
    if (rule.path !== undefined) {
      // Allow only the spelling the owner granted. Fold case for Windows restrictions.
      const fold = process.platform === "win32" && rule.effect !== "allow";
      const path = fold ? (args.path ?? "").toUpperCase() : args.path ?? "";
      const scope = fold ? rule.path.toUpperCase() : rule.path;
      if (path !== scope && !path.startsWith(scope + "/")) continue;
    }
    if (rule.effect === "deny") return "deny";
    if (!result || rule.effect === "ask") result = rule.effect;
  }
  return result ?? policy.default;
}
