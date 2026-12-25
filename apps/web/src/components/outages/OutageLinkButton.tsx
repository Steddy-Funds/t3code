import { ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";

export function OutageLinkButton({
  url,
  children,
}: {
  readonly url: string;
  readonly children: ReactNode;
}) {
  return (
    <Button size="xs" render={<a href={url} target="_blank" rel="noopener noreferrer" />}>
      {children}
      <ArrowUpRightIcon aria-hidden />
    </Button>
  );
}
