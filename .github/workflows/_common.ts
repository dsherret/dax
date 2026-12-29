import { step } from "gagen";

export const checkout = step({
  uses: "actions/checkout@v6",
});

export const setupDeno = step({
  name: "Install deno",
  uses: "denoland/setup-deno@v2",
  with: {
    "deno-version": "2.x",
  },
});

export const setupNode = step({
  uses: "actions/setup-node@v6",
  with: {
    "node-version": "24.x",
  },
});

export const dprintCheck = step.dependsOn(checkout)({
  uses: "dprint/check@v2.3",
});

export const lint = step.dependsOn(checkout, setupDeno)({
  name: "lint",
  run: "deno lint",
});

export const check = step.dependsOn(checkout, setupDeno)({
  name: "check",
  run: "deno check",
});

export const lintCi = step.dependsOn(checkout, setupDeno)({
  name: "lint ci",
  run: "deno run -A gagen --lint",
});

export const test = step.dependsOn(checkout, setupDeno)({
  name: "test",
  run: "deno test -P",
});
