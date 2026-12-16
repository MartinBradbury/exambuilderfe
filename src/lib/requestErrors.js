import { pickEntitlementUpdates } from "./access.js";

// Axios errors can contain authorisation headers, request bodies and server diagnostics.
export function logRequestFailure(operation, error) {
  const status = error?.response?.status;
  const hasStatus = Number.isInteger(status) && status >= 100 && status <= 599;
  let message = operation;
  if (hasStatus) message += ` (HTTP ${status})`;
  else if (error?.code === "ERR_NETWORK") message += " (network error)";
  if (hasStatus && status < 500) {
    console.warn(message);
  } else {
    console.error(message);
  }
}

// DRF generally returns message strings, not validation codes. Only exact
// public messages may reach the UI, even under a recognised field name.
const publicMessages = new Set([
  "This field is required.",
  "This field may not be blank.",
  "Enter a valid email address.",
  "user with this email already exists.",
  "A user with that username already exists.",
  "Enter a valid username. This value may contain only letters, numbers, and @/./+/-/_ characters.",
  "Ensure this field has no more than 150 characters.",
  "Ensure this field has no more than 254 characters.",
  "User is not active / does not exist",
  "Passwords do not match",
  "Password needs to be more than 8 characters",
  "Invalid password reset link",
  "Invalid or expired password reset token",
  "Invalid email verification link",
  "Invalid or expired email verification token",
  "This account already has paid access for this qualification.",
  "The combined purchase is no longer available. Buy each subject individually.",
  "Invalid qualification. Use 'GCSE_SCIENCE', 'ALEVEL_BIOLOGY', 'ALEVEL_CHEMISTRY', or 'ALEVEL_PHYSICS'.",
  "Missing required fields",
  "qualification is required. Use 'GCSE_SCIENCE', 'ALEVEL_BIOLOGY', 'ALEVEL_CHEMISTRY' or 'ALEVEL_PHYSICS'.",
  "Invalid qualification. Use 'ALEVEL_BIOLOGY', 'ALEVEL_CHEMISTRY', 'ALEVEL_PHYSICS' or 'GCSE_SCIENCE'.",
  "Invalid exam_board. Use 'OCR', 'AQA', or 'EDEXCEL'.",
  "Invalid question_type. Use 'STANDARD' or 'ESSAY_25_MARK'.",
  "specification is required when exam_board is 'EDEXCEL'.",
  "Essay questions are only available for A-level Biology.",
  "Essay questions are only available for AQA.",
  "Invalid GCSE subject. Use 'BIOLOGY', 'CHEMISTRY', 'PHYSICS', or 'COMBINED'.",
  "Invalid GCSE tier. Use 'FOUNDATION' or 'HIGHER'.",
  "Invalid topic selected for this exam board",
  "Invalid subtopic for the selected topic",
  "Invalid subcategory for the selected subtopic",
  "Invalid GCSE topic selected for this exam board and subject",
  "Invalid GCSE subtopic for the selected GCSE topic",
  "Invalid GCSE subcategory for the selected GCSE subtopic",
  "subcategory_id provided without subtopic_id",
  "This curriculum selection is not available yet. Please choose another topic or try again later.",
]);

const validationFields = [
  "detail", "error", "non_field_errors", "email", "username", "password",
  "password1", "password2", "uid", "token", "qualification",
];

export function clientErrorData(error) {
  const { status, data } = error?.response ?? {};
  if (!Number.isInteger(status) || status < 400 || status >= 500 ||
      !data || typeof data !== "object" || Array.isArray(data)) {
    return undefined;
  }
  if (status === 401 && data.code === "token_not_valid") {
    return { field: "detail", message: "Please sign in again." };
  }
  for (const field of validationFields) {
    const value = data[field];
    const message = Array.isArray(value) ? value[0] : value;
    if (publicMessages.has(message)) return { field, message };
  }
  return undefined;
}

// The generation endpoint reports remaining usage even when the request is denied.
const dailyLimitMessage =
  "Free users can only generate 2 questions per day total. Upgrade this qualification for unlimited access.";

export function generationLimitData(error) {
  const { status, data } = error?.response ?? {};
  if (status !== 403) return undefined;

  const result = {
    error: data?.error === dailyLimitMessage
      ? dailyLimitMessage
      : "Your free daily question limit has been reached.",
  };
  for (const [key, value] of Object.entries(pickEntitlementUpdates(data))) {
    if (key === "questions_remaining_today") {
      if (Number.isSafeInteger(value) && value >= 0) result[key] = value;
    } else if (key === "plan_type") {
      if (["free", "paid", "lifetime"].includes(value)) result[key] = value;
    } else if (typeof value === "boolean") {
      result[key] = value;
    }
  }
  return result;
}
