import { eligible, type Policy, type Speaker } from "./access.js";
export function countEligible(
  p: Policy,
  states: Iterable<{ channelId: string | null; speaker?: Speaker }>,
  room: string,
) {
  let count = 0;
  for (const s of states) if (s.channelId === room && eligible(p, s.speaker)) count++;
  return count;
}
