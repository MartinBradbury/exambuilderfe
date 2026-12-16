import axios from "axios";
import { resolveApiBaseUrl } from "./apiEnv";
import { PRODUCTION_API_BASE_URL } from "./productionApi";

// VITE_APP_ENV is replaced at build time, so the production-only branch (and
// the production URL) is removed from staging bundles.
export const API_BASE_URL =
  import.meta.env.VITE_APP_ENV === "staging"
    ? resolveApiBaseUrl({
        appEnv: "staging",
        apiBaseUrl: import.meta.env.VITE_API_BASE_URL,
      })
    : resolveApiBaseUrl({
        appEnv: import.meta.env.VITE_APP_ENV,
        apiBaseUrl: import.meta.env.VITE_API_BASE_URL,
        productionApiBaseUrl: PRODUCTION_API_BASE_URL,
      });

// Public requests never inherit credentials or trigger token renewal.
export const api = axios.create({ baseURL: API_BASE_URL, timeout: 15000 });
