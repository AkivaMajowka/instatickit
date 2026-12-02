import type { MeResponse, SetupStatusResponse } from "@instatickit/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { ApiError, api } from "./api";
import { Shell } from "./components/Shell";
import { Login } from "./pages/Login";
import { Activity } from "./pages/Activity";
import { Dashboard } from "./pages/Dashboard";
import { Hosting } from "./pages/Hosting";
import { AdoptSite } from "./pages/AdoptSite";
import { NewProject } from "./pages/NewProject";
import { ProjectDetail } from "./pages/ProjectDetail";
import { Projects } from "./pages/Projects";
import { Invite } from "./pages/Invite";
import { ResetPassword } from "./pages/ResetPassword";
import { Settings } from "./pages/Settings";
import { Setup } from "./pages/Setup";
import { SessionContext, type Session } from "./session";

type Boot =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "setup" }
  | { kind: "signed-out" }
  | { kind: "signed-in"; me: MeResponse };

async function resolveBoot(): Promise<Boot> {
  try {
    const { needsSetup } = await api.get<SetupStatusResponse>("/setup/status");
    if (needsSetup) return { kind: "setup" };
    return { kind: "signed-in", me: await api.get<MeResponse>("/me") };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return { kind: "signed-out" };
    return { kind: "error", message: error instanceof ApiError ? error.message : "InstaticKit failed to load." };
  }
}

export function App() {
  const [boot, setBoot] = useState<Boot>({ kind: "loading" });

  const reload = useCallback(async () => setBoot(await resolveBoot()), []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const signIn = useCallback((me: MeResponse) => setBoot({ kind: "signed-in", me }), []);

  const session = useMemo<Session | null>(
    () =>
      boot.kind === "signed-in"
        ? {
            me: boot.me,
            setMe: signIn,
            signOut: async () => {
              await api.post("/auth/logout").catch(() => undefined);
              setBoot({ kind: "signed-out" });
            },
          }
        : null,
    [boot, signIn],
  );

  // A reset link works whether or not someone is signed in on this browser.
  if (window.location.pathname === "/reset-password") return <ResetPassword />;
  // Joining signs in as the new member, replacing whoever was signed in on this browser.
  if (window.location.pathname === "/invite") return <Invite onJoined={signIn} />;

  switch (boot.kind) {
    case "loading":
      return <div className="boot muted">Loading InstaticKit…</div>;
    case "error":
      return (
        <div className="boot">
          <p role="alert">{boot.message}</p>
          <button type="button" className="button-quiet" onClick={() => void reload()}>
            Try again
          </button>
        </div>
      );
    case "setup":
      return <Setup onComplete={signIn} />;
    case "signed-out":
      return <Login onSignedIn={reload} />;
    case "signed-in":
      return (
        <SessionContext.Provider value={session}>
          <BrowserRouter>
            <Routes>
              <Route element={<Shell />}>
                <Route path="/" element={<Dashboard />} />
                <Route path="/projects" element={<Projects />} />
                <Route path="/projects/new" element={<NewProject />} />
                <Route path="/projects/bring-in" element={<AdoptSite />} />
                <Route path="/projects/:projectId" element={<ProjectDetail />} />
                <Route path="/hosting" element={<Hosting />} />
                <Route path="/infrastructure" element={<Navigate to="/hosting" replace />} />
                <Route path="/activity" element={<Activity />} />
                <Route path="/settings" element={<Settings />} />
                <Route path="/settings/:section" element={<Settings />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Route>
            </Routes>
          </BrowserRouter>
        </SessionContext.Provider>
      );
  }
}
