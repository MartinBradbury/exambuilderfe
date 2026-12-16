import { logRequestFailure } from "./requestErrors.js";
import {
  PURCHASABLE_QUALIFICATIONS,
  getQualificationAccessState,
  getQualificationLabel,
  hasAccessToQualification,
} from "./access.js";

export const PURCHASE_BUTTON_TEXT = "Buy now";

export const getPurchaseButtonText = (isRedirecting = false) =>
  isRedirecting ? "Redirecting..." : PURCHASE_BUTTON_TEXT;

export const getPurchaseAriaLabel = (qualification) =>
  `Buy ${getQualificationLabel(qualification)}`;

export const CHECKOUT_RETRY_DELAYS_MS = [1500, 3000, 5000, 8000];

export const buildCheckoutRequest = (origin, qualification) => {
  if (!PURCHASABLE_QUALIFICATIONS.includes(qualification)) {
    throw new Error(`Unsupported checkout qualification: ${qualification}`);
  }

  return {
    qualification,
    success_url: `${origin}/account?checkout=success&qualification=${qualification}`,
    cancel_url: `${origin}/account?checkout=cancelled`,
  };
};

const checkoutPrefix = (login) => "exam.checkout." + login + ".";
const checkoutLifetime = 24 * 60 * 60 * 1000;

export function clearCheckouts(storage, login) {
  for (let i = storage.length - 1; i >= 0; --i) {
    const key = storage.key(i);
    if (key?.startsWith(checkoutPrefix(login))) storage.removeItem(key);
  }
  storage.removeItem("pendingCheckoutQualification." + login);
}

// Only the opaque attempt travels in the URL. Different attempts never
// remove one another on a delayed response or a stale return.
export function startCheckout(storage, login, origin, qualification, now = Date.now()) {
  const request = buildCheckoutRequest(origin, qualification);
  const attempt = crypto.randomUUID();
  clearCheckouts(storage, login);
  storage.setItem(checkoutPrefix(login) + attempt, JSON.stringify({
    qualification, expires: now + checkoutLifetime,
  }));
  request.success_url += "&attempt=" + attempt;
  request.cancel_url += "&qualification=" + qualification + "&attempt=" + attempt;
  return request;
}

export function matchCheckout(storage, login, params) {
  const attempt = params.get("attempt");
  const qualification = params.get("qualification");
  if (!attempt || !PURCHASABLE_QUALIFICATIONS.includes(qualification) ||
      !["success", "cancelled"].includes(params.get("checkout"))) return null;
  const key = checkoutPrefix(login) + attempt;
  try {
    const raw = storage.getItem(key);
    const marker = JSON.parse(raw);
    if (!marker || marker.qualification !== qualification) return null;
    const finish = () => {
      try {
        storage.removeItem(key);
      } catch {
        // A blocked store cannot establish payment. The marker also expires.
      }
    };
    if (!Number.isFinite(marker.expires) || marker.expires <= Date.now()) {
      finish();
      return null;
    }
    return {
      qualification, finish,
      active() {
        try {
          return marker.expires > Date.now() && storage.getItem(key) === raw;
        } catch {
          return false;
        }
      },
    };
  } catch {
    return null;
  }
}

// The URL parameter survives a new tab or cleared session storage; the stored
// value is the fallback. Unknown values (including legacy BOTH) are ignored.
export const resolvePurchasedQualification = (urlValue, storedValue) =>
  [urlValue, storedValue].find((value) =>
    PURCHASABLE_QUALIFICATIONS.includes(value),
  ) || null;

const defaultWait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const confirmCheckoutEntitlement = async ({
  refreshUser,
  qualification,
  retryDelaysMs = CHECKOUT_RETRY_DELAYS_MS,
  wait = defaultWait,
  isCancelled = () => false,
  onPending = () => {},
}) => {
  let lastAttemptFailed = false;

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    if (attempt > 0) {
      await wait(retryDelaysMs[attempt - 1]);
    }

    if (isCancelled()) {
      return "cancelled";
    }

    try {
      const refreshedUser = await refreshUser();
      lastAttemptFailed = false;

      const activated = qualification
        ? hasAccessToQualification(refreshedUser, qualification)
        : getQualificationAccessState(refreshedUser).hasAnyPaidAccess;

      if (isCancelled()) {
        return "cancelled";
      }

      if (activated) {
        return "confirmed";
      }
    } catch (error) {
      lastAttemptFailed = true;
      logRequestFailure("Unable to refresh billing status", error);
    }

    if (attempt === 0) {
      onPending(lastAttemptFailed);
    }
  }

  return lastAttemptFailed ? "error" : "pending";
};
