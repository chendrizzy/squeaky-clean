import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentScratchCleaner } from "../../cleaners/agentScratch";
import { BaseCleaner } from "../../cleaners/BaseCleaner";
import { ProjectArtifactsCleaner } from "../../cleaners/projectArtifacts";
import { fakeCategory, RecordingCleaner } from "../watch/fakes";

// Recording fake without a root: clearPath records and touches nothing.
function fake() {
  return new RecordingCleaner("rec", [
    fakeCategory({ id: "a", paths: ["/x/a1", "/x/a2"] }),
    fakeCategory({ id: "b", paths: ["/x/b1"] }),
  ]);
}

describe("clearByCategory approvedPaths (plan §8.3)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("undefined keeps the old behaviour: every path of the selected ids", async () => {
    const c = fake();
    const r = await c.clearByCategory(["a", "b"], false);
    expect(c.cleared).toEqual(["/x/a1", "/x/a2", "/x/b1"]);
    expect(r.clearedCategories).toEqual(["a", "b"]);
  });

  it("a set keeps only the listed paths", async () => {
    const c = fake();
    const r = await c.clearByCategory(
      ["a", "b"],
      false,
      undefined,
      undefined,
      undefined,
      new Set(["/x/a1", "/x/b1"]),
    );
    expect(c.cleared).toEqual(["/x/a1", "/x/b1"]);
    expect(r.clearedPaths).toEqual(["/x/a1", "/x/b1"]);
  });

  it("a category left with no approved path is skipped", async () => {
    const c = fake();
    const r = await c.clearByCategory(
      ["a", "b"],
      false,
      undefined,
      undefined,
      undefined,
      new Set(["/x/a2"]),
    );
    expect(c.cleared).toEqual(["/x/a2"]);
    expect(r.clearedCategories).toEqual(["a"]);
  });

  it("an empty set clears nothing", async () => {
    const c = fake();
    const r = await c.clearByCategory(
      ["a", "b"],
      false,
      undefined,
      undefined,
      undefined,
      new Set(),
    );
    expect(c.cleared).toEqual([]);
    expect(r.clearedCategories).toEqual([]);
  });

  it.each([
    [
      "agent-scratch",
      () =>
        new AgentScratchCleaner({
          settings: () => ({ roots: [], activeNames: [], trashDays: 2 }),
        }),
    ],
    ["project-artifacts", () => new ProjectArtifactsCleaner()],
  ])("%s passes approvedPaths through to the base", async (_n, make) => {
    const spy = vi
      .spyOn(BaseCleaner.prototype, "clearByCategory")
      .mockResolvedValue({
        name: "x",
        success: true,
        clearedPaths: [],
        clearedCategories: [],
      });
    const approved = new Set(["/p"]);
    await make().clearByCategory(
      ["id"],
      true,
      undefined,
      undefined,
      undefined,
      approved,
    );
    expect(spy.mock.calls[0][5]).toBe(approved);
  });
});
