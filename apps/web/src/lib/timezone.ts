import { knownTimezone } from "@dispand/domain/workflows/schedule";
import { useQuery } from "@tanstack/react-query";
import { orpc } from "./api.ts";

/** The browser's time zone when schedules accept it, else UTC. */
export function localTimezone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return knownTimezone(zone) ? zone : "UTC";
}

/** The zones to choose from, `current` and the browser's included: the browser's list lacks UTC and a zone's other names. */
export const timezones = (current: string): string[] => [...new Set([current, localTimezone(), "UTC", ...Intl.supportedValuesOf("timeZone")])].toSorted();

/** The time zone a new schedule starts in: the workspace's budget one, or the browser's until someone sets it. Undefined until that is known. */
export function useScheduleTimezone(): string | undefined {
  const spending = useQuery(orpc.spending.workspace.queryOptions());
  if (spending.isPending) return undefined;
  return spending.data?.timeZoneSet ? spending.data.timeZone : localTimezone();
}
