import { useState, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";

type StopButtonProps = Omit<ComponentProps<typeof Button>, "onClick"> & { label: string; onStop: () => Promise<boolean> };

export function StopButton({ label, onStop, ...props }: StopButtonProps) {
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    if (!(await onStop())) setStopping(false);
  };
  return (
    <Button type="button" variant="ghost" size="xs" className="text-muted-foreground" disabled={stopping} onClick={() => void stop()} {...props}>
      {stopping ? "止めています" : label}
    </Button>
  );
}
