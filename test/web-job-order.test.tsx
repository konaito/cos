import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { EventBody, RunStatus, StreamEvent } from "../src/shared/protocol.ts";
import { JobList } from "../src/web/chat/JobList.tsx";
import { childJobs, runningFirst, runningJobStepsFirst, type Step } from "../src/web/model/jobs.ts";
import { rootJobs } from "../src/web/model/queries.ts";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";

const started = (jobId: string, parentJobId?: string): EventBody => ({ kind: "job_started", jobId, botId: "worker", description: jobId, prompt: "依頼", parentJobId, detached: true });
const finished = (jobId: string, status: RunStatus = "done"): EventBody => ({ kind: "job_finished", jobId, botId: "worker", status, reply: "", durationMs: 1 });
const resumed = (jobId: string): EventBody => ({ kind: "job_resumed", jobId });
const text = (jobId: string, body: string): EventBody => ({ kind: "text", jobId, text: body });
const message = (jobId: string, body: string): EventBody => ({ kind: "job_message", jobId, text: body });

const tool = (jobId: string, id: string): EventBody => ({ kind: "tool_call", jobId, id, name: "Read", input: {} });

function jobsFrom(bodies: EventBody[]) {
  const events = bodies.map((body, index) => ({ ...body, seq: index + 1, at: new Date(Date.UTC(2026, 11, 27, 0, 0, index)).toISOString() }) as StreamEvent);
  return rootJobs(applyEvents(EMPTY_TIMELINE, events));
}

const rendered = (bodies: EventBody[], reveal?: string) => renderToStaticMarkup(<JobList jobs={jobsFrom(bodies)} focusedJobId={reveal} />);

const cards = (markup: string) => [...markup.matchAll(/data-job-id="([^"]+)"/g)].map((match) => match[1]);

describe("アクティビティのカードの順", () => {
  const three = [started("a"), started("b"), started("c")];

  test("全部動いていれば、新しく立てた順", () => {
    expect(cards(rendered(three))).toEqual(["c", "b", "a"]);
  });

  test("動いているものは、後から立てて終わったものより上", () => {
    expect(cards(rendered([...three, finished("c"), finished("b", "error")]))).toEqual(["a", "c", "b"]);
  });

  test.each<RunStatus>(["done", "error", "usage_limit", "timeout", "max_turns", "aborted"])("%s で終わると下へ移る", (status) => {
    expect(cards(rendered([...three, finished("c", status)]))).toEqual(["b", "a", "c"]);
  });

  test("終わった側の順は、終わった順ではなく立てた順", () => {
    expect(cards(rendered([...three, finished("a"), finished("c"), finished("b")]))).toEqual(["c", "b", "a"]);
  });

  test("追加の指示で動き出すと上へ戻り、動いている側の順は立てた順のまま", () => {
    const done = [...three, finished("a"), finished("b"), finished("c")];
    expect(cards(rendered([...done, resumed("a")]))).toEqual(["a", "c", "b"]);
    expect(cards(rendered([...done, resumed("a"), resumed("b")]))).toEqual(["b", "a", "c"]);
  });

  test("文や追加の指示が届いても順は変わらない", () => {
    const mixed = [...three, finished("c")];
    expect(cards(rendered([...mixed, text("a", "途中"), message("b", "指示"), text("a", "続き")]))).toEqual(["b", "a", "c"]);
  });
});

describe("マネージャーのカードの中の順", () => {
  const family = [started("m"), started("w1", "m"), started("w2", "m"), started("w3", "m")];

  test("動いているものが上で、同じ群の中は立てた順", () => {
    expect(cards(rendered([...family, finished("w1")], "w1"))).toEqual(["m", "w2", "w3", "w1"]);
  });

  test("追加の指示で動き出すと、動いている側へ戻る", () => {
    const done = [...family, finished("w1"), finished("w2"), finished("w3")];
    expect(cards(rendered([...done, resumed("w3")], "w1"))).toEqual(["m", "w3", "w1", "w2"]);
  });

  test("閉じたマネージャーのカードには、動いているワーカーだけが立てた順で出る", () => {
    expect(cards(rendered([...family, finished("w1")]))).toEqual(["m", "w2", "w3"]);
  });

  test("文と追加の指示の行は動かず、仕事の行の位置にカードだけを入れ替える", () => {
    const markup = rendered(
      [
        started("m"),
        text("m", "最初の文"),
        started("w1", "m"),
        text("m", "次の文"),
        started("w2", "m"),
        message("m", "間の指示"),
        started("w3", "m"),
        finished("w1"),
        text("m", "最後の文"),
      ],
      "w1",
    );
    const marks = [...markup.matchAll(/data-job-id="(w\d)"|(最初の文|次の文|間の指示|最後の文)/g)].map((match) => match[1] ?? match[2]);
    expect(marks).toEqual(["最初の文", "w2", "次の文", "w3", "間の指示", "w1", "最後の文"]);
  });
});

// 操作の行はサーバーでは描けないので、並べる関数を直接確かめる。
describe("操作が混ざるときの並べ方", () => {
  const label = (step: Step) => (step.kind === "job" ? step.job.jobId : step.kind === "tool" ? step.id : step.text);

  test("操作が届いても、ルートの順は変わらない", () => {
    const jobs = jobsFrom([started("a"), started("b"), started("c"), finished("c"), tool("b", "t1"), tool("a", "t2")]);
    expect(runningFirst(jobs.toReversed(), (job) => job.status).map((job) => job.jobId)).toEqual(["b", "a", "c"]);
  });

  test("操作の行は動かない", () => {
    const [manager] = jobsFrom([started("m"), tool("m", "t1"), started("w1", "m"), tool("m", "t2"), started("w2", "m"), finished("w1"), tool("m", "t3")]);
    expect(runningJobStepsFirst(manager!.steps).map(label)).toEqual(["t1", "w2", "t2", "w1", "t3"]);
    expect(childJobs(manager!).map((job) => job.jobId)).toEqual(["w1", "w2"]);
  });
});
