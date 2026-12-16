import { memory } from "./authFixtures.test-helper.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ALEVEL_CHEMISTRY_QUALIFICATION,
  ALEVEL_PHYSICS_QUALIFICATION,
  ALEVEL_QUALIFICATION,
  BOTH_QUALIFICATIONS,
  GCSE_QUALIFICATION,
  PURCHASABLE_QUALIFICATIONS,
} from "./access.js";
import {
  buildCheckoutRequest,
  startCheckout,
  matchCheckout,
  clearCheckouts,
  confirmCheckoutEntitlement,
  getPurchaseAriaLabel,
  getPurchaseButtonText,
  resolvePurchasedQualification,
} from "./checkout.js";

const ORIGIN = "https://staging.example.test";

describe("purchase button text", () => {
  it("uses 'Buy now' while keeping a subject-specific accessible label", () => {
    assert.equal(getPurchaseButtonText(), "Buy now");
    assert.equal(getPurchaseButtonText(false), "Buy now");
    assert.equal(getPurchaseButtonText(true), "Redirecting...");
    assert.deepEqual(PURCHASABLE_QUALIFICATIONS.map(getPurchaseAriaLabel), [
      "Buy GCSE Science",
      "Buy A-level Biology",
      "Buy A-level Chemistry",
      "Buy A-level Physics",
    ]);
  });
});

describe("checkout requests", () => {
  it("sends the matching qualification identifier for every module", () => {
    const expected = {
      [GCSE_QUALIFICATION]: "GCSE_SCIENCE",
      [ALEVEL_QUALIFICATION]: "ALEVEL_BIOLOGY",
      [ALEVEL_CHEMISTRY_QUALIFICATION]: "ALEVEL_CHEMISTRY",
      [ALEVEL_PHYSICS_QUALIFICATION]: "ALEVEL_PHYSICS",
    };

    assert.deepEqual(Object.keys(expected), PURCHASABLE_QUALIFICATIONS);

    for (const [qualification, identifier] of Object.entries(expected)) {
      const request = buildCheckoutRequest(ORIGIN, qualification);

      assert.equal(request.qualification, identifier);
      assert.equal(
        request.success_url,
        `${ORIGIN}/account?checkout=success&qualification=${identifier}`,
      );
      assert.equal(request.cancel_url, `${ORIGIN}/account?checkout=cancelled`);
    }
  });

  it("refuses to build a checkout for the removed bundle or unknown values", () => {
    for (const value of [BOTH_QUALIFICATIONS, "ALL", "", null, undefined]) {
      assert.throws(() => buildCheckoutRequest(ORIGIN, value));
    }
  });
});

describe("resolvePurchasedQualification", () => {
  it("prefers the URL value, then session storage, and ignores BOTH", () => {
    assert.equal(
      resolvePurchasedQualification("ALEVEL_PHYSICS", "GCSE_SCIENCE"),
      "ALEVEL_PHYSICS",
    );
    assert.equal(
      resolvePurchasedQualification(null, "ALEVEL_CHEMISTRY"),
      "ALEVEL_CHEMISTRY",
    );
    assert.equal(resolvePurchasedQualification("BOTH", null), null);
    assert.equal(resolvePurchasedQualification(null, null), null);
  });
});

describe("confirmCheckoutEntitlement", () => {
  const noWait = () => Promise.resolve();
  const freeUser = { plan_type: "free", unlocked_subjects: [] };
  const chemistryUser = {
    plan_type: "free",
    unlocked_subjects: ["alevel_chemistry"],
  };

  it("confirms Chemistry from unlocked_subjects despite plan_type free", async () => {
    let calls = 0;
    const outcome = await confirmCheckoutEntitlement({
      refreshUser: async () => {
        calls += 1;
        return chemistryUser;
      },
      qualification: ALEVEL_CHEMISTRY_QUALIFICATION,
      wait: noWait,
    });

    assert.equal(outcome, "confirmed");
    assert.equal(calls, 1);
  });

  it("does not confirm a different subject than the one purchased", async () => {
    const outcome = await confirmCheckoutEntitlement({
      refreshUser: async () => chemistryUser,
      qualification: ALEVEL_PHYSICS_QUALIFICATION,
      retryDelaysMs: [1],
      wait: noWait,
    });

    assert.equal(outcome, "pending");
  });

  it("retries until the webhook has granted the subject", async () => {
    const responses = [freeUser, freeUser, chemistryUser];
    let calls = 0;
    const pendingNotices = [];
    const outcome = await confirmCheckoutEntitlement({
      refreshUser: async () => responses[calls++],
      qualification: ALEVEL_CHEMISTRY_QUALIFICATION,
      retryDelaysMs: [1, 1, 1],
      wait: noWait,
      onPending: (failed) => pendingNotices.push(failed),
    });

    assert.equal(outcome, "confirmed");
    assert.equal(calls, 3);
    assert.deepEqual(pendingNotices, [false]);
  });

  it("falls back to any paid access when the purchased subject is unknown", async () => {
    const outcome = await confirmCheckoutEntitlement({
      refreshUser: async () => chemistryUser,
      qualification: null,
      wait: noWait,
    });

    assert.equal(outcome, "confirmed");
  });

  it("reports an error when every refresh fails and stops when cancelled", async () => {
    const originalConsoleError = console.error;
    console.error = () => {};

    try {
      const failed = await confirmCheckoutEntitlement({
        refreshUser: async () => {
          throw new Error("network");
        },
        qualification: GCSE_QUALIFICATION,
        retryDelaysMs: [1],
        wait: noWait,
      });
      assert.equal(failed, "error");
    } finally {
      console.error = originalConsoleError;
    }

    const cancelled = await confirmCheckoutEntitlement({
      refreshUser: async () => freeUser,
      qualification: GCSE_QUALIFICATION,
      retryDelaysMs: [1, 1],
      wait: noWait,
      isCancelled: () => true,
    });
    assert.equal(cancelled, "cancelled");
  });
});

describe("checkout return ownership", () => {
  it("matches both URLs to one login, attempt and qualification, including across tabs", () => {
    const storage = memory();
    const start = (q) => startCheckout(storage, "one", ORIGIN, q);
    const params = (url) => new URL(url).searchParams;
    const old = start(GCSE_QUALIFICATION);
    const next = start(ALEVEL_PHYSICS_QUALIFICATION);
    assert.equal(matchCheckout(storage, "one", params(old.success_url)), null);
    assert.equal(matchCheckout(storage, "one", params(old.cancel_url)), null);
    const current = params(next.success_url);
    assert.ok(current.get("attempt"));
    assert.equal(matchCheckout(storage, "two", current), null);
    const changed = new URLSearchParams(current);
    changed.set("qualification", GCSE_QUALIFICATION);
    assert.equal(matchCheckout(storage, "one", changed), null);
    const match = matchCheckout(storage, "one", current);
    assert.equal(match.qualification, ALEVEL_PHYSICS_QUALIFICATION);
    matchCheckout(storage, "one", params(next.cancel_url)).finish();
    assert.ok(!match.active());
    assert.equal(matchCheckout(storage, "one", current), null);
  });

  it("expires abandoned markers and removes only the departing account's markers", () => {
    const storage = memory();
    const old = startCheckout(storage, "one", ORIGIN, GCSE_QUALIFICATION, 0);
    assert.equal(matchCheckout(storage, "one", new URL(old.success_url).searchParams), null);
    assert.equal(storage.length, 0);
    startCheckout(storage, "one", ORIGIN, GCSE_QUALIFICATION);
    startCheckout(storage, "two", ORIGIN, GCSE_QUALIFICATION);
    clearCheckouts(storage, "one");
    assert.equal(storage.length, 1);
  });
});
