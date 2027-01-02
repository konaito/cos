import { createContext } from "react";

// runId の返事にだけ、やり直しのボタンを出す。
export type RetryValue = { runId?: string; pending: boolean; disabled: boolean; retry: () => void };

export const RetryContext = createContext<RetryValue>({ pending: false, disabled: true, retry: () => {} });
