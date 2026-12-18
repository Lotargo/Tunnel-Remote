import test from "node:test";
import assert from "node:assert/strict";
import { checkedExpression } from "../android/lab/on-device.mjs";

test("the Android timer lab accepts only arithmetic on timer parameters", () => {
  for (const expression of ["seconds", "hours * 3600 + minutes * 60 + seconds", "60*60*hours+seconds"]) {
    assert.equal(checkedExpression(expression), expression);
  }
  for (const expression of [null, 1, "", "seconds+", "2**5", "hours/0", "seconds;process.exit()",
    "minutes.toString()", "globalThis", "hours/*comment*/", "minutes\nconsole.log(1)", "0+".repeat(100) + "0"]) {
    assert.throws(() => checkedExpression(expression));
  }
});
