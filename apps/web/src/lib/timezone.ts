import { knownTimezone } from "@dispand/domain/workflows/schedule";
import { useQuery } from "@tanstack/react-query";
import { orpc } from "./api.ts";

/** The browser's time zone when schedules accept it, else UTC. */
export function localTimezone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return knownTimezone(zone) ? zone : "UTC";
}

/** The time zone a new schedule starts in: the workspace's budget one, or the browser's until someone sets it. */
export function useScheduleTimezone(): string {
  const spending = useQuery(orpc.spending.workspace.queryOptions());
  return spending.data?.timeZoneSet ? spending.data.timeZone : localTimezone();
}
