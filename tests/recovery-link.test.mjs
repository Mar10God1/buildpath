import test from "node:test";
import assert from "node:assert/strict";
import { recoveryTokens } from "../lib/core/recovery-link.ts";

test("only a complete recovery link gives tokens", () => {
  assert.deepEqual(recoveryTokens("#access_token=a&refresh_token=b&type=recovery"), { access_token: "a", refresh_token: "b" });
  for (const h of ["", "#", "#access_token=a&refresh_token=b&type=signup", "#access_token=a&type=recovery", "#error=access_denied&type=recovery"]) assert.equal(recoveryTokens(h), null);
});
