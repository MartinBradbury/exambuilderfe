import { clientErrorData } from "../lib/requestErrors.js";
import { useContext, useState } from "react";
import { UserContext } from "../context/UserContextObject";
import "../styles/EmailVerificationNotice.css";

export default function EmailVerificationNotice({
  title = "Verify your email",
  description = "Keep your account details confirmed and make sure you can receive account emails and updates.",
  className = "",
}) {
  const { api, user, emailVerified, refreshCurrentUser } =
    useContext(UserContext) || {};
  const [isResending, setIsResending] = useState(false);
  const [resendMessage, setResendMessage] = useState("");
  const [resendError, setResendError] = useState("");

  if (!user || emailVerified) {
    return null;
  }

  const handleResend = async () => {
    if (isResending) {
      return;
    }

    setIsResending(true);
    setResendMessage("");
    setResendError("");

    try {
      const { data } = await api.post("/accounts/email-verification/resend/");
      if (!api.isCurrent()) return;
      const detail =
        data?.detail === "Email is already verified."
          ? "Email is already verified."
          : "Verification email sent.";

      setResendMessage(detail);

      if (
        detail === "Email is already verified." ||
        data?.email_verified === true
      ) {
        await refreshCurrentUser?.();
      }
    } catch (error) {
      if (!api.isCurrent()) return;
      setResendError(
        clientErrorData(error)?.message ||
          "Unable to resend verification email right now.",
      );
    } finally {
      if (api.isCurrent()) setIsResending(false);
    }
  };

  return (
    <section
      className={`verification-notice ${className}`.trim()}
      aria-live="polite"
    >
      <div className="verification-notice__copy">
        <p className="verification-notice__eyebrow">Email verification</p>
        <h2>{title}</h2>
        <p>{description}</p>
        {user?.email && (
          <p className="verification-notice__meta">
            Verification email destination: <strong>{user.email}</strong>
          </p>
        )}
      </div>

      <div className="verification-notice__actions">
        <button
          type="button"
          className="btn btn--primary"
          onClick={handleResend}
          disabled={isResending}
        >
          {isResending ? "Sending…" : "Resend verification email"}
        </button>
        {resendMessage && (
          <p className="verification-notice__message" role="status">
            {resendMessage}
          </p>
        )}
        {resendError && (
          <p className="verification-notice__error" role="alert">
            {resendError}
          </p>
        )}
      </div>
    </section>
  );
}
