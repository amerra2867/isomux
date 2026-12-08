// Task 0387b8de: an OpenCode agent that the office seeded on a free model
// (AgentInfo.officeFreeModel) moves to another free model when the provider
// refuses its model, and the refused message is sent again once. An agent
// whose model a member chose keeps today's error. The search itself (the
// owner's free models and a check of each) is the office's: here a test
// replacer stands in for it, so a test can hold it open. The office's own
// search, end to end: receptionist.test.ts.

import { afterEach, describe, expect, it } from "bun:test";
import { FakeBackend } from "./fake-backend.ts";
import { OfficeState } from "../../shared/office-state.ts";
import {
  DEFAULT_AGENT_CAPABILITIES,
  LOBBY_ROOM,
  type BackendModelWire,
  type RoomWire,
} from "../../shared/types.ts";
import { createAgentManager } from "../agent-manager.ts";
import type { NormalizedEvent } from "../backends/types.ts";
import { STATE_ROOT } from "../config.ts";

const ROOM: RoomWire = {
  id: "room-free-switch",
  name: "room-free-switch",
  prompt: null,
  canCloseWhenEmpty: true,
};
const SEEDED = "opencode/seeded-free";
const NEXT = "opencode/next-free";
const MEMBER_PICK = "opencode/member-pick";
const MANAGER = "user-free-switch";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred: () => boolean, label: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return;
    if (Date.now() > deadline) throw new Error(`waitUntil timed out: ${label}`);
    await sleep(5);
  }
}

const fakes: FakeBackend[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0))
    for (const session of fake.sessions) session.close();
});

interface Deferred {
  promise: Promise<string | null>;
  resolve: (model: string | null) => void;
}
function deferred(): Deferred {
  let resolve!: (model: string | null) => void;
  const promise = new Promise<string | null>((r) => (resolve = r));
  return { promise, resolve };
}

async function harness() {
  const backend = {
    // A turn on one of these models ends as the OpenCode transport ends a
    // provider's "Model is unavailable".
    refused: new Set<string>([SEEDED]),
    // Without the flag: a refusal that another model does not fix (a free
    // usage limit).
    flagged: true,
    // A provider 400 about the request shape (invalidRequest, not payload).
    invalid: new Set<string>(),
    // A provider 400 about the payload size: compacted, never switched.
    payload: new Set<string>(),
    // The models compacted through BackendSession.compact(), in order.
    compacts: [] as string[],
    // What the refused turn emitted before its end.
    before: [] as NormalizedEvent[],
  };
  const fake = new FakeBackend({
    storedSessionState: "durable",
    capabilities: { ...DEFAULT_AGENT_CAPABILITIES, topicGen: false },
    session: {
      onCompact: (session) => {
        const model = session.opts.modelFamily;
        backend.compacts.push(model as string);
        // The runtime's compaction shrinks the context: the same model then
        // serves the resent turn.
        backend.payload.delete(model as string);
      },
      onSend: (_text, _attachments, session) => {
        const model = session.opts.modelFamily as string;
        if (backend.payload.has(model)) {
          session.pushAll([
            ...backend.before,
            {
              kind: "turn_completed",
              status: "failed",
              error: 'The provider `opencode` refused the request: "Invalid request parameters"',
              pickModel: true,
              invalidRequest: true,
              invalidRequestPayload: true,
            },
          ]);
          return;
        }
        if (backend.invalid.has(model)) {
          session.pushAll([
            ...backend.before,
            {
              kind: "turn_completed",
              status: "failed",
              error:
                'The provider `opencode` refused the request: "Error validating JSON Schema: None is not of type \'number\'"',
              pickModel: true,
              invalidRequest: true,
            },
          ]);
          return;
        }
        if (!backend.refused.has(model)) {
          session.completeTurn({ text: "answered" });
          return;
        }
        session.pushAll([
          ...backend.before,
          {
            kind: "turn_completed",
            status: "failed",
            error: "The provider `opencode` refused the request.",
            ...(backend.flagged
              ? { pickModel: true as const, modelUnavailable: true as const }
              : {}),
          },
        ]);
      },
    },
  });
  fakes.push(fake);
  const mgr = createAgentManager({
    resolveBackend: () => fake,
    officeState: new OfficeState({ rooms: [LOBBY_ROOM, ROOM] }),
    initialRooms: [],
    eventSink: () => {},
  });
  mgr.configureAgentTurnDeps();
  // The office's search. `answer` decides each call: a model, null, a throw,
  // or a deferred the test settles.
  const search = {
    calls: [] as Array<{ agentId: string; refused: string }>,
    answer: (): Promise<string | null> => Promise.resolve(NEXT),
  };
  mgr.setRefusedFreeModelReplacer((agent, refusedModel) => {
    search.calls.push({ agentId: agent.id, refused: refusedModel });
    return search.answer();
  });
  // Discovery, as the office registers it (listOpenCodeModelsForAgent). The
  // paid fallback picks from here; the free branch never asks. A discovery
  // that throws is the same as an empty list for the picker.
  const lister = { calls: 0, models: [] as BackendModelWire[] };
  mgr.setOpenCodeModelLister(async () => {
    lister.calls++;
    return lister.models;
  });

  let desk = 0;
  const spawn = async (opts: {
    seeded: boolean;
    model?: string;
  }): Promise<string> => {
    const info = await mgr.spawn(
      `Agent ${desk}`,
      STATE_ROOT,
      "default",
      desk++,
      undefined,
      ROOM.id,
      undefined,
      opts.model ?? SEEDED,
      undefined,
      undefined,
      "opencode",
      undefined,
      MANAGER,
    );
    expect(info, "the agent spawned").not.toBeNull();
    if (opts.seeded) mgr.setOfficeFreeModel(info!.id, SEEDED);
    return info!.id;
  };
  // What reached the backend for this agent, with the model it ran on.
  const sends = (agentId: string) =>
    fake.sessions
      .filter((s) => s.opts.agentId === agentId)
      .flatMap((s) =>
        s.sent.map((m) => ({ model: s.opts.modelFamily, text: m.text })),
      );
  const logs = (agentId: string, kind: string) =>
    mgr.getAgentLogs(agentId).filter((e) => e.kind === kind);
  // The one line that says the agent moved from `from` to `to`.
  const switchLines = (agentId: string, from = SEEDED, to = NEXT) =>
    logs(agentId, "system").filter(
      (e) => e.content.includes(from) && e.content.includes(to),
    );
  // The one paid-lane line: both models named, nothing silent.
  const paidLines = (agentId: string) =>
    logs(agentId, "system").filter((e) =>
      e.content.includes("provider refused shape"),
    );
  // The one compaction line.
  const compactLines = (agentId: string) =>
    logs(agentId, "system").filter((e) =>
      e.content.includes("refused the request as too large"),
    );
  const done = (agentId: string) => {
    const state = mgr.getAgent(agentId)?.state;
    return state === "waiting_for_response" || state === "error";
  };
  return { mgr, fake, backend, search, lister, spawn, sends, logs, switchLines, paidLines, compactLines, done };
}

describe("an agent the office seeded on a free model", () => {
  it("moves to the free model the search finds and sends the refused message again, once", async () => {
    const h = await harness();
    const id = await h.spawn({ seeded: true });
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBe(SEEDED);
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.sends(id).length === 2 && h.done(id), "resent");
    expect(h.search.calls).toEqual([{ agentId: id, refused: SEEDED }]);
    expect(h.sends(id).map((m) => m.model)).toEqual([SEEDED, NEXT]);
    // The same text, sender and all.
    expect(h.sends(id)[1].text).toBe(h.sends(id)[0].text);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(NEXT);
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBe(NEXT);
    expect(h.switchLines(id)).toHaveLength(1);
    expect(h.logs(id, "user_message")).toHaveLength(1);
    expect(h.logs(id, "error")).toEqual([]);
    expect(h.logs(id, "text").map((e) => e.content)).toEqual(["answered"]);
    expect(h.mgr.getAgent(id)?.state).toBe("waiting_for_response");
  });

  it("shows today's error and moves no further when the message is refused again on the new model", async () => {
    const h = await harness();
    h.backend.refused.add(NEXT);
    const id = await h.spawn({ seeded: true });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.logs(id, "error").length > 0, "error line");
    await sleep(50);
    expect(h.search.calls).toHaveLength(1);
    expect(h.sends(id).map((m) => m.model)).toEqual([SEEDED, NEXT]);
    expect(h.logs(id, "error")).toHaveLength(1);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(NEXT);
    expect(h.mgr.getAgent(id)?.state).toBe("error");
  });

  for (const outcome of ["null", "throw"] as const) {
    it(`keeps its model and shows today's error when the search ${outcome === "null" ? "finds no model" : "fails"}`, async () => {
      const h = await harness();
      h.search.answer = () =>
        outcome === "null"
          ? Promise.resolve(null)
          : Promise.reject(new Error("discovery failed"));
      const id = await h.spawn({ seeded: true });
      await h.mgr.sendMessage(id, "alpha message", "tester");
      await waitUntil(() => h.logs(id, "error").length > 0, "error line");
      await sleep(50);
      expect(h.search.calls).toHaveLength(1);
      expect(h.logs(id, "error")).toHaveLength(1);
      expect(h.sends(id)).toHaveLength(1);
      expect(h.mgr.getAgent(id)?.modelFamily).toBe(SEEDED);
      expect(h.mgr.getAgent(id)?.officeFreeModel).toBe(SEEDED);
      expect(h.switchLines(id)).toEqual([]);
      expect(h.mgr.getAgent(id)?.state).toBe("error");
    });
  }

  it("does not search for a refusal that another model does not fix", async () => {
    const h = await harness();
    h.backend.flagged = false;
    const id = await h.spawn({ seeded: true });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.logs(id, "error").length > 0, "error line");
    expect(h.search.calls).toEqual([]);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(SEEDED);
    expect(h.mgr.getAgent(id)?.state).toBe("error");
  });

  // A resend would run the turn's tools a second time.
  for (const kind of ["tool_call", "assistant_text"] as const) {
    it(`moves but does not send again a turn that emitted ${kind === "tool_call" ? "a tool call" : "text"} before the refusal`, async () => {
      const h = await harness();
      h.backend.before =
        kind === "tool_call"
          ? [
              {
                kind: "tool_call",
                toolUseId: "tool-1",
                name: "bash",
                input: { command: "echo side effect" },
              },
            ]
          : [{ kind: "assistant_text", text: "Working on it." }];
      const id = await h.spawn({ seeded: true });
      await h.mgr.sendMessage(id, "alpha message", "tester");
      await waitUntil(
        () => h.mgr.getAgent(id)?.modelFamily === NEXT && h.done(id),
        "moved",
      );
      await sleep(50);
      expect(h.sends(id).map((m) => m.model)).toEqual([SEEDED]);
      expect(h.mgr.getAgent(id)?.officeFreeModel).toBe(NEXT);
      expect(h.switchLines(id)).toHaveLength(1);
      expect(h.logs(id, "error")).toHaveLength(1);
    });
  }

  it("is busy while the search runs, and a message sent then arrives after the one sent again", async () => {
    const h = await harness();
    const held = deferred();
    h.search.answer = () => held.promise;
    const id = await h.spawn({ seeded: true });
    void h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.search.calls.length === 1, "search started");
    expect(h.mgr.getAgent(id)?.state).toBe("thinking");
    expect(h.logs(id, "error")).toEqual([]);
    void h.mgr.sendMessage(id, "bravo message", "tester");
    await sleep(50);
    expect(h.sends(id)).toHaveLength(1);
    held.resolve(NEXT);
    await waitUntil(() => h.sends(id).length === 3 && h.done(id), "both sent");
    const sent = h.sends(id);
    expect(sent.map((m) => m.model)).toEqual([SEEDED, NEXT, NEXT]);
    expect(sent[1].text).toBe(sent[0].text);
    expect(sent[2].text).toContain("bravo message");
    expect(sent[2].text).not.toContain("alpha message");
    expect(h.logs(id, "user_message")).toHaveLength(2);
  });

  it("ends the search on Stop: no move and no resend", async () => {
    const h = await harness();
    const held = deferred();
    h.search.answer = () => held.promise;
    const id = await h.spawn({ seeded: true });
    void h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.search.calls.length === 1, "search started");
    expect(await h.mgr.abort(id)).toEqual({ ok: true });
    await waitUntil(() => h.mgr.getAgent(id)?.state !== "thinking", "stopped");
    held.resolve(NEXT);
    await sleep(50);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(SEEDED);
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBe(SEEDED);
    expect(h.sends(id)).toHaveLength(1);
    expect(h.switchLines(id)).toEqual([]);
    expect(h.mgr.getAgent(id)?.state).toBe("waiting_for_response");
  });

  it("keeps a model the member picks during the search", async () => {
    const h = await harness();
    const held = deferred();
    h.search.answer = () => held.promise;
    const id = await h.spawn({ seeded: true });
    void h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.search.calls.length === 1, "search started");
    await h.mgr.editAgent(id, { modelFamily: MEMBER_PICK });
    held.resolve(NEXT);
    await sleep(50);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(MEMBER_PICK);
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBeUndefined();
    expect(h.sends(id).filter((m) => m.model === NEXT)).toEqual([]);
    expect(h.switchLines(id)).toEqual([]);
  });

  it("drops the search of an agent that is killed during it", async () => {
    const h = await harness();
    const held = deferred();
    h.search.answer = () => held.promise;
    const id = await h.spawn({ seeded: true });
    void h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.search.calls.length === 1, "search started");
    await h.mgr.kill(id);
    held.resolve(NEXT);
    await sleep(50);
    expect(h.mgr.getAgent(id)).toBeUndefined();
    expect(h.sends(id).filter((m) => m.model === NEXT)).toEqual([]);
  });

  it("runs one search for two agents refused on the same model, and moves both", async () => {
    const h = await harness();
    const held = deferred();
    h.search.answer = () => held.promise;
    const first = await h.spawn({ seeded: true });
    const second = await h.spawn({ seeded: true });
    void h.mgr.sendMessage(first, "alpha message", "tester");
    await waitUntil(() => h.search.calls.length === 1, "search started");
    void h.mgr.sendMessage(second, "alpha message", "tester");
    await waitUntil(() => h.sends(second).length === 1, "second refused");
    await sleep(50);
    held.resolve(NEXT);
    await waitUntil(
      () =>
        h.sends(first).length === 2 &&
        h.sends(second).length === 2 &&
        h.done(first) &&
        h.done(second),
      "both resent",
    );
    expect(h.search.calls).toHaveLength(1);
    for (const id of [first, second]) {
      expect(h.mgr.getAgent(id)?.modelFamily).toBe(NEXT);
      expect(h.mgr.getAgent(id)?.officeFreeModel).toBe(NEXT);
      expect(h.sends(id).map((m) => m.model)).toEqual([SEEDED, NEXT]);
      expect(h.logs(id, "error")).toEqual([]);
    }
  });
});

describe("an agent whose model a member chose", () => {
  it("is never moved: an agent the office did not seed keeps today's error", async () => {
    const h = await harness();
    const id = await h.spawn({ seeded: false });
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBeUndefined();
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.logs(id, "error").length > 0, "error line");
    expect(h.search.calls).toEqual([]);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(SEEDED);
    expect(h.sends(id)).toHaveLength(1);
  });

  it("is the member's after any model change, even back to the seeded model; other edits keep the mark", async () => {
    const h = await harness();
    const id = await h.spawn({ seeded: true });
    await h.mgr.editAgent(id, { name: "Renamed" });
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBe(SEEDED);
    await h.mgr.editAgent(id, { modelFamily: MEMBER_PICK });
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBeUndefined();
    await h.mgr.editAgent(id, { modelFamily: SEEDED });
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBeUndefined();
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.logs(id, "error").length > 0, "error line");
    expect(h.search.calls).toEqual([]);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(SEEDED);
  });

  it("is the member's after an engine switch, also when the agent comes back to OpenCode on the seeded model", async () => {
    const h = await harness();
    const id = await h.spawn({ seeded: true });
    await h.mgr.editAgent(id, { agentType: "claude" });
    expect(h.mgr.getAgent(id)?.agentType).toBe("claude");
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBeUndefined();
    await h.mgr.editAgent(id, { agentType: "opencode", modelFamily: SEEDED });
    expect(h.mgr.getAgent(id)?.agentType).toBe("opencode");
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(SEEDED);
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBeUndefined();
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.logs(id, "error").length > 0, "error line");
    expect(h.search.calls).toEqual([]);
  });
});

// Paid-lane recovery (task 2026-12-08): a provider 400 on the request shape
// moves a paid model once, to a same-provider sibling of the same or a cheaper
// family, never back; a payload-size 400 is compacted instead of moved.
const PAID = "opencode-go/deepseek-v4.1-flash";
const SIBLING = "opencode-go/deepseek-v4.1";
const CHEAPER = "opencode-go/mimo-v2.6";
const DEARER = "opencode-go/claude-sonnet-4-5";
const OTHER_PROVIDER = "openrouter/deepseek-v4.1";
const model = (id: string, extra: Partial<BackendModelWire> = {}) => ({
  id,
  label: id,
  supportedEfforts: [],
  ...extra,
});

describe("an agent on a paid model", () => {
  it("moves once to its sibling, names both models, and sends the message again", async () => {
    const h = await harness();
    h.backend.invalid.add(PAID);
    h.lister.models = [
      model(PAID),
      model(DEARER),
      model(SIBLING),
      model(OTHER_PROVIDER),
    ];
    const id = await h.spawn({ seeded: false, model: PAID });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.sends(id).length === 2 && h.done(id), "resent");
    expect(h.lister.calls).toBe(1);
    expect(h.sends(id).map((m) => m.model)).toEqual([PAID, SIBLING]);
    expect(h.sends(id)[1].text).toBe(h.sends(id)[0].text);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(SIBLING);
    expect(h.mgr.getAgent(id)?.officeFreeModel).toBeUndefined();
    expect(h.paidLines(id)).toHaveLength(1);
    const line = h.paidLines(id)[0].content;
    expect(line).toContain(PAID);
    expect(line).toContain(SIBLING);
    expect(h.logs(id, "error")).toEqual([]);
    expect(h.mgr.getAgent(id)?.state).toBe("waiting_for_response");
  });

  it("does not move up in price: with only a dearer family available it keeps today's error", async () => {
    const h = await harness();
    h.backend.invalid.add(PAID);
    h.lister.models = [model(PAID), model(DEARER)];
    const id = await h.spawn({ seeded: false, model: PAID });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.logs(id, "error").length > 0, "error line");
    await sleep(50);
    expect(h.sends(id).map((m) => m.model)).toEqual([PAID]);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(PAID);
    expect(h.paidLines(id)).toEqual([]);
    expect(h.mgr.getAgent(id)?.state).toBe("error");
  });

  it("never moves back to a model that already refused it", async () => {
    const h = await harness();
    h.backend.invalid.add(PAID);
    h.lister.models = [model(PAID), model(SIBLING), model(CHEAPER)];
    const id = await h.spawn({ seeded: false, model: PAID });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(
      () => h.mgr.getAgent(id)?.modelFamily === SIBLING && h.done(id),
      "moved to the sibling",
    );
    expect(h.sends(id).map((m) => m.model)).toEqual([PAID, SIBLING]);
    // The next turn refuses the sibling too. The sibling's family is dearer
    // than mimo, but the pair already left is out, so the walk goes forward.
    h.backend.invalid.add(SIBLING);
    await h.mgr.sendMessage(id, "bravo message", "tester");
    await waitUntil(
      () => h.mgr.getAgent(id)?.modelFamily === CHEAPER && h.done(id),
      "moved forward",
    );
    expect(h.sends(id).map((m) => m.model)).toEqual([
      PAID,
      SIBLING,
      SIBLING,
      CHEAPER,
    ]);
    expect(h.paidLines(id)).toHaveLength(2);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(CHEAPER);
  });

  it("moves but does not resend a paid turn that already ran a tool", async () => {
    const h = await harness();
    h.backend.invalid.add(PAID);
    h.backend.before = [
      {
        kind: "tool_call",
        toolUseId: "tool-1",
        name: "bash",
        input: { command: "echo side effect" },
      },
    ];
    h.lister.models = [model(PAID), model(SIBLING)];
    const id = await h.spawn({ seeded: false, model: PAID });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(
      () => h.mgr.getAgent(id)?.modelFamily === SIBLING && h.done(id),
      "moved",
    );
    await sleep(50);
    expect(h.sends(id).map((m) => m.model)).toEqual([PAID]);
    expect(h.paidLines(id)).toHaveLength(1);
    expect(h.logs(id, "error")).toHaveLength(1);
  });

  it("never moves a free model onto a paid one", async () => {
    const h = await harness();
    const FREE = "opencode-go/mimo-v2.6-free";
    h.backend.invalid.add(FREE);
    h.lister.models = [model(FREE, { isFree: true }), model(SIBLING)];
    const id = await h.spawn({ seeded: false, model: FREE });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.logs(id, "error").length > 0, "error line");
    await sleep(50);
    expect(h.sends(id).map((m) => m.model)).toEqual([FREE]);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(FREE);
    expect(h.paidLines(id)).toEqual([]);
  });

  it("compacts a payload-size 400 instead of switching, then sends the message again", async () => {
    const h = await harness();
    h.backend.payload.add(PAID);
    // A switch would be available; the payload class must not take it.
    h.lister.models = [model(PAID), model(SIBLING)];
    const id = await h.spawn({ seeded: false, model: PAID });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.sends(id).length === 2 && h.done(id), "resent");
    expect(h.backend.compacts).toEqual([PAID]);
    expect(h.lister.calls).toBe(0);
    expect(h.sends(id).map((m) => m.model)).toEqual([PAID, PAID]);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(PAID);
    expect(h.compactLines(id)).toHaveLength(1);
    expect(h.paidLines(id)).toEqual([]);
    expect(h.logs(id, "error")).toEqual([]);
  });
});

// The free lane's 400 branch (the widened gate) and its payload exception.
describe("an agent the office seeded on a free model, on a request-shape 400", () => {
  it("moves once on invalidRequest and sends the message again", async () => {
    const h = await harness();
    h.backend.invalid.add(SEEDED);
    const id = await h.spawn({ seeded: true });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.sends(id).length === 2 && h.done(id), "resent");
    expect(h.search.calls).toEqual([{ agentId: id, refused: SEEDED }]);
    expect(h.sends(id).map((m) => m.model)).toEqual([SEEDED, NEXT]);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(NEXT);
    expect(h.switchLines(id)).toHaveLength(1);
    expect(h.logs(id, "error")).toEqual([]);
  });

  it("compacts a payload-size 400 rather than moving the free lane", async () => {
    const h = await harness();
    h.backend.payload.add(SEEDED);
    // Only the payload refusal applies: the compaction fixes it.
    h.backend.refused.delete(SEEDED);
    const id = await h.spawn({ seeded: true });
    await h.mgr.sendMessage(id, "alpha message", "tester");
    await waitUntil(() => h.sends(id).length === 2 && h.done(id), "resent");
    expect(h.backend.compacts).toEqual([SEEDED]);
    expect(h.search.calls).toEqual([]);
    expect(h.sends(id).map((m) => m.model)).toEqual([SEEDED, SEEDED]);
    expect(h.mgr.getAgent(id)?.modelFamily).toBe(SEEDED);
    expect(h.compactLines(id)).toHaveLength(1);
    expect(h.logs(id, "error")).toEqual([]);
  });
});
