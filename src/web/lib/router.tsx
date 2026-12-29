import { useCallback, useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

export type Route =
  | { name: "home" }
  | { name: "conversation"; id: string }
  | { name: "settings" }
  | { name: "bots" }
  | { name: "bot"; botName: string }
  | { name: "unknown"; path: string };

export function parseRoute(pathname: string): Route {
  const parts = pathname.split("/").filter((part) => part !== "");
  if (parts.length === 0) return { name: "home" };
  if (parts[0] === "c" && parts.length === 2) return { name: "conversation", id: parts[1]! };
  if (parts[0] === "settings" && parts.length === 1) return { name: "settings" };
  if (parts[0] === "bots" && parts.length === 1) return { name: "bots" };
  if (parts[0] === "bots" && parts.length === 2) return { name: "bot", botName: decodeURIComponent(parts[1]!) };
  return { name: "unknown", path: pathname };
}

export function conversationIdOf(route: Route): string | undefined {
  return route.name === "conversation" ? route.id : undefined;
}

export const paths = {
  home: "/",
  conversation: (id: string, jobId?: string) => `/c/${id}${jobId ? `#job-${jobId}` : ""}`,
  bots: "/bots",
  bot: (name: string) => `/bots/${encodeURIComponent(name)}`,
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  if (to === window.location.pathname + window.location.hash) return;
  if (options.replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  emit();
}

export function useLocation(): { pathname: string; hash: string } {
  const pathname = useSyncExternalStore(subscribe, () => window.location.pathname);
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return { pathname, hash };
}

export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const handle = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      onClick?.(event);
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate(href);
    },
    [href, onClick],
  );
  return <a href={href} onClick={handle} {...rest} />;
}
