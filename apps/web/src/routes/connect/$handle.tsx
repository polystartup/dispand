import { createFileRoute } from "@tanstack/react-router";
import { ConnectPage } from "./-consent.tsx";

export const Route = createFileRoute("/connect/$handle")({ component: Connect });

function Connect() {
  const { handle } = Route.useParams();
  return <ConnectPage key={handle} handle={handle} />;
}
