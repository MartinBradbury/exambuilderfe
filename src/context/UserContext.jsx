import { logRequestFailure } from "../lib/requestErrors.js";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { API_BASE_URL } from "../lib/api";
import { createSessions, isGuest, obsolete } from "../lib/authSession";
import { createAuthClient } from "../lib/authClient";
import { getQualificationAccessState, hasAccessToQualification } from "../lib/access";
import { UserContext } from "./UserContextObject";

// Accessing window.localStorage itself can throw when storage is disabled.
const sessions = createSessions({
  get length() { return window.localStorage.length; },
  key: (index) => window.localStorage.key(index),
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
}, window, navigator.locks);

export function UserProvider({ children }) {
  const id = useSyncExternalStore(sessions.subscribe, sessions.current);
  const [failed, setFailed] = useState(false);
  const initialise = useCallback(async () => {
    setFailed(false);
    try {
      await sessions.initialise();
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    initialise();
  }, [id, initialise]);

  if (failed) return <Recovery retry={initialise} />;
  if (!id) return null;

  // Remount the entire route tree on login/logout, never on token rotation.
  return <SessionProvider key={id} id={id}>{children}</SessionProvider>;
}

function Recovery({ retry, logout }) {
  return (
    <main className="container py-5" role="alert">
      <p>We could not restore your session. Check your connection and try again.</p>
      <button className="btn btn-primary" onClick={retry}>Try again</button>
      {logout && <button className="btn btn-link" onClick={logout}>Sign out</button>}
    </main>
  );
}

function SessionProvider({ id, children }) {
  const client = useMemo(() => createAuthClient(sessions, id, API_BASE_URL), [id]);
  const [user, setUser] = useState(null);
  const [failed, setFailed] = useState(false);
  const authReady = isGuest(id) || Boolean(user);
  const logout = client.logout;

  useEffect(() => {
    const unsubscribe = sessions.subscribe(client.invalidate);
    client.invalidate();
    return () => {
      unsubscribe();
      client.invalidate();
    };
  }, [client]);

  const refreshCurrentUser = useCallback(async () => {
    if (isGuest(id)) return null;
    const profile = await client.profile();
    if (!sessions.owns(id)) throw obsolete();
    setUser(profile);
    return profile;
  }, [client, id]);

  const restore = useCallback(async () => {
    setFailed(false);
    try {
      await refreshCurrentUser();
    } catch (error) {
      if (sessions.owns(id)) {
        logRequestFailure("Error restoring session", error);
        setFailed(true);
      }
    }
  }, [id, refreshCurrentUser]);

  useEffect(() => { restore(); }, [restore]);

  const beginLogin = useCallback(async (signal) => {
    const commit = await sessions.beginLogin(id, signal);
    return async (access, refresh) => {
      const next = await commit(access, refresh);
      return () => sessions.owns(next);
    };
  }, [id]);

  const updateEntitlement = useCallback((updates) => {
    if (updates && sessions.owns(id)) {
      setUser((current) => current ? { ...current, ...updates } : null);
    }
  }, [id]);

  const contextValue = useMemo(() => {
    const planType = user?.plan_type ?? null;
    const emailVerified = Boolean(user?.email_verified);
    const { hasGcseAccess, hasALevelAccess, hasAnyPaidAccess, hasFullAccess } =
      getQualificationAccessState(user);

    return {
      api: client.api,
      authSessionId: id,
      user,
      beginLogin,
      logout,
      authReady,
      refreshCurrentUser,
      updateEntitlement,
      planType,
      emailVerified,
      emailVerifiedAt: user?.email_verified_at ?? null,
      hasUnlimitedAccess: hasFullAccess,
      hasGcseAccess,
      hasALevelAccess,
      hasAnyPaidAccess,
      hasFullAccess,
      hasAccessToQualification: (qualification) =>
        hasAccessToQualification(user, qualification),
      questionsRemainingToday: user?.questions_remaining_today ?? null,
    };
  }, [client, id, authReady, beginLogin, logout, refreshCurrentUser, updateEntitlement, user]);

  if (failed) return <Recovery retry={restore} logout={logout} />;
  if (!authReady) return <p role="status">Restoring your session...</p>;
  return (
    <UserContext.Provider value={contextValue}>{children}</UserContext.Provider>
  );
}
