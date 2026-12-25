import { createFileRoute } from "@tanstack/react-router";

import { RoadmapPage } from "../components/roadmap/RoadmapPage";

export const Route = createFileRoute("/_chat/roadmap")({
  component: RoadmapPage,
});
