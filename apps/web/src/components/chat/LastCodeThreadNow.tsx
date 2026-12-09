import type { ComponentProps } from "react";
import { LastCodeCurrentWork, type LastCodeCurrentWorkProps } from "./LastCodeCurrentWork";
import { ThreadNow } from "./ThreadNow";

export function LastCodeThreadNow({
  attention,
  goal,
  ...work
}: ComponentProps<typeof ThreadNow> & LastCodeCurrentWorkProps) {
  const stopWork = work.work?.id.startsWith("run-stop:") ? work.work : null;
  return (
    <>
      <ThreadNow attention={attention} work={stopWork} goal={null} />
      <LastCodeCurrentWork {...work} work={stopWork === null ? work.work : null} />
      <ThreadNow attention={null} work={null} goal={goal} />
    </>
  );
}
