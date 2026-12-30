import { describe, expect, it } from "vitest";
import { createViewQueue, mentionsTable } from "../container/src/catalog/viewQueue";

/** A `register` whose calls finish only when told to. */
function manual() {
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const register = (name: string) =>
    new Promise<void>((resolve) => {
      started.push(name);
      finish.set(name, resolve);
    });
  return { started, register, finish: (name: string) => finish.get(name)?.() };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("createViewQueue", () => {
  it("registers at most `concurrency` at once, in order", async () => {
    const m = manual();
    const queue = createViewQueue(["a", "b", "c"], m.register, 2);
    await tick();
    expect(m.started).toEqual(["a", "b"]);
    m.finish("b");
    await tick();
    expect(m.started).toEqual(["a", "b", "c"]);
    m.finish("a");
    m.finish("c");
    await queue.done;
  });

  it("moves awaited tables to the front and doesn't wait for the rest", async () => {
    const m = manual();
    const queue = createViewQueue(["a", "b", "c", "d"], m.register, 1);
    let ready = false;
    const wait = queue.waitFor(["d"]).then(() => {
      ready = true;
    });
    m.finish("a");
    await tick();
    expect(m.started).toEqual(["a", "d"]);
    expect(ready).toBe(false);
    m.finish("d");
    await wait;
    expect(m.started).not.toContain("c");
  });

  it("releases waiters when a table fails, and ignores unknown names", async () => {
    const queue = createViewQueue(["a", "b"], () => Promise.reject(new Error("no")), 1);
    await queue.waitFor(["b", "missing"]);
    await queue.done;
    await queue.waitFor(["a"]);
  });

  it("finishes straight away with no tables", async () => {
    await createViewQueue([], async () => {}, 8).done;
  });
});

describe("mentionsTable", () => {
  it("matches whole names, whatever the case or quoting", () => {
    expect(mentionsTable('SELECT * FROM "Nutrition_Daily"', "nutrition_daily")).toBe(true);
    expect(mentionsTable("SELECT * FROM a JOIN weight_trend w", "weight_trend")).toBe(true);
    expect(mentionsTable("SELECT * FROM nutrition_daily_old", "nutrition_daily")).toBe(false);
    expect(mentionsTable("SELECT * FROM my_nutrition_daily", "nutrition_daily")).toBe(false);
    expect(mentionsTable('SELECT * FROM "odd-name."', "odd-name.")).toBe(true);
  });
});
