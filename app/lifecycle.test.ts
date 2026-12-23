import { expect, test } from "nsh/test";
import { boundedRecord, clearTimer, createWindowOwner } from "./lifecycle";

test("lifecycle helpers clear timers once and bound retained cache entries", () => {
  const cleared: number[] = [];
  expect(clearTimer(7, (id) => cleared.push(id))).toBe(undefined);
  expect(clearTimer(undefined, (id) => cleared.push(id))).toBe(undefined);
  expect(cleared).toEqual([7]);
  expect(boundedRecord({ a: 1, b: 2, c: 3 }, 2)).toEqual({ b: 2, c: 3 });
});

test("explicit finish and delayed close cannot cancel another capture", () => {
  const callbacks: Array<() => void> = [];
  let stops = 0;
  let closes = 0;
  const win = () => ({
    on(_event: "close", cb: () => void) { callbacks.push(cb); return () => {}; },
    close() { closes += 1; },
  });
  const owner = createWindowOwner<ReturnType<typeof win>>();
  const first = win();
  owner.bind(first, () => { stops += 1; });
  owner.bind(first, () => { stops += 1; });
  owner.close();
  owner.close();
  const next = win();
  owner.bind(next, () => { stops += 1; });
  callbacks[0]();
  expect(owner.current() === next).toBe(true);
  expect(closes).toBe(1);
  expect(stops).toBe(0);
  callbacks[1]();
  callbacks[1]();
  expect(stops).toBe(1);
  expect(owner.current()).toBe(null);
});
