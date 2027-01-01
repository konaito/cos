import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { Permit } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";
import { api } from "../lib/api.ts";
import { reasonText } from "../lib/format.ts";
import { useResource } from "../lib/useResource.ts";

const PERMITS_MS = 3000;

export function PermitCard({ permit, onDecide }: { permit: Permit; onDecide: (allow: boolean) => void }) {
  return (
    <Notice tone="error" role="alert" data-part="permit" title={`許可待ち: ${permit.bot} の${permit.kind}`}>
      <pre className="mt-1 max-h-32 overflow-auto text-xs break-all whitespace-pre-wrap">{permit.command}</pre>
      <p className="mt-1 text-xs break-all">場所: {permit.cwd}</p>
      <div className="mt-2 flex gap-2">
        <Button type="button" variant="outline" size="sm" className="font-semibold" data-testid="permit-allow" onClick={() => onDecide(true)}>
          1回だけ許可
        </Button>
        <Button type="button" variant="outline" size="sm" data-testid="permit-deny" onClick={() => onDecide(false)}>
          許可しない
        </Button>
      </div>
    </Notice>
  );
}

export function PermitNotice() {
  const permits = useResource(api.permits, PERMITS_MS, { whileHidden: true, oneAtATime: true });
  const [problem, setProblem] = useState<string>();
  const decide = (id: string, allow: boolean) => {
    setProblem(undefined);
    api.decidePermit(id, allow).then(permits.refresh, (reason) => setProblem(reasonText(reason)));
  };
  if (!permits.data?.length) return null;
  return (
    <div className="flex max-h-[50dvh] flex-col gap-2 overflow-y-auto px-4 pt-3">
      {problem && <Notice tone="error" role="alert" title={problem} />}
      {permits.data.map((permit) => (
        <PermitCard key={permit.id} permit={permit} onDecide={(allow) => decide(permit.id, allow)} />
      ))}
    </div>
  );
}
