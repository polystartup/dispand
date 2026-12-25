import { useEffect } from "react";

/** The tab's title and the history entry's while the page is shown: its heading, once there is one. */
export function usePageTitle(heading: string | undefined) {
  useEffect(() => {
    if (!heading || heading === "Dispand") return;
    document.title = `${heading} · Dispand`;
    return () => void (document.title = "Dispand");
  }, [heading]);
}
