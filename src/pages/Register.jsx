import PasswordInput from "../components/PasswordInput";
import { clientErrorData } from "../lib/requestErrors.js";
// src/pages/Register.jsx
import { useState, useContext } from "react";
import { useNavigate, Link } from "react-router-dom";
import { UserContext } from "../context/UserContextObject";
import { api } from "../lib/api";
import "../styles/Register.modern.css";

export default function Register() {
  const navigate = useNavigate();
  const { login } = useContext(UserContext) || {};

  const [errorMessage, setErrorMessage] = useState(null);
  const [isLoading, setIsLoading] = useState(false);

  const [formData, setFormData] = useState({
    username: "",
    email: "",
    password1: "",
    password2: "",
  });

  const handleChange = (e) => {
    setFormData((s) => ({ ...s, [e.target.name]: e.target.value }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isLoading) return;
    setIsLoading(true);
    setErrorMessage(null);

    try {
      // 1) Register -> { refresh, access }
      const { data } = await api.post("/accounts/register/", formData, {
        skipAuth: true,
      });
      const { access, refresh } = data || {};
      if (!access || !refresh) throw new Error("Missing tokens from register.");

      await login?.(access, refresh);
      navigate("/");
    } catch (error) {
      setErrorMessage(
        clientErrorData(error)?.message || "Something went wrong. Please try again.",
      );

      // Clean up partial tokens
      localStorage.removeItem("accessToken");
      localStorage.removeItem("refreshToken");
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="reg-root">
      <div className="container">
        <div className="reg-card">
          <header className="reg-header">
            <h1>Create your account</h1>
            <p className="muted">
              Generate questions, get marking, track results.
            </p>
          </header>

          {errorMessage && (
            <p className="reg-alert reg-alert--error">{errorMessage}</p>
          )}

          <form onSubmit={handleSubmit} className="reg-form" noValidate>
            <div className="reg-field">
              <label htmlFor="username" className="reg-label">
                Username
              </label>
              <input
                id="username"
                name="username"
                type="text"
                autoComplete="username"
                className="reg-input"
                placeholder="Choose a unique username"
                value={formData.username}
                onChange={handleChange}
                required
              />
            </div>

            <div className="reg-field">
              <label htmlFor="email" className="reg-label">
                Email
              </label>
              <input
                id="email"
                name="email"
                type="email"
                autoComplete="email"
                className="reg-input"
                placeholder="you@example.com"
                value={formData.email}
                onChange={handleChange}
                required
              />
            </div>

            <div className="reg-field">
              <label htmlFor="password1" className="reg-label">
                Password
              </label>
              <PasswordInput
                id="password1"
                name="password1"
                autoComplete="new-password"
                className="reg-input"
                placeholder="Create a strong password (8+ chars)"
                value={formData.password1}
                onChange={handleChange}
                required
              />
            </div>

            <div className="reg-field">
              <label htmlFor="password2" className="reg-label">
                Repeat Password
              </label>
              <PasswordInput
                id="password2"
                name="password2"
                autoComplete="new-password"
                className="reg-input"
                placeholder="Repeat the password"
                value={formData.password2}
                onChange={handleChange}
                required
              />
            </div>

            <button
              className="btn btn--primary reg-submit"
              type="submit"
              disabled={isLoading}
            >
              {isLoading ? "Registering…" : "Register"}
            </button>
          </form>

          <div className="reg-footer">
            <span className="muted">Already have an account?</span>{" "}
            <Link to="/login" className="link">
              Log in
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
