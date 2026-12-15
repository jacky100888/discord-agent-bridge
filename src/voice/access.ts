import type { Config } from "../config.js";
export type Policy = Pick<Config, "allowAllUsers" | "allowedUsers" | "allowedRoles">;
export interface Speaker {
  id: string;
  bot: boolean;
  roles: string[];
  name: string;
}
export function eligible(p: Policy, s: Speaker | undefined): s is Speaker {
  return (
    !!s &&
    !s.bot &&
    (p.allowAllUsers ||
      p.allowedUsers.includes(s.id) ||
      s.roles.some((role) => p.allowedRoles.includes(role)))
  );
}
