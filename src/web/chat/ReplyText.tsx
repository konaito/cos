import { type ComponentProps, createContext, useContext, useMemo, useState } from "react";
import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { BotSummary } from "../../shared/protocol.ts";
import { botRoles } from "../lib/botRoles.ts";
import { remarkBotNames } from "../lib/remarkBotNames.ts";
import { SHELL_LANGUAGES } from "../../shared/shellblocks.ts";
import { ShellBlock } from "./ShellBlock.tsx";

const BotRolesContext = createContext<ReadonlyMap<string, string>>(new Map());
export const BotRolesProvider = BotRolesContext.Provider;

// bot の一覧は読み直すたびに別の配列になる。名前と役割が同じ間は同じ値を返して、返事を描き直さない。
export function useBotRoles(bots: BotSummary[] | undefined): ReadonlyMap<string, string> {
  const key = JSON.stringify(botRoles(bots ?? []));
  return useMemo(() => new Map(JSON.parse(key) as [string, string][]), [key]);
}

function BotName({ name }: { name: string }) {
  const role = useContext(BotRolesContext).get(name);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      {/* ホバーの無い画面では、押して出す。行の途中で折り返せるように、button ではなく span にする */}
      <TooltipTrigger
        render={<span />}
        role="button"
        tabIndex={0}
        closeOnClick={false}
        onClick={() => setOpen(true)}
        data-part="bot-name"
        data-bot={name}
        aria-description={role}
        className="focus-visible:ring-ring/50 cursor-help rounded-sm text-violet-600 outline-none focus-visible:ring-2 dark:text-violet-400"
      >
        {name}
      </TooltipTrigger>
      <TooltipContent data-part="bot-role">{role}</TooltipContent>
    </Tooltip>
  );
}

function Span({ "data-bot": name, ...props }: ComponentProps<"span"> & { "data-bot"?: string }) {
  return name === undefined ? <span {...props} /> : <BotName name={name} />;
}

const COMPONENTS = { span: Span };
const noHeader = () => null;
const SHELL_BLOCKS = Object.fromEntries(SHELL_LANGUAGES.map((language) => [language, { CodeHeader: noHeader, SyntaxHighlighter: ShellBlock }]));

// CoS の返事の本文。bot の名前に色を付け、役割を出せるようにする。
export function ReplyText() {
  const roles = useContext(BotRolesContext);
  const plugins = useMemo(() => [remarkBotNames([...roles.keys()])], [roles]);
  return <MarkdownText components={COMPONENTS} componentsByLanguage={SHELL_BLOCKS} remarkPlugins={plugins} />;
}
