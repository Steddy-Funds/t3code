import * as Layer from "effect/Layer";

import * as ThreadArtifacts from "../persistence/ThreadArtifacts.ts";
import * as ArtifactFolder from "./ArtifactFolder.ts";
import * as CloudflareArtifacts from "./CloudflareArtifacts.ts";

/** What the writer and the agent tools share: the stored records, their folders, and Cloudflare. */
export const layer = Layer.mergeAll(
  ThreadArtifacts.layer,
  ArtifactFolder.layer,
  CloudflareArtifacts.layer,
);
