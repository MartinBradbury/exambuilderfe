import assert from "node:assert/strict";
import { test } from "node:test";
import { clientErrorData, generationLimitData, logRequestFailure } from "./requestErrors.js";
import { AxiosError } from "axios";
import { fetchBiologyCurriculumMode } from "./biologyCurriculum.js";
import { confirmCheckoutEntitlement } from "./checkout.js";

const failure = {
  message: "private-exception",
  config: {
    headers: { Authorization: "Bearer private-token" },
    data: { user_answer: "private-answer", password: "private-password" },
  },
  response: { status: 500, data: { detail: "private-response" } },
};

test("request diagnostics include only the operation and a valid HTTP status", (t) => {
  const calls = [];
  for (const level of ["warn", "error"]) {
    t.mock.method(console, level, (...args) => calls.push([level, ...args]));
  }
  logRequestFailure("Marking failed", failure);
  logRequestFailure("Login failed", { response: { status: 401, data: failure } });
  logRequestFailure("Refresh failed", { response: { status: "private-token" } });
  assert.deepEqual(calls, [
    ["error", "Marking failed (HTTP 500)"],
    ["warn", "Login failed (HTTP 401)"],
    ["error", "Refresh failed"],
  ]);
});

test("validation feedback survives but server and transport errors stay private", () => {
  const data = { email: ["Enter a valid email address."] };
  assert.deepEqual(clientErrorData({ response: { status: 400, data } }), {
    field: "email",
    message: "Enter a valid email address.",
  });
  assert.equal(clientErrorData(failure), undefined);
  assert.equal(clientErrorData(new Error("private-transport")), undefined);
  assert.equal(clientErrorData({ response: { status: 400, data: "private-body" } }), undefined);
});

test("a failed profile refresh never logs the Axios error", async (t) => {
  const calls = [];
  t.mock.method(console, "error", (...args) => calls.push(args));
  const result = await confirmCheckoutEntitlement({
    refreshUser: async () => { throw failure; },
    retryDelaysMs: [],
  });
  assert.equal(result, "error");
  assert.deepEqual(calls, [["Unable to refresh billing status (HTTP 500)"]]);
});

const responseError = (status, data) => ({ response: { status, data } });

test("unexpected 4xx fields and values never pass through to the UI", () => {
  for (const status of [400, 401, 403, 409, 422]) {
    for (const data of [
      { debug: "private-body" },
      { detail: "private-token", error: "private-answer" },
      { email: ["Enter a valid email address. private-header"] },
      { non_field_errors: [{ message: "private-exception" }] },
      { detail: ["private-body"], error: { trace: "private-stack" } },
      { token: ["private-token"], code: "token_not_valid-private" },
    ]) {
      assert.equal(clientErrorData(responseError(status, data)), undefined);
    }
  }
});

test("recognised validation feedback is isolated from other response contents", () => {
  for (const [field, message] of [
    ["username", "A user with that username already exists."],
    ["email", "user with this email already exists."],
    ["non_field_errors", "User is not active / does not exist"],
    ["non_field_errors", "Passwords do not match"],
    ["non_field_errors", "Password needs to be more than 8 characters"],
    ["non_field_errors", "Invalid or expired password reset token"],
    ["non_field_errors", "Invalid email verification link"],
    ["detail", "This account already has paid access for this qualification."],
    ["error", "Invalid subtopic for the selected topic"],
    ["error", "Invalid GCSE topic selected for this exam board and subject"],
    ["error", "specification is required when exam_board is 'EDEXCEL'."],
  ]) {
    const data = { trace: "private-stack", [field]: ["error", "detail"].includes(field)
      ? message : [message, "private-body"] };
    const status = field === "detail" ? 409 : 400;
    assert.deepEqual(clientErrorData(responseError(status, data)), { field, message });
  }
});

test("authentication codes take precedence over untrusted provider details", () => {
  const data = { code: "token_not_valid", detail: "private-token" };
  assert.equal(clientErrorData(responseError(401, data)).message, "Please sign in again.");
});

test("generation 403 retains the daily limit and zero remaining without copying other fields", () => {
  const message = "Free users can only generate 2 questions per day total. Upgrade this qualification for unlimited access.";
  const data = {
    error: message,
    plan_type: "free",
    questions_remaining_today: 0,
    detail: "private-provider",
    answer: "private-answer",
  };
  assert.deepEqual(generationLimitData(responseError(403, data)), {
    error: message,
    plan_type: "free",
    questions_remaining_today: 0,
  });
  assert.equal(generationLimitData(responseError(400, data)), undefined);
});

test("generation 403 replaces unsafe messages while preserving valid entitlement updates", () => {
  for (const plan_type of ["paid", "lifetime"]) {
    const updates = {
      plan_type,
      questions_remaining_today: 1,
      has_gcse_paid_access: true,
      has_alevel_paid_access: false,
      lifetime_unlocked: plan_type === "lifetime",
    };
    const data = { ...updates, error: "private-token", detail: "private-body" };
    assert.deepEqual(generationLimitData(responseError(403, data)), {
      ...updates,
      error: "Your free daily question limit has been reached.",
    });
  }
});

test("generation 403 drops invalid counts, plans and access flags", () => {
  for (const count of [-1, 1.5, "private-count", null, { value: "private-body" }]) {
    const data = {
      questions_remaining_today: count,
      plan_type: "private-plan",
      lifetime_unlocked: "true",
      error: ["private-token"],
    };
    assert.deepEqual(generationLimitData(responseError(403, data)), {
      error: "Your free daily question limit has been reached.",
    });
  }
});

test("offline Biology discovery and topic failures log only safe diagnostics", async (t) => {
  const calls = [];
  for (const level of ["error", "warn"]) {
    t.mock.method(console, level, (...args) => calls.push(args));
  }
  const offline = new AxiosError("private-message", "ERR_NETWORK", failure.config, {
    body: "private-request",
  });
  const client = { get: async () => { throw offline; } };
  await fetchBiologyCurriculumMode(client).catch((err) =>
    logRequestFailure("Failed to fetch Biology curriculum mode", err),
  );
  await client.get("/api/alevel-topics/").catch((err) =>
    logRequestFailure("Failed to fetch topics", err),
  );
  logRequestFailure("Failed to fetch overview topics", { code: "private-error-code" });
  assert.deepEqual(calls, [
    ["Failed to fetch Biology curriculum mode (network error)"],
    ["Failed to fetch topics (network error)"],
    ["Failed to fetch overview topics"],
  ]);
});

test("verification resend errors discard arbitrary details and field arrays", () => {
  for (const data of [{ detail: "private-reset-link" }, { email: ["private-destination"] }]) {
    assert.equal(clientErrorData(responseError(400, data)), undefined);
  }
});
