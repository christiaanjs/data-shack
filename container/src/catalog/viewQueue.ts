// Registers catalog views a few at a time, and lets a waiting query move the
// tables it reads to the front. Creating a view reads the file's schema over
// the network (about a second each), so a catalog of any size takes far longer
// to register than a query should have to wait.

/** Whether `sql` mentions `name` as a whole word (it may be in a string or comment; that's fine here). */
export function mentionsTable(sql: string, name: string): boolean {
  const escaped = name.toLowerCase().replace(/[^a-z0-9_]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`).test(sql.toLowerCase());
}

export interface ViewQueue {
  names: string[];
  /** Resolves when every view has been tried. */
  done: Promise<void>;
  /** Registers these next, and resolves once each has been tried. Unknown names are ignored. */
  waitFor(names: string[]): Promise<void>;
}

/** `register` should report its own failures: a rejection only counts as "tried". */
export function createViewQueue(
  names: string[],
  register: (name: string) => Promise<void>,
  concurrency: number,
): ViewQueue {
  const waiting = [...names];
  const settled = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  for (const name of names) {
    let resolve: () => void = () => {};
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    settled.set(name, { promise, resolve });
  }

  async function work(): Promise<void> {
    for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) {
      try {
        await register(name);
      } catch {
        // Reported by `register`.
      }
      settled.get(name)?.resolve();
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, names.length) }, work);

  return {
    names,
    done: Promise.all(workers).then(() => {}),
    async waitFor(wanted) {
      for (const name of wanted) {
        const i = waiting.indexOf(name);
        if (i > 0) waiting.unshift(...waiting.splice(i, 1));
      }
      await Promise.all(wanted.map((name) => settled.get(name)?.promise));
    },
  };
}
