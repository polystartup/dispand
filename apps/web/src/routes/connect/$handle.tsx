import { createFileRoute } from "@tanstack/react-router";
import { ConnectPage } from "./-consent.tsx";
import { useHydratedMark } from "../../lib/hydrated-mark.ts";

export const Route = createFileRoute("/connect/$handle")({ component: Connect });

function Connect() {
  useHydratedMark();
  const { handle } = Route.useParams();
  return <ConnectPage key={handle} handle={handle} />;
}
