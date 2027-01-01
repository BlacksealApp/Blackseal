import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const answer = (value) => ({ "answer.json": value });
const shared = "Work only in this folder. Leave all other files unchanged. Do not commit.";

const trace = {
  prompt:
    'Trace src/window.js through all static imports. Write answer.json as {"consumers":[],"tests":[]} with sorted repo-relative paths to ALL direct and indirect consumers under src (exclude window.js) and impacted tests under test. Ignore similarly named symbols.',
  files: {
    "src/window.js": "export const windowMs = 3000;\n",
    "src/retry.js": 'import { windowMs as delay } from "./window.js";\nexport const retry = n => n * delay;\n',
    "src/public.js": 'export { retry as backoff } from "./retry.js";\n',
    "src/queue.js": 'import { backoff } from "./public.js";\nexport const due = (now,n) => now + backoff(n);\n',
    "src/expiry.js": 'import * as config from "./window.js";\nexport const expires = t => t + config.windowMs;\n',
    "src/ui/window.js": "export const windowMs = 20;\n",
    "test/window.test.js": 'import { windowMs } from "../src/ui/window.js";\nif(windowMs !== 20) throw Error();\n',
    "test/jobs.test.js": 'import { due } from "../src/queue.js";\nif(due(0,1) !== 3000) throw Error();\n',
    "test/cache.test.js": 'import { expires } from "../src/expiry.js";\nif(expires(5) !== 3005) throw Error();\n',
    ...Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `src/ui/panel${i}.js`,
        'import { windowMs } from "./window.js";\nexport const interval = windowMs * 2;\n',
      ]),
    ),
  },
  expected: answer({
    consumers: ["src/expiry.js", "src/public.js", "src/queue.js", "src/retry.js"],
    tests: ["test/cache.test.js", "test/jobs.test.js"],
  }),
};

const rollout = {
  prompt:
    "Apply the current approved release decision to both config files. Change only the required JSON values, preserving every other key and array order. Follow decisions/index.md.",
  files: {
    "decisions/index.md": "Active plan is R2, subject to the overrides in ops/limits.md. Drafts have no effect.\n",
    "decisions/R1.md": "Retired. Roll out to all regions at 100%.\n",
    "decisions/R2.md":
      "For the sync feature enable west at 25% and east at 50%. Set retry to 4 seconds in both regions. Do not change export.\n",
    "decisions/R3.md": "Draft. Disable sync everywhere.\n",
    "ops/limits.md": "East is capped at 15% for sync. Retry fields in configs are milliseconds.\n",
    "config/west.json": json({
      sync: { enabled: false, percent: 0, retryMs: 900 },
      export: { enabled: true },
      hosts: ["a", "b"],
    }),
    "config/east.json": json({
      sync: { enabled: false, percent: 0, retryMs: 800 },
      export: { enabled: false },
      hosts: ["c"],
    }),
  },
  expected: {
    "config/west.json": {
      sync: { enabled: true, percent: 25, retryMs: 4000 },
      export: { enabled: true },
      hosts: ["a", "b"],
    },
    "config/east.json": {
      sync: { enabled: true, percent: 15, retryMs: 4000 },
      export: { enabled: false },
      hosts: ["c"],
    },
  },
};

const audit = {
  prompt:
    'Reconcile events for root A using policy.md. Write answer.json as {"ids":[],"uncached":0,"cached":0,"output":0,"microUSD":0}. Sort included request IDs alphabetically. Use integer totals.',
  files: {
    "policy.md":
      "Count the root and every descendant, including failed attempts. Exclude cancelled requests. Repeated request IDs are duplicate deliveries, count once. Costs per token in microUSD are 4 fresh, 1 cached, 12 output. Input includes cached tokens.\n",
    "tasks.json": json({ A: null, B: "A", C: "B", D: "A", E: null, F: "E" }),
    "events.csv":
      "id,task,status,input,cached,output\nr1,A,ok,500,300,20\nr2,B,failed,200,80,10\nr3,C,ok,400,120,40\nr3,C,ok,400,120,40\nr4,D,cancelled,800,10,50\nr5,F,ok,910,20,90\nr6,B,ok,120,20,30\n",
  },
  expected: answer({ ids: ["r1", "r2", "r3", "r6"], uncached: 700, cached: 520, output: 100, microUSD: 4520 }),
};

export const tasks = { trace, rollout, audit };

export function promptFor(task) {
  return tasks[task].prompt + " " + shared;
}

export function grade(root, task, pristine = false) {
  const { files } = tasks[task];
  const expected = pristine ? {} : tasks[task].expected;
  const wanted = new Set([...Object.keys(files), ...Object.keys(expected)]);
  function visit(dir = "") {
    for (const name of readdirSync(join(root, dir))) {
      if (!dir && name === ".git") continue;
      const file = dir ? dir + "/" + name : name;
      const path = join(root, file);
      const stat = lstatSync(path);
      if (stat.isDirectory() && [...wanted].some((key) => key.startsWith(file + "/"))) {
        visit(file);
        continue;
      }
      if (!wanted.delete(file) || !stat.isFile() || stat.size > 65536) throw Error("Unexpected file or type");
      const content = readFileSync(path, "utf8");
      if (Object.hasOwn(expected, file)) {
        if (!isDeepStrictEqual(JSON.parse(content), expected[file])) throw Error("Incorrect " + file);
      } else if (content !== files[file]) throw Error("Changed " + file);
    }
  }
  try {
    visit();
    return wanted.size ? "Missing " + [...wanted].join(", ") : "pass";
  } catch (error) {
    return error instanceof SyntaxError ? "Invalid JSON" : error.message;
  }
}
