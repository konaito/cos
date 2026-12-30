import { withReason } from "../../shared/reason.ts";
import { Notice } from "../components/Notice.tsx";
import type { Resource } from "../lib/useResource.ts";

export function PageState({ resource, what }: { resource: Resource<unknown>; what: string }) {
  if (resource.error) return <Notice tone="error" role="alert" title={withReason(`${what}を読み込めませんでした`, resource.error)} />;
  return <p className="text-muted-foreground text-sm">{what}を読み込んでいます</p>;
}
